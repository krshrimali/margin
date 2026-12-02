// Built-in terminal: real shells in a pseudo-terminal (node-pty), streamed to xterm.js over a WebSocket.
//
//   GET  /api/terminal/info           -> { available, shells: [{ id, name }], defaultShell, font, home, vaayu }
//   POST /api/terminal/refs           -> { base: [dir, …], refs: ["src/a.js:12", …] } → { "src/a.js:12": { path, line, root } | null }
//   WS   /api/terminal/ws             -> one terminal session (protocol below)
//
// The shell is the one you use every day: on Windows the default profile of Windows Terminal (else PowerShell),
// elsewhere $SHELL as a login shell, so your profile, PATH and environment variables are all there. Sessions
// outlive the page: reloading or switching between the board and the Tasks view reattaches to them and replays
// recent output. A session nobody is attached to is stopped after MARGIN_TERMINAL_IDLE_MS (default 30 minutes).
//
// Protocol (JSON text frames):
//   client → { type: "open", id?, cwd?, shell?, cols, rows, launch?: { ref, base: [dir, …] } }   (first message)
//            { type: "input", data } · { type: "resize", cols, rows } · { type: "kill" }
//   server → { type: "ready", id, title, cwd, replay } · { type: "data", data } · { type: "title", title }
//            { type: "exit", code } · { type: "error", message }
//
// `launch` opens vaayu on a file (at a line) in the file's project; when vaayu quits, the same terminal
// continues in your shell, in that project.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let pty = null;
let ptyError = "";
try {
  pty = require("node-pty");
} catch (e) {
  ptyError = `node-pty could not be loaded (${e.message.split("\n")[0]}). Run \`npm install\`.`;
}
let WebSocketServer = null;
try {
  ({ WebSocketServer } = require("ws"));
} catch (e) {
  ptyError ||= `ws could not be loaded (${e.message.split("\n")[0]}). Run \`npm install\`.`;
}

const WIN = process.platform === "win32";
const IDLE_MS = Number(process.env.MARGIN_TERMINAL_IDLE_MS || 30 * 60 * 1000);
const REPLAY_BYTES = 256 * 1024;
const sessions = new Map();

// ------------------------------------------------------------------ environment
// The server's environment, minus what npm and Vite add when they start margin: the terminal should look like
// the one you opened margin from, not like an npm script.
function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^npm_/i.test(k) || ["INIT_CWD", "NODE", "npm_config_prefix"].includes(k)) continue;
    env[k] = v;
  }
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  if (env[pathKey]) {
    env[pathKey] = env[pathKey]
      .split(path.delimiter)
      .filter((p) => p && !/node_modules[\\/]\.bin[\\/]?$/i.test(p) && !/[\\/]node-gyp-bin[\\/]?$/i.test(p))
      .join(path.delimiter);
  }
  Object.assign(env, { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "margin" }, extra);
  return env;
}

const expandVars = (s) => String(s || "").replace(/%([^%]+)%/g, (m, k) => {
  const key = Object.keys(process.env).find((x) => x.toUpperCase() === k.toUpperCase());
  return key ? process.env[key] : m;
});

/** Finds an executable on PATH (with PATHEXT on Windows). */
export function which(cmd) {
  if (!cmd) return null;
  if (path.isAbsolute(cmd) || cmd.includes("/") || cmd.includes("\\")) return fs.existsSync(cmd) ? cmd : null;
  const exts = WIN ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").map((e) => e.toLowerCase()) : [""];
  for (const dir of (process.env.PATH || process.env.Path || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of WIN && path.extname(cmd) ? [""] : exts) {
      const full = path.join(dir, cmd + ext);
      try { if (fs.statSync(full).isFile()) return full; } catch {}
    }
  }
  return null;
}

