// Guided workflow ("Tasks" view) API. A task lives in <repo>/.claude/work/<slug>/:
//   state.json      source of truth for structured data (plan, decisions, build progress, review)
//   01-spec.md      the user's problem + acceptance criteria (status in its front matter)
//   02-design.md    the user's hypothesis, design choices, code practice (status in its front matter)
//   sketches/       the user's code sketches
//   03-plan.md, decisions.md, build-log.md   rendered from state.json for the terminal /gw-* skills;
//                   a hand edit to decisions.md (or a terminal-made 03-plan.md) is read back in.
// The build runs in a git worktree at <repo>/code-reviews/<slug>/ (the review-worktree layout vaayu reads),
// one Claude run per task, behind a PreToolUse hook (gw-gate.mjs). Nothing is committed.
//
//   GET  /api/tasks?project=                  list tasks
//   POST /api/tasks                           {project, title, slug?, problem?} create
//   GET  /api/tasks/events?project=           server-sent events: changed / log / run
//   GET  /api/tasks/<slug>?project=           task + derived status
//   PUT  /api/tasks/<slug>/doc                {project, name: spec|design, content}
//   POST /api/tasks/<slug>/status             {project, doc: spec|design, status: ready|draft}
//   POST /api/tasks/<slug>/decide             {project, id, decision, note}
//   POST /api/tasks/<slug>/worktree           {project}
//   POST /api/tasks/<slug>/comments           {project, file, line, code, text} | {project, id, status}
//   POST /api/tasks/<slug>/run                {project, kind: spec-review|design-check|design-draft|plan|build|fix|review, model?, effort?}
//   POST /api/tasks/<slug>/proposal           {project, doc: spec|design, action: accept|discard, content?}  Claude's revision
//   POST /api/tasks/<slug>/decide-all         {project}  approve every pending task
//   POST /api/tasks/<slug>/board              {project, useBoard?}  make sure the task's sketch board exists; set options
//
// Each task has its own whiteboard (state.board, e.g. task-<slug>-<repo hash>). The board's meta links back to
// the task, so asks on that board get the task's docs and can propose spec/design revisions, and every
// reasoning run here gets the board as an image plus the text and arrows on it.
//   POST /api/tasks/<slug>/cancel             {project}
//   GET  /api/tasks/<slug>/diff?project=&task=          files changed (whole task, or one T-n)
//   GET  /api/tasks/<slug>/diff/file?project=&path=&task=   {before, after}
//   GET  /api/fs/list?project=&slug=&where=main|worktree
//   GET  /api/fs/read?project=&slug=&where=main|worktree|sketch&path=
//   PUT  /api/fs/write                        {project, slug, where: worktree|sketch, path, content}
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as T from "./gw-templates.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE = path.join(HERE, "gw-gate.mjs");
const RUN_TIMEOUT_MS = Number(process.env.GW_RUN_TIMEOUT_MS || 15 * 60 * 1000);
const TASK_TIMEOUT_MS = Number(process.env.GW_TASK_TIMEOUT_MS || 40 * 60 * 1000);
const MODELS = new Set(["", "opus", "sonnet", "haiku", "fable"]);
const EFFORTS = new Set(["", "low", "medium", "high", "xhigh", "max"]);
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const fwd = (p) => p.split(path.sep).join("/");
const hash = (s) => crypto.createHash("sha1").update(String(s)).digest("hex").slice(0, 16);
const http = (status, message) => Object.assign(new Error(message), { status });

function git(cwd, args, env) {
  return new Promise((resolve, reject) =>
    execFile("git", args, { cwd, maxBuffer: 64 << 20, env: { ...process.env, ...env }, windowsHide: true }, (e, out, err) =>
      e ? reject(Object.assign(new Error(String(err || e.message).trim().slice(0, 1000)), { code: e.code })) : resolve(out)),
  );
}

// ------------------------------------------------------------------ project --
const projects = new Map();
async function resolveProject(p) {
  if (!p) throw http(400, "Choose a project folder first.");
  const abs = path.resolve(String(p).startsWith("~") ? path.join(os.homedir(), String(p).slice(1)) : String(p));
  if (projects.has(abs)) return projects.get(abs);
  if (!fs.existsSync(abs)) throw http(400, `Folder not found: ${abs}`);
  let common;
  try {
    common = path.resolve(abs, (await git(abs, ["rev-parse", "--git-common-dir"])).trim());
  } catch {
    throw http(400, `${abs} is not a git repository.`);
  }
  const root = path.basename(common) === ".git" ? path.dirname(common) : path.resolve((await git(abs, ["rev-parse", "--show-toplevel"])).trim());
  const P = { root, gitDir: common, work: path.join(root, ".claude", "work") };
  await fsp.mkdir(P.work, { recursive: true });
  await ensureExcludes(P);
  projects.set(abs, P);
  return P;
}
async function ensureExcludes(P) {
  const f = path.join(P.gitDir, "info", "exclude");
  await fsp.mkdir(path.dirname(f), { recursive: true });
  const cur = fs.existsSync(f) ? await fsp.readFile(f, "utf8") : "";
  const need = ["/.claude/work/", "/code-reviews/"].filter((l) => !cur.split(/\r?\n/).includes(l));
  if (need.length) await fsp.appendFile(f, (cur && !cur.endsWith("\n") ? "\n" : "") + need.join("\n") + "\n");
}
const taskDir = (P, slug) => {
  if (!SLUG_RE.test(slug || "")) throw http(400, "Task names are short kebab-case, e.g. fix-wrap-cursor.");
  return path.join(P.work, slug);
};
const inside = (root, rel) => {
  const abs = path.resolve(root, rel);
  const r = path.relative(root, abs);
  if (!r || r.startsWith("..") || path.isAbsolute(r)) throw http(400, "Path is outside the allowed folder.");
  return abs;
};

// -------------------------------------------------------------------- locks --
const locks = new Map();
async function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((r) => (release = r));
  locks.set(key, prev.then(() => next));
  await prev;
  try { return await fn(); } finally { release(); if (locks.get(key) === next) locks.delete(key); }
}

// ------------------------------------------------------------- front matter --
const statusOf = (md) => /^---[\s\S]*?^status:\s*([a-z-]+)/m.exec(md || "")?.[1] || "draft";
const setStatus = (md, status) =>
  /^---[\s\S]*?^status:/m.test(md) ? md.replace(/^(status:\s*)[a-z-]+.*$/m, `$1${status}`) : `---\nstatus: ${status}\n---\n\n${md}`;
const items = (md, prefix) =>
  [...String(md || "").matchAll(new RegExp(`^\\s*[-*]\\s*\\*\\*(${prefix}-\\d+)[:.]?\\*\\*:?\\s*(.+)$`, "gm"))].map((m) => ({ id: m[1], text: m[2].trim() }));
