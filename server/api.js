// API used by both the Vite dev server (as middleware) and the production server.
//   GET  /api/health
//   GET  /api/board?name=default      -> saved board JSON (or 404)
//   PUT  /api/board?name=default      -> save board JSON
//   POST /api/ask                     -> NDJSON stream: status / delta / done / error events
//
// An ask runs in two steps:
//   1. Select: a fast model looks at the new content and the list of earlier answers on the
//      board and picks the ones that are relevant (and whether this is a direct follow-up).
//   2. Answer: the main model gets the images, the board structure and the full text of only
//      the selected answers. A direct follow-up continues (a fork of) that answer's session.
import { REQUEST_BYTES, FILE_BYTES, ATTACHMENT_BYTES, FILE_COUNT } from "../src/limits.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createTasks } from "./tasks.js";
import { terminalApi } from "./terminal.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.resolve(process.env.WHITEBOARD_DATA || path.join(ROOT, "data"));
const BOARDS_DIR = path.join(DATA_DIR, "boards");
const ASKS_DIR = path.join(DATA_DIR, "asks");
// Default directory Claude runs in. The UI can override it per board ("Project folder").
const CLAUDE_CWD = path.resolve(process.env.CLAUDE_CWD || path.join(DATA_DIR, "workspace"));
// Plugin with the skills the answering agent can load (e.g. board-diagrams).
const AGENT_PLUGIN_DIR = path.join(ROOT, "agent-plugin");
// Filesystem roots Claude may read from: every drive on Windows, "/" elsewhere.
const FS_ROOTS = process.platform === "win32"
  ? [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((d) => `${d}:\\`).filter((r) => fs.existsSync(r))
  : ["/"];
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || "";
const SELECT_MODEL = process.env.CLAUDE_SELECT_MODEL || "haiku";
const CLAUDE_TIMEOUT_MS = Number(process.env.CLAUDE_TIMEOUT_MS || 10 * 60 * 1000);
const SELECT_TIMEOUT_MS = 30 * 1000;
// Fallback when Claude is out of budget / rate limited: "codex" (default) or "none".
const FALLBACK = (process.env.WHITEBOARD_FALLBACK || "codex").toLowerCase();
const CODEX_BIN = process.env.CODEX_BIN || "codex";
const CODEX_MODEL = process.env.CODEX_MODEL || "";
// For testing the fallback: skip Claude entirely.
const FORCE_CODEX = process.env.WHITEBOARD_FORCE_CODEX === "1";
// While Claude is out of budget, skip it until its limit resets.
let claudeBlockedUntil = 0;
let claudeBlockedReason = "";
const MAX_BODY = REQUEST_BYTES;

for (const d of [BOARDS_DIR, ASKS_DIR, CLAUDE_CWD, path.join(DATA_DIR, "workspace")]) fs.mkdirSync(d, { recursive: true });

const safeName = (n) => (String(n || "default").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "default");
// Board metadata (title, element count) lives next to the board file.
const metaPath = (id) => path.join(BOARDS_DIR, `${id}.meta.json`);
async function readMeta(id) {
  try {
    return JSON.parse(await fsp.readFile(metaPath(id), "utf8"));
  } catch {
    return {};
  }
}
async function writeMeta(id, patch) {
  await fsp.writeFile(metaPath(id), JSON.stringify({ ...(await readMeta(id)), ...patch }));
}
async function uniqueId(title) {
  const base = String(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "board";
  let id = base;
  for (let i = 2; fs.existsSync(path.join(BOARDS_DIR, `${id}.excalidraw`)); i++) id = `${base}-${i}`;
  return id;
}

// A CLI given as a JavaScript file runs with this Node (Windows can't start a script by its #! line).
const spawnCli = (bin, args, opts) => (/\.[cm]?js$/i.test(bin) ? spawn(process.execPath, [bin, ...args], opts) : spawn(bin, args, opts));

const expandHome = (p) => (p.startsWith("~") ? path.join(process.env.HOME || "", p.slice(1)) : p);

function send(res, status, body) {
  const data = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json" });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("Request exceeds 60 MiB including images and attachments."), { status: 413 }));
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// ------------------------------------------------------------------ claude --
/**
 * Run `claude -p` with a stream-json user message (text + inline images) and
 * stream-json output. Calls onEvent for every output line; resolves with the
 * final result message.
 */
function runClaude({ content, args, cwd, timeoutMs, onEvent, onChild }) {
  return new Promise((resolve, reject) => {
    const fullArgs = [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--restricted", "--permission-mode", "dontAsk", "--strict-mcp-config", "--setting-sources", "", ...args,
    ];
    const child = spawnCli(CLAUDE_BIN, fullArgs, { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    onChild?.(child);
    let buf = "";
    let err = "";
    let result = null;
    let rejected = null;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Claude timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.type === "result") result = ev;
        if (ev.type === "rate_limit_event" && ev.rate_limit_info?.status === "rejected") rejected = ev.rate_limit_info;
        onEvent?.(ev);
      }
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`Could not start "${CLAUDE_BIN}": ${e.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (result && !result.is_error && !/^error/i.test(result.subtype || "")) return resolve(result);
      if (signal) return reject(new Error("cancelled"));
      const msg = (result && (result.result || result.subtype)) || err.trim() || `claude exited with code ${code}`;
      const e = new Error(String(msg).slice(0, 2000));
      e.budget = !!rejected || [402, 429, 529].includes(Number(result?.api_error_status)) || BUDGET_RE.test(String(msg));
      e.resetsAt = rejected?.resetsAt ? rejected.resetsAt * 1000 : null;
      // the per-answer cost cap (--max-budget-usd) is not the account being out of budget
      if (/max_budget/i.test(String(result?.subtype || "")) || /max(?:imum)?[ _-]?budget/i.test(String(msg))) {
        e.budget = false;
        e.capHit = true;
      }
      reject(e);
    });
    child.stdin.end(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
  });
}

// Messages Claude Code gives when the account is out of usage, credits or capacity.
const BUDGET_RE =
  /usage limit|hit your (?:\w+ )?limit|limit reached|rate.?limit|credit balance|out of (?:credits|budget|extra usage)|insufficient (?:credit|fund|quota)|quota|billing|overloaded|\b(?:402|429|529)\b/i;

function markClaudeBlocked(e) {
  const transient = !e.resetsAt && /overloaded|\b529\b/i.test(e.message); // capacity blip, not budget
  claudeBlockedUntil = e.resetsAt && e.resetsAt > Date.now() ? e.resetsAt : Date.now() + (transient ? 2 : 15) * 60 * 1000;
  claudeBlockedReason = e.message.slice(0, 200);
  console.warn(`[claude] out of budget until ${new Date(claudeBlockedUntil).toLocaleTimeString()}: ${claudeBlockedReason}`);
}
const claudeAvailable = () => !FORCE_CODEX && Date.now() >= claudeBlockedUntil;
const canFallback = () => FALLBACK === "codex";

// ------------------------------------------------------------------- codex --
/**
 * Run `codex exec` non-interactively. Images are attached as files. Resolves
 * with { text, threadId } where text is Codex's final message.
 */
function codexPermissions(cwd, workDir, readAnywhere = false) {
  // Project access: the whole filesystem is readable (still read-only, no network).
  if (readAnywhere) {
    return ["-c", 'default_permissions="margin"', "-c", 'permissions.margin.filesystem={":root"="read"}',
      "-c", "permissions.margin.network.enabled=false", "-c", 'shell_environment_policy.inherit="none"'];
  }
  // The Linux sandbox re-executes the CLI inside its mount namespace.
  const executable = path.isAbsolute(CODEX_BIN) ? CODEX_BIN
    : (process.env.PATH || "").split(path.delimiter).map((dir) => path.join(dir, CODEX_BIN)).find((f) => fs.existsSync(f));
  const roots = new Set([cwd, workDir, "/bin", "/usr", "/lib", "/lib64"]);
  if (executable) roots.add(fs.realpathSync(executable));
  const grants = [...roots].map((dir) => JSON.stringify(dir) + '="read"');
  return ["-c", 'default_permissions="margin"', "-c", 'permissions.margin.filesystem={":root"="none",":minimal"="read",' + grants.join(",") + '}',
    "-c", "permissions.margin.network.enabled=false", "-c", 'shell_environment_policy.inherit="none"'];
}
async function runCodex({ prompt, images, cwd, schema, timeoutMs, onStatus, onChild, workDir, readFiles = false, readAnywhere = false, research = false }) {
  const args = ["exec", "--json", "--skip-git-repo-check", ...codexPermissions(cwd, workDir, readAnywhere), "--ignore-user-config", "--ignore-rules", "--disable", "plugins", "--disable", "multi_agent", "-c", `web_search="${research ? "live" : "disabled"}"`, "-C", cwd];
  if (!readFiles) args.push("--disable", "shell_tool", "--disable", "unified_exec");
  if (CODEX_MODEL) args.push("-m", CODEX_MODEL);
  if (schema) {
    const f = path.join(workDir, "codex-schema.json");
    await fsp.writeFile(f, JSON.stringify(schema));
    args.push("--output-schema", f, "--ephemeral");
  }
  for (const img of images) args.push("--image", img);
  args.push("--", "-"); // prompt from stdin
  return new Promise((resolve, reject) => {
    const child = spawnCli(CODEX_BIN, args, { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    onChild?.(child);
    let buf = "", err = "", text = "", threadId = null, failure = null;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Codex timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === "thread.started") threadId = ev.thread_id;
        else if (ev.type === "item.completed" && ev.item?.type === "agent_message") text = ev.item.text || text;
        else if (ev.type === "item.started" && ev.item?.type === "command_execution")
          onStatus?.(`Running ${String(ev.item.command || "").replace(/\s+/g, " ").slice(0, 60)}…`);
        else if (ev.type === "item.started" && ev.item?.type === "web_search") onStatus?.("Searching the web…");
        else if (ev.type === "turn.failed" || ev.type === "error") failure = ev.error?.message || ev.message || JSON.stringify(ev).slice(0, 300);
      }
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`Could not start "${CODEX_BIN}": ${e.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (signal) return reject(new Error("cancelled"));
      if (code === 0 && text) return resolve({ text, threadId });
      reject(new Error(`Codex failed: ${failure || err.trim().split("\n").slice(-3).join(" ") || `exit code ${code}`}`.slice(0, 1500)));
    });
    child.stdin.end(prompt);
  });
}

const imageBlock = (b64) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: b64 } });

