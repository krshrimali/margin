// Built-in terminal: Ctrl+` opens a real shell, env is kept, resize/maximize work, it follows the theme,
// foreign pages can't use it, and code refs in Claude's output open vaayu in a new terminal.
// Needs a Chromium (CHROMIUM=path, or Edge/Chrome installed). Run: npm run build && node tests/terminal.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { startServer } from "./server.mjs";

const REPO = path.resolve(".");
const exe = process.env.CHROMIUM || [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/chromium", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((f) => fs.existsSync(f));

const server = await startServer({ MARGIN_TEST_VAR: "kept-from-shell" });
const browser = await chromium.launch({ executablePath: exe });
// A scratch git repository: a script to run, and a guided task whose spec cites code.
const temp = fs.mkdtempSync(path.join(tmpdir(), "margin-term-test-"));
const repo = path.join(temp, "repo");
fs.mkdirSync(repo);
fs.writeFileSync(path.join(repo, "main.rs"), 'fn main() {\n    println!("hi");\n}\n');
fs.writeFileSync(path.join(repo, "script.cjs"), "console.log('script-ran', process.argv[2], process.env.MARGIN_TEST_VAR)\n");
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
git("init", "-q", "-b", "main");
git("add", ".");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
const fwd = (p) => p.replace(/\\/g, "/"); // every shell (fish, bash, PowerShell, cmd) takes forward slashes
try {
  // ---------------------------------------------------------------- HTTP and security
  const refs = await fetch(`${server.url}/api/terminal/refs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ base: [REPO], refs: ["src/App.jsx:12", "nope/missing.js:3"] }) }).then((r) => r.json());
  assert.equal(refs["src/App.jsx:12"].line, 12);
  assert.equal(refs["src/App.jsx:12"].root, REPO);
  assert.equal(refs["nope/missing.js:3"], null);
  const csrf = await fetch(`${server.url}/api/terminal/refs`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(csrf.status, 415, "only JSON requests");
  const foreign = await fetch(`${server.url}/api/terminal/info`, { headers: { origin: "https://evil.example" } });
  assert.equal(foreign.status, 403, "other origins are refused");
  const info = await fetch(`${server.url}/api/terminal/info`).then((r) => r.json());
  assert.ok(info.available, info.error);

  // A Claude card on a board, citing code in this repository.
  const card = {
    type: "text", id: "card1", x: 100, y: 100, width: 600, height: 60, angle: 0, strokeColor: "#6741d9", backgroundColor: "transparent",
    fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 0, opacity: 100, groupIds: [], frameId: null, roundness: null,
    seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
    text: "The fix is in src/App.jsx:12 (see it).", fontSize: 20, fontFamily: 6, textAlign: "left", verticalAlign: "top",
    containerId: null, originalText: "The fix is in src/App.jsx:12 (see it).", autoResize: true, lineHeight: 1.25,
    customData: { claude: true, role: "text", cwd: REPO },
  };
  // Claude's handwritten ink note (a text element in Excalifont) citing code…
  const note = { ...card, id: "note1", x: 100, y: 420, width: 300, height: 26, fontFamily: 5, customData: { claude: true, role: "ink", cwd: REPO },
    text: "see src/terminal.css:5", originalText: "see src/terminal.css:5" };
  // …and a narrow card whose long absolute path Excalidraw has to break across lines.
  const longRef = `${fwd(REPO)}/server/terminal.js:42`;
  const box = { ...card, type: "rectangle", id: "box1", x: 900, y: 120, width: 200, height: 160, text: undefined, originalText: undefined,
    boundElements: [{ type: "text", id: "boxText" }], customData: { claude: true, role: "holder", cwd: REPO } };
  delete box.text; delete box.originalText; delete box.fontSize; delete box.fontFamily; delete box.textAlign; delete box.verticalAlign; delete box.containerId; delete box.autoResize; delete box.lineHeight;
  const boxText = { ...card, id: "boxText", x: 905, y: 125, width: 190, height: 150, containerId: "box1", fontSize: 16, autoResize: true,
    // as Excalidraw stores a wrapped bound text: breaks in the middle of a word that doesn't fit
    text: `Fixed in\n${longRef.slice(0, 20)}\n${longRef.slice(20)}\ntoday.`, originalText: `Fixed in ${longRef} today.`, customData: { claude: true, role: "text", cwd: REPO } };
  // …and a comment thread where Claude cites code too.
  const thread = { id: "c1", elementIds: ["card1"], anchor: { x: 700, y: 100 }, label: "card", createdAt: 1, resolved: false, cwd: REPO,
    messages: [{ id: "m1", author: "claude", text: "Look at server/terminal.js:42 for it.", at: 1 }] };
  const put = await fetch(`${server.url}/api/board?name=refs`, { method: "PUT", headers: { "If-None-Match": "*" }, body: JSON.stringify({ type: "excalidraw", version: 2, elements: [card, note, box, boxText], appState: {}, files: {}, comments: [thread] }) });
  assert.equal(put.status, 200);

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error("pageerror:", e.message));
  // The page's own WebSocket from another origin is refused.
  const evil = await browser.newPage();
  await evil.goto("about:blank");
  const refused = await evil.evaluate((u) => new Promise((r) => { const ws = new WebSocket(u); ws.onopen = () => r("open"); ws.onerror = () => r("refused"); }), server.url.replace("http", "ws") + "/api/terminal/ws");
  assert.equal(refused, "refused");
  await evil.close();

  // ---------------------------------------------------------------- Ctrl+` opens a shell
  await page.goto(`${server.url}/?board=refs`);
  await page.waitForSelector(".excalidraw");
  await page.keyboard.press("Control+Backquote");
  await page.waitForSelector(".mterm .xterm-screen");
  const screen = () => page.evaluate(() => document.querySelector(".mterm-view:not([style*='none']) .xterm-rows")?.innerText || "");
  const waitFor = async (re, ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (re.test(await screen())) return; await page.waitForTimeout(250); }
    throw new Error(`terminal never showed ${re}:\n${await screen()}`);
  };
  await page.waitForTimeout(2500); // the shell's prompt
  await page.keyboard.type("echo margin-$MARGIN_TEST_VAR");
  await page.keyboard.press("Enter");
  await waitFor(/margin-kept-from-shell/);
  console.log("✓ Ctrl+` opens your shell; its environment is kept");

  // Scripts run as in any terminal, with your environment.
  await page.keyboard.type(`node ${fwd(path.join(repo, "script.cjs"))} from-margin`);
  await page.keyboard.press("Enter");
  await waitFor(/script-ran from-margin kept-from-shell/);
  // Ctrl+C (nothing selected) interrupts a running program.
  await page.keyboard.type(`node -e "setInterval(()=>{},1000)"`);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1500);
  await page.keyboard.press("Control+c");
  await page.waitForTimeout(800);
  await page.keyboard.type("echo after-interrupt");
  await page.keyboard.press("Enter");
  await waitFor(/^after-interrupt$/m);
  console.log("✓ runs scripts; Ctrl+C interrupts");

  // Ctrl+C copies the selection, Ctrl+V pastes.
  await page.evaluate(() => navigator.clipboard.writeText(""));
  const row = await page.locator(".mterm .xterm-rows > div", { hasText: /^after-interrupt\s*$/ }).last().boundingBox();
  await page.mouse.dblclick(row.x + 20, row.y + row.height / 2);
  await page.keyboard.press("Control+c");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "after-interrupt");
  await page.evaluate(() => navigator.clipboard.writeText("echo pasted-ok"));
  await page.keyboard.press("Control+v");
  await page.keyboard.press("Enter");
  await waitFor(/^pasted-ok$/m);
  console.log("✓ Ctrl+C copies a selection, Ctrl+V pastes");

  // The page above shrinks to make room for the panel.
  const { appH, termH } = await page.evaluate(() => ({ appH: document.querySelector(".app").getBoundingClientRect().height, termH: document.querySelector(".mterm").getBoundingClientRect().height }));
  assert.ok(Math.abs(appH + termH - 800) < 3, `board ${appH} + terminal ${termH} fill the window`);

  // Typing in the terminal doesn't reach the board's shortcuts ("r" would pick the rectangle tool).
  await page.keyboard.type("r");
  assert.notEqual(await page.evaluate(() => window.excalidrawAPI.getAppState().activeTool.type), "rectangle");
  await page.keyboard.press("Backspace");

  // ---------------------------------------------------------------- resize, maximize, theme, hide
  const bar = await page.locator(".mterm-resize").boundingBox();
  await page.mouse.move(bar.x + 200, bar.y + 4);
  await page.mouse.down();
  await page.mouse.move(bar.x + 200, bar.y - 150, { steps: 5 });
  await page.mouse.up();
  const taller = (await page.locator(".mterm").boundingBox()).height;
  assert.ok(Math.abs(taller - (termH + 150)) < 10, `dragged to ${taller}`);
  await page.click("button[title^='Maximize']");
  assert.equal((await page.locator(".mterm").boundingBox()).height, 800);
  await page.click("button[title^='Restore']");
  console.log("✓ resizable and maximizable");

  const bg = () => page.evaluate(() => getComputedStyle(document.querySelector(".mterm")).backgroundColor);
  assert.equal(await bg(), "rgb(255, 255, 255)");
  await page.evaluate(() => window.excalidrawAPI.updateScene({ appState: { theme: "dark" } }));
  await page.waitForTimeout(300);
  assert.equal(await bg(), "rgb(35, 35, 41)");

  await page.screenshot({ path: path.join(process.env.SHOTS || process.env.TEMP || "/tmp", "terminal-dark.png") });
  console.log("✓ follows margin's theme");
  await page.evaluate(() => window.excalidrawAPI.updateScene({ appState: { theme: "light" } }));

  await page.keyboard.press("Control+Backquote"); // focused → hides
  assert.equal(await page.locator(".mterm").isVisible(), false);
  await page.keyboard.press("Control+Backquote");
  assert.equal(await page.locator(".mterm").isVisible(), true);
  console.log("✓ Ctrl+` hides and shows it");

  // ---------------------------------------------------------------- reload reattaches
  await page.reload();
  await page.waitForSelector(".mterm .xterm-screen");
  await waitFor(/margin-kept-from-shell/);
  console.log("✓ the shell survives a reload");

  // ---------------------------------------------------------------- code refs open vaayu
  if (info.vaayu) {
    await page.keyboard.press("Control+Backquote"); // hide, so the card is clickable
    await page.waitForSelector(".ref-hot", { timeout: 10000 });
    await page.click(".ref-hot");
    await page.waitForFunction(() => document.querySelectorAll(".mterm-tab").length === 2);
    await waitFor(/useCallback|import/, 20000);
    await page.waitForTimeout(1500); // vaayu moves to line 12
    // vaayu's status line shows the cursor's line
    const shown = await screen();
    assert.match(shown, /\b12:\d+\b/, `vaayu is at line 12:\n${shown}`);
    await page.screenshot({ path: path.join(process.env.SHOTS || process.env.TEMP || "/tmp", "terminal-vaayu.png") });
    const tab = await page.locator(".mterm-tab.on .mterm-tab-name").innerText();
    assert.match(tab, /vaayu App\.jsx:12/);
    console.log("✓ a code ref on the board opens vaayu at the file in a new terminal");
    await page.keyboard.type(":qa!");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /fish|shell|bash|PowerShell|cmd|zsh/i.test(document.querySelector(".mterm-tab.on .mterm-tab-name")?.textContent || ""), null, { timeout: 15000 });
    console.log("✓ quitting vaayu leaves a shell in the project");
  } else console.log("- vaayu isn't installed: skipped the code-ref check");

  // An ink note's ref, and a ref Excalidraw broke across lines (one hotspot per piece, each opening the whole ref).
  if (info.vaayu) {
    await page.keyboard.press("Control+Backquote"); // hide
    await page.evaluate(() => window.excalidrawAPI.scrollToContent(undefined, { fitToContent: true }));
    await page.waitForTimeout(500);
    const wrapped = await page.evaluate(() => {
      const t = window.excalidrawAPI.getSceneElements().find((x) => x.id === "boxText");
      return t.text;
    });
    assert.ok(!wrapped.split("\n").some((l) => l.includes("terminal.js:42") && l.includes("Fixed")), `the path is wrapped:\n${wrapped}`);
    const hots = await page.locator(".ref-hot").count();
    assert.ok(hots >= 4, `hotspots: card 1, note 1, wrapped path ≥2 (got ${hots})`);
    const before = await page.locator(".mterm-tab").count();
    await page.locator(".ref-hot").last().click(); // the wrapped path's last piece
    await page.waitForFunction((n) => document.querySelectorAll(".mterm-tab").length === n + 1, before);
    await page.waitForFunction(() => /terminal\.js:42/.test(document.querySelector(".mterm-tab.on .mterm-tab-name")?.textContent || ""));
    await waitFor(/\b42:\d+\b/, 20000);
    console.log("✓ a path Excalidraw wrapped across lines is still one link");
    await page.keyboard.press("Control+Backquote");
    const noteHot = await page.evaluate(() => {
      const t = window.excalidrawAPI.getSceneElements().find((x) => x.id === "note1");
      const a = window.excalidrawAPI.getAppState();
      const y = (t.y + a.scrollY) * a.zoom.value + (a.offsetTop || 0);
      const el = [...document.querySelectorAll(".ref-hot")].find((h) => Math.abs(h.getBoundingClientRect().top - y) < 4);
      if (!el) return null;
      el.click();
      return true;
    });
    assert.ok(noteHot, "the ink note's ref has a hotspot");
    await page.waitForFunction(() => /terminal\.css:5/.test(document.querySelector(".mterm-tab.on .mterm-tab-name")?.textContent || ""));
    await waitFor(/\b5:\d+\b/, 20000);
    console.log("✓ a code ref in Claude's ink note opens vaayu");
  }

  // Code refs in a comment thread are links too.
  if (info.vaayu) {
    await page.keyboard.press("Control+Backquote");
    await page.click(".pin");
    await page.click(".msg-text .code-ref");
    await page.waitForFunction(() => /terminal\.js:42/.test(document.querySelector(".mterm-tab.on .mterm-tab-name")?.textContent || ""));
    await waitFor(/\b42:\d+\b/, 20000);
    console.log("✓ a code ref in a comment thread opens vaayu at that line");
  }

  // The terminals follow you to the Tasks view, and code refs there are links too.
  const J = (method, body) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify({ project: repo, ...body }) });
  const { slug } = await fetch(`${server.url}/api/tasks`, J("POST", { title: "Greet" })).then((r) => r.json());
  const task = await fetch(`${server.url}/api/tasks/${slug}?project=${encodeURIComponent(repo)}`).then((r) => r.json());
  const spec = task.spec.replace(/- \*\*AC-1:\*\*.*/, "- **AC-1:** Given main.rs:2, when run, then it prints hi.");
  assert.equal((await fetch(`${server.url}/api/tasks/${slug}/doc`, J("PUT", { name: "spec", content: spec }))).status, 200);
  const count = await page.locator(".mterm-tab").count();
  await page.goto(`${server.url}/?view=tasks&project=${encodeURIComponent(repo)}&task=${slug}`);
  await page.waitForSelector(".mterm .xterm-screen");
  assert.equal(await page.locator(".mterm-tab").count(), count);
  console.log("✓ terminals carry over to the Tasks view");
  if (info.vaayu) {
    await page.keyboard.press("Control+Backquote"); // hide
    await page.click("#lane-spec .code-ref");
    await page.waitForFunction(() => /main.rs:2/.test(document.querySelector(".mterm-tab.on .mterm-tab-name")?.textContent || ""));
    await waitFor(/println/, 20000);
    await waitFor(/\b2:\d+\b/, 10000);
    console.log("✓ a code ref in a Tasks card opens vaayu at that line");
    await page.keyboard.press("Control+Backquote"); // focused → hide
    // Ctrl+click in the editor (the spec doc)
    await page.click("#lane-spec button:has-text('Edit spec')");
    const before = await page.locator(".mterm-tab").count();
    const cmRef = page.locator(".gw-cm .cm-ref", { hasText: "main.rs:2" }).first();
    await cmRef.waitFor({ timeout: 10000 });
    await cmRef.click({ modifiers: ["Control"] });
    await page.waitForFunction((n) => document.querySelectorAll(".mterm-tab").length === n + 1, before);
    await waitFor(/println/, 20000);
    console.log("✓ Ctrl+click on a code ref in the Tasks editor opens vaayu");
  }

  // Killing every terminal closes the panel.
  while (await page.locator(".mterm-x").count()) await page.locator(".mterm-x").first().click({ force: true });
  await page.waitForFunction(() => !document.querySelector(".mterm"));
  console.log("✓ ✕ kills terminals");
  await page.close();
} finally {
  await browser.close();
  await server.close();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