const normFile = (f) => fwd(String(f).replace(/[`'"]/g, "").replace(/\s*\(.*\)\s*$/, "").replace(/:\d+.*$/, "").trim().replace(/^\.\//, ""));

// -------------------------------------------------------------------- state --
const readText = async (f) => (fs.existsSync(f) ? fsp.readFile(f, "utf8") : "");
async function readState(P, slug) {
  const f = path.join(taskDir(P, slug), "state.json");
  if (!fs.existsSync(f)) throw http(404, `No task "${slug}".`);
  const s = JSON.parse(await fsp.readFile(f, "utf8"));
  s.decisions ||= {};
  s.deviations ||= [];
  s.build ||= { status: "idle", tasks: {} };
  s.build.tasks ||= {};
  s.review ||= { comments: [] };
  s.review.comments ||= [];
  s.mdHash ||= {};
  return s;
}
async function writeState(P, slug, s) {
  const dir = taskDir(P, slug);
  s.updated = Date.now();
  await renderMd(P, slug, s);
  const tmp = path.join(dir, `state.${crypto.randomUUID()}.tmp`);
  await fsp.writeFile(tmp, JSON.stringify(s, null, 2));
  await fsp.rename(tmp, path.join(dir, "state.json"));
}
const mutate = (P, slug, fn) =>
  withLock(`${P.root}|${slug}`, async () => {
    const s = await readState(P, slug);
    const out = await fn(s);
    await writeState(P, slug, s);
    return out ?? s;
  });

// Hand edits made in the terminal: decisions.md changes, or a plan written by /gw-plan.
async function absorbMd(P, slug) {
  const dir = taskDir(P, slug);
  const dec = await readText(path.join(dir, "decisions.md"));
  const planMd = await readText(path.join(dir, "03-plan.md"));
  const s = await readState(P, slug);
  const changed = (dec && hash(dec) !== s.mdHash.decisions) || (!s.plan && planMd && hash(planMd) !== s.mdHash.plan);
  if (!changed) return;
  await mutate(P, slug, (st) => {
    if (!st.plan && planMd) st.plan = parsePlanMd(planMd);
    for (const line of dec.split(/\r?\n/)) {
      const cells = line.split("|").slice(1, -1).map((c) => c.trim());
      if (cells.length < 4 || !/^(T|C|DEV)-\d+$/.test(cells[0])) continue;
      const id = cells[0];
      if (id.startsWith("DEV-")) {
        const dv = st.deviations.find((x) => x.id === id);
        const v = cells[3]?.toLowerCase();
        if (dv && ["pending", "approve", "reject"].includes(v)) Object.assign(dv, { decision: v, note: cells[4] || "" });
      } else {
        let v = cells[2]?.toLowerCase();
        if (id.startsWith("C-")) v = { approve: "accept", reject: "dismiss" }[v] || v; // terminal wording
        const ok = id.startsWith("T-") ? ["pending", "approve", "reject", "modify"] : ["pending", "accept", "dismiss", "modify"];
        if (ok.includes(v)) st.decisions[id] = { ...st.decisions[id], decision: v, note: cells[3] || "" };
      }
    }
  });
}
function parsePlanMd(md) {
  const field = (parts, name) => parts.find((x) => x.toLowerCase().startsWith(name + ":"))?.slice(name.length + 1).trim() || "";
  const list = (v) => v.split(/[,\s]+/).map((x) => x.replace(/[`]/g, "")).filter(Boolean);
  const tasks = items(md, "T").map(({ id, text }) => {
    const parts = text.split(/\s+[—–-]{1,2}\s+/);
    return {
      id, title: parts[0].replace(/\s*✅\s*$/, ""), detail: "",
      files: list(field(parts, "files")).map(normFile), acs: list(field(parts, "serves")), design: list(field(parts, "design")),
      proof: field(parts, "proof").replace(/`/g, ""),
    };
  });
  const concerns = items(md, "C").map(({ id, text }) => {
    const parts = text.split(/\s+[—–-]{1,2}\s+/);
    return { id, text: parts[0], evidence: field(parts, "evidence"), proposal: field(parts, "proposal") };
  });
  return { revision: 1, tasks, concerns, risks: [], mapping: [], doubts: [], coverage: [], summary: "Imported from 03-plan.md", imported: true };
}

async function renderMd(P, slug, s) {
  const dir = taskDir(P, slug);
  if (s.plan) {
    const p = s.plan;
    const done = (id) => (s.build.tasks[id]?.status === "done" ? " ✅" : "");
    const md = `---\ntask: ${slug}\nrevision: ${p.revision}\n---\n\n# Plan: ${s.title}\n\n${p.summary || ""}\n\n## How the design maps onto the code\n\n${
      p.mapping.map((m) => `- **${m.design}:** ${m.where}`).join("\n") || "- none"}\n\n## Where I disagree with the design\n\n${
      p.concerns.map((c) => `- **${c.id}:** ${c.text} — evidence: ${c.evidence} — proposal: ${c.proposal}`).join("\n") || "None."}\n\n## Risks\n\n${
      p.risks.map((r) => `- **${r.id}:** ${r.text} — guard: ${r.guard}`).join("\n") || "- none"}\n\n## Answers to open doubts\n\n${
      p.doubts.map((d) => `- ${d.doubt} → ${d.answer}`).join("\n") || "- none"}\n\n## Tasks\n\n${
      p.tasks.map((t) => `- **${t.id}:** ${t.title} — files: ${t.files.map((f) => `\`${f}\``).join(", ")} — serves: ${t.acs.join(", ")} — design: ${t.design.join(", ")} — proof: \`${t.proof}\`${done(t.id)}`).join("\n")}\n\n## AC coverage\n\n| AC | Tasks | Proof |\n| --- | --- | --- |\n${
      p.coverage.map((c) => `| ${c.ac} | ${c.tasks.join(", ") || "—"} | ${c.proof} |`).join("\n")}\n`;
    await fsp.writeFile(path.join(dir, "03-plan.md"), md);
    s.mdHash.plan = hash(md);
    const cell = (x) => String(x || "").replace(/\|/g, "/").replace(/\n/g, " ");
    const dec = (id) => s.decisions[id] || { decision: "pending", note: "" };
    const dmd = `# Decisions: ${slug}\n\nTasks: \`approve\`, \`reject\` or \`modify\`. Concerns: \`accept\`, \`dismiss\` or \`modify\`.\nExplain reject/modify in Note. Margin's Tasks view writes this file too.\n\n| ID | Item | Decision | Note |\n| --- | --- | --- | --- |\n${
      [...p.tasks.map((t) => [t.id, t.title]), ...p.concerns.map((c) => [c.id, c.text])].map(([id, t]) => `| ${id} | ${cell(t)} | ${dec(id).decision} | ${cell(dec(id).note)} |`).join("\n")}\n\n## Deviations\n\n| ID | Task | What and why | Decision | Note |\n| --- | --- | --- | --- | --- |\n${
      s.deviations.map((d) => `| ${d.id} | ${d.task} | ${cell(`${d.what} — ${d.why}`)} | ${d.decision} | ${cell(d.note)} |`).join("\n")}\n`;
    await fsp.writeFile(path.join(dir, "decisions.md"), dmd);
    s.mdHash.decisions = hash(dmd);
  }
  const b = s.build;
  if (b.worktree) {
    const sec = (s.plan?.tasks || []).filter((t) => b.tasks[t.id]?.finishedAt).map((t) => {
      const r = b.tasks[t.id];
      return `## ${t.id}: ${t.title}\n\n- **Status:** ${r.status}\n- **Files:** ${(r.files || []).map((f) => `\`${f.path}\` (+${f.adds} −${f.dels})`).join(", ") || "none"}\n- **Serves:** ${t.acs.join(", ")} · **Design:** ${t.design.join(", ")}\n- **What changed:** ${r.summary || ""}\n- **Why this way:** ${r.why || ""}\n- **Proof:** \`${r.proof?.command || t.proof}\` → ${r.proof ? (r.proof.passed ? "passed" : "FAILED") : "not run"}\n- **Surprises:** ${r.surprises || "none"}\n`;
    });
    await fsp.writeFile(path.join(dir, "build-log.md"), `# Build log: ${slug}\n\nWorktree: \`${b.worktree}\` · branch \`${b.branch}\` · base \`${b.base}\`\n\n${sec.join("\n")}`);
  }
}