function imageBlocks(focusB64, contextB64, marksB64, extraFocus = []) {
  const blocks = [];
  if (focusB64) blocks.push({ type: "text", text: extraFocus.length ? "FOCUS image 1:" : "FOCUS image:" }, imageBlock(focusB64));
  extraFocus.forEach((b64, i) => blocks.push({ type: "text", text: `FOCUS image ${i + 2}:` }, imageBlock(b64)));
  blocks.push({ type: "text", text: focusB64 ? "CONTEXT image (surroundings):" : "BOARD image:" }, imageBlock(contextB64));
  if (marksB64) blocks.push({ type: "text", text: "MARKS image (same as above, with labelled regions R1, R2…, your diagram shapes D1, D2… and your cards C1, C2…):" }, imageBlock(marksB64));
  return blocks;
}

// --------------------------------------------------------------- step 1 ----
const SELECT_SCHEMA = {
  type: "object",
  properties: {
    relevant: { type: "array", items: { type: "string" }, description: "ids of relevant earlier answers" },
    followUpOf: { type: ["string", "null"], description: "id of the answer this directly continues, or null" },
    reason: { type: "string" },
  },
  required: ["relevant", "followUpOf"],
};

async function selectContext({ prior, focusB64, contextB64, summary, question, onChild, engine = "claude", imagePaths, workDir }) {
  const list = prior
    .map((p) => {
      const excerpt = p.text.replace(/\s+/g, " ").slice(0, 450);
      return `[${p.id}] ${p.askedAt}${p.question ? ` · typed question: "${p.question}"` : ""} · ${p.dist === 0 ? "touching the focus" : `${p.dist}px from the focus`}
  answer: ${excerpt}${p.text.length > 450 ? " …" : ""}${p.diagram ? `\n  its diagram's labels: ${p.diagram}` : ""}`;
    })
    .join("\n");
  const text = `You pick context for another assistant. On a whiteboard, the user just wrote or drew new content (FOCUS image; the CONTEXT image shows what's around it, where violet "✦ Claude" cards and the diagrams under them are earlier answers). The other assistant will answer it.

Earlier answers on the board:
${list}

Board structure (typed text only; handwriting is in the images):
${summary || "(none)"}
${question?.trim() ? `Typed request: "${question.trim()}"\n` : ""}
Choose the earlier answers the assistant must see to answer well and not repeat itself. Include an answer when the new content:
- points at, circles, underlines or replies to it or to something in its diagram,
- asks a follow-up about it,
- asks something it already covers, or is on the same topic.
Leave out unrelated answers. Handwriting can be hard to read, so when unsure, include. At most 5.
followUpOf: the single id the new content directly continues (it points at or replies to that card or its diagram), otherwise null.`;
  let out, cost = 0;
  if (engine === "codex") {
    // OpenAI structured outputs: every property required, no extras.
    const schema = { ...SELECT_SCHEMA, required: ["relevant", "followUpOf", "reason"], additionalProperties: false };
    const r = await runCodex({
      prompt: `The attached images are, in order: ${focusB64 ? "FOCUS, CONTEXT" : "BOARD"}.\n\n${text}`,
      images: imagePaths, cwd: workDir, schema, timeoutMs: SELECT_TIMEOUT_MS * 2, onChild, workDir,
    });
    out = JSON.parse(r.text);
  } else {
    const res = await runClaude({
      content: [...imageBlocks(focusB64, contextB64), { type: "text", text }],
      args: ["--model", SELECT_MODEL, "--tools", "", "--disable-slash-commands", "--no-session-persistence", "--json-schema", JSON.stringify(SELECT_SCHEMA)],
      cwd: CLAUDE_CWD,
      timeoutMs: SELECT_TIMEOUT_MS,
      onChild,
    });
    out = res.structured_output || JSON.parse(res.result);
    cost = res.total_cost_usd || 0;
  }
  const ids = new Set(prior.map((p) => p.id));
  return {
    relevant: (out.relevant || []).filter((id) => ids.has(id)).slice(0, 5),
    followUpOf: ids.has(out.followUpOf) ? out.followUpOf : null,
    reason: out.reason || "",
    cost,
    engine,
  };
}

