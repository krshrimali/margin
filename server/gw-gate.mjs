#!/usr/bin/env node
// PreToolUse hook for build runs started from the Tasks view.
//   node gw-gate.mjs <state.json> <worktree> <allowed.json>
// Reads the tool call on stdin. Exit 0 allows it; exit 2 blocks it and the stderr
// text goes back to Claude. It blocks file edits unless every plan task is approved,
// no deviation is waiting, and the file is inside the worktree and on the allowed list.
import fs from "node:fs";
import path from "node:path";

const [statePath, worktree, allowedPath] = process.argv.slice(2);
const deny = (msg) => {
  process.stderr.write(`Blocked by the guided-workflow gate: ${msg}`);
  process.exit(2);
};

let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  let call;
  try {
    call = JSON.parse(input || "{}");
  } catch {
    deny("could not read the tool call.");
  }
  const ti = call.tool_input || {};
  const target = ti.file_path || ti.notebook_path || ti.path;
  if (!target) process.exit(0);

  let state, allowed;
  try {
    state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    allowed = JSON.parse(fs.readFileSync(allowedPath, "utf8"));
  } catch (e) {
    deny(`could not read the task state (${e.message}).`);
  }
  const tasks = state.plan?.tasks || [];
  const d = state.decisions || {};
  const open = tasks.filter((t) => d[t.id]?.decision !== "approve").map((t) => t.id);
  if (!tasks.length || open.length) deny(`plan items not approved: ${open.join(", ") || "no plan"}.`);
  const waiting = (state.deviations || []).filter((x) => x.decision === "pending").map((x) => x.id);
  if (waiting.length) deny(`deviation ${waiting.join(", ")} is waiting for the user's decision.`);

  const root = path.resolve(worktree);
  const abs = path.resolve(root, target);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) deny(`${target} is outside the task's worktree.`);
  const posix = rel.split(path.sep).join("/");
  if (posix.startsWith(".claude/")) deny("files under .claude/ belong to the workflow, not the build.");
  const ok = allowed.some((a) => (a.endsWith("/") ? posix.startsWith(a) : posix === a));
  if (!ok) deny(`${posix} is not in this task's approved files (${allowed.join(", ")}). Stop and report a deviation instead.`);
  process.exit(0);
});