// ------------------------------------------------------------------ derived --
function derive(s, spec, design, proposals = {}) {
  const specStatus = statusOf(spec), designStatus = statusOf(design);
  const acs = items(spec, "AC"), ds = items(design, "D");
  const tasks = s.plan?.tasks || [], concerns = s.plan?.concerns || [];
  const dec = (id) => s.decisions[id]?.decision || "pending";
  const counts = {};
  for (const x of [...tasks, ...concerns]) counts[dec(x.id)] = (counts[dec(x.id)] || 0) + 1;
  const reasons = [];
  if (specStatus !== "ready") reasons.push("Spec is not marked ready");
  if (designStatus !== "ready") reasons.push("Design is not marked ready");
  if (!tasks.length) reasons.push("No plan yet");
  const openT = tasks.filter((t) => dec(t.id) !== "approve").map((t) => t.id);
  if (openT.length) reasons.push(`Not approved: ${openT.join(", ")}`);
  const openC = concerns.filter((c) => !["accept", "dismiss"].includes(dec(c.id))).map((c) => c.id);
  if (openC.length) reasons.push(`Undecided concerns: ${openC.join(", ")}`);
  const unapplied = concerns.filter((c) => dec(c.id) === "accept" && !s.decisions[c.id]?.applied).map((c) => c.id);
  if (unapplied.length) reasons.push(`Revise the plan to apply ${unapplied.join(", ")}`);
  const revise = [...tasks, ...concerns].filter((x) => ["reject", "modify"].includes(dec(x.id))).map((x) => x.id);
  const devPending = s.deviations.filter((d) => d.decision === "pending").map((d) => d.id);
  if (devPending.length) reasons.push(`Deviation waiting: ${devPending.join(", ")}`);
  const done = tasks.filter((t) => s.build.tasks[t.id]?.status === "done").length;

  let stage, waiting;
  if (specStatus !== "ready") { stage = "spec"; waiting = proposals.spec ? "Review Claude's revision of the spec" : acs.length ? "Review the spec, then mark it ready" : "Write the problem and ACs, or let Claude draft them"; }
  else if (designStatus !== "ready") { stage = "design"; waiting = proposals.design ? "Review Claude's design" : "Write your design or let Claude draft it, then mark it ready"; }
  else if (!tasks.length) { stage = "plan"; waiting = "Generate the plan"; }
  else if (s.build.status === "done" && done === tasks.length) { stage = "review"; waiting = s.review.pr ? "Read the walkthrough and raise the PR" : "Prepare the review"; }
  else if (devPending.length) { stage = "build"; waiting = `Decide ${devPending.join(", ")}`; }
  else if (revise.length || unapplied.length) { stage = "plan"; waiting = `Revise the plan (${[...revise, ...unapplied].join(", ")})`; }
  else if (openT.length || openC.length) { stage = "plan"; waiting = `Decide ${[...openT, ...openC].join(", ")}`; }
  else if (s.build.status === "running") { stage = "build"; waiting = "Nothing — the build is running"; }
  else { stage = "build"; waiting = done ? `Resume the build (${done}/${tasks.length} done)` : "Start the build"; }
  return {
    specStatus, designStatus, acs, ds, counts, stage, waiting,
    // Claude's verdicts are about the text it read; once the doc changes they are history.
    specReviewFresh: !!s.spec?.review && s.spec.review.specHash === hash(spec),
    designCheckFresh: !!s.design?.check && s.design.check.designHash === hash(design),
    gate: { ok: reasons.length === 0, reasons },
    canRevise: revise.length > 0 || unapplied.length > 0,
    progress: { done, total: tasks.length },
    approved: tasks.filter((t) => dec(t.id) === "approve").length + concerns.filter((c) => ["accept", "dismiss"].includes(dec(c.id))).length,
    decidable: tasks.length + concerns.length,
  };
}

// --------------------------------------------------------------- watch + SSE --
const hubs = new Map(); // root -> { clients:Set, watcher, timers:Map }
function hub(P) {
  let h = hubs.get(P.root);
  if (h) return h;
  h = { clients: new Set(), watcher: null, timers: new Map() };
  try {
    h.watcher = fs.watch(P.work, { recursive: true }, (_ev, file) => {
      const slug = String(file || "").split(/[\\/]/)[0];
      if (!slug || !SLUG_RE.test(slug) || /\.tmp$/.test(String(file))) return;
      clearTimeout(h.timers.get(slug));
      h.timers.set(slug, setTimeout(async () => {
        h.timers.delete(slug);
        try { await absorbMd(P, slug); } catch {}
        broadcast(P, { type: "changed", slug });
      }, 200));
    });
  } catch (e) {
    console.warn("[tasks] watch failed:", e.message);
  }
  hubs.set(P.root, h);
  return h;
}
function broadcast(P, ev) {
  const h = hubs.get(P.root);
  if (!h) return;
  const data = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of h.clients) res.write(data);
}

// --------------------------------------------------------------------- runs --
const runs = new Map(); // `${root}|${slug}` -> run
const runKey = (P, slug) => `${P.root}|${slug}`;
function runInfo(P, slug) {
  const r = runs.get(runKey(P, slug));
  return r ? { id: r.id, kind: r.kind, task: r.task || null, startedAt: r.startedAt, log: r.log.slice(-200) } : null;
}
function logLine(P, slug, run, line) {
  const entry = { t: Date.now(), line: String(line).slice(0, 400) };
  run.log.push(entry);
  if (run.log.length > 600) run.log.splice(0, run.log.length - 600);
  broadcast(P, { type: "log", slug, entry });
}
function describeEvent(ev) {
  if (ev.type !== "assistant") return null;
  const out = [];
  for (const b of ev.message?.content || []) {
    if (b.type === "tool_use") {
      const i = b.input || {};
      const arg = i.file_path || i.path || i.pattern || i.command || i.notebook_path || "";
      out.push(`${b.name} ${String(arg).replace(/\s+/g, " ").slice(0, 160)}`);
    } else if (b.type === "text" && b.text.trim()) out.push(`· ${b.text.trim().replace(/\s+/g, " ").slice(0, 200)}`);
  }
  return out;
}

// Claude's proposed revisions live beside the docs (01-spec.proposed.md), so /gw-spec and /gw-design
// in the terminal can write and read them too. The change list is kept in state.proposals.
const DOCS = { spec: "01-spec.md", design: "02-design.md" };
const proposedName = (doc) => DOCS[doc].replace(/\.md$/, ".proposed.md");
const FM_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const withFrontMatter = (from, body) => {
  const fm = FM_RE.exec(from)?.[0] || "";
  const rest = String(body || "").replace(FM_RE, "").replace(/^\s+/, "");
  return fm ? `${fm.replace(/\s*$/, "")}\n\n${rest}` : rest;
};
async function readProposals(P, slug, s, docs) {
  const out = {};
  for (const doc of Object.keys(DOCS)) {
    const content = await readText(path.join(taskDir(P, slug), proposedName(doc)));
    if (!content) continue;
    const meta = s.proposals?.[doc] || { kind: "terminal", changes: [], summary: "" };
    out[doc] = { ...meta, content, stale: !!meta.baseHash && meta.baseHash !== hash(docs[doc]) };
  }
  return out;
}