// ------------------------------------------------------------------ shells
// JSON with comments and trailing commas (Windows Terminal's settings.json).
function parseJsonc(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function windowsTerminalSettings() {
  const local = process.env.LOCALAPPDATA;
  if (!local) return null;
  const candidates = [path.join(local, "Microsoft", "Windows Terminal", "settings.json")];
  try {
    for (const d of fs.readdirSync(path.join(local, "Packages"))) {
      if (/^Microsoft\.WindowsTerminal/i.test(d)) candidates.unshift(path.join(local, "Packages", d, "LocalState", "settings.json"));
    }
  } catch {}
  for (const f of candidates) {
    try { return parseJsonc(fs.readFileSync(f, "utf8")); } catch {}
  }
  return null;
}

// Splits a Windows command line into the program and the rest (kept verbatim, as Windows programs parse it).
function splitCommandLine(line) {
  const s = expandVars(line).trim();
  const m = s.startsWith('"') ? s.match(/^"([^"]+)"\s*(.*)$/s) : s.match(/^(\S+)\s*(.*)$/s);
  return m ? { file: m[1], args: m[2] } : { file: s, args: "" };
}

let shellCache = null;
/** Every shell the terminal can start, the default first. */
export function listShells() {
  if (shellCache) return shellCache;
  const shells = [];
  const add = (s) => { if (s && !shells.some((x) => x.id === s.id)) shells.push(s); };
  const override = process.env.MARGIN_SHELL;
  if (override) {
    const { file, args } = splitCommandLine(override);
    add({ id: "env", name: path.basename(file).replace(/\.exe$/i, ""), file, args: WIN ? args : args ? args.split(/\s+/) : [] });
  }
  if (WIN) {
    const wt = windowsTerminalSettings();
    const list = Array.isArray(wt?.profiles) ? wt.profiles : wt?.profiles?.list || [];
    const defaults = wt?.profiles?.defaults || {};
    const byGuid = (g) => list.find((p) => p.guid?.toLowerCase() === String(g || "").toLowerCase());
    const fromProfile = (p) => {
      if (!p || p.hidden) return null;
      let line = p.commandline;
      if (!line && /Git/i.test(p.source || p.name || "")) line = '"C:\\Program Files\\Git\\bin\\bash.exe" --login -i';
      if (!line && /Wsl/i.test(p.source || "") && p.name) line = `wsl.exe -d ${p.name}`;
      if (!line && /PowershellCore/i.test(p.source || "")) line = "pwsh.exe";
      if (!line) return null;
      const { file, args } = splitCommandLine(line);
      const resolved = which(file);
      if (!resolved) return null;
      const font = p.font?.face || p.fontFace || defaults.font?.face || defaults.fontFace || null;
      return { id: `wt:${p.guid || p.name}`, name: p.name || path.basename(file), file: resolved, args, font };
    };
    add(fromProfile(byGuid(wt?.defaultProfile)));
    for (const p of list) add(fromProfile(p));
    // Built-in fallbacks, unless a Windows Terminal profile already starts the same program.
    const known = (file) => shells.some((x) => x.file.toLowerCase() === file.toLowerCase());
    const ps = which("pwsh.exe") || which("powershell.exe");
    if (ps && !known(ps)) add({ id: "powershell", name: /pwsh/i.test(ps) ? "PowerShell 7" : "Windows PowerShell", file: ps, args: "-NoLogo" });
    const cmd = process.env.ComSpec || which("cmd.exe");
    if (cmd && !known(cmd)) add({ id: "cmd", name: "Command Prompt", file: cmd, args: "" });
    const gitBash = ["C:\\Program Files\\Git\\bin\\bash.exe", which("bash.exe")].find((f) => f && fs.existsSync(f) && !/system32/i.test(f));
    if (gitBash && !known(gitBash)) add({ id: "gitbash", name: "Git Bash", file: gitBash, args: "--login -i" });
    // Profiles that are really the same program keep only their first entry.
    const seen = new Set();
    shellCache = shells.filter((s) => { const k = `${s.file.toLowerCase()} ${s.args}`; if (seen.has(k)) return false; seen.add(k); return true; });
  } else {
    const login = process.env.SHELL || "/bin/sh";
    add({ id: "default", name: path.basename(login), file: login, args: ["-l"] });
    for (const f of ["/bin/zsh", "/bin/bash", "/usr/bin/fish", "/opt/homebrew/bin/fish", "/bin/sh"]) {
      if (fs.existsSync(f)) add({ id: f, name: path.basename(f), file: f, args: ["-l"] });
    }
    shellCache = shells;
  }
  return shellCache;
}

