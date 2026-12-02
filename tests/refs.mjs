// Every place margin shows Claude's output links its code refs: a fake Claude puts a ref to main.rs in every
// field, and each one is clicked and must open vaayu at that line in a new terminal.
// Needs a Chromium (CHROMIUM=path, or Edge/Chrome installed) and vaayu on PATH. Run: npm run build && node tests/refs.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { startServer } from "./server.mjs";

const exe = process.env.CHROMIUM || [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/chromium", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((f) => fs.existsSync(f));

const temp = fs.mkdtempSync(path.join(tmpdir(), "margin-refs-test-"));
const repo = path.join(temp, "repo");
fs.mkdirSync(repo);
fs.writeFileSync(path.join(repo, "main.rs"), 'fn main() {\n    println!("hi");\n}\n// end\n');
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
git("init", "-q", "-b", "main");
git("add", ".");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");

// The fake Claude: Tasks runs (with a JSON schema) get structured output citing main.rs in every field; a board
// ask streams a Read of main.rs (shown as the run's status) and answers after a pause.
const fake = path.join(temp, "claude.cjs");
fs.writeFileSync(fake, `
const fs = require("node:fs");
const args = process.argv.slice(2);
const R = (n) => "main.rs:" + n;
(async () => {
  let input = "";
  for await (const part of process.stdin) input += part;
  const i = args.indexOf("--json-schema");
  if (i >= 0) {
    const p = JSON.parse(args[i + 1]).properties || {};
    let out;
    if (p.relevant) out = { relevant: [], followUpOf: null, reason: "none" };
    else if (p.revised) out = { acs: [], gaps: [], issues: [], complete: true, summary: "Revised, see " + R(2),
      revised: input.includes("AC-1") ? "# Fix " + R(2) + "\\n\\n## Acceptance criteria\\n\\n- **AC-1:** Given " + R(2) + ", when run, then it prints hi.\\n" : "x",
      changes: [{ where: R(2), what: "cite " + R(2), why: "because of " + R(3) }] };
    else if (p.tasks) out = { mapping: [{ design: "D-1", where: R(2) }], summary: "The plan touches " + R(2) + ".",
      concerns: [{ id: "C-1", text: "Concern about " + R(2), evidence: "seen at " + R(3), proposal: "move it to " + R(2) }],
      risks: [], doubts: [],
      tasks: [{ id: "T-1", title: "Edit " + R(2), detail: "Change the print at " + R(2), files: ["main.rs"], acs: ["AC-1"], design: ["D-1"], proof: "grep hi " + R(2) }],
      coverage: [{ ac: "AC-1", tasks: ["T-1"], proof: "grep" }] };
    else if (p.status) {
      fs.writeFileSync("main.rs", 'fn main() {\\n    println!("hi there");\\n}\\n// end\\n');
      out = { status: "done", summary: "Changed " + R(2), why: "the AC asks for it at " + R(2), surprises: "none besides " + R(3),
        proof: { command: "grep hi " + R(2), passed: true, output: "found at " + R(2) } };
    } else if (p.steps) out = { steps: [{ task: "T-1", title: "The print at " + R(2), narration: "First look at " + R(2) + ".", files: ["main.rs"] }],
      acTable: [{ ac: "AC-1", status: "met", evidence: "the print at " + R(2) }], pr: { title: "Fix " + R(2), body: "Changes " + R(2) + "." } };
    else out = { acs: [], gaps: [], summary: "ok" };
    console.log(JSON.stringify({ type: "result", result: "", structured_output: out, total_cost_usd: 0 }));
    return;
  }
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: require("node:path").join(process.cwd(), "main.rs"), offset: 2 } }] } }));
  await new Promise((r) => setTimeout(r, 25000));
  console.log(JSON.stringify({ type: "result", result: "<answer>The fix is at " + R(2) + ".</answer>", total_cost_usd: 0 }));
})();
`);

const server = await startServer({ CLAUDE_BIN: fake, WHITEBOARD_FALLBACK: "none" });
const browser = await chromium.launch({ executablePath: exe });
const J = (method, body) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify({ project: repo, ...body }) });
const call = async (url, opts) => {
  const r = await fetch(server.url + url, opts);
  const d = await r.json();
  if (!r.ok) throw new Error(`${url}: ${d.error}`);
  return d;
};
try {
  const info = await call("/api/terminal/info");
  if (!info.vaayu) { console.log("- vaayu isn't installed: skipped"); process.exit(0); }

  // ---------------------------------------------------------------- a task through every stage
  const { slug } = await call("/api/tasks", J("POST", { title: "Fix main.rs:2" }));
  const get = () => call(`/api/tasks/${slug}?project=${encodeURIComponent(repo)}`);
  // Waits until the task is in the given state with no run going.
  const until = async (ok, what) => { for (let i = 0; i < 300; i++) { const t = await get(); if (!t.run && ok(t)) return t; await new Promise((r) => setTimeout(r, 100)); } throw new Error(`${what} did not finish`); };
  let t = await get();
  await call(`/api/tasks/${slug}/doc`, J("PUT", { name: "spec", content: t.spec.replace(/- \*\*AC-1:\*\*.*/, "- **AC-1:** Given main.rs:2, when run, then it prints hi.") }));
  await call(`/api/tasks/${slug}/doc`, J("PUT", { name: "design", content: t.design.replace(/(## Design choices[^\n]*\n)/i, "$1\n- **D-1:** Print from main.rs:2.\n") }));
  await call(`/api/tasks/${slug}/run`, J("POST", { kind: "spec-review" }));
  t = await until((x) => x.proposals?.spec, "the spec review");
  assert.ok(t.proposals.spec, "the spec review left a proposal");

  // ---------------------------------------------------------------- the browser
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await context.addInitScript((dir) => localStorage.setItem("whiteboard.cwd.refs", JSON.stringify(dir)), repo);
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  const screen = () => page.evaluate(() => document.querySelector(".mterm-view:not([style*='none']) .xterm-rows")?.innerText || "");
  const waitFor = async (re, ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (re.test(await screen())) return; await page.waitForTimeout(200); }
    throw new Error(`terminal never showed ${re}:\n${await screen()}`);
  };
  let checked = 0;
  /** Clicks the ref, expects vaayu on main.rs at that line in a new terminal, then quits it and closes the tab. */
  const opens = async (what, locator, line = 2) => {
    const link = locator.first();
    await link.waitFor({ timeout: 15000 }).catch(() => { throw new Error(`no link: ${what}`); });
    const before = await page.locator(".mterm-tab").count();
    await link.click();
    await page.waitForFunction(({ n, line }) => document.querySelectorAll(".mterm-tab").length === n + 1 &&
      new RegExp(`main\\.rs:${line}$`).test(document.querySelector(".mterm-tab.on .mterm-tab-name")?.textContent || ""), { n: before, line }, { timeout: 15000 })
      .catch(() => { throw new Error(`no vaayu terminal opened: ${what}`); });
    await waitFor(new RegExp(`\\b${line}:\\d+\\b`));
    await page.keyboard.type(":qa!");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !/^vaayu/.test(document.querySelector(".mterm-tab.on .mterm-tab-name")?.textContent || "vaayu"), null, { timeout: 15000 });
    await page.locator(".mterm-tab.on .mterm-x").click({ force: true });
    await page.waitForFunction((n) => document.querySelectorAll(".mterm-tab").length === n, before);
    checked++;
    console.log(`✓ ${what}`);
  };

  // ---- Tasks view
  await page.goto(`${server.url}/?view=tasks&project=${encodeURIComponent(repo)}&task=${slug}`);
  await page.waitForSelector(".gw-lanes");
  await opens("task title in the task picker", page.locator(".gw-picker-cur .code-ref"));
  await page.click(".gw-picker-caret");
  await opens("task title in the picker's list", page.locator(".gw-picker-opt .code-ref"));
  await opens("spec card (AC)", page.locator("#lane-spec .gw-card-text .code-ref"));
  await opens("spec proposal summary", page.locator("[data-id='proposal-spec'] .code-ref"));
  await page.click("[data-id='proposal-spec'] button:has-text('Review diff')");
  await opens("proposed change: where", page.locator(".gw-change b .code-ref"));
  await opens("proposed change: what", page.locator(".gw-change > .code-ref"));
  await opens("proposed change: why", page.locator(".gw-change .gw-muted .code-ref"), 3);
  await call(`/api/tasks/${slug}/proposal`, J("POST", { doc: "spec", action: "discard" }));
  await page.waitForSelector("[data-id='proposal-spec']", { state: "detached" });

  await call(`/api/tasks/${slug}/status`, J("POST", { doc: "spec", status: "ready" }));
  await call(`/api/tasks/${slug}/status`, J("POST", { doc: "design", status: "ready" }));
  await call(`/api/tasks/${slug}/run`, J("POST", { kind: "plan" }));
  await until((x) => x.state.plan, "the plan");
  await page.waitForSelector("#lane-plan .gw-card");
  await opens("design card", page.locator("#lane-design .gw-card-text .code-ref"));
  await page.locator("#lane-design .gw-card .gw-card-top").first().click();
  await opens("inspector: where a design choice lands", page.locator(".gw-note:has-text('Where it lands') .code-ref"));
  await opens("plan summary", page.locator("#lane-plan p.gw-hint .code-ref"));
  await opens("plan task card", page.locator("#lane-plan .gw-card:has-text('T-1') .gw-card-text .code-ref"));
  await page.locator("#lane-plan .gw-card:has-text('T-1') .gw-card-top").click();
  await opens("inspector: task title", page.locator(".gw-side p b .code-ref"));
  await opens("inspector: task detail", page.locator(".gw-side p:not(:has(b)) .code-ref"));
  await opens("inspector: task proof", page.locator(".gw-kv:has-text('Proof') code .code-ref"));
  await opens("concern card", page.locator("#lane-plan .concern .gw-card-text .code-ref"));
  await page.locator("#lane-plan .concern .gw-card-top").click();
  await opens("inspector: concern evidence", page.locator(".gw-kv:has-text('Evidence') .code-ref"), 3);
  await opens("inspector: concern proposal", page.locator(".gw-kv:has-text('Proposal') .code-ref"));

  await call(`/api/tasks/${slug}/decide-all`, J("POST", {}));
  await call(`/api/tasks/${slug}/decide`, J("POST", { id: "C-1", decision: "dismiss" }));
  await call(`/api/tasks/${slug}/worktree`, J("POST", {}));
  await call(`/api/tasks/${slug}/run`, J("POST", { kind: "build" }));
  t = await until((x) => x.state.build.status === "done" && !x.run, "the build");
  await page.waitForSelector("#lane-build .gw-card .gw-chip:has-text('done')");
  await opens("build task card", page.locator("#lane-build .gw-card-text .code-ref"));
  await page.locator("#lane-build .gw-card .gw-card-top").first().click();
  await opens("inspector: what changed", page.locator(".gw-side div:has(> b:has-text('What changed')) .code-ref"));
  await opens("inspector: why", page.locator(".gw-side div:has(> b:has-text('Why:')) .code-ref"));
  await opens("inspector: proof command", page.locator(".gw-side div:has(> b:has-text('Proof:')) code .code-ref"));
  await opens("inspector: proof output", page.locator(".gw-side pre.gw-pre .code-ref"));
  await opens("inspector: surprises", page.locator(".gw-side div:has(> b:has-text('Surprises')) .code-ref"), 3);
  await page.locator(".gw-log-head").click().catch(() => {});
  if (!(await page.locator(".gw-log-body").count())) await page.locator(".gw-log-head").click();
  await opens("activity log", page.locator(".gw-log-body .code-ref"));

  await call(`/api/tasks/${slug}/run`, J("POST", { kind: "review" }));
  await until((x) => x.state.review.pr, "the review");
  await page.waitForSelector("#lane-review .gw-player");
  await page.click("#lane-review .gw-player button:has-text('Start')");
  await opens("walkthrough step title", page.locator(".gw-step b .code-ref"));
  await opens("walkthrough narration", page.locator(".gw-step p .code-ref"));
  await opens("acceptance evidence", page.locator(".gw-ac .code-ref"));
  await opens("PR draft card", page.locator("#lane-review .gw-card:has-text('PR draft') .code-ref"));
  await page.locator("#lane-review .gw-card:has-text('PR draft') .gw-card-top").click();
  await opens("PR draft text", page.locator(".gw-side pre.gw-pre .code-ref"));

  await call(`/api/tasks/${slug}/comments`, J("POST", { file: "main.rs", line: 2, text: "Shorter, like main.rs:2" }));
  await call(`/api/tasks/${slug}/run`, J("POST", { kind: "fix" }));
  await until((x) => x.state.review.comments[0]?.reply, "the fix");
  await page.waitForSelector("#lane-review .gw-card-meta:has-text('↳')");
  await opens("review comment's line", page.locator("#lane-review .gw-card-top .code-ref"));
  await opens("review comment text", page.locator("#lane-review .gw-card:has-text('#1') .gw-card-text .code-ref"));
  await opens("Claude's reply to a review comment", page.locator("#lane-review .gw-card-meta:has-text('↳') .code-ref"));

  // ---- the board
  const thread = { id: "c1", elementIds: ["w1"], anchor: { x: 600, y: 120 }, label: "box", createdAt: 1, resolved: false, cwd: repo,
    messages: [{ id: "m1", author: "claude", text: "A long reply that only fits in part in the panel's preview, so it is cut around here at main.rs:2 and goes on.", at: 1 }] };
  const box = {
    type: "rectangle", id: "w1", x: 100, y: 100, width: 200, height: 80, angle: 0, strokeColor: "#6741d9", backgroundColor: "transparent",
    fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 0, opacity: 100, groupIds: [], frameId: null, roundness: null,
    seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
    customData: { claude: true, askId: "walk1", role: "diagram", step: 1, cwd: repo, narration: [{ step: 1, say: "Start at main.rs:2." }] },
  };
  const proposal = { id: "p1", askId: "a1", source: "ask", commands: [{ do: "rename", target: "R1", text: "main.rs:2" }], regions: {}, aliases: {}, targets: [],
    lines: [{ kind: "text", text: "Rename R1 for main.rs:2", detail: "→ “see main.rs:3”" }], state: ["pending"] };
  const put = await fetch(`${server.url}/api/board?name=refs`, { method: "PUT", headers: { "If-None-Match": "*" },
    body: JSON.stringify({ type: "excalidraw", version: 2, elements: [box], appState: {}, files: {}, comments: [thread], proposals: [proposal] }) });
  assert.equal(put.status, 200);
  await page.goto(`${server.url}/?board=refs`);
  await page.waitForSelector(".excalidraw");

  await opens("suggested edit", page.locator(".proposals .prop-list .grow > .code-ref"));
  await opens("suggested edit's detail", page.locator(".proposals .prop-list .muted .code-ref"), 3);
  await page.click(".comments-btn");
  await opens("comments panel preview", page.locator(".thread-row .row-text .code-ref"));
  await page.click(".comments-btn").catch(() => {});

  await page.evaluate(() => window.excalidrawAPI.updateScene({ appState: { selectedElementIds: { w1: true } } }));
  await page.click(".sel-bar button:has-text('Play steps')");
  await opens("walkthrough narration on the board", page.locator(".step-player .code-ref"));
  await page.click(".step-player button:has-text('Show all')").catch(() => {});

  // A real ask: its running status names the file Claude reads, then its answer card cites code.
  await page.evaluate(() => window.excalidrawAPI.updateScene({ appState: { selectedElementIds: {} } }));
  await page.click(".claude-caret");
  await page.fill(".claude-pop textarea", "Where is the print?");
  await page.click(".claude-pop .claude-btn");
  await opens("running ask status (the file Claude is reading)", page.locator(".run-status .code-ref"));
  await page.waitForSelector(".run-row", { state: "detached", timeout: 60000 });
  await page.evaluate(() => window.excalidrawAPI.scrollToContent(window.excalidrawAPI.getSceneElements().filter((e) => e.customData?.role === "text"), { fitToViewport: false }));
  await page.waitForTimeout(500);
  await opens("Claude's answer card on the board", page.locator(".ref-hot").last());

  console.log(`${checked} code refs, each opened in vaayu`);
} finally {
  await browser.close();
  await server.close();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