// --------------------------------------------------------------- step 2 ----
const SCOPE_LABEL = {
  selection: "the part of the board the user selected",
  new: "what the user wrote or drew since your last answer",
  viewport: "the page the user is looking at",
  board: "the entire board",
};

const INK_HELP = `You can also draw on the board with a pen, in your own colour, to explain things the way a teacher marks up a page. Point at regions by their labels from the MARKS image.
Ink commands (a JSON array inside <ink></ink>):
  {"do":"circle","target":"R3","note":"bottleneck"}      circle something (note optional)
  {"do":"underline","target":"R5"}                       underline a key phrase
  {"do":"check","target":"R2"}                           tick something that's right
  {"do":"cross","target":"R4","note":"wrong order"}      mark something wrong
  {"do":"strike","target":"R6"}                          cross out something that should go
  {"do":"arrow","from":"R2","to":"R7","label":"retry"}   draw a missing connection
  {"do":"bracket","targets":["R1","R2"],"note":"same step"}  group several regions
  {"do":"brace","targets":["R1","R2"],"note":"one phase"}    a curly brace beside several regions
  {"do":"paren","targets":["R3"],"note":"optional"}          a round bracket (an aside, optional part); "angle" draws ⟨ ⟩
  Brackets go on the right; add "side":"left", or "side":"both" for a matching pair enclosing the regions.
  {"do":"note","near":"R6","text":"add a cache here"}    a handwritten note with an arrow to R6
  {"do":"write","text":"..."}                            a handwritten explanation (up to 40 words) written beside your card
Notes are short handwriting, at most 8 words, and are placed in free space automatically. Give each region at most one note; several notes on the same region are merged into one list. When the user asks you to explain by hand or write things out, use "write". Use at most 8 commands.
Use ink when pointing at specific parts of the drawing explains it better than words, as in reviews, corrections, "this one" or "missing link". Then keep the card text shorter, because the ink carries the message. Plain questions with nothing to point at need no ink.`;

const EDIT_COMMANDS = `Edit commands (a JSON array inside <edit></edit>):
  {"do":"style","targets":["R1","D2"],"fill":"#ffc9c9","stroke":"#e03131"}   recolour shapes (fill only affects boxes, ellipses, diamonds)
  {"do":"style","target":"R6","textColor":"#1971c2"}                         colour typed text or a box's label
  {"do":"style","target":"R4","stroke":"#2f9e44","strokeWidth":2,"strokeStyle":"dashed","fillStyle":"solid"}
  {"do":"relabel","target":"D3","text":"new label"}                          replace the typed text of a region
  {"do":"relabel","target":"R2","from":"old words","text":"new words"}      replace part of it
  {"do":"move","target":"R5","dx":120,"dy":0}                                 nudge a region (scene px) to tidy a layout
  {"do":"add","shape":"cylinder","text":"Redis cache","between":["D2","D3"],"color":"teal"}   insert a new shape between two connected shapes (their arrow is re-routed through it)
  {"do":"add","shape":"rect","text":"Audit log","near":"D5","side":"right","from":"D5","label":"writes"}   add a shape beside a region, optionally connected from/to regions
  {"do":"connect","from":"D2","to":"R4","label":"retry","dashed":true}       draw a new arrow between two existing shapes
  {"do":"disconnect","from":"D2","to":"D3"}                                    remove the arrow(s) between two shapes
  {"do":"delete","target":"R9"}                                              remove a region (only when the user asks to remove it)
Colours that suit the board: stroke #1e1e1e #e03131 #2f9e44 #1971c2 #f08c00 #9c36b5 #0c8599; fill #ffc9c9 #b2f2bb #a5d8ff #ffec99 #eebefa #ffd8a8 #99e9f2 #e9ecef. For handwriting and pen strokes, "stroke" recolours the ink; handwriting can't be relabelled (strike it and add a note instead).
"add" takes any <draw> shape name and "color"; "side" is right, left, above or below. A new shape has no region label yet: to connect it, put "from"/"to" on the add itself, or give it an "id" (e.g. "id":"n1") and use that id in later commands of the same edit, e.g. {"do":"add","id":"n1",…} then {"do":"connect","from":"D11","to":"n1"}. Never guess a D… label for a shape you are adding. Use add/connect/disconnect to change the structure of a diagram in place (yours or the user's) instead of redrawing it. Group regions that get the same change into one command with "targets". At most 60 commands. Redraw from scratch only when most of the diagram changes.`;

const EDIT_POLICY = {
  auto: `EDITING IS ON (Claude decides). You may change existing content: the user's (R…) and your own diagrams (D…), never answer cards (C…).
Decide from the request whether an edit is wanted. When the user asks to change existing content ("make it colourful", "colour the errors red", "rename X to Y", "fix the typo", "correct my diagram", "tidy this up", "update your diagram", "remove that box"), do it with <edit> instead of describing how, and keep the card to a line or two saying what you changed. Also edit, unasked, only for an unambiguous typo in typed text in the focus. When they ask for a review, an explanation or feedback, don't silently change their content: mark it with ink and suggest the fix.`,
  ask: `EDITING NEEDS APPROVAL. You may PROPOSE changes to existing content: the user's (R…) and your own diagrams (D…), never answer cards (C…). Your <edit> commands are shown to the user, who applies or discards them, so propose an edit whenever it is the best way to do what they asked (recolour, rename, fix, tidy, remove). Say in the card, in one line, what the proposed edit does.`,
  off: `EDITING IS OFF. The user has not allowed you to change existing content. Don't output <edit>. If a change would help, mark it with ink or say it in the card, and mention that they can allow edits in the ▾ menu.`,
};

const ELABORATE_HELP = fs.readFileSync(path.join(AGENT_PLUGIN_DIR, "skills/elaborate/SKILL.md"), "utf8").replace(/^---[\s\S]*?---\s*/, "").replace(/\s+/g, " ").trim();
const DRAW_HELP = fs.readFileSync(path.join(AGENT_PLUGIN_DIR, "skills/board-diagrams/SKILL.md"), "utf8").replace(/^---[\s\S]*?---\s*/, "");

function regionText(regions) {
  if (!regions?.length) return "";
  return regions
    .slice(0, 220)
    .map((r) => `${r.id}: ${r.kind}${r.label ? ` "${r.label}"` : ""}${r.style ? ` (${r.style})` : ""}${r.focus ? " [NEW]" : ""}`)
    .join("\n");
}

const threadText = (thread) =>
  (thread?.messages || [])
    .slice(-20)
    .map((m) => `${m.author === "claude" ? "You" : "User"}: ${String(m.text || "").slice(0, 1500)}`)
    .join("\n");