// Writes Claude's revision as <doc>.proposed.md, or clears it when Claude changed nothing.
async function saveProposal(P, slug, doc, current, out, kind) {
  const f = path.join(taskDir(P, slug), proposedName(doc));
  const content = withFrontMatter(current, out.revised);
  const flat = (x) => x.replace(/\s+/g, " ").trim();
  const same = !out.revised?.trim() || flat(content) === flat(current);
  if (same) await fsp.rm(f, { force: true });
  else await fsp.writeFile(f, content);
  await mutate(P, slug, (st) => {
    st.proposals ||= {};
    if (same) delete st.proposals[doc];
    else st.proposals[doc] = { kind, changes: out.changes || [], summary: out.summary || "", baseHash: hash(current), at: Date.now() };
  });
  return !same;
}

// ------------------------------------------------------------ sketch board --
const boardIdFor = (P, slug) => `task-${slug}-${hash(P.root).slice(0, 6)}`;
const LABEL_KINDS = new Set(["rectangle", "ellipse", "diamond"]);
/** What a board says in text: typed text, labelled shapes and arrows between them. Handwriting is only in the image. */
function boardText(elements) {
  const live = elements.filter((e) => !e.isDeleted);
  const byId = new Map(live.map((e) => [e.id, e]));
  const labelOf = (e) => {
    if (!e) return "";
    if (e.type === "text") return e.text;
    const t = (e.boundElements || []).map((b) => byId.get(b.id)).find((x) => x?.type === "text");
    return t?.text || e.customData?.label || "";
  };
  const short = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 160);
  const who = (e) => (e.customData?.claude ? "[Claude] " : "");
  const lines = [];
  for (const e of live) {
    if (e.type === "text" && !e.containerId) lines.push(`${who(e)}text: ${short(e.text)}`);
    else if (LABEL_KINDS.has(e.type) && labelOf(e)) lines.push(`${who(e)}${e.type}: ${short(labelOf(e))}`);
    else if (e.type === "arrow" && (e.startBinding || e.endBinding)) {
      const a = short(labelOf(byId.get(e.startBinding?.elementId))) || "?";
      const b = short(labelOf(byId.get(e.endBinding?.elementId))) || "?";
      lines.push(`${who(e)}arrow: ${a} → ${b}${labelOf(e) ? ` (${short(labelOf(e))})` : ""}`);
    }
  }
  const strokes = live.filter((e) => e.type === "freedraw").length;
  if (strokes) lines.push(`(${strokes} hand-drawn strokes: see the image)`);
  return { count: live.length, text: lines.slice(0, 220).join("\n") };
}

const readDocs = async (P, slug) => {
  const dir = taskDir(P, slug);
  const sk = path.join(dir, "sketches");
  const sketchNames = fs.existsSync(sk) ? (await fsp.readdir(sk)).filter((f) => !f.startsWith(".")) : [];
  const sketches = (await Promise.all(sketchNames.map(async (f) => `--- sketches/${f} ---\n${await readText(path.join(sk, f))}`))).join("\n\n");
  return { spec: await readText(path.join(dir, "01-spec.md")), design: await readText(path.join(dir, "02-design.md")), sketchNames, sketches };
};

