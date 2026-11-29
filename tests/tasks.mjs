// Guided tasks API: create → spec/design ready → plan (imported or fake Claude) → decisions → gate → build → diff.
// Claude is replaced by a fake CLI on POSIX systems; on Windows the run steps are skipped (a script without .exe
// can't be spawned there) and the rest still runs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { startServer } from "./server.mjs";

const temp = await mkdtemp(path.join(tmpdir(), "margin-tasks-test-"));
const repo = path.join(temp, "repo");
await mkdir(repo);
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
git("init", "-q", "-b", "main");
await writeFile(path.join(repo, "main.rs"), "fn main() {}\n");
git("add", ".");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");

const fakeClaude = path.join(temp, "claude");
await writeFile(fakeClaude, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const schema = JSON.parse(args[args.indexOf("--json-schema") + 1] || "{}");
let out;
if (schema.properties?.tasks) out = { mapping: [{ design: "D-1", where: "main.rs:1" }], concerns: [], risks: [], doubts: [], summary: "One task.",
  tasks: [{ id: "T-1", title: "Greet", detail: "print", files: ["main.rs"], acs: ["AC-1"], design: ["D-1"], proof: "true" }],
  coverage: [{ ac: "AC-1", tasks: ["T-1"], proof: "true" }] };
else if (schema.properties?.status) { fs.writeFileSync("main.rs", 'fn main() { println!("hi"); }\\n'); out = { status: "done", summary: "Prints hi.", proof: { command: "true", passed: true } }; }
else if (schema.properties?.revised) out = { acs: [], gaps: [], issues: [], complete: false, summary: "Added AC-2.",
  revised: "# Greet the user\\n\\n## Acceptance criteria\\n\\n- **AC-1:** Given nothing, when run, then it prints hi.\\n- **AC-2:** Given nothing, when run, then it exits 0.\\n",
  changes: [{ where: "AC-2", what: "added", why: "exit status was unspecified" }] };
else out = { acs: [], gaps: [], summary: "ok" };
console.log(JSON.stringify({ type: "result", result: "", structured_output: out, total_cost_usd: 0 }));
`, { mode: 0o755 });
const canRun = process.platform !== "win32";
const server = await startServer({ CLAUDE_BIN: fakeClaude });
const J = (method, body) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify({ project: repo, ...body }) });
const call = async (url, opts) => {
  const r = await fetch(server.url + url, opts);
  const d = await r.json();
  if (!r.ok) throw Object.assign(new Error(d.error), { status: r.status });
  return d;
};
const get = (slug) => call(`/api/tasks/${slug}?project=${encodeURIComponent(repo)}`);
const waitRun = async (slug) => {
  for (let i = 0; i < 100; i++) {
    const t = await get(slug);
    if (!t.run) return t;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("run did not finish");
};

try {
  const { slug } = await call("/api/tasks", J("POST", { title: "Greet the user" }));
  assert.equal(slug, "greet-the-user");
  const exclude = await readFile(path.join(repo, ".git", "info", "exclude"), "utf8");
  assert.match(exclude, /^\/\.claude\/work\/$/m);
  assert.match(exclude, /^\/code-reviews\/$/m);

  let t = await get(slug);
  assert.equal(t.derived.stage, "spec");

  // the task's own sketch board, linked back to the task
  assert.match(t.state.board, /^task-greet-the-user-[0-9a-f]{6}$/);
  assert.equal(t.board.id, t.state.board);
  assert.equal(t.board.use, true);
  const meta = await call(`/api/boards/${t.state.board}`);
  assert.equal(meta.title, "Task: Greet the user");
  assert.equal(meta.task.slug, slug);
  assert.equal(path.resolve(meta.task.project), path.resolve(t.root));
  t = await call(`/api/tasks/${slug}/board`, J("POST", { useBoard: false }));
  assert.equal(t.board.use, false);
  assert.equal(t.state.board, meta.id, "the board is not recreated");
  t = await call(`/api/tasks/${slug}/board`, J("POST", { useBoard: true }));
  assert.equal(t.board.use, true);
  await call(`/api/tasks/${slug}/doc`, J("PUT", { name: "spec", content: t.spec.replace(/- \*\*AC-1:\*\*.*/, "- **AC-1:** Given nothing, when run, then it prints hi.") }));
  const work = path.join(repo, ".claude", "work", slug);

  // Claude's revision: a proposal beside the doc, reviewed and accepted (possibly edited) or discarded
  const specNow = (await get(slug)).spec;
  if (canRun) {
    await call(`/api/tasks/${slug}/run`, J("POST", { kind: "spec-review" }));
    t = await waitRun(slug);
    assert.equal(t.proposals.spec.kind, "spec-review");
    assert.equal(t.proposals.spec.changes[0].where, "AC-2");
    assert.match(t.proposals.spec.content, /^---\ntask: greet-the-user\nstatus: draft/, "the proposal keeps the doc's front matter");
  } else {
    // written by /gw-spec in the terminal
    await writeFile(path.join(work, "01-spec.proposed.md"), specNow.replace(/(- \*\*AC-1:\*\*.*)/, "$1\n- **AC-2:** Given nothing, when run, then it exits 0."));
    t = await get(slug);
    assert.equal(t.proposals.spec.kind, "terminal");
  }
  assert.match(t.proposals.spec.content, /AC-2/);
  assert.equal(t.derived.waiting, "Review Claude's revision of the spec");
  // the user reverts AC-2 in the diff, then accepts the rest
  t = await call(`/api/tasks/${slug}/proposal`, J("POST", { doc: "spec", action: "accept", content: t.proposals.spec.content.replace(/\n- \*\*AC-2:\*\*.*/, "") }));
  assert.equal(t.proposals.spec, undefined);
  assert.ok(!existsSync(path.join(work, "01-spec.proposed.md")));
  assert.deepEqual(t.derived.acs.map((a) => a.id), ["AC-1"]);
  assert.match(t.spec, /^---\ntask: greet-the-user/);
  await writeFile(path.join(work, "01-spec.proposed.md"), "# junk\n");
  t = await call(`/api/tasks/${slug}/proposal`, J("POST", { doc: "spec", action: "discard" }));
  assert.equal(t.proposals.spec, undefined);
  assert.deepEqual(t.derived.acs.map((a) => a.id), ["AC-1"]);
  await assert.rejects(call(`/api/tasks/${slug}/proposal`, J("POST", { doc: "spec", action: "accept" })), { status: 404 });

  await call(`/api/tasks/${slug}/status`, J("POST", { doc: "spec", status: "ready" }));
  await call(`/api/tasks/${slug}/status`, J("POST", { doc: "design", status: "ready" }));
  t = await get(slug);
  assert.equal(t.derived.stage, "plan");
  assert.deepEqual(t.derived.acs.map((a) => a.id), ["AC-1"]);

  // the gate refuses a build with no plan
  await assert.rejects(call(`/api/tasks/${slug}/run`, J("POST", { kind: "nope" })), { status: 400 });

  if (canRun) {
    await call(`/api/tasks/${slug}/run`, J("POST", { kind: "plan" }));
    t = await waitRun(slug);
  } else {
    // a plan written by the terminal /gw-plan skill is imported
    await writeFile(path.join(work, "03-plan.md"), "## Tasks\n\n- **T-1:** Greet — files: `main.rs` — serves: AC-1 — design: D-1 — proof: `true`\n");
    t = await get(slug);
  }
  assert.equal(t.state.plan.tasks[0].id, "T-1");
  assert.deepEqual(t.state.plan.tasks[0].files, ["main.rs"]);
  assert.equal(t.derived.gate.ok, false);

  t = await call(`/api/tasks/${slug}/decide-all`, J("POST", {}));
  assert.equal(t.state.decisions["T-1"].decision, "approve");

  // a hand edit to decisions.md (terminal flow) is read back
  await call(`/api/tasks/${slug}/decide`, J("POST", { id: "T-1", decision: "modify", note: "smaller" }));
  const dec = await readFile(path.join(work, "decisions.md"), "utf8");
  assert.match(dec, /\| T-1 \| Greet \| modify \| smaller \|/);
  await writeFile(path.join(work, "decisions.md"), dec.replace("| modify | smaller |", "| approve |  |"));
  t = await get(slug);
  assert.equal(t.state.decisions["T-1"].decision, "approve");
  assert.equal(t.derived.gate.ok, true, t.derived.gate.reasons.join("; "));

  // the PreToolUse gate script
  const gate = (file, allowed = ["main.rs"]) => {
    const allowedPath = path.join(temp, "allowed.json");
    execFileSync(process.execPath, ["-e", `require("fs").writeFileSync(${JSON.stringify(allowedPath)}, ${JSON.stringify(JSON.stringify(allowed))})`]);
    return spawnSync(process.execPath, ["server/gw-gate.mjs", path.join(work, "state.json"), path.join(repo, "code-reviews", slug), allowedPath], {
      input: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: path.join(repo, "code-reviews", slug, file) } }),
    }).status;
  };
  assert.equal(gate("main.rs"), 0);
  assert.equal(gate("other.rs"), 2);
  assert.equal(gate("../escape.rs"), 2);

  // worktree + user edits + diff
  t = await call(`/api/tasks/${slug}/worktree`, J("POST", {}));
  assert.equal(t.state.build.worktree, `code-reviews/${slug}`);
  assert.ok(existsSync(path.join(repo, "code-reviews", `${slug}.json`)));
  await assert.rejects(call("/api/fs/write", J("PUT", { slug, where: "main", path: "main.rs", content: "x" })), { status: 403 });
  if (canRun) {
    await call(`/api/tasks/${slug}/run`, J("POST", { kind: "build" }));
    t = await waitRun(slug);
    assert.equal(t.state.build.status, "done", JSON.stringify(t.state.lastRun));
    assert.equal(t.state.build.tasks["T-1"].status, "done");
    assert.deepEqual(t.state.build.tasks["T-1"].files.map((f) => f.path), ["main.rs"]);
    assert.match(await readFile(path.join(work, "build-log.md"), "utf8"), /## T-1: Greet/);
    const rec = JSON.parse(await readFile(path.join(repo, "code-reviews", `${slug}.json`), "utf8"));
    assert.equal(rec.status, "ready-for-review");
  } else {
    await call("/api/fs/write", J("PUT", { slug, where: "worktree", path: "main.rs", content: 'fn main() { println!("hi"); }\n' }));
  }
  const diff = await call(`/api/tasks/${slug}/diff?project=${encodeURIComponent(repo)}`);
  assert.deepEqual(diff.files.map((f) => f.path), ["main.rs"]);
  const file = await call(`/api/tasks/${slug}/diff/file?project=${encodeURIComponent(repo)}&path=main.rs`);
  assert.equal(file.before, "fn main() {}\n");
  assert.match(file.after, /println/);
  assert.equal(git("status", "--porcelain").trim(), "", "the main checkout stays clean");
  console.log(`tasks: ok${canRun ? "" : " (Claude runs skipped on Windows)"}`);
} finally {
  await server.close();
  await rm(temp, { recursive: true, force: true });
}