// A .cmd/.bat profile (e.g. MSYS2's msys2_shell.cmd) runs through cmd.exe.
function spawnSpec(shell) {
  if (WIN && /\.(cmd|bat)$/i.test(shell.file)) {
    return { file: process.env.ComSpec || "cmd.exe", args: `/d /s /c ""${shell.file}" ${shell.args}"` };
  }
  return { file: shell.file, args: shell.args };
}

// ------------------------------------------------------------------ code refs
/** The project a file belongs to: the nearest folder with .git, else the base it's in, else the file's folder. */
function projectRoot(file, bases) {
  for (let d = path.dirname(file); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    if (path.dirname(d) === d) break;
  }
  return bases.find((b) => file.startsWith(b + path.sep)) || path.dirname(file);
}

// "src/a.js:12", "src/a.js:12:4", "src/a.js:12-20", "src/a.js#L12", "C:\x\a.rs", "/x/a.py (line 3)" → { file, line }
export function parseRef(ref) {
  let s = String(ref || "").trim().replace(/^[`'"(<\[]+|[`'"),.;>\]]+$/g, "");
  let line = null;
  let m = s.match(/^(.*?)(?::(\d+)(?:[:.-]\d+)?(?:-\d+)?|#L(\d+)(?:-L?\d+)?)$/);
  if (m && m[1]) { s = m[1]; line = Number(m[2] || m[3]); }
  if (s.startsWith("file://")) { try { s = decodeURIComponent(new URL(s).pathname).replace(/^\/([A-Za-z]:)/, "$1"); } catch {} }
  return { file: s, line };
}

/** Resolves a code ref against base folders (tried in order); null unless it names a file or folder on this machine. */
export function resolveRef(ref, base) {
  const { file, line } = parseRef(ref);
  if (!file || file.length > 1024) return null;
  const home = os.homedir();
  const expanded = file.startsWith("~") ? path.join(home, file.slice(1)) : file;
  const bases = [...[].concat(base || []).filter((b) => typeof b === "string" && b), home].map((b) => path.resolve(b));
  const candidates = path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded) ? [expanded] : bases.map((b) => path.join(b, expanded));
  // A Unix-style path from MSYS / Git Bash: /c/Users/... → C:\Users\...
  if (WIN && /^\/[a-zA-Z]\//.test(expanded)) candidates.push(`${expanded[1]}:${expanded.slice(2)}`);
  for (const c of candidates) {
    try {
      const st = fs.statSync(c);
      const full = path.resolve(c);
      return { path: full, line: st.isFile() ? line : null, dir: st.isDirectory(), root: projectRoot(st.isDirectory() ? path.join(full, "x") : full, bases) };
    } catch {}
  }
  return null;
}

// ------------------------------------------------------------------ sessions
function startProcess(session, spec, extraEnv = {}) {
  const proc = pty.spawn(spec.file, spec.args, {
    name: "xterm-256color",
    cols: session.cols,
    rows: session.rows,
    cwd: session.cwd,
    env: cleanEnv(extraEnv),
    ...(WIN ? { useConpty: true } : {}),
  });
  session.proc = proc;
  proc.onData((data) => {
    session.buffer += data;
    if (session.buffer.length > REPLAY_BYTES) session.buffer = session.buffer.slice(-REPLAY_BYTES);
    session.onData?.(data);
    broadcast(session, { type: "data", data });
  });
  proc.onExit(({ exitCode }) => {
    if (session.proc !== proc) return;
    const next = session.then;
    session.then = null;
    session.onData = null;
    if (next && !session.killed) {
      // vaayu quit: keep the terminal, now in your shell in the same project.
      broadcast(session, { type: "data", data: "\r\n" });
      try { return next(); } catch (e) { broadcast(session, { type: "error", message: e.message }); }
    }
    session.exited = true;
    broadcast(session, { type: "exit", code: exitCode });
    sessions.delete(session.id);
  });
  return proc;
}

function broadcast(session, msg) {
  const text = JSON.stringify(msg);
  for (const ws of session.clients) if (ws.readyState === 1) ws.send(text);
}

function startShell(session, shellId) {
  const shells = listShells();
  const shell = shells.find((s) => s.id === shellId) || shells[0];
  if (!shell) throw new Error("No shell found. Set MARGIN_SHELL to the shell you use.");
  session.title = shell.name;
  session.shell = shell.id;
  startProcess(session, spawnSpec(shell));
}

function startVaayu(session, launch) {
  const bin = process.env.VAAYU_BIN || which("vaayu") || which("vy");
  if (!bin) throw new Error("vaayu isn't on PATH (set VAAYU_BIN to its location).");
  const target = launch.dir ? [] : [launch.path];
  session.title = `vaayu ${path.basename(launch.path)}${launch.line ? `:${launch.line}` : ""}`;
  // vaayu has no "open at line" flag: once its screen is up (alternate screen, then a quiet moment), type
  // <line>G, Vim's "go to line".
  if (launch.line) {
    let alt = false;
    let timer = 0;
    const deadline = Date.now() + 15000;
    session.onData = (data) => {
      if (data.includes("\x1b[?1049h")) alt = true;
      if (!alt) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (session.onData && Date.now() < deadline) session.proc.write(`${launch.line}G`);
        session.onData = null;
      }, 350);
    };
  }
  startProcess(session, { file: bin, args: WIN ? target.map((t) => `"${t}"`).join(" ") : target });
  session.then = () => { session.title = "shell"; startShell(session, session.shell); broadcast(session, { type: "title", title: session.title }); };
}

function openSession(ws, msg) {
  const cols = Math.max(2, Math.min(1000, Number(msg.cols) || 100));
  const rows = Math.max(2, Math.min(500, Number(msg.rows) || 24));
  let session = msg.id && sessions.get(String(msg.id));
  if (session) {
    clearTimeout(session.idleTimer);
    session.clients.add(ws);
    ws.send(JSON.stringify({ type: "ready", id: session.id, title: session.title, cwd: session.cwd, replay: session.buffer }));
    resize(session, cols, rows);
    return session;
  }
  if (msg.id) ws.send(JSON.stringify({ type: "gone", id: msg.id }));
  let launch = null;
  if (msg.launch?.ref) {
    launch = resolveRef(String(msg.launch.ref), msg.launch.base);
    if (!launch) throw new Error(`${msg.launch.ref} isn't a file on this machine.`);
  }
  let cwd = launch ? launch.root : msg.cwd ? path.resolve(String(msg.cwd).replace(/^~(?=$|[\\/])/, os.homedir())) : os.homedir();
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) cwd = os.homedir();
  session = { id: crypto.randomUUID(), cols, rows, cwd, buffer: "", clients: new Set([ws]), title: "", shell: msg.shell || null, then: null };
  sessions.set(session.id, session);
  try {
    if (launch) {
      if (launch.dir) session.cwd = launch.path;
      session.shell = msg.shell || listShells()[0]?.id;
      startVaayu(session, launch);
    } else startShell(session, msg.shell);
  } catch (e) {
    sessions.delete(session.id);
    throw e;
  }
  ws.send(JSON.stringify({ type: "ready", id: session.id, title: session.title, cwd: session.cwd, replay: "" }));
  return session;
}

function resize(session, cols, rows) {
  if (session.exited || (session.cols === cols && session.rows === rows)) return;
  session.cols = cols;
  session.rows = rows;
  try { session.proc.resize(cols, rows); } catch {}
}

function detach(session, ws) {
  session.clients.delete(ws);
  if (session.clients.size || session.exited) return;
  clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => kill(session), IDLE_MS);
  session.idleTimer.unref?.();
}