function buildPrompt({ hasFocus, focusCount = 1, summary, question, scope, earlier, cwd, resumed, regions, engine = "claude", projectAccess = false, editMode = "auto", thread, attachments = [], links = [], steps = false, taskText = "" }) {
  const comment = !!thread;
  const images = hasFocus
    ? `- FOCUS image${focusCount > 1 ? `s 1–${focusCount}` : ""}: ${SCOPE_LABEL[scope] || SCOPE_LABEL.new}.${focusCount > 1 ? " The user picked these parts from different places on the board; treat them together." : ""} Respond to this.
- CONTEXT image: the surrounding board, for context only.`
    : `- BOARD image: ${SCOPE_LABEL[scope] || "the board"}. Respond to it.`;
  const earlierText = earlier.length
    ? earlier.map((p, i) => `${i + 1}. [${p.askedAt}]${p.question ? ` typed question: "${p.question}"` : ""}\n${p.text}`).join("\n\n")
    : "(none relevant)";
  const edit = EDIT_POLICY[editMode] || EDIT_POLICY.auto;
  const canEdit = regions?.length && editMode !== "off";
  const intro = comment
    ? `You live inside a hand-drawn whiteboard app. The user attached a COMMENT THREAD to part of the board (the FOCUS image) and is talking to you in it. Your reply goes into the thread, like a reply in a design tool's comments.

Thread so far:
${threadText(thread)}`
    : `${resumed ? "The user has added something new to the board in reply to your answer above.\n\n" : ""}You live inside a hand-drawn whiteboard app. The user writes and draws on the board, mostly by hand, and asks you to respond. Your reply goes on the board as a card next to their content.`;

  return `${intro}
${taskText}

${engine === "codex" ? `The attached images, in order: ${hasFocus ? `FOCUS${focusCount > 1 ? ` ×${focusCount}` : ""}, CONTEXT` : "BOARD"}${regions?.length ? ", MARKS" : ""}.` : "The images attached above:"}
${images}${regions?.length ? "\n- MARKS image: the same board with labelled regions R1, R2…, your diagram shapes D1, D2… and your cards C1, C2…" : ""}
Violet cards labelled "✦ Claude" are your earlier answers.

Your earlier answers that are relevant here (picked from everything on the board). Do NOT repeat them:
${earlierText}

Typed text, shapes and arrows extracted from the board (handwriting is not included; [NEW] = added since your last answer):
${summary || "(none)"}
${regions?.length ? `\nLabelled regions in the MARKS image (R = the user's content, D = shapes of your diagrams, C = your answer cards; current colours in brackets):\n${regionText(regions)}\n\n${INK_HELP}\n\n${edit}${canEdit ? `\n${EDIT_COMMANDS}` : ""}\n` : ""}
${question?.trim() ? `\nThe user ${comment ? "just wrote in the thread" : "also typed"}: "${question.trim()}"\n` : ""}${attachments.length ? `\nThe user ATTACHED files for this question. Read each one first (the Read tool handles PDFs, images and text):\n${attachments.map((a) => `- ${a}`).join("\n")}\n` : ""}${links.length ? `\nThe user attached LINKS. Fetch each with WebFetch first:\n${links.map((u) => `- ${u}`).join("\n")}\n` : ""}${steps ? `\nThe user asked for a STEP-BY-STEP walkthrough: answer with a <draw> split into steps (see STEP-BY-STEP below), and keep the card to a short summary.\n` : ""}
How to respond:
- Work out the intent from the content itself:
  - A question: answer it.
  - A diagram, flow or design: review it. Say what's wrong or missing and give concrete fixes.
  - Notes or a plan: help with what they're working toward.
  - An arrow, circle or note pointing at one of your earlier cards or diagrams: a follow-up about it.
  - A request to change existing content: follow the editing rule above.
  - A request to research, look up, compare or check current facts ("research online…", "what's the latest…"): use WebSearch and WebFetch first (a few focused searches, read the best 2–4 sources), then answer, and draw if they asked for a drawing. End the card with one line "Sources: domain.com, other.org".
  - A request to explain, teach or "explain me this": explain simply, and add a drawing whenever a picture would make it click.
  - A request to elaborate, expand, go deeper or "tell me more" about something on the board: load the "margin-board:elaborate" skill with the Skill tool first and follow it.${engine === "codex" ? ` (No Skill tool here: follow this instead. ${ELABORATE_HELP})` : ""}
- If an earlier answer already covers something, don't repeat it. Write one line such as "Covered in my earlier card on X" and add only what's new.
- Start with the answer itself. Don't restate the question, and don't open with "What I see".
- ${comment ? "Reply like a colleague in a comment thread: 1–5 short sentences or bullets, about 80 words at most. If they asked you to draw, edit or mark something up, do it with the blocks below and say in one line what you did." : "Keep it short: about 120 words, in short bullets (up to 200 for research or an explanation the user asked for, up to 350 when elaborating). The user can ask for more detail."}
- Use plain text only, with no markdown (#, **, backticks, tables or links). Use "- " bullets, "1." lists and, rarely, a short CAPITALISED label.
- Tools: most answers need none. Use WebSearch/WebFetch for research requests, and read files only when the board refers to a specific codebase, file or project. ${projectAccess ? "You start in " + cwd + " and can read any other directory on this machine the task needs." : "Project access is off for this ask."}

${DRAW_HELP}

Output format (exactly):
<answer>
...your answer...
</answer>
<diagram>
...optional mermaid, omit the whole tag if none...
</diagram>
<draw>
...optional, one JSON object per line, omit the whole tag if none...
</draw>${regions?.length ? `
<ink>
[...optional ink commands, omit the whole tag if none...]
</ink>${canEdit ? `
<edit>
[...optional edit commands, omit the whole tag if none...]
</edit>` : ""}` : ""}`;
}

function stripMarkdown(s) {
  return s
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*\*\s+/gm, "- ");
}

/** The visible answer text, also while it is still streaming. */
function visibleAnswer(text) {
  const start = text.search(/<answer>/i);
  if (start < 0) return "";
  let body = text.slice(start + "<answer>".length);
  const end = body.search(/<\/answer>/i);
  if (end >= 0) body = body.slice(0, end);
  else body = body.replace(/<\/?a?n?s?w?e?r?$/i, ""); // hide a half-streamed closing tag
  return stripMarkdown(body.trim());
}

function parseAnswer(text) {
  let answer = visibleAnswer(text);
  if (!answer) answer = stripMarkdown(text.replace(/<(diagram|draw|ink|edit|task-proposal)\b[^>]*>[\s\S]*?<\/\1>/gi, "").trim());
  const m = text.match(/<diagram>([\s\S]*?)<\/diagram>/i);
  let diagram = m ? m[1].replace(/^\s*```(?:mermaid)?\s*/i, "").replace(/```\s*$/, "").trim() : null;
  const commands = (tag, max) => {
    const m = text.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"));
    if (!m) return [];
    try {
      const raw = m[1].replace(/^\s*```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
      const parsed = JSON.parse(raw || "[]");
      return (Array.isArray(parsed) ? parsed : parsed.commands || []).filter((c) => c && typeof c === "object").slice(0, max);
    } catch (e) {
      console.warn(`could not parse <${tag}>:`, e.message);
      return [];
    }
  };
  const dm = text.match(/<draw>([\s\S]*?)<\/draw>/i);
  return { answer, diagram: diagram || null, draw: dm ? drawItems(dm[1]) : null, ink: commands("ink", 12), edits: commands("edit", 80) };
}

