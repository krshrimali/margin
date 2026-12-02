# Whiteboard ✦ Claude

A local whiteboard built on Excalidraw, with calligraphy pens and an **Ask Claude** button. Claude looks at what you drew
and writes its answer on the board, in empty space next to your content. It never draws over your content.

## Run

```sh
npm install        # also patches Excalidraw's pen renderer and copies its fonts locally
npm start          # builds the app, then serves it at http://127.0.0.1:3311
# or: npm run dev  # Vite dev server with hot reload at http://127.0.0.1:5173 (the API is built in)
```

## Terminal (Ctrl+`)

A built-in terminal, like VS Code's, on the whiteboard and in the Tasks view.

- **Ctrl+`** opens it (it starts a terminal if there is none), focuses it, or hides it when it has focus.
  **Ctrl+Shift+`** (or **＋**) opens another one. **▾** next to ＋ starts a specific shell.
- **Your shell, with your environment.** On Windows the terminal starts Windows Terminal's default profile (for
  example fish under MSYS2), else PowerShell. The other profiles, PowerShell, Command Prompt and Git Bash are
  under ▾. Elsewhere it starts `$SHELL` as a login shell. Your profile is loaded and the environment margin was
  started with is passed on, minus what npm adds (`npm_*`, `node_modules/.bin` on `PATH`). Set `MARGIN_SHELL` to
  pick the shell yourself (a command line, e.g. `pwsh -NoLogo`). The font is the profile's font if it has one.
- **Resize** by dragging the panel's top edge. **⤢** (or a double-click on the bar) maximizes the panel to fill the
  window; **⤡** restores it. **⌄** hides it. The page above shrinks to make room, so nothing is covered.
- Colours follow margin's light or dark theme (the board's theme on the whiteboard, the OS setting in Tasks).
- Shells keep running while the panel is hidden, and across reloads and switches between the board and Tasks:
  the page reattaches and replays recent output. **✕** on a tab kills that shell and everything it started.
  A terminal no page is attached to is stopped after 30 minutes (`MARGIN_TERMINAL_IDLE_MS`).
- Ctrl+C copies when text is selected (otherwise it interrupts) and Ctrl+V pastes. Keys typed in the terminal never
  trigger margin's or Excalidraw's shortcuts, so e.g. Ctrl+S reaches vim or vaayu. URLs in the output open in a browser tab.
- Only margin's own page can use the terminal: other origins are refused, and it listens on 127.0.0.1 only.

**Code refs open in vaayu.** Any `path:line` that Claude writes (and that names a file on this machine) is a
link. That includes `src/a.js:12`, `src/a.js:12-20`, `a.rs:7`, `b.ts#L4` and absolute paths. Click it to open a new
terminal running [vaayu](https://github.com/krshrimali/vaayu) on that file at that line, started in the file's
project (its git root). Quitting vaayu leaves you in your shell in that project.
- On the board: the refs in Claude's cards, drawings and diagram labels, and in its handwritten ink notes, are
  underlined. A path the card wrapped across lines is still one link. Click one.
- Comment threads and the comments panel, walkthrough steps, suggested edits, and the running-ask status (it
  names the file Claude is reading) also link refs: click one.
- In the Tasks view, refs link in the task picker, every card, the inspector, proposals and their changes,
  proofs and their output, the walkthrough, the AC table, the PR draft, review comments and Claude's replies,
  gate reasons, errors and the activity log: click one.
- In the Tasks editor (spec, design, plan): **Ctrl+click** one.

Relative refs are looked up in the folder Claude ran in, the board's project folder (or the Tasks repository
and its worktree), then your home folder. Set `VAAYU_BIN` if vaayu isn't on `PATH`.

## Guided tasks (☰ → *Guided tasks…*, or `/?view=tasks`)