// Stops a terminal's shell and everything it started. On Windows the whole process tree goes (taskkill /T):
// ConPTY's own kill only reaches the shell, and a script it was running would be left behind.
function stopProcess(proc, sync = false) {
  if (!proc) return;
  if (WIN && proc.pid) {
    const args = ["/PID", String(proc.pid), "/T", "/F"];
    if (sync) { try { execFileSync("taskkill", args, { stdio: "ignore", windowsHide: true }); } catch {} return; }
    let done = false;
    proc.onExit(() => { done = true; });
    execFile("taskkill", args, { windowsHide: true }, () => {});
    setTimeout(() => { if (!done) try { proc.kill(); } catch {} }, 3000).unref?.();
    return;
  }
  try { proc.kill(); } catch {}
}

function kill(session) {
  session.killed = true;
  session.then = null;
  stopProcess(session.proc);
  sessions.delete(session.id);
}

// ------------------------------------------------------------------ HTTP + WebSocket
// The terminal runs commands as you, so only margin's own page may use it: requests must come from a local
// address and name it as the Host, and browsers' WebSocket handshakes must carry margin's own origin.
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
function trusted(req) {
  const host = req.headers.host || "";
  if (!LOCAL_HOST.test(host)) return false;
  const origin = req.headers.origin;
  if (origin) {
    try { if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) return false; } catch { return false; }
  }
  return true;
}