/**
 * <draw> is one JSON object per line (so it can stream). Also accepts a JSON
 * array or {"items":[...]} in case the model writes it that way.
 */
function drawItems(src, { partial = false } = {}) {
  let body = src.replace(/^\s*```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const t = body.trim();
  if (!partial && (t.startsWith("[") || t.startsWith('{"items"'))) {
    try {
      const v = JSON.parse(t);
      return (Array.isArray(v) ? v : [{ ...v, items: undefined }, ...(v.items || [])]).filter((x) => x && typeof x === "object").slice(0, 60);
    } catch {}
  }
  if (partial) body = body.slice(0, body.lastIndexOf("\n") + 1);
  const out = [];
  for (let line of body.split("\n")) {
    line = line.trim().replace(/,$/, "");
    if (!line.startsWith("{")) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object") out.push(v);
    } catch {}
  }
  return out.slice(0, 60);
}

const MODEL_RE = /^[a-z0-9][a-z0-9.\-_\[\]]{0,60}$/i;
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const EDIT_MODES = new Set(["auto", "ask", "off"]);

function toolStatus(block, cwd) {
  const i = block.input || {};
  const short = (s) => String(s || "").replace(/\s+/g, " ").slice(0, 60);
  // The file as a path (relative to where Claude runs when it's inside), so the status links to it.
  const where = (f) => {
    const rel = cwd ? path.relative(cwd, f) : "";
    return (rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : f).replace(/\\/g, "/");
  };
  switch (block.name) {
    case "Read": return `Reading ${where(String(i.file_path || ""))}${i.offset ? `:${i.offset}` : ""}`;
    case "Grep": return `Searching for "${short(i.pattern)}"`;
    case "Glob": return `Looking for ${short(i.pattern)}`;
    case "Bash": return `Running ${short(i.command)}`;
    case "WebSearch": return `Searching the web: ${short(i.query)}`;
    case "WebFetch": return `Reading ${short(i.url)}`;
    case "Skill": return /diagram/i.test(i.skill || "") ? "Reading the diagram guide" : `Loading ${short(i.skill)}`;
    default: return `Using ${block.name}`;
  }
}

// -------------------------------------------------------------- handler ----
async function handleAsk(req, res) {
  const body = JSON.parse(await readBody(req));
  const { image, focusImage, summary, question, scope } = body;
  const prior = Array.isArray(body.prior) ? body.prior.slice(0, 30) : [];
  const png = (d) => /^data:image\/png;base64,(.+)$/.exec(d || "")?.[1];
  const contextB64 = png(image);
  const focusB64 = png(focusImage);
  const marksB64 = png(body.marksImage);
  const extraFocusB64 = (Array.isArray(body.extraFocusImages) ? body.extraFocusImages : []).map(png).filter(Boolean).slice(0, 5);
  const regions = Array.isArray(body.regions) ? body.regions : [];
  if (!contextB64) return send(res, 400, { error: "image (PNG data URL) is required" });
  // Per-ask choices from the UI. Empty = Claude Code's own default.
  const model = MODEL_RE.test(body.model || "") ? body.model : CLAUDE_MODEL;
  const effort = EFFORTS.has(body.effort) ? body.effort : "";
  const editMode = EDIT_MODES.has(body.editMode) ? body.editMode : "auto";
  // A comment thread: the reply goes into the thread instead of a card.
  const thread = body.thread && Array.isArray(body.thread.messages) ? body.thread : null;
  let steps = !!body.steps;
  // Cost cap for this answer (Claude Code stops when it's reached).
  const maxBudget = Number(body.maxBudget) > 0 ? Math.min(100, Number(body.maxBudget)) : 0;
  let links = (Array.isArray(body.links) ? body.links : []).map(String).filter((u) => /^https?:\/\/\S+$/i.test(u)).slice(0, 8);

  // A task's sketch board: Claude gets the task's docs, starts in its repository and may propose doc revisions.
  const boardMeta = body.board ? await readMeta(safeName(body.board)) : {};
  const tasksApi = boardMeta.task ? tasks() : null;
  const taskLink = tasksApi ? await tasksApi.boardContext(boardMeta.task) : null;
  // File access is always on: Claude starts in the project folder and can read any directory.
  let cwd = taskLink && !body.cwd?.trim() ? taskLink.root : CLAUDE_CWD;
  if (body.cwd?.trim()) {
    cwd = path.resolve(expandHome(body.cwd.trim()));
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return send(res, 400, { error: `Project folder not found: ${cwd}` });
  }

  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}`;
  const dir = path.join(ASKS_DIR, id);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, "board.png"), Buffer.from(contextB64, "base64"));
  if (focusB64) await fsp.writeFile(path.join(dir, "focus.png"), Buffer.from(focusB64, "base64"));
  if (marksB64) await fsp.writeFile(path.join(dir, "marks.png"), Buffer.from(marksB64, "base64"));
  // Files the user attached: saved next to the ask so Claude can Read them (it has --add-dir on this folder).
  const attachmentPaths = [];
  let total = 0;
  async function attach(name, bytes) {
    total += bytes.length;
    if (bytes.length > FILE_BYTES || total > ATTACHMENT_BYTES || attachmentPaths.length >= FILE_COUNT) {
      throw Object.assign(new Error("Attachment limit: 8 files, 15 MiB per file, 36 MiB combined."), { status: 413 });
    }
    const folder = path.join(dir, "attachments");
    await fsp.mkdir(folder, { recursive: true });
    const file = path.join(folder, (attachmentPaths.length + 1) + "-" + path.basename(name).replace(/[^\w.\- ]/g, "_").slice(0, 80));
    await fsp.writeFile(file, bytes);
    attachmentPaths.push(file);
  }
  const replayId = body.replayId || body.legacyReplayId;
  if (replayId) {
    if (!/^\d{4}-[\dTZ-]+-[a-f0-9]{6}$/.test(replayId)) return send(res, 400, { error: "Invalid original ask ID" });
    const original = path.join(ASKS_DIR, replayId);
    const log = await fsp.readFile(path.join(original, "inputs.json"), "utf8")
      .catch(() => fsp.readFile(path.join(original, "result.json"), "utf8")).then(JSON.parse).catch(() => null);
    if (!log && body.replayId) return send(res, 404, { error: "Original ask inputs are unavailable" });
    steps ||= Boolean(log?.steps);
    links = [...new Set([...(log?.links || []), ...links])];
    if (links.length > 8) return send(res, 400, { error: "An ask can include up to 8 links." });
    for (const old of log?.attachments || []) {
      const name = path.basename(old);
      await attach(name.replace(/^\d+-/, ""), await fsp.readFile(path.join(original, "attachments", name)));
    }
  }
  for (const a of body.attachments || []) {
    const m = /^data:[^,]*;base64,([A-Za-z0-9+/=]*)$/.exec(a?.data || "");
    if (!m) return send(res, 400, { error: "Invalid attachment data" });
    await attach(String(a.name || "file"), Buffer.from(m[1], "base64"));
  }
  const extraFocusPaths = [];
  for (const [i, b64] of extraFocusB64.entries()) {
    const f = path.join(dir, `focus-${i + 2}.png`);
    await fsp.writeFile(f, Buffer.from(b64, "base64"));
    extraFocusPaths.push(f);
  }

  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
  const emit = (ev) => !res.writableEnded && res.write(JSON.stringify(ev) + "\n");
  const children = new Set();
  const track = (c) => {
    children.add(c);
    c.on("close", () => children.delete(c));
  };
  let cancelled = false;
  res.on("close", () => {
    if (!res.writableFinished) {
      cancelled = true;
      for (const c of children) c.kill("SIGTERM");
    }
  });

  const selectImages = [focusB64 && path.join(dir, "focus.png"), ...extraFocusPaths, path.join(dir, "board.png")].filter(Boolean);
  const answerImages = [...selectImages, marksB64 && path.join(dir, "marks.png"), ...attachmentPaths.filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f))].filter(Boolean);
  const started = Date.now();
  const log = { id, scope, question, cwd, model, effort, editMode, maxBudget, steps, attachments: attachmentPaths, links, thread: !!thread, prior: prior.map((p) => p.id) };
  console.log(`[ask ${id}] scope=${scope} prior=${prior.length} model=${model || "default"} effort=${effort || "default"} edits=${editMode}${thread ? " (comment)" : ""} cwd=${cwd}`);
  try {
    // ---- step 1: pick relevant earlier answers
    let selection = { relevant: prior.map((p) => p.id), followUpOf: null, reason: "few answers, all passed", cost: 0 };
    if (maxBudget && prior.length > 2) {
      selection.relevant = [...prior].sort((a,b) => a.dist - b.dist).slice(0, 5).map((p) => p.id);
      selection.reason = "Nearest context selected locally for capped ask";
    } else if (prior.length > 2) {
      emit({ type: "status", text: "Picking relevant context…" });
      const selArgs = { prior, focusB64, contextB64, summary, question, onChild: track, imagePaths: selectImages, workDir: dir };
      try {
        if (claudeAvailable()) {
          try {
            selection = await selectContext(selArgs);
          } catch (e) {
            if (!e.budget || !canFallback() || cancelled) throw e;
            markClaudeBlocked(e);
            emit({ type: "status", text: "Claude is out of budget, switching to Codex…" });
            selection = await selectContext({ ...selArgs, engine: "codex" });
          }
        } else if (canFallback()) {
          selection = await selectContext({ ...selArgs, engine: "codex" });
        } else throw new Error(`Claude is out of budget until ${new Date(claudeBlockedUntil).toLocaleTimeString()}`);
      } catch (e) {
        if (cancelled) throw e;
        console.warn(`[ask ${id}] context selection failed, using nearest answers:`, e.message);
        const nearest = [...prior].sort((a, b) => a.dist - b.dist).slice(0, 3).map((p) => p.id);
        selection = { relevant: nearest, followUpOf: null, reason: `fallback: ${e.message}`, cost: 0 };
      }
    }
    log.selection = selection;
    const earlier = prior.filter((p) => selection.relevant.includes(p.id));
    emit({ type: "context", ids: selection.relevant, followUpOf: selection.followUpOf });

    // ---- step 2: answer (continuing the followed-up answer's session when possible)
    // A comment thread continues its own Claude session; a card continues the card it follows up.
    const parent = thread?.sessionId
      ? { sessionId: thread.sessionId, engine: thread.engine, cwd: thread.cwd }
      : prior.find((p) => p.id === selection.followUpOf);
    const canResume = parent?.sessionId && (parent.engine || "claude") === "claude" && path.resolve(parent.cwd || CLAUDE_CWD) === cwd;
    const promptArgs = {
      taskText: taskLink?.text || "",
      projectAccess: true,
      hasFocus: !!focusB64, focusCount: 1 + extraFocusB64.length, summary, question, scope, earlier, cwd,
      regions: marksB64 ? regions : [], editMode, thread, attachments: attachmentPaths, links, steps,
    };
    const research = links.length > 0 || /\b(research|look up|search (online|the web)|latest|online)\b/i.test(question || "");
    const project = true;
    const readFiles = project || attachmentPaths.length > 0;
    const answer = async (resume) => {
      const prompt = buildPrompt({ ...promptArgs, resumed: resume });
      await fsp.writeFile(path.join(dir, "prompt.txt"), prompt);
      const tools = ["Skill", ...(readFiles ? ["Read"] : []), ...(project ? ["Grep", "Glob"] : []), ...(research ? ["WebSearch", "WebFetch"] : [])];
      // Project access lets Claude read any directory on the machine; cwd is only where it starts.
      const allowed = ["Skill", ...(project ? ["Read", "Grep", "Glob"] : []),
        ...attachmentPaths.map((f) => `Read(/${f})`), ...(research ? ["WebSearch", "WebFetch"] : [])];
      // Restricted mode confines file tools to the working directories, so add every filesystem root.
      const args = ["--tools", tools.join(","), "--add-dir", dir, ...(project ? FS_ROOTS.flatMap((r) => ["--add-dir", r]) : []),
        "--plugin-dir", AGENT_PLUGIN_DIR];
      if (allowed.length) args.push("--allowedTools", ...allowed);
      if (model) args.push("--model", model);
      if (effort) args.push("--effort", effort);
      if (maxBudget) args.push("--max-budget-usd", String(maxBudget));
      if (resume) args.push("--resume", parent.sessionId, "--fork-session");
      args.push("--include-partial-messages");
      let text = "";
      let lastSent = "";
      let lastAt = 0;
      let lastDiagram = "";
      let drawCount = 0;
      // live token counts, per API message (input incl. cache, output so far)
      const usage = new Map();
      let usageAt = 0;
      const emitUsage = (force) => {
        if (!force && Date.now() - usageAt < 400) return;
        usageAt = Date.now();
        let input = 0, output = 0;
        for (const u of usage.values()) { input += u.input; output += u.output; }
        emit({ type: "usage", input, output, elapsedMs: Date.now() - started });
      };
      return runClaude({
        content: [...imageBlocks(focusB64, contextB64, marksB64, extraFocusB64), { type: "text", text: prompt }],
        args,
        cwd,
        timeoutMs: CLAUDE_TIMEOUT_MS,
        onChild: track,
        onEvent: (ev) => {
          if (ev.type === "stream_event" && ev.event?.type === "message_start") {
            const u = ev.event.message?.usage || {};
            usage.set(ev.event.message?.id || usage.size, { input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), output: u.output_tokens || 0 });
            usage.lastId = ev.event.message?.id || usage.size - 1;
            emitUsage(true);
          } else if (ev.type === "stream_event" && ev.event?.type === "message_delta" && ev.event.usage) {
            const cur = usage.get(usage.lastId);
            if (cur) cur.output = ev.event.usage.output_tokens || cur.output;
            emitUsage(false);
          } else if (ev.type === "stream_event" && ev.event?.type === "content_block_delta" && ev.event.delta?.type === "text_delta") {
            const cur = usage.get(usage.lastId);
            if (cur) cur.output += Math.max(1, Math.round(ev.event.delta.text.length / 4)); // estimate until the next usage update
            emitUsage(false);
            text += ev.event.delta.text;
            const vis = visibleAnswer(text);
            if (vis && vis !== lastSent && Date.now() - lastAt > 120) {
              lastSent = vis;
              lastAt = Date.now();
              emit({ type: "delta", answer: vis });
            }
            // Stream the diagram too: send it every time another full line has arrived.
            const dm = text.match(/<diagram>([\s\S]*?)(?:<\/diagram>|$)/i);
            if (dm) {
              const closed = /<\/diagram>/i.test(text);
              const body = dm[1].replace(/^\s*```(?:mermaid)?\s*/i, "");
              const complete = (closed ? body.replace(/```\s*$/, "") : body.slice(0, body.lastIndexOf("\n") + 1)).trim();
              if (complete && complete !== lastDiagram && complete.split("\n").length >= 2) {
                lastDiagram = complete;
                emit({ type: "diagram", mermaid: complete });
              }
            }
            // ...and freeform drawings, one item per completed line.
            const dr = text.match(/<draw>([\s\S]*?)(?:<\/draw>|$)/i);
            if (dr) {
              const items = drawItems(dr[1], { partial: !/<\/draw>/i.test(text) });
              if (items.length > drawCount) {
                drawCount = items.length;
                emit({ type: "draw", items });
              }
            }
          } else if (ev.type === "assistant") {
            for (const b of ev.message?.content || []) if (b.type === "tool_use") emit({ type: "status", text: toolStatus(b, cwd) + "…" });
          }
        },
      });
    };
    const answerWithCodex = async () => {
      const prompt = buildPrompt({ ...promptArgs, resumed: false, engine: "codex" });
      await fsp.writeFile(path.join(dir, "prompt.txt"), prompt);
      const r = await runCodex({
        prompt, images: answerImages, cwd: project ? cwd : dir, readFiles, readAnywhere: project, research, timeoutMs: CLAUDE_TIMEOUT_MS, onChild: track, workDir: dir,
        onStatus: (t) => emit({ type: "status", text: t }),
      });
      const vis = visibleAnswer(r.text);
      if (vis) emit({ type: "delta", answer: vis });
      return { result: r.text, session_id: r.threadId, engine: "codex" };
    };

    let result;
    if (claudeAvailable()) {
      emit({ type: "status", text: canResume ? "Continuing that thread…" : thread ? "Replying…" : "Answering…" });
      try {
        try {
          result = await answer(canResume);
        } catch (e) {
          if (maxBudget || !canResume || cancelled || e.budget || e.capHit) throw e;
          console.warn(`[ask ${id}] resume failed, answering fresh:`, e.message);
          result = await answer(false);
        }
        result.engine = "claude";
      } catch (e) {
        if (!e.budget || !canFallback() || cancelled) throw e;
        markClaudeBlocked(e);
        if (maxBudget) throw new Error("Claude is unavailable and Codex cannot enforce this cost cap.");
        emit({ type: "status", text: "Claude is out of budget, switching to Codex…" });
        result = await answerWithCodex();
      }
    } else if (canFallback()) {
      if (maxBudget) throw new Error("Claude is unavailable and Codex cannot enforce this cost cap.");
      emit({
        type: "status",
        text: FORCE_CODEX ? "Answering with Codex…" : `Claude is out of budget until ${new Date(claudeBlockedUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}, using Codex…`,
      });
      result = await answerWithCodex();
    } else {
      throw new Error(`Claude is out of budget until ${new Date(claudeBlockedUntil).toLocaleTimeString()} (${claudeBlockedReason})`);
    }
    const parsed = parseAnswer(result.result || "");
    if (editMode === "off") parsed.edits = [];
    // On a task's board Claude may propose spec/design revisions; they wait for review in the Tasks view.
    parsed.taskProposals = [];
    if (taskLink) {
      for (const m of (result.result || "").matchAll(/<task-proposal\s+doc="(spec|design)"(?:\s+summary="([^"]*)")?\s*>([\s\S]*?)<\/task-proposal>/gi)) {
        try {
          if (await tasksApi.proposeFromBoard(boardMeta.task, m[1].toLowerCase(), m[3].trim(), m[2] || "")) parsed.taskProposals.push(m[1].toLowerCase());
        } catch (e) {
          console.warn(`[ask ${id}] could not save the ${m[1]} proposal:`, e.message);
        }
      }
    }
    log.result = result;
    log.engine = result.engine;
    await fsp.writeFile(path.join(dir, "inputs.json"), JSON.stringify({ attachments: attachmentPaths, links, steps }));
    const costUsd = (result.total_cost_usd || 0) + (selection.cost || 0);
    console.log(`[ask ${id}] done in ${((Date.now() - started) / 1000).toFixed(1)}s, context ${selection.relevant.length}/${prior.length}`);
    emit({
      type: "done",
      id,
      ...parsed,
      inputRef: attachmentPaths.length || links.length ? id : null,
      durationMs: Date.now() - started,
      costUsd,
      sessionId: result.session_id ?? null,
      engine: result.engine,
      model: result.engine === "claude" ? model || null : CODEX_MODEL || null,
      // the model that actually answered (the most expensive one in the run)
      modelUsed: Object.entries(result.modelUsage || {}).sort((a, b) => (b[1]?.costUSD || 0) - (a[1]?.costUSD || 0))[0]?.[0] || null,
      effort: result.engine === "claude" ? effort || null : null,
      editMode,
      cwd,
      contextIds: selection.relevant,
      followUpOf: selection.followUpOf,
    });
  } catch (e) {
    console.error(`[ask ${id}] ${cancelled ? "cancelled by user" : `failed: ${e.message}`}`);
    log.error = String(e.stack || e);
    const budgetHit = maxBudget && (e.capHit || /max(?:imum)?[ _-]?budget/i.test(e.message));
    emit({ type: "error", error: cancelled ? "cancelled" : budgetHit ? `Stopped: this answer reached its cost cap of $${maxBudget.toFixed(2)}. Raise the cap and ask again.` : e.message });
  } finally {
    await fsp.writeFile(path.join(dir, "result.json"), JSON.stringify(log, null, 2)).catch(() => {});
    res.end();
  }
}