async function ensureWorktree(P, slug) {
  const wtRel = `code-reviews/${slug}`;
  const wt = path.join(P.root, "code-reviews", slug);
  const s = await readState(P, slug);
  if (s.build.worktree && fs.existsSync(path.join(wt, ".git"))) return wt;
  const base = (await git(P.root, ["rev-parse", "HEAD"])).trim();
  const baseRef = (await git(P.root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  let branch = slug;
  const exists = await git(P.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
  if (!fs.existsSync(path.join(wt, ".git"))) {
    await fsp.mkdir(path.dirname(wt), { recursive: true });
    if (exists) await git(P.root, ["worktree", "add", wt, branch]);
    else await git(P.root, ["worktree", "add", "-b", branch, wt, "HEAD"]);
  }
  const wtBase = exists ? (await git(wt, ["merge-base", "HEAD", base]).catch(() => base)).trim() : base;
  await mutate(P, slug, (st) => { st.build = { ...st.build, worktree: wtRel, branch, base: wtBase, baseRef }; });
  await writeRecord(P, slug, { status: "in-progress" });
  return wt;
}
// The record vaayu's :worktrees shows (review-worktree skill format).
async function writeRecord(P, slug, patch = {}) {
  const s = await readState(P, slug);
  const f = path.join(P.root, "code-reviews", `${slug}.json`);
  const cur = fs.existsSync(f) ? JSON.parse(await fsp.readFile(f, "utf8")) : {};
  const now = new Date().toISOString();
  const { spec } = await readDocs(P, slug);
  const acs = items(spec, "AC").map((a) => a.id).join(", ");
  const rec = {
    title: s.title, slug, worktree: s.build.worktree, branch: s.build.branch, base: s.build.base, base_ref: s.build.baseRef,
    description: `Guided task "${s.title}". Serves ${acs || "the spec's ACs"} through ${(s.plan?.tasks || []).length} approved tasks. Spec, design and plan: .claude/work/${slug}/.`,
    request: s.title, status: "in-progress", focus: [], test_command: "", notes: "", revisions: [], created_at: cur.created_at || now,
    ...cur, ...patch, updated_at: now,
  };
  await fsp.writeFile(f, JSON.stringify(rec, null, 2));
}
async function snapshot(wt) {
  const idx = path.join(os.tmpdir(), `gw-index-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    await git(wt, ["read-tree", "HEAD"], env);
    await git(wt, ["add", "-A"], env);
    return (await git(wt, ["write-tree"], env)).trim();
  } finally {
    await fsp.rm(idx, { force: true });
  }
}
// Build outputs a proof run leaves in an unignored worktree; they are not part of the change.
const ARTIFACT_RE = /\.(o|obj|exe|pdb|ilk|dll|so|dylib|a|lib|rlib|rmeta|d|class|pyc|pyo)$/i;
async function numstat(wt, from, to) {
  const out = await git(wt, ["diff", "--numstat", "--no-renames", from, to]);
  return out.split("\n").filter(Boolean).map((l) => {
    const [a, d, ...p] = l.split("\t");
    return { path: p.join("\t"), adds: a === "-" ? 0 : Number(a), dels: d === "-" ? 0 : Number(d), binary: a === "-" };
  }).filter((f) => !(f.binary && ARTIFACT_RE.test(f.path)));
}

/**
 * boards: { dir, readMeta(id), writeMeta(id, patch) } from the whiteboard server, so a task can own a board.
 */
export function createTasks({ runClaude, readBody, send, boards }) {
  const boardFile = (id) => path.join(boards.dir, `${id}.excalidraw`);
  async function ensureBoard(P, slug) {
    const s = await readState(P, slug);
    const id = s.board || boardIdFor(P, slug);
    if (!fs.existsSync(boardFile(id))) {
      await fsp.mkdir(boards.dir, { recursive: true });
      await fsp.writeFile(boardFile(id), JSON.stringify({ type: "excalidraw", version: 2, source: "claude-whiteboard", elements: [], appState: {}, files: {} }));
      await boards.writeMeta(id, { elements: 0 });
    }
    await boards.writeMeta(id, { title: `Task: ${s.title}`, task: { project: P.root, slug } });
    if (s.board !== id) await mutate(P, slug, (st) => { st.board = id; });
    return id;
  }
  async function boardInfo(s) {
    if (!s.board || !fs.existsSync(boardFile(s.board))) return null;
    const st = await fsp.stat(boardFile(s.board));
    const meta = await boards.readMeta(s.board);
    const thumb = path.join(boards.dir, `${s.board}.png`);
    return { id: s.board, elements: meta.elements ?? 0, updated: st.mtimeMs, thumb: fs.existsSync(thumb) ? Math.round(fs.statSync(thumb).mtimeMs) : null, use: s.useBoard !== false };
  }
  /** The board as input for a run: image blocks and a text section, or nothing when it is empty or turned off. */
  async function boardInput(s) {
    if (s.useBoard === false || !s.board || !fs.existsSync(boardFile(s.board))) return { blocks: [], text: "" };
    let elements = [];
    try { elements = JSON.parse(await fsp.readFile(boardFile(s.board), "utf8")).elements || []; } catch {}
    const { count, text } = boardText(elements);
    if (!count) return { blocks: [], text: "" };
    const img = [`${s.board}.full.png`, `${s.board}.png`].map((f) => path.join(boards.dir, f)).find((f) => fs.existsSync(f));
    const blocks = img ? [{ type: "text", text: "The user's SKETCH BOARD for this task:" }, { type: "image", source: { type: "base64", media_type: "image/png", data: (await fsp.readFile(img)).toString("base64") } }] : [];
    return {
      blocks,
      text: `\n\n=== the user's sketch board for this task${img ? " (image attached)" : ""} ===
What the user drew is their thinking: read it as part of their spec and design, and say so when your output follows from it.
Items marked [Claude] were drawn by you earlier. Text, shapes and arrows on the board:
${text || "(only handwriting: see the image)"}`,
    };
  }
  const claudeArgs = (opts, schema, extra = []) => {
    const a = [...extra, "--json-schema", JSON.stringify(schema)];
    if (opts.model && MODELS.has(opts.model)) a.push("--model", opts.model);
    if (opts.effort && EFFORTS.has(opts.effort)) a.push("--effort", opts.effort);
    return a;
  };
  const readOnly = (dirs) => ["--tools", "Read,Grep,Glob", "--allowedTools", "Read", "Grep", "Glob", ...dirs.flatMap((d) => ["--add-dir", d])];

  async function claude(P, slug, run, { prompt, schema, cwd, args, timeoutMs, board }) {
    const res = await runClaude({
      content: [...(board?.blocks || []), { type: "text", text: prompt + (board?.text || "") }],
      args: claudeArgs(run.opts, schema, args),
      cwd,
      timeoutMs: timeoutMs || RUN_TIMEOUT_MS,
      onChild: (c) => { run.child = c; if (run.cancelled) c.kill("SIGTERM"); },
      onEvent: (ev) => { for (const l of describeEvent(ev) || []) logLine(P, slug, run, l); },
    });
    run.cost += res.total_cost_usd || 0;
    const out = res.structured_output || JSON.parse(res.result);
    return { out, res };
  }

  async function buildTask(P, slug, run, task, { fix } = {}) {
    const wt = await ensureWorktree(P, slug);
    const s = await readState(P, slug);
    const { spec, design } = await readDocs(P, slug);
    const devs = s.deviations.filter((d) => d.task === task.id);
    const approvedDevs = devs.filter((d) => d.decision === "approve");
    const rejected = devs.filter((d) => d.decision === "reject");
    const allowed = [...new Set([
      ...task.files.map(normFile),
      ...approvedDevs.flatMap((d) => d.files.map(normFile)),
      ...(fix ? fix.allowed : []),
    ])];
    const allowedPath = path.join(taskDir(P, slug), "runs", "allowed.json");
    await fsp.mkdir(path.dirname(allowedPath), { recursive: true });
    await fsp.writeFile(allowedPath, JSON.stringify(allowed));
    const q = (p) => `"${fwd(p)}"`;
    const settings = {
      hooks: {
        PreToolUse: [{
          matcher: "Edit|Write|MultiEdit|NotebookEdit",
          hooks: [{ type: "command", command: `node ${q(GATE)} ${q(path.join(taskDir(P, slug), "state.json"))} ${q(wt)} ${q(allowedPath)}` }],
        }],
      },
    };
    const note = [
      s.decisions[task.id]?.note,
      ...rejected.map((d) => `Your deviation ${d.id} was rejected${d.note ? `: ${d.note}` : ""}. Stay within the approved files, or return "failed" and say why.`),
    ].filter(Boolean).join("\n");
    const prompt = fix
      ? T.fixPrompt({ comments: fix.comments, allowed })
      : T.taskPrompt({ spec, design, plan: s.plan, task, allowed, note, deviations: approvedDevs.map((d) => `${d.id}: ${d.what} (files: ${d.files.join(", ") || "none"})${d.note ? ` — the user says: ${d.note}` : ""}`).join("\n") });
    // A task resumed after a deviation keeps its first start, so its diff covers every attempt.
    const prior = fix ? null : s.build.tasks[task.id];
    const startTree = prior?.startTree && prior.status !== "done" ? prior.startTree : await snapshot(wt);
    const key = fix ? "fix" : task.id;
    if (!fix) await mutate(P, slug, (st) => { st.build.status = "running"; st.build.tasks[task.id] = { ...st.build.tasks[task.id], status: "running", startedAt: Date.now(), startTree }; });
    run.task = key;
    logLine(P, slug, run, `▶ ${fix ? "Fixing review comments" : `${task.id}: ${task.title}`}`);
    let out, res, error;
    try {
      ({ out, res } = await claude(P, slug, run, {
        prompt, schema: T.TASK_RESULT_SCHEMA, cwd: wt, timeoutMs: TASK_TIMEOUT_MS,
        args: ["--tools", "Read,Grep,Glob,Edit,Write,Bash", "--allowedTools", "Read", "Grep", "Glob", "Edit", "Write", "Bash", "--settings", JSON.stringify(settings)],
      }));
    } catch (e) {
      error = run.cancelled ? "Cancelled" : e.message;
    }
    const endTree = await snapshot(wt);
    const files = await numstat(wt, startTree, endTree);
    const status = error ? "failed" : out.status === "done" ? "done" : out.status === "deviation" ? "blocked" : "failed";
    logLine(P, slug, run, `${status === "done" ? "✓" : status === "blocked" ? "⏸" : "✗"} ${key} ${status}${error ? `: ${error}` : ""}`);
    await mutate(P, slug, (st) => {
      const rec = { status, summary: out?.summary || error || "", why: out?.why || "", proof: out?.proof || null, surprises: out?.surprises || "", files, endTree, startTree, finishedAt: Date.now(), cost: res?.total_cost_usd || 0 };
      if (fix) {
        for (const c of st.review.comments) if (fix.comments.some((x) => x.id === c.id)) Object.assign(c, { status: status === "done" ? "addressed" : "open", reply: rec.summary });
        st.review.fixes = [...(st.review.fixes || []), { at: Date.now(), ...rec }];
      } else st.build.tasks[task.id] = { ...st.build.tasks[task.id], ...rec };
      if (status === "blocked") {
        const n = Math.max(0, ...st.deviations.map((d) => Number(d.id.slice(4)))) + 1;
        st.deviations.push({ id: `DEV-${n}`, task: task.id, what: out.deviation?.what || out.summary, why: out.deviation?.why || "", files: (out.deviation?.files || []).map(normFile), decision: "pending", note: "", at: Date.now() });
      }
      if (!fix) st.build.status = status === "done" ? "running" : status === "blocked" ? "paused" : "failed";
    });
    return status;
  }

  async function execRun(P, slug, run) {
    const { kind } = run;
    const s = await readState(P, slug);
    const { spec, design, sketches } = await readDocs(P, slug);
    const board = ["spec-review", "design-check", "design-draft", "plan"].includes(kind) ? await boardInput(s) : null;
    if (board?.blocks.length) logLine(P, slug, run, "Reading your sketch board");
    if (kind === "spec-review") {
      const { out } = await claude(P, slug, run, { prompt: T.specReviewPrompt({ spec, root: P.root }), schema: T.SPEC_REVIEW_SCHEMA, cwd: P.root, args: readOnly([P.root]), board });
      const { revised, changes, ...review } = out;
      await saveProposal(P, slug, "spec", spec, out, kind);
      await mutate(P, slug, (st) => { st.spec = { ...st.spec, review: { ...review, at: Date.now(), specHash: hash(spec) } }; });
    } else if (kind === "design-check") {
      const { out } = await claude(P, slug, run, { prompt: T.designCheckPrompt({ spec, design }), schema: T.DESIGN_CHECK_SCHEMA, cwd: P.root, args: readOnly([P.root]), board });
      const { revised, changes, ...check } = out;
      await saveProposal(P, slug, "design", design, out, kind);
      await mutate(P, slug, (st) => { st.design = { ...st.design, check: { ...check, at: Date.now(), designHash: hash(design) } }; });
    } else if (kind === "design-draft") {
      const { out } = await claude(P, slug, run, { prompt: T.designDraftPrompt({ spec, design, sketches, root: P.root }), schema: T.DESIGN_DRAFT_SCHEMA, cwd: P.root, args: readOnly([P.root]), board });
      await saveProposal(P, slug, "design", design, out, kind);
    } else if (kind === "plan") {
      const d = derive(s, spec, design);
      if (d.specStatus !== "ready" || d.designStatus !== "ready") throw http(409, "Mark the spec and the design ready first.");
      const previous = s.plan ? { tasks: s.plan.tasks, concerns: s.plan.concerns } : null;
      const decisions = s.plan ? Object.fromEntries([...s.plan.tasks, ...s.plan.concerns].map((x) => [x.id, s.decisions[x.id] || { decision: "pending" }])) : null;
      const { out } = await claude(P, slug, run, { prompt: T.planPrompt({ spec, design, sketches, previous, decisions }), schema: T.PLAN_SCHEMA, cwd: P.root, args: readOnly([P.root]), board });
      await mutate(P, slug, (st) => mergePlan(st, out));
    } else if (kind === "build") {
      const d = derive(s, spec, design);
      if (!d.gate.ok) throw http(409, `The build is gated: ${d.gate.reasons.join("; ")}.`);
      for (const task of s.plan.tasks) {
        if (run.cancelled) break;
        const cur = (await readState(P, slug)).build.tasks[task.id];
        if (cur?.status === "done") continue;
        const st = await buildTask(P, slug, run, task);
        if (st !== "done") return;
      }
      if (run.cancelled) {
        await mutate(P, slug, (st) => { st.build.status = "paused"; });
        return;
      }
      const fin = await readState(P, slug);
      const focus = [...new Set(Object.values(fin.build.tasks).flatMap((t) => (t.files || []).map((f) => f.path)))];
      const tests = /\*\*Tests:\*\*\s*(.+)/.exec(design)?.[1] || "";
      await mutate(P, slug, (st) => { st.build.status = "done"; st.build.finishedAt = Date.now(); });
      await writeRecord(P, slug, { status: "ready-for-review", focus, test_command: (/`([^`]+)`/.exec(tests)?.[1] || tests).slice(0, 200), notes: fin.deviations.map((x) => `${x.id} (${x.decision}): ${x.what}`).join("; ") });
    } else if (kind === "fix") {
      const open = s.review.comments.filter((c) => c.status === "open");
      if (!open.length) throw http(409, "No open review comments.");
      const allowed = [...new Set([...open.map((c) => normFile(c.file)), ...s.plan.tasks.flatMap((t) => t.files.map(normFile))])];
      await buildTask(P, slug, run, { id: "fix", title: "Review fixes", files: [], acs: [], design: [], proof: "" }, { fix: { comments: open, allowed } });
      await writeRecord(P, slug, { status: "ready-for-review", revisions: [{ at: new Date().toISOString(), summary: `Addressed ${open.map((c) => `#${c.id}`).join(", ")}` }] });
    } else if (kind === "review") {
      const wt = await ensureWorktree(P, slug);
      const tree = await snapshot(wt);
      const diffstat = await git(wt, ["diff", "--stat", "--no-renames", s.build.base, tree]);
      const log = await readText(path.join(taskDir(P, slug), "build-log.md"));
      const { out } = await claude(P, slug, run, { prompt: T.reviewPrompt({ spec, plan: s.plan, log, diffstat }), schema: T.REVIEW_SCHEMA, cwd: wt, args: readOnly([wt]) });
      await mutate(P, slug, (st) => { st.review = { ...st.review, steps: out.steps, acTable: out.acTable, pr: out.pr, at: Date.now() }; });
    } else throw http(400, `Unknown run "${kind}".`);
  }

  function mergePlan(st, out) {
    const old = st.plan;
    const dec = (id) => st.decisions[id]?.decision || "pending";
    let tasks = out.tasks.map((t) => ({ ...t, files: t.files.map(normFile) }));
    let concerns = out.concerns;
    if (old) {
      const keepT = old.tasks.filter((t) => dec(t.id) === "approve");
      tasks = tasks.map((t) => keepT.find((k) => k.id === t.id) || t);
      for (const k of keepT) if (!tasks.some((t) => t.id === k.id)) tasks.push(k);
      tasks.sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
      const keepC = old.concerns.filter((c) => ["accept", "dismiss"].includes(dec(c.id)));
      concerns = concerns.map((c) => keepC.find((k) => k.id === c.id) || c);
      for (const k of keepC) if (!concerns.some((c) => c.id === k.id)) concerns.push(k);
    }
    const next = {};
    for (const t of tasks) next[t.id] = dec(t.id) === "approve" ? st.decisions[t.id] : { decision: "pending", note: "", prev: st.decisions[t.id]?.decision === "pending" ? undefined : st.decisions[t.id] };
    for (const c of concerns) {
      const d = dec(c.id);
      next[c.id] = d === "accept" ? { ...st.decisions[c.id], applied: true } : d === "dismiss" ? st.decisions[c.id] : { decision: "pending", note: "" };
    }
    st.decisions = next;
    st.plan = { ...out, tasks, concerns, revision: (old?.revision || 0) + 1, at: Date.now() };
  }

  async function startRun(P, slug, kind, opts) {
    const key = runKey(P, slug);
    if (runs.has(key)) throw http(409, "Something is already running for this task.");
    await readState(P, slug); // 404 early
    const run = { id: crypto.randomUUID(), kind, opts, startedAt: Date.now(), log: [], cost: 0, cancelled: false, child: null };
    runs.set(key, run);
    broadcast(P, { type: "run", slug, run: runInfo(P, slug) });
    logLine(P, slug, run, `Started ${kind}${opts.model ? ` · ${opts.model}` : ""}${opts.effort ? ` · ${opts.effort}` : ""}`);
    (async () => {
      let error = null;
      try { await execRun(P, slug, run); } catch (e) { error = run.cancelled ? "Cancelled" : e.message; logLine(P, slug, run, `✗ ${error}`); }
      runs.delete(key);
      try {
        await mutate(P, slug, (st) => {
          if (kind === "build" && st.build.status === "running") st.build.status = error ? "failed" : "paused";
          st.lastRun = { kind, error, startedAt: run.startedAt, finishedAt: Date.now(), cost: run.cost, log: run.log.slice(-80) };
        });
      } catch {}
      broadcast(P, { type: "run", slug, run: null });
      broadcast(P, { type: "changed", slug });
    })();
    return runInfo(P, slug);
  }

  async function getTask(P, slug) {
    await absorbMd(P, slug).catch(() => {});
    const s = await readState(P, slug);
    const docs = await readDocs(P, slug);
    const proposals = await readProposals(P, slug, s, docs);
    return { slug, root: P.root, state: s, spec: docs.spec, design: docs.design, sketches: docs.sketchNames, proposals, board: await boardInfo(s), derived: derive(s, docs.spec, docs.design, proposals), run: runInfo(P, slug) };
  }

  async function diffRange(P, slug, taskId) {
    const s = await readState(P, slug);
    if (!s.build.worktree) throw http(409, "No worktree yet.");
    const wt = path.join(P.root, s.build.worktree);
    if (taskId) {
      const t = taskId === "fix" ? (s.review.fixes || []).at(-1) : s.build.tasks[taskId];
      if (!t?.startTree || !t.endTree) throw http(404, `No recorded changes for ${taskId}.`);
      return { wt, from: t.startTree, to: t.endTree };
    }
    return { wt, from: s.build.base, to: await snapshot(wt), live: true };
  }

  const handleTasks = async function handleTasks(req, res, url) {
    const q = (k) => url.searchParams.get(k);
    const body = req.method === "GET" ? {} : JSON.parse((await readBody(req)) || "{}");
    const P = await resolveProject(q("project") || body.project);
    const parts = url.pathname.split("/").filter(Boolean); // api, tasks|fs, ...

    if (parts[1] === "fs") {
      const where = q("where") || body.where || "main";
      const slug = q("slug") || body.slug;
      const base = async () => {
        if (where === "main") return P.root;
        if (where === "sketch") return path.join(taskDir(P, slug), "sketches");
        const s = await readState(P, slug);
        if (!s.build.worktree) throw http(409, "This task has no worktree yet. Open one first.");
        return path.join(P.root, s.build.worktree);
      };
      if (parts[2] === "list") {
        const root = await base();
        if (where === "sketch") return send(res, 200, { files: fs.existsSync(root) ? await fsp.readdir(root) : [] });
        const out = await git(root, ["ls-files", "--cached", "--others", "--exclude-standard"]);
        const files = out.split("\n").filter((f) => f && !f.startsWith("code-reviews/") && !f.startsWith(".claude/work/"));
        return send(res, 200, { root, files: files.slice(0, 50000), truncated: files.length > 50000 });
      }
      if (parts[2] === "read") {
        const f = inside(await base(), q("path"));
        if (!fs.existsSync(f)) return send(res, 200, { path: q("path"), content: "", missing: true });
        const st = await fsp.stat(f);
        if (st.size > 2 << 20) throw http(413, "File is over 2 MB.");
        return send(res, 200, { path: q("path"), content: await fsp.readFile(f, "utf8") });
      }
      if (parts[2] === "write" && req.method === "PUT") {
        if (where === "main") throw http(403, "Write in the task's worktree or a sketch, not the main checkout.");
        const f = inside(await base(), body.path);
        await fsp.mkdir(path.dirname(f), { recursive: true });
        await fsp.writeFile(f, String(body.content ?? ""));
        return send(res, 200, { ok: true });
      }
      throw http(404, "unknown endpoint");
    }

    // /api/tasks
    if (parts.length === 2) {
      if (req.method === "GET") {
        const names = (await fsp.readdir(P.work, { withFileTypes: true })).filter((d) => d.isDirectory() && SLUG_RE.test(d.name)).map((d) => d.name);
        const tasks = [];
        for (const slug of names) {
          try {
            const t = await getTask(P, slug);
            tasks.push({ slug, title: t.state.title, stage: t.derived.stage, waiting: t.derived.waiting, updated: t.state.updated, running: !!t.run });
          } catch {}
        }
        tasks.sort((a, b) => b.updated - a.updated);
        return send(res, 200, { root: P.root, tasks });
      }
      if (req.method === "POST") {
        const title = String(body.title || "").trim().slice(0, 120);
        if (!title) throw http(400, "Give the task a title.");
        let slug = String(body.slug || title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "task";
        for (let i = 2; fs.existsSync(path.join(P.work, slug)); i++) slug = `${slug.replace(/-\d+$/, "")}-${i}`;
        const dir = taskDir(P, slug);
        await fsp.mkdir(path.join(dir, "sketches"), { recursive: true });
        const date = new Date().toISOString().slice(0, 10);
        await fsp.writeFile(path.join(dir, "01-spec.md"), T.SPEC_TEMPLATE({ slug, title, problem: body.problem, date }));
        await fsp.writeFile(path.join(dir, "02-design.md"), T.DESIGN_TEMPLATE({ slug, title }));
        await fsp.writeFile(path.join(dir, "state.json"), JSON.stringify({ version: 1, slug, title, created: Date.now(), updated: Date.now(), decisions: {}, deviations: [], build: { status: "idle", tasks: {} }, review: { comments: [] }, mdHash: {} }, null, 2));
        await fsp.writeFile(path.join(P.work, "CURRENT"), slug + "\n");
        await ensureBoard(P, slug);
        return send(res, 200, { slug });
      }
    }
    if (parts[2] === "events") {
      const h = hub(P);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify({ type: "hello", root: P.root })}\n\n`);
      h.clients.add(res);
      const ping = setInterval(() => res.write(": ping\n\n"), 25000);
      req.on("close", () => { clearInterval(ping); h.clients.delete(res); });
      return;
    }

    const slug = parts[2];
    taskDir(P, slug);
    const action = parts.slice(3).join("/");
    const done = async () => { broadcast(P, { type: "changed", slug }); return send(res, 200, await getTask(P, slug)); };

    if (!action && req.method === "GET") return send(res, 200, await getTask(P, slug));
    if (action === "doc" && req.method === "PUT") {
      const name = { spec: "01-spec.md", design: "02-design.md" }[body.name];
      if (!name) throw http(400, "doc must be spec or design");
      await fsp.writeFile(path.join(taskDir(P, slug), name), String(body.content ?? ""));
      await mutate(P, slug, () => {});
      return done();
    }
    if (action === "status" && req.method === "POST") {
      const name = { spec: "01-spec.md", design: "02-design.md" }[body.doc];
      if (!name || !["ready", "draft"].includes(body.status)) throw http(400, "bad status change");
      const f = path.join(taskDir(P, slug), name);
      await fsp.writeFile(f, setStatus(await readText(f), body.status));
      await mutate(P, slug, () => {});
      return done();
    }
    if (action === "decide" && req.method === "POST") {
      const { id, decision, note = "" } = body;
      await mutate(P, slug, (st) => {
        if (/^DEV-\d+$/.test(id)) {
          const dv = st.deviations.find((d) => d.id === id);
          if (!dv || !["pending", "approve", "reject"].includes(decision)) throw http(400, "bad deviation decision");
          Object.assign(dv, { decision, note });
          if (st.build.tasks[dv.task]?.status === "blocked" && decision !== "pending") st.build.tasks[dv.task].status = "pending";
          return;
        }
        const ok = /^T-\d+$/.test(id) ? ["pending", "approve", "reject", "modify"] : /^C-\d+$/.test(id) ? ["pending", "accept", "dismiss", "modify"] : [];
        if (!ok.includes(decision)) throw http(400, "bad decision");
        if (!st.plan?.[id.startsWith("T-") ? "tasks" : "concerns"].some((x) => x.id === id)) throw http(404, `No ${id} in the plan.`);
        st.decisions[id] = { decision, note: String(note).slice(0, 2000), at: Date.now() };
      });
      return done();
    }
    if (action === "proposal" && req.method === "POST") {
      if (!DOCS[body.doc] || !["accept", "discard"].includes(body.action)) throw http(400, "proposal needs doc spec|design and action accept|discard");
      const dir = taskDir(P, slug);
      const pf = path.join(dir, proposedName(body.doc));
      if (!fs.existsSync(pf)) throw http(404, "No proposal to act on.");
      if (body.action === "accept") {
        // The user may have reverted chunks or edited the proposal; their text wins. The doc keeps its own front matter.
        const df = path.join(dir, DOCS[body.doc]);
        const content = body.content != null ? String(body.content) : await readText(pf);
        await fsp.writeFile(df, withFrontMatter(await readText(df), content));
      }
      await fsp.rm(pf, { force: true });
      await mutate(P, slug, (st) => {
        const p = st.proposals?.[body.doc];
        st.history = [...(st.history || []), { doc: body.doc, kind: p?.kind || "terminal", action: body.action, changes: p?.changes?.length || 0, at: Date.now() }].slice(-50);
        if (st.proposals) delete st.proposals[body.doc];
      });
      return done();
    }
    if (action === "board" && req.method === "POST") {
      await ensureBoard(P, slug);
      if (typeof body.useBoard === "boolean") await mutate(P, slug, (st) => { st.useBoard = body.useBoard; });
      return done();
    }
    if (action === "decide-all" && req.method === "POST") {
      await mutate(P, slug, (st) => {
        for (const t of st.plan?.tasks || []) if ((st.decisions[t.id]?.decision || "pending") === "pending") st.decisions[t.id] = { decision: "approve", note: "", at: Date.now() };
      });
      return done();
    }
    if (action === "worktree" && req.method === "POST") {
      await ensureWorktree(P, slug);
      return done();
    }
    if (action === "comments" && req.method === "POST") {
      await mutate(P, slug, (st) => {
        if (body.id) {
          const c = st.review.comments.find((x) => x.id === body.id);
          if (!c) throw http(404, "no such comment");
          if (body.status) c.status = body.status;
          if (body.delete) st.review.comments = st.review.comments.filter((x) => x.id !== body.id);
          return;
        }
        if (!body.file || !body.text) throw http(400, "comment needs a file and text");
        const id = Math.max(0, ...st.review.comments.map((c) => c.id)) + 1;
        st.review.comments.push({ id, file: normFile(body.file), line: Number(body.line) || 1, code: String(body.code || "").slice(0, 600), text: String(body.text).slice(0, 4000), status: "open", at: Date.now() });
      });
      return done();
    }
    if (action === "run" && req.method === "POST") {
      if (!["spec-review", "design-check", "design-draft", "plan", "build", "fix", "review"].includes(body.kind)) throw http(400, `Unknown run "${body.kind}".`);
      const run = await startRun(P, slug, String(body.kind), { model: body.model || "", effort: body.effort || "" });
      return send(res, 200, { run });
    }
    if (action === "cancel" && req.method === "POST") {
      const r = runs.get(runKey(P, slug));
      if (r) { r.cancelled = true; r.child?.kill("SIGTERM"); }
      return send(res, 200, { ok: true });
    }
    if (action === "diff" && req.method === "GET") {
      const { wt, from, to } = await diffRange(P, slug, q("task"));
      return send(res, 200, { files: await numstat(wt, from, to) });
    }
    if (action === "diff/file" && req.method === "GET") {
      const { wt, from, to, live } = await diffRange(P, slug, q("task"));
      const p = fwd(q("path") || "");
      const show = (tree) => git(wt, ["show", `${tree}:${p}`]).catch(() => "");
      const after = live ? await readText(inside(wt, p)) : await show(to);
      return send(res, 200, { path: p, before: await show(from), after, editable: !!live });
    }
    throw http(404, "unknown endpoint");
  };

  // ---- hooks for asks on a task's board (server/api.js)
  /** The task a board belongs to, as prompt context, or null for an ordinary board. */
  handleTasks.boardContext = async (link) => {
    try {
      const P = await resolveProject(link.project);
      const t = await getTask(P, link.slug);
      const clip = (x, n = 8000) => (x.length > n ? x.slice(0, n) + "\n…(cut)" : x);
      const plan = t.state.plan
        ? t.state.plan.tasks.map((x) => `${x.id} [${t.state.decisions[x.id]?.decision || "pending"}${t.state.build.tasks[x.id]?.status === "done" ? ", built" : ""}]: ${x.title} (files: ${x.files.join(", ")})`).join("\n")
        : "(no plan yet)";
      return { root: P.root, text: T.boardTaskPrompt({ title: t.state.title, root: P.root, stage: t.derived.stage, waiting: t.derived.waiting, spec: clip(t.spec), design: clip(t.design), plan, proposals: Object.keys(t.proposals) }) };
    } catch {
      return null;
    }
  };
  /** Saves a spec/design revision Claude wrote while answering on the task's board. */
  handleTasks.proposeFromBoard = async (link, doc, revised, summary) => {
    if (!DOCS[doc]) return false;
    const P = await resolveProject(link.project);
    const docs = await readDocs(P, link.slug);
    const saved = await saveProposal(P, link.slug, doc, docs[doc], { revised, summary, changes: [{ where: "sketch board", what: summary || "Revised from the board", why: "You asked for it on the task's board" }] }, "board");
    broadcast(P, { type: "changed", slug: link.slug });
    return saved;
  };
  return handleTasks;
}
