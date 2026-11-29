// Templates and prompts for the guided workflow (Tasks view). Kept in one place so the
// server, the prompts and the terminal /gw-* skills describe the same files.

export const SPEC_TEMPLATE = ({ slug, title, problem, date }) => `---
task: ${slug}
status: draft
created: ${date}
---

# ${title}

## Problem

${problem || "<What is wrong or missing, who hits it, and how. Two to five sentences.>"}

## Acceptance criteria

Each criterion must be checkable by a test or a precise manual step.

- **AC-1:** Given <state>, when <action>, then <observable result>.

## Non-goals

- <What this task deliberately does not do.>

## Constraints

- <Performance, compatibility, dependencies, files that must not change.>
`;

export const DESIGN_TEMPLATE = ({ slug, title }) => `---
task: ${slug}
status: draft
---

# Design: ${title}

## Hypothesis

<Why you think the problem happens, or what the solution hinges on.>

## Approach

<How you want it solved, in your own words. Name the mechanism, not just the goal.>

## Design choices

- **D-1:** <a concrete choice: a place, a mechanism or a pattern>

## Code practice

- **Follow:** <patterns, modules or functions to reuse, naming, error handling>
- **Avoid:** <patterns, dependencies or shortcuts you do not want>
- **Tests:** <where tests go and the command that runs them, e.g. cargo test>

## Files I expect to change

- \`<path>\`: <why>

## Open doubts

- <Anything you want the agent to check.>
`;

const str = { type: "string" };
const strs = { type: "array", items: str };
// One entry per edit Claude made in a proposed revision, so the user can judge each.
const CHANGES = { type: "array", items: { type: "object", properties: { where: str, what: str, why: str }, required: ["where", "what", "why"] } };

export const SPEC_REVIEW_SCHEMA = {
  type: "object",
  properties: {
    acs: {
      type: "array",
      items: {
        type: "object",
        properties: { id: str, testable: { type: "boolean" }, note: str, test: str, rewording: str },
        required: ["id", "testable", "note", "test"],
      },
    },
    gaps: strs,
    summary: str,
    revised: str,
    changes: CHANGES,
  },
  required: ["acs", "gaps", "summary", "revised", "changes"],
};

export const DESIGN_CHECK_SCHEMA = {
  type: "object",
  properties: {
    complete: { type: "boolean" },
    issues: { type: "array", items: { type: "object", properties: { item: str, issue: str }, required: ["item", "issue"] } },
    summary: str,
    revised: str,
    changes: CHANGES,
  },
  required: ["complete", "issues", "summary", "revised", "changes"],
};

export const DESIGN_DRAFT_SCHEMA = {
  type: "object",
  properties: { summary: str, revised: str, changes: CHANGES },
  required: ["summary", "revised", "changes"],
};

export const PLAN_SCHEMA = {
  type: "object",
  properties: {
    mapping: { type: "array", items: { type: "object", properties: { design: str, where: str }, required: ["design", "where"] } },
    concerns: {
      type: "array",
      items: { type: "object", properties: { id: str, text: str, evidence: str, proposal: str }, required: ["id", "text", "evidence", "proposal"] },
    },
    risks: { type: "array", items: { type: "object", properties: { id: str, text: str, guard: str }, required: ["id", "text", "guard"] } },
    doubts: { type: "array", items: { type: "object", properties: { doubt: str, answer: str }, required: ["doubt", "answer"] } },
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: { id: str, title: str, detail: str, files: strs, acs: strs, design: strs, proof: str },
        required: ["id", "title", "detail", "files", "acs", "design", "proof"],
      },
    },
    coverage: { type: "array", items: { type: "object", properties: { ac: str, tasks: strs, proof: str }, required: ["ac", "tasks", "proof"] } },
    summary: str,
  },
  required: ["mapping", "concerns", "risks", "doubts", "tasks", "coverage", "summary"],
};

export const TASK_RESULT_SCHEMA = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["done", "deviation", "failed"] },
    summary: str,
    why: str,
    proof: { type: "object", properties: { command: str, passed: { type: "boolean" }, output: str }, required: ["command", "passed"] },
    surprises: str,
    deviation: { type: "object", properties: { what: str, why: str, files: strs }, required: ["what", "why", "files"] },
  },
  required: ["status", "summary"],
};

export const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    steps: {
      type: "array",
      items: { type: "object", properties: { task: str, title: str, narration: str, files: strs }, required: ["task", "title", "narration", "files"] },
    },
    acTable: { type: "array", items: { type: "object", properties: { ac: str, status: str, evidence: str }, required: ["ac", "status", "evidence"] } },
    pr: { type: "object", properties: { title: str, body: str }, required: ["title", "body"] },
  },
  required: ["steps", "acTable", "pr"],
};