const writes = new Map();
async function withBoardLock(id, work) {
  const task = (writes.get(id) || Promise.resolve()).catch(() => {}).then(work);
  writes.set(id, task);
  try { return await task; }
  finally { if (writes.get(id) === task) writes.delete(id); }
}
const revision = (bytes) => '"' + crypto.createHash("sha256").update(bytes).digest("hex") + '"';

let handleTasks = null;
const tasks = () => (handleTasks ||= createTasks({ runClaude, readBody, send, boards: { dir: BOARDS_DIR, readMeta, writeMeta } }));
export async function apiHandler(req, res, next) {
  const url = new URL(req.url, "http://localhost");
  if (!url.pathname.startsWith("/api/")) return next?.();
  try {
    if (await terminalApi(req, res, url, { readBody, send })) return;
    if (url.pathname === "/api/health") {
      return send(res, 200, {
        ok: true, claudeCwd: CLAUDE_CWD, model: CLAUDE_MODEL || "default", selectModel: SELECT_MODEL, fallback: FALLBACK,
        claudeBlockedUntil: claudeAvailable() ? null : FORCE_CODEX ? "forced" : new Date(claudeBlockedUntil).toISOString(),
      });
    }
    if (url.pathname === "/api/board") {
      const file = path.join(BOARDS_DIR, `${safeName(url.searchParams.get("name"))}.excalidraw`);
      if (req.method === "GET") {
        if (!fs.existsSync(file)) return send(res, 404, { error: "not found" });
        const bytes = await fsp.readFile(file);
        res.writeHead(200, { "content-type": "application/json", etag: revision(bytes) });
        return res.end(bytes);
      }
      if (req.method === "PUT" || req.method === "POST") {
        const body = await readBody(req);
        const parsed = JSON.parse(body); // validate
        const id = safeName(url.searchParams.get("name"));
        if (!Array.isArray(parsed.elements)) return send(res, 400, { error: "Missing board elements" });
        return await withBoardLock(id, async () => {
          const exists = fs.existsSync(file);
          if ((req.headers["if-none-match"] === "*" && exists) ||
              (req.headers["if-match"] && (!exists || req.headers["if-match"] !== revision(await fsp.readFile(file))))) {
            return send(res, 409, { error: "Board changed in another session. Export your edits before reloading." });
          }
          const tmp = file + "." + crypto.randomUUID() + ".tmp";
          try { await fsp.writeFile(tmp, body); await fsp.rename(tmp, file); }
          finally { await fsp.rm(tmp, { force: true }); }
          await writeMeta(id, { elements: parsed.elements.filter((e) => !e.isDeleted).length });
          res.setHeader("etag", revision(body));
          return send(res, 200, { ok: true, savedAt: Date.now() });
        });
      }
    }
    // ---------------------------------------------------------------- boards
    // A board is data/boards/<id>.excalidraw, with optional <id>.meta.json
    // ({ title }) and <id>.png (thumbnail). Deleted boards go to data/trash/.
    if (url.pathname === "/api/boards" && req.method === "GET") {
      const files = (await fsp.readdir(BOARDS_DIR)).filter((f) => f.endsWith(".excalidraw"));
      const boards = await Promise.all(
        files.map(async (f) => {
          const id = f.slice(0, -".excalidraw".length);
          const st = await fsp.stat(path.join(BOARDS_DIR, f));
          const meta = await readMeta(id);
          return {
            id,
            title: meta.title || (id === "default" ? "My board" : id),
            updated: st.mtimeMs,
            elements: meta.elements ?? null,
            thumb: fs.existsSync(path.join(BOARDS_DIR, `${id}.png`)) ? Math.round(fs.statSync(path.join(BOARDS_DIR, `${id}.png`)).mtimeMs) : null,
          };
        }),
      );
      boards.sort((a, b) => b.updated - a.updated);
      return send(res, 200, { boards });
    }
    if (url.pathname === "/api/boards" && req.method === "POST") {
      const { title = "Untitled board", from } = JSON.parse((await readBody(req)) || "{}");
      return await withBoardLock("board creation", async () => {
        const id = await uniqueId(title);
        const src = from ? path.join(BOARDS_DIR, `${safeName(from)}.excalidraw`) : null;
        if (src && !fs.existsSync(src)) return send(res, 404, { error: "Source board no longer exists" });
        if (src) {
          await fsp.copyFile(src, path.join(BOARDS_DIR, `${id}.excalidraw`));
          const thumb = path.join(BOARDS_DIR, `${safeName(from)}.png`);
          if (fs.existsSync(thumb)) await fsp.copyFile(thumb, path.join(BOARDS_DIR, `${id}.png`));
        } else {
          await fsp.writeFile(
            path.join(BOARDS_DIR, `${id}.excalidraw`),
            JSON.stringify({ type: "excalidraw", version: 2, source: "claude-whiteboard", elements: [], appState: {}, files: {} }),
          );
        }
        await writeMeta(id, { title: String(title).slice(0, 120), elements: from ? (await readMeta(safeName(from))).elements ?? null : 0 });
        return send(res, 200, { id });
      });
    }
    const m = /^\/api\/boards\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
    if (m) {
      const id = m[1];
      const file = path.join(BOARDS_DIR, `${id}.excalidraw`);
      if (!fs.existsSync(file)) return send(res, 404, { error: "no such board" });
      if (req.method === "GET") return send(res, 200, { id, ...(await readMeta(id)) });
      if (req.method === "PATCH") {
        const { title } = JSON.parse(await readBody(req));
        await withBoardLock(id, () => writeMeta(id, { title: String(title || "").trim().slice(0, 120) || id }));
        return send(res, 200, { ok: true });
      }
      if (req.method === "DELETE") {
        return await withBoardLock(id, async () => {
          const trash = path.join(DATA_DIR, "trash", `${id}-${Date.now()}`);
          await fsp.mkdir(trash, { recursive: true });
          for (const ext of [".excalidraw", ".meta.json", ".png", ".full.png"]) {
            const f = path.join(BOARDS_DIR, id + ext);
            if (fs.existsSync(f)) await fsp.rename(f, path.join(trash, id + ext));
          }
          return send(res, 200, { ok: true, trash });
        });
      }
    }
    if (url.pathname === "/api/board/thumb") {
      // ?size=full is a larger image kept for task boards, which Claude reads in the Tasks view's runs.
      const file = path.join(BOARDS_DIR, `${safeName(url.searchParams.get("name"))}${url.searchParams.get("size") === "full" ? ".full" : ""}.png`);
      if (req.method === "GET") {
        if (!fs.existsSync(file)) return send(res, 404, { error: "no thumbnail" });
        res.writeHead(200, { "content-type": "image/png", "cache-control": "no-cache" });
        return fs.createReadStream(file).pipe(res);
      }
      if (req.method === "PUT") {
        const chunks = [];
        let bytes = 0;
        for await (const c of req) {
          bytes += c.length;
          if (bytes > MAX_BODY) return send(res, 413, { error: "Thumbnail exceeds request limit." });
          chunks.push(c);
        }
        const id = safeName(url.searchParams.get("name"));
        return await withBoardLock(id, async () => {
          if (!fs.existsSync(path.join(BOARDS_DIR, id + ".excalidraw"))) return send(res, 404, { error: "Board no longer exists" });
          await fsp.writeFile(file, Buffer.concat(chunks));
          return send(res, 200, { ok: true });
        });
      }
    }

    if (url.pathname === "/api/ask" && req.method === "POST") return await handleAsk(req, res);
    if (url.pathname === "/api/tasks" || url.pathname.startsWith("/api/tasks/") || url.pathname.startsWith("/api/fs/")) {
      return await tasks()(req, res, url);
    }
    send(res, 404, { error: "unknown endpoint" });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
  }
}