Steer Claude toward *your* solution, then see exactly what it built. Open a git repository and create a task; the
view has a status strip (what stage you're in and what is waiting on you), five lanes, an editor on the right and
an activity log at the bottom.

1. **Spec.** Write the problem and acceptance criteria (`- **AC-1:** Given…, when…, then…`) in the editor.
   You can also write only a title and a problem. *✦ Draft with Claude* / *✦ Review & revise* has Claude mark
   each AC testable or vague and propose a revised spec: vague ACs rewritten, missing ACs, non-goals and
   constraints filled in from the code, and anything only you can decide marked `[decision needed]`. The
   revision opens as a diff (your doc left, Claude's right) with the reason for each change; press ↶ on a
   change to reject it, edit the right side, then *Accept*. Nothing reaches your spec until you do. You mark
   the spec ready.
2. **Design.** Your hypothesis, design choices (`- **D-1:** …`), code practice and the files you expect to touch.
   Add **code sketches** (types, signatures) in the editor, **browse the repo** and 📌 pin lines into the design,
   or **open a worktree** and write real code before the build. Sketch it by hand on the task's own board (see
   *Sketch board* below). *✦ Draft with Claude* writes the whole design
   from its own reading of the code (keeping anything you wrote), and *Check gaps* fills only the gaps. Both
   come back as the same reviewable diff.
3. **Plan.** Claude maps every design choice onto the code (`path:line`), lists concerns with evidence, risks, and
   small tasks tied to ACs, each with its files and proof. Decide every card: tasks *Approve / Modify / Reject*,
   concerns *Accept / Keep my design / Modify* (with a note). *Approve N pending* approves every undecided task at once. *Revise plan* changes only what you rejected,
   modified or accepted; approved items stay exactly as they were.
4. **Build.** Enabled only when every item is decided. Claude builds one task at a time in
   `code-reviews/<task>/` (a git worktree; nothing is committed). A PreToolUse hook (`server/gw-gate.mjs`) refuses
   any edit while something is unapproved or outside the task's files. When Claude needs to leave the plan it
   stops and raises a **DEV-n** card; approve or reject it and resume. Each finished task records its own diff.
5. **Review.** Click a task to see its diff. *Prepare walkthrough* gives a step-by-step narration (◀ ▶), an AC
   checklist and a PR draft. Select lines in a diff and comment, then *Fix comments* has Claude address them in the
   worktree. vaayu's `:worktrees` shows the same worktree.

**Sketch board.** Every task gets its own whiteboard (`task-<task>-<repo hash>`), opened in a new tab from
*✎ Sketch board* or the Design lane, which shows a thumbnail of it. It works both ways:

- *You draw, Claude reads.* Spec review, design draft, gap check and plan runs get the board as an image plus its
  text, shapes and arrows, and treat what you drew as part of your thinking. Untick *Claude reads the board* to
  leave it out.
- *Claude draws and edits.* *✦ Sketch the design* and *✦ Sketch the plan* open the board and have Claude draw
  there with the real names from the code. Every ask on a task board (Ask Claude, comments, selections) knows the
  task's spec, design and plan and starts in the repository, so Claude can review your drawing, mark it up with
  ink and edit shapes as on any board.
- *The board feeds the docs.* Ask on the board to "update the design from my sketch" (or the spec): Claude
  proposes a revision that waits in the Tasks view as the same reviewable diff. It never writes your docs.

Everything lives in `<repo>/.claude/work/<task>/` (`state.json` plus `01-spec.md`, `02-design.md`, Claude's `*.proposed.md` revisions, `sketches/`,
`03-plan.md`, `decisions.md`, `build-log.md`), and both `.claude/work/` and `code-reviews/` are added to
`.git/info/exclude`. The view updates live when those files change, so the terminal `/gw-*` skills from
[guided-agent-workflow](https://github.com/krshrimali/guided-agent-workflow) work on the same task. Hand edits to
`decisions.md` are read back. Claude stays read-only everywhere except the build and fix runs, which can write only
inside the task's worktree.

## Boards

Click the board name at the top left (or ☰ → *Boards…*) to see all your boards with thumbnails. From there you can
search, create a **new board**, open one, or **rename** (double-click the name), **duplicate** or **delete** a board.
Deleted boards are moved to `data/trash/`, not erased.

Boards save automatically. The dot next to the name shows the state (green: saved, orange: saving, red: the server
can't be reached). **Ctrl+S** saves immediately. Each board is a plain Excalidraw file at
`data/boards/<id>.excalidraw`, with its title and thumbnail beside it. The app reopens on the last board you used;
`?board=<id>` in the URL opens a specific one. To save to or open a file anywhere else, use ☰ → *Save to…* or *Open*.

## Pens (dock on the right, Alt+1…8)

Ballpoint, Fineliner, Fountain pen, Calligraphy nib, Brush, Pencil, Marker, Highlighter. Click ⚙ (or click the active pen
again) to change colour, size, opacity, nib angle, hairline width and pressure mix. Under *Advanced* you can also set
thinning, smoothing, stabilizer, start and end taper, easing and flat caps. Stylus pressure is used when a pen tablet is
present. With a mouse, speed can stand in for pressure. "Stylus draws, fingers pan" turns on palm rejection.
Strokes are native Excalidraw elements, so select, move, erase, undo and export all work on them.

## Ask Claude

- **✦ Ask Claude** (or **Ctrl+Enter**) uses the default scope, **Auto**: your selection if you have one, otherwise
  whatever you wrote or drew since Claude's last answer, plus the area around it. So you can write a question by hand
  (or circle something and add a note) and press Ctrl+Enter.
- **▾** lets you type a question and pick a scope: **Auto**, **Selection**, **Visible page** or **Whole board**.
  Click *Make default* to change what the main button uses.
- Each ask runs in two steps:
  1. **Pick context.** A fast model (Haiku) looks at your new ink and the list of every earlier answer on the board,
     including the labels in their diagrams. It picks the answers that are relevant, and notes when you're replying
     to a specific card.
  2. **Answer.** The main model gets the snapshots, the board structure and the full text of only those answers.
     When you're replying to a card, it continues a fork of that card's Claude session, so it has the whole thread.
- Text answers stream into a violet card placed in free space next to what they respond to. Drawing replies
  put the titled, editable visual first and a short caption below it. Typed asks also work on a blank board.
  Under the Ask button you can follow progress and cancel. Drawing replies show **Verifying drawing layout**
  while Margin measures the visual and selects a layout. The drawing then animates in place in free canvas space.
  Select a drawing and hover over **Regenerate** to see the model, effort, run time, and cost when available.
- **Claude's ink.** Claude can also mark up your drawing with a pen in its own violet, like a teacher marking a page:
  circles, underlines, ✓ and ✗, strike-throughs, brackets, braces, parens and angle brackets (on either side or as an enclosing pair), missing arrows (looped around the side) and short
  handwritten notes. To make this precise, the server sends Claude a third snapshot where your content is grouped
  into labelled regions (R1, R2… for your content, D1, D2… for the shapes of its diagrams, C1… for its cards). Claude refers to those labels, and the app
  draws the strokes with the same pen engine you use. Notes go in free space; marks sit on your content but on
  their own layer. **Alt+I** hides or shows the layer, and the ▾ menu can also clear it. Ink is undoable like
  anything else.
- **Model, effort and edits, per answer.** The ▾ menu, the selection toolbar's *Ask*, the context tray and every
  comment box have three pickers. **Model** (Default, Opus, Sonnet, Haiku, Fable) and **Effort** (Default, Low …
  Max) apply to that answer; *Default* means Claude Code's own default, and that's what they start at on each load.
  The model and effort used are shown in the card header and on comment replies. **Edits** (remembered):
  *Auto* lets Claude change your content when your request asks for a change, *Ask first* shows Claude's edits in a
  panel (bottom left) where you **Preview**, **Apply** (one undo step) or **Discard** them, and *Off* never
  changes your content; Claude marks it up with ink instead.
- **Selection toolbar.** Select anything and a small toolbar appears above it: **💬 Comment**, **✦ Ask** (type a
  question about just that) and **＋ Pick**.
- **Picking context from several places** (Alt+P, or *Pick*). Picked items get numbered dashed outlines and appear
  in the **Context** tray at the bottom, so you can pan elsewhere, pick more, and then *Ask* or *Comment* on all of
  them together. Each area is sent to Claude as its own focus image. *Auto* scope uses your picks when there are
  any. Click a chip to jump to it; ✕ removes it.
- **Auto scope**, in order: picked items → your selection → what you wrote since Claude's last answer *plus anything
  it points at or touches* (an arrow to a box, a circle around a word) → the visible page. Asking about "the whole
  board" or "everything" widens it to the whole board.
- **Comments.** Comment on any element, your content or Claude's (select it → 💬 Comment or Alt+C). Threads show
  as pins next to what they're about; 💬 next to the Ask button (Alt+M) lists them, with resolved ones hidden by
  default. Post a plain comment, or mention **@claude** / press **✦ Ask Claude** to get a reply in the thread.
  Claude sees the commented elements and the whole thread (it continues the same session on follow-ups), and if
  you ask it to draw, mark up or change something, it does that on the board next to the commented element. The
  reply shows a link to what it drew. Comments are saved in the board file.
- **Drawing.** Besides Mermaid diagrams (`<diagram>`), Claude can draw freeform with shapes (`<draw>`, see
  `src/draw.js`): rectangles, rounded boxes, pills, ellipses, circles, diamonds, parallelograms, cylinders
  (databases), documents, hexagons, subroutines, trapezoids, queues, clouds, people, sticky notes, speech bubbles,
  curly braces, square, round and angle brackets (single, paired or standalone), dashed group boxes, tables, ticks, crosses, stars, warnings and numbered badges,
  joined by straight, curved or elbow arrows that stay attached when you move things. Shapes are placed on a grid
  whose columns and rows grow to fit their labels and arrow labels. Colours come from Excalidraw's palette. Mermaid
  nodes like `[(DB)]`, `{{prep}}`, `[/io/]`, `[[sub]]` now get their real shapes too, and diagrams keep the colours
  Claude gives them with `classDef`. Two-way comparisons have equal-width panels and can preserve code
  indentation. Once placed, lines draw themselves and shapes fade in.
- **Research.** Ask "research X online and then draw a flowchart / explain it" and Claude searches the web, reads
  a few sources, answers with a `Sources:` line and draws what it found.
- **Changing diagrams in place.** Claude can add a shape (also *between* two connected shapes, re-routing the
  arrow through it), add or remove arrows, besides recolouring, renaming, moving and deleting. New arrows bend
  around shapes in their way and match the existing arrows' colour.
- **Regenerate.** Select one of Claude's cards and press **↻ Regenerate** to ask the same question again (same focus,
  without the old answer), e.g. with another model or effort; the new card lands beside the old one, its header
  says which model answered. In a comment thread, **↻** on a reply asks again and adds the new reply below.
- **Walk me through it.** Tick *▶ Walk me through it, step by step* (one ask only) or just ask Claude to explain step
  by step: it draws the explanation in steps and a player at the bottom plays them one at a time with Claude's
  narration (**Next ▶** / **◀ Back**, or → ← and Space with nothing selected; Esc or *Show all* ends it). Saved
  boards always contain every step; *▶ Play steps* on a selected walkthrough (or the command bar) replays it.
- **Attachments.** Every ask box has **📎 File** (PDFs, images, text, code; up to 8 files, 15 MiB per file, 36 MiB combined) and **🔗 Link**;
  you can also drop files or links onto the box. Files are saved with the ask (`data/asks/<id>/attachments/`)
  and Claude reads them; links are fetched with WebFetch. E.g. attach a paper and ask "diagram this".
- **Suggestions in comments.** With edits on *Ask first*, edits Claude proposes from a comment appear inside the
  thread, each with ✓ / ✕, plus *Preview*, *Accept all* and *Reject all*. Edits from ordinary asks appear in the
  same form in a panel at the bottom left.
- **Command bar (Alt+K).** Type to run anything: ask (whatever doesn't match a command is sent to Claude as a
  question), comment, pick, open comments, toggle ink, play a walkthrough, switch model / effort / edits / cost
  cap, open boards. **Alt+A** opens the ask box for the selection.
- **Live cost and a cap.** While Claude works, the status row shows input↑ / output↓ tokens and the time; cards and
  comment replies show the final cost. **Cap $** (remembered) stops an answer that would cost more
  (`--max-budget-usd`). A capped ask picks nearby context locally and uses one Claude invocation.
  If Claude becomes unavailable the capped ask stops.
- **Export a thread.** ⤓ in a thread copies it as Markdown or downloads Markdown plus a PNG of the commented
  elements and everything Claude drew from the thread.
- **Picked context is saved** with the board, like comments.
- **Edits.** When you ask for existing content to change ("make it colourful", "rename X to Y", "fix the typo",
  "update your diagram", "remove that box"), Claude edits the regions in place instead of telling you how: it
  recolours fills, strokes, ink and text, retypes typed text and labels (boxes grow to fit), or removes regions.
  This works on your content and on its own diagrams, but not on its answer cards or on handwriting (handwriting can
  be recoloured but not retyped). A review or a question never changes your content silently. All edits from one
  answer are a single undo step (Ctrl+Z).
- **Drawing layouts.** Both engines receive the same guide from `agent-plugin/skills/board-diagrams/SKILL.md`.
  Comparisons stack when space is tight. Processes use named stages and labeled connections, and annotated
  examples reference a line in a snippet. Choose *Show now* during drawing to skip the animation.
- **File access.** Every ask can read files. Set the project folder in the Ask menu: Claude starts there
  and can read any directory on the machine (read-only, no writes). Claude uses restricted mode with a per-request
  tool list. Codex uses a read-only sandbox. Research requests can use web tools.
- **Saving and review.** Concurrent saves check board revisions. A conflict leaves the editing session open
  so you can export your changes. Edit previews appear as separate images. The board stores pending edits
  and restores them after reload. Regeneration reuses saved attachment references and links from the original ask.

### When Claude is out of budget → Codex

If Claude Code reports that you're out of usage, the ask is retried with the Codex CLI (`codex exec`), using the same
prompt, images, labelled regions, ink and diagrams. It counts as out of usage when Claude reports its rate limit as
`rejected`, returns an error status of 402, 429 or 529, or says something like "usage limit reached" or
"credit balance too low". After that, Claude is skipped until the reset time it reported (15 minutes if it gave
none, 2 minutes for a temporary overload), so later asks go straight to Codex. Codex answers are labelled
"✦ Codex (Claude out of budget)". Codex doesn't stream token by token, so its answer appears all at once.
`GET /api/health` shows whether Claude is currently being skipped.

Environment variables:

| var | default | meaning |
|---|---|---|
| `PORT` | 3311 | server port |
| `CLAUDE_CWD` | `data/workspace` | default project folder (each board can override it in the UI) |
| `CLAUDE_MODEL` | (CLI default) | default model for answers when the UI says *Default*, e.g. `opus`, `sonnet` |
| `CLAUDE_SELECT_MODEL` | `haiku` | model that picks relevant earlier answers |
| `CLAUDE_BIN` | `claude` | path to the Claude Code CLI |
| `CLAUDE_TIMEOUT_MS` | 600000 | per-request timeout |
| `WHITEBOARD_FALLBACK` | `codex` | `codex` or `none` |
| `CODEX_BIN` / `CODEX_MODEL` | `codex` / (Codex default) | fallback CLI and model |
| `WHITEBOARD_FORCE_CODEX` | | set to `1` to always use Codex (handy for testing) |
| `MARGIN_SHELL` | (default profile / `$SHELL`) | the terminal's shell, as a command line |
| `MARGIN_TERMINAL_IDLE_MS` | 1800000 | stop a terminal no page has been attached to for this long |
| `VAAYU_BIN` | `vaayu` | the editor code refs open in |

Each request is logged in `data/asks/<id>/` (snapshot, prompt and result), which helps with debugging.

### Verify drawing replies

Install a test browser with `npx playwright-core install chromium`, or set `CHROMIUM` to a local Chromium executable.
`npm test` builds the app and runs repeatable browser checks against an isolated server. `npm run test:live`
uses the installed Claude and Codex CLIs and writes laptop and narrow-screen screenshots to a temporary directory.

Use the normal Ask menu on a fresh board to check these prompts at fit-to-view. Repeat with
`WHITEBOARD_FORCE_CODEX=1` to check the fallback engine's prompt.

| Ask | Check |
|---|---|
| “Draw a whiteboard comparing nested Rust `if let` with let chains.” | The takeaway title appears once, code retains its indentation, panel tops align, and the caption is below both panels. |
| “Draw a short flowchart showing what happens on a cache hit or miss.” | The title, labels, and caption fit on screen. The flowchart stays clear of the existing comparison. |
| “Walk me through a DNS lookup step by step.” | The player opens on the first step. The full drawing survives a reload and can be replayed. |
| “What is a DNS resolver?” | A text answer appears in a standard card. |

For each drawing, check that the elements are editable and that one undo removes the generated composition.