const RULES_READONLY = `You are working inside a guided workflow. The user owns the problem and the design; you reason on them.
You have read-only tools. Do not try to edit anything. Cite code as path:line.
Ignore code-reviews/ (other tasks' review worktrees) and .claude/ (workflow state): they are not the code under change.`;

export const specReviewPrompt = ({ spec, root }) => `${RULES_READONLY}

Stage 1 of 5: review the user's problem statement and acceptance criteria for the repository at ${root}.
You may read the code to judge them. Do not propose a solution.

For every AC: is it testable, why (one line in "note"), and the concrete test or command that would prove it ("test").
If it is vague, give a better wording in "rewording" (keep the user's intent).
"gaps": things the problem implies that no AC covers, and missing non-goals or constraints. Keep each one line.
"summary": two lines at most.

Then propose a revision the user will review as a diff and accept or revert change by change:
- "revised": the whole spec as Markdown WITHOUT the front matter (start at the "# " title). Keep the user's wording wherever
  it is already clear. Rewrite vague ACs as Given/when/then; add ACs for the gaps you found; fill every remaining
  <placeholder> (problem, non-goals, constraints) from the title, the problem and what you learn in the code.
  Keep existing AC ids; new ones take the next number. Still no solution: say what must be true, not how.
- "changes": one entry per edit: where (section or AC id), what you changed, and why. Empty if nothing needs changing.

=== 01-spec.md ===
${spec}`;

export const designCheckPrompt = ({ spec, design }) => `${RULES_READONLY}

Stage 2 of 5: completeness check of the USER's design. Do not critique the approach (that is stage 3) and do not rewrite it.
Check only: every D-n is a concrete choice (a place, mechanism or pattern), not a goal; Code practice says how tests are run;
Files I expect to change is filled, or the user said "you find them". List each gap as {item, issue}.

Then propose a revision the user will review as a diff and accept or revert change by change:
- "revised": the whole design as Markdown WITHOUT the front matter. Keep every line the user wrote unless it is a gap;
  fill ONLY the gaps (e.g. turn a goal into a concrete choice at path:line, add the test command from the repo, list files).
  Do not change their approach.
- "changes": one entry per edit: where, what, why. Empty if the design is complete.

=== 01-spec.md ===
${spec}

=== 02-design.md ===
${design}`;

export const designDraftPrompt = ({ spec, design, sketches, root }) => `${RULES_READONLY}

Stage 2 of 5, drafted by you: the user asked you to write the design from your own reading of the spec and the code at ${root}.
They will review it as a diff and accept or revert each change, so make every choice explicit and easy to judge.
Read the code the spec touches first. Follow the repository's own conventions.

Fill the design template:
- Hypothesis: why the problem happens or what the solution hinges on, with evidence (path:line).
- Approach: the mechanism, in a short paragraph.
- Design choices D-1, D-2, ...: each a concrete choice (a place, a mechanism or a pattern) at path:line, with one clause of why.
  Prefer the smallest change that meets every AC. Name the alternative you rejected when it is a close call.
- Code practice: Follow / Avoid from the repo's conventions; Tests: where tests go and the exact command.
- Files I expect to change: repo-relative paths with why.
- Open doubts: what you could not settle from the code.
Anything the user already wrote (not template placeholders) is THEIR decision: keep it and build around it.

- "revised": the whole design as Markdown WITHOUT the front matter (start at "# Design: ...").
- "changes": one entry per section or D-n you wrote or changed: where, what, why.
- "summary": two lines at most.

=== 01-spec.md ===
${spec}

=== 02-design.md (current) ===
${design}
${sketches ? `
=== the user's code sketches ===
${sketches}` : ""}`;

export const planPrompt = ({ spec, design, sketches, previous, decisions }) => `${RULES_READONLY}

Stage 3 of 5: turn the user's design into a plan they can approve item by item.
Read the spec and design in full, then the code they touch.

- mapping: for each D-n, the real files, functions and types it touches, with path:line.
- concerns (C-n): only where you disagree with the design, with evidence (path:line) and a proposal. The user's design wins ties:
  your tasks must follow the design as written, NOT your proposals. Empty list is fine.
- risks (R-n) with how the plan guards against each.
- doubts: answers to the design's open doubts, with evidence.
- tasks (T-n): small, independently reviewable steps, in build order. Each names the exact files it changes (repo-relative paths,
  new files included), the ACs it serves, the D-n it implements, and its proof (a test name or a command).
- coverage: every AC; an AC with no task or proof must still appear with tasks [] and proof "MISSING".
${previous ? `
This is a REVISION. The previous plan and the user's decisions follow.
- Items decided "approve" (tasks) or "dismiss" (concerns): return them exactly as they were, same id and content.
- Items decided "reject" or "modify": revise exactly those, following the user's note. A rejected task may be removed or replaced.
- Concerns decided "accept": change the affected tasks to apply the proposal, and return that concern unchanged.
- Keep ids stable; new items get the next free number.