export function terminalInfo() {
  const shells = pty ? listShells() : [];
  return {
    available: !!pty && !!WebSocketServer,
    error: ptyError || null,
    shells: shells.map(({ id, name }) => ({ id, name })),
    defaultShell: shells[0]?.id || null,
    font: shells.find((s) => s.font)?.font || null,
    home: os.homedir(),
    vaayu: !!(process.env.VAAYU_BIN || which("vaayu") || which("vy")),
  };
}

/** Handles /api/terminal/* HTTP requests; returns false when the path isn't one of them. */
export async function terminalApi(req, res, url, { readBody, send }) {
  if (!url.pathname.startsWith("/api/terminal/")) return false;
  if (!trusted(req)) return send(res, 403, { error: "forbidden" }), true;
  if (url.pathname === "/api/terminal/info" && req.method === "GET") return send(res, 200, terminalInfo()), true;
  if (url.pathname === "/api/terminal/refs" && req.method === "POST") {
    if (!/application\/json/i.test(req.headers["content-type"] || "")) return send(res, 415, { error: "JSON only" }), true;
    const { base, refs } = JSON.parse(await readBody(req));
    const out = {};
    for (const r of (Array.isArray(refs) ? refs : []).slice(0, 400)) out[r] = resolveRef(r, base);
    return send(res, 200, out), true;
  }
  return send(res, 404, { error: "not found" }), true;
}

/** Serves the terminal WebSocket on an HTTP server (margin's own, or Vite's in dev). */
export function attachTerminal(httpServer) {
  if (!httpServer || !WebSocketServer) return;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  httpServer.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try { pathname = new URL(req.url, "http://localhost").pathname; } catch {}
    if (pathname !== "/api/terminal/ws") return; // e.g. Vite's hot reload socket
    if (!trusted(req) || !req.headers.origin || !pty) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => serve(ws));
  });
}

function serve(ws) {
  let session = null;
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    try {
      if (!session) {
        if (msg.type === "open") session = openSession(ws, msg);
        return;
      }
      if (msg.type === "input" && typeof msg.data === "string") session.proc?.write(msg.data);
      else if (msg.type === "resize") resize(session, Math.max(2, Math.min(1000, msg.cols | 0)), Math.max(2, Math.min(500, msg.rows | 0)));
      else if (msg.type === "kill") kill(session);
    } catch (e) {
      ws.send(JSON.stringify({ type: "error", message: e.message }));
    }
  });
  ws.on("close", () => session && detach(session, ws));
}

// Shells die with margin.
process.on("exit", () => {
  for (const s of sessions.values()) stopProcess(s.proc, true);
});
