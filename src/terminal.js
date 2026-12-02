// The built-in terminal's shared state, and code refs (path:line) that open in it with vaayu.
// The panel itself is Terminal.jsx; the shells run on the server (server/terminal.js).
import { createStore, LS } from "./store.js";

const SAVED = "margin.terminal.tabs"; // this browser tab's terminals, reattached after a reload
const saved = (() => { try { return JSON.parse(sessionStorage.getItem(SAVED) || "[]"); } catch { return []; } })();

/**
 * tabs: [{ key, id (server session, once ready), title, shell?, cwd?, launch?, exited? }]
 * open: the panel is showing · max: it fills the window · height: its height in px when not maximized
 */
export const term = createStore({
  open: saved.length > 0 && sessionStorage.getItem("margin.terminal.open") === "1",
  max: sessionStorage.getItem("margin.terminal.max") === "1",
  height: LS.get("margin.terminal.height", 300),
  tabs: saved,
  active: saved[0]?.key || null,
  focusSignal: 0,
});
term.subscribe((s) => {
  sessionStorage.setItem(SAVED, JSON.stringify(s.tabs.filter((t) => t.id && !t.exited).map(({ key, id, title }) => ({ key, id, title }))));
  sessionStorage.setItem("margin.terminal.open", s.open ? "1" : "0");
  sessionStorage.setItem("margin.terminal.max", s.max ? "1" : "0");
  LS.set("margin.terminal.height", s.height);
});

/** "light" | "dark": the whiteboard sets it from Excalidraw's theme, the Tasks view from the OS. */
export const appTheme = createStore(matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");

/** Short notices from the terminal (e.g. "not a file on this machine"). */
export const termNotice = createStore(null);
let noticeTimer = 0;
export function notify(message) {
  termNotice.set(message);
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => termNotice.set(null), 3500);
}

/** Folders the Tasks view's editor looks code refs up in. */
export const editorRefBases = createStore([]);
// Holding Ctrl (⌘) shows the editor's code refs as links.
for (const t of ["keydown", "keyup"]) window.addEventListener(t, (e) => document.body?.classList.toggle("cm-ref-live", e.ctrlKey || e.metaKey), true);
window.addEventListener("blur", () => document.body?.classList.remove("cm-ref-live"));

/** Where new terminals start when nothing else is given: the board's project folder, the Tasks repo… */
export const termCwd = createStore("");

let info = null;
export const terminalInfo = () => (info ||= fetch("/api/terminal/info").then((r) => r.json()).catch(() => ({ available: false, error: "The server can't be reached." })));

let n = 0;
/** Opens a new terminal tab: { shell?, cwd?, launch?: { ref, base } }. */
export function openTerminal(opts = {}) {
  const key = `t${Date.now().toString(36)}${n++}`;
  term.set((s) => ({
    ...s,
    open: true,
    tabs: [...s.tabs, { key, id: null, title: opts.launch ? "vaayu" : "…", shell: opts.shell, cwd: opts.cwd ?? termCwd.get(), launch: opts.launch }],
    active: key,
    focusSignal: s.focusSignal + 1,
  }));
  return key;
}

export function closeTerminal(key) {
  term.set((s) => {
    const i = s.tabs.findIndex((t) => t.key === key);
    const tabs = s.tabs.filter((t) => t.key !== key);
    const active = s.active === key ? (tabs[i] || tabs[i - 1] || null)?.key ?? null : s.active;
    return { ...s, tabs, active, open: tabs.length ? s.open : false, max: tabs.length ? s.max : false };
  });
}

/** Ctrl+`: opens the panel (with a terminal if there is none), focuses it, or hides it when it has focus. */
export function toggleTerminal() {
  const s = term.get();
  const focused = !!document.activeElement?.closest?.(".mterm");
  if (s.open && focused) return term.set({ ...s, open: false });
  if (!s.tabs.length) return openTerminal();
  term.set({ ...s, open: true, focusSignal: s.focusSignal + 1 });
}

/** True for events that come from inside the terminal: margin's own shortcuts leave those alone. */
export const inTerminal = (e) => !!e?.target?.closest?.(".mterm");

// ---------------------------------------------------------------- code refs
// A code ref: a path with an extension, which has a folder in it or a line (src/a.js:12, ./x.py, C:\x\y.rs:3,
// a.rs:10-20, b.ts#L4). Only refs that name a file on this machine become links.
export const REF_PATTERN = /(?<![\w/\\.:@#-])((?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/)?(?:[\w.@+-]+[\\/])*[\w@+-][\w.@+-]*\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)?)(?![\w/\\])/g;

/** Splits text into strings and { ref } candidates (not yet checked against the disk). */
export function findRefs(text) {
  const out = [];
  for (const m of String(text || "").matchAll(REF_PATTERN)) {
    let ref = m[1];
    // a sentence-ending dot isn't part of the path
    while (/[.]$/.test(ref)) ref = ref.slice(0, -1);
    const hasDir = /[\\/]/.test(ref);
    const hasLine = /(:\d+|#L\d+)/.test(ref);
    if (!hasDir && !hasLine) continue;
    if (/^\d+(\.\d+)+$/.test(ref.split(/[:#]/)[0])) continue; // version numbers
    out.push({ start: m.index, end: m.index + ref.length, ref });
  }
  return out;
}

const resolved = new Map(); // `${bases}\n${ref}` → result | null | Promise
const listeners = new Set();
let queue = new Map(); // baseKey → Set(refs)
let timer = 0;
const baseKey = (base) => [].concat(base || []).filter(Boolean).join("|");

function flush() {
  timer = 0;
  const batches = queue;
  queue = new Map();
  for (const [bk, refs] of batches) {
    const list = [...refs];
    fetch("/api/terminal/refs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ base: bk ? bk.split("|") : [], refs: list }) })
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({}))
      .then((res) => {
        for (const ref of list) resolved.set(`${bk}\n${ref}`, res[ref] || null);
        listeners.forEach((f) => f());
      });
  }
}

/** What a ref resolves to: { path, line, root } for a local file, null if it isn't one, undefined while checking. */
export function lookupRef(ref, base) {
  const bk = baseKey(base);
  const k = `${bk}\n${ref}`;
  if (resolved.has(k)) {
    const v = resolved.get(k);
    return v === "pending" ? undefined : v;
  }
  resolved.set(k, "pending");
  if (!queue.has(bk)) queue.set(bk, new Set());
  queue.get(bk).add(ref);
  timer ||= setTimeout(flush, 60);
  return undefined;
}
export const onRefsResolved = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

/** Opens a code ref in a new terminal with vaayu, in the ref's project. */
export async function openRef(ref, base) {
  const known = lookupRef(ref, base);
  let hit = known;
  if (known === undefined) {
    const r = await fetch("/api/terminal/refs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ base: [].concat(base || []).filter(Boolean), refs: [ref] }) }).then((x) => x.json()).catch(() => ({}));
    hit = r[ref] || null;
  }
  if (!hit) return notify(`${ref} isn't a file on this machine.`);
  openTerminal({ launch: { ref, base: [].concat(base || []).filter(Boolean) }, cwd: hit.root });
}