=== previous plan (JSON) ===
${JSON.stringify(previous, null, 2)}

=== decisions ===
${JSON.stringify(decisions, null, 2)}
` : ""}
=== 01-spec.md ===
${spec}

=== 02-design.md ===
${design}
${sketches ? `\n=== the user's code sketches ===\n${sketches}` : ""}`;

export const taskPrompt = ({ spec, design, plan, task, allowed, note, deviations }) => `You are building ONE task of an approved plan, in a git worktree (your working directory).
The approved plan is a contract. Build exactly this task, nothing more.

Rules:
- Edit only these files (paths relative to the working directory): ${allowed.join(", ") || "(none)"}.
  A hook blocks edits to any other file. Small mechanical fallout inside those files is fine.
- Stop WITHOUT editing and return status "deviation" if you would need to: touch another file, change the approach of a
  design choice, add a dependency, skip or weaken the proof, or add work no task covers. Say what, why and which files.
- Run the task's proof (${task.proof || "the project's tests"}) and report the command, whether it passed, and the key output lines.
- Do not commit, push, or change git state. Do not edit anything under .claude/.
- "summary": two lines on what changed. "why": one line tying it to the design choice. "surprises": anything unexpected, or "none".
${note ? `\nNote from the user for this task: ${note}\n` : ""}${deviations ? `\nApproved deviations you may now use:\n${deviations}\n` : ""}
=== THE TASK ===
${task.id}: ${task.title}
${task.detail}
Files: ${task.files.join(", ")}
Serves: ${task.acs.join(", ")} · Design: ${task.design.join(", ")} · Proof: ${task.proof}

=== whole plan, for context only ===
${plan.tasks.map((t) => `${t.id}: ${t.title} [${t.files.join(", ")}]`).join("\n")}

=== 01-spec.md ===
${spec}

=== 02-design.md ===
${design}`;

export const fixPrompt = ({ comments, allowed }) => `You are revising code in a git worktree (your working directory) after the user's review.
Address each comment below, keeping each change to what the comment asks. Edit only: ${allowed.join(", ")}.
If a comment needs another file or a change of approach, do not edit; return status "deviation" and say so.
Do not commit or change git state. Run the relevant proof and report it.

${comments.map((c) => `#${c.id} ${c.file}:${c.line}\n> ${c.code || ""}\n${c.text}`).join("\n\n")}`;

export const reviewPrompt = ({ spec, plan, log, diffstat }) => `You are preparing the review of a finished build in a git worktree (your working directory). Read-only.

1. steps: a walkthrough the user will play one step at a time, one step per task in build order. "narration": 3 to 5 plain
   sentences on what changed, where, and why (tie it to the design choice). "files": the files to show for that step.
2. acTable: every AC with status "met", "partly" or "not met" and the evidence (test name and result, or path:line).
3. pr: a pull request title (under 70 characters) and body in Markdown: summary, changes by task, how it was tested,
   deviations. No marketing words.

=== 01-spec.md ===
${spec}

=== plan ===
${plan.tasks.map((t) => `${t.id}: ${t.title} (${t.acs.join(", ")})`).join("\n")}

=== build log ===
${log}

=== diff stat against base ===
${diffstat}`;

// Added to an ask on a task's sketch board (server/api.js), so Claude draws and reasons with the task in mind.
export const boardTaskPrompt = ({ title, root, stage, waiting, spec, design, plan, proposals }) => `
TASK BOARD. This board is the sketch board of the guided task "${title}" in the repository ${root}.
The task is at the ${stage} stage (waiting on the user: ${waiting}).${proposals.length ? ` A revision of ${proposals.join(" and ")} is already waiting for their review.` : ""}
The user sketches their hypothesis, design and plan here; read their drawings against the task's documents below,
and when you draw, use the real names from the code (files, functions, types) and the task's ids (AC-n, D-n, T-n).
You can read the repository; ignore code-reviews/ and .claude/.

You cannot edit the task's documents, but you can PROPOSE a revision the user reviews as a diff in the Tasks view.
Do it when the user asks to update, apply, sync or write the spec or design from the board (or it is plainly what
they want): put the WHOLE revised document as Markdown, without front matter, in
<task-proposal doc="design" summary="one line on what changed">...</task-proposal> (doc="spec" for the spec).
Keep everything the user wrote that the board does not change. At most one per document. In the card, say that
the revision is waiting for them in the Tasks view; never say the document itself changed.

=== 01-spec.md ===
${spec}

=== 02-design.md ===
${design}

=== plan (task [decision]) ===
${plan}
`;
