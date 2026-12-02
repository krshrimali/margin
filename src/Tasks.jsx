// Tasks view: the guided workflow (spec → design → plan → build → review) for one repository.
// Everything here reads and writes <repo>/.claude/work/<slug>/ through /api/tasks; the files stay the
// source of truth, so the terminal /gw-* skills and this view always agree.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CodeEditor, DiffEditor } from "./CodeEditor.jsx";
import { LS } from "./store.js";
import { RefBase, RefText } from "./Refs.jsx";
import { appTheme, editorRefBases, termCwd } from "./terminal.js";
import "./tasks.css";

const STAGES = [
  ["spec", "Spec"],
  ["design", "Design"],
  ["plan", "Plan"],
  ["build", "Build"],
  ["review", "Review"],
];
const MODELS = ["", "opus", "sonnet", "haiku", "fable"];
const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"];
const RUN_LABEL = { "spec-review": "Revising the spec", "design-check": "Checking the design", "design-draft": "Drafting the design", plan: "Planning", build: "Building", fix: "Fixing review comments", review: "Preparing the review" };

async function api(url, opts = {}) {
  const r = await fetch(url, {
    ...opts,
    headers: opts.body ? { "content-type": "application/json" } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
  return data;
}
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== "")).toString();
const ago = (t) => {
  if (!t) return "";
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(t).toLocaleDateString();
};

// ------------------------------------------------------------------ chips --
const DECISION_TONE = { approve: "good", accept: "good", dismiss: "quiet", pending: "warn", reject: "bad", modify: "warn" };
const BUILD_TONE = { done: "good", running: "accent", blocked: "bad", failed: "bad", pending: "quiet" };
const Chip = ({ tone = "quiet", children, title }) => <span className={`gw-chip tone-${tone}`} title={title}>{children}</span>;

export default function Tasks() {
  const url = new URL(location.href);
  const [project, setProject] = useState(() => url.searchParams.get("project") || LS.get("gw.project", ""));
  const [projectInput, setProjectInput] = useState(project);
  const [root, setRoot] = useState("");
  const [tasks, setTasks] = useState([]);
  const [slug, setSlug] = useState(() => url.searchParams.get("task") || "");
  const [task, setTask] = useState(null);
  const [run, setRun] = useState(null);
  const [log, setLog] = useState([]);
  const [error, setError] = useState("");
  const [sel, setSel] = useState(null); // selected card: {kind, id}
  const [view, setView] = useState(null); // editor view
  const [model, setModel] = useState(() => LS.get("gw.model", ""));
  const [effort, setEffort] = useState(() => LS.get("gw.effort", ""));
  const [creating, setCreating] = useState(false);
  const [logOpen, setLogOpen] = useState(true);
  const [busy, setBusy] = useState(false);

  // The terminal starts in this repository; code refs are looked up in it, then in the task's worktree.
  useEffect(() => { termCwd.set(root || project || ""); }, [root, project]);
  // This view follows the OS light/dark setting, and so does the terminal here.
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => appTheme.set(mq.matches ? "dark" : "light");
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  const worktree = task?.state?.build?.worktree;
  const refBases = useMemo(() => [root || project, worktree && `${root || project}/${worktree}`].filter(Boolean), [root, project, worktree]);
  useEffect(() => { editorRefBases.set(refBases); }, [refBases]);

  useEffect(() => {
    const u = new URL(location.href);
    u.searchParams.set("view", "tasks");
    project ? u.searchParams.set("project", project) : u.searchParams.delete("project");
    slug ? u.searchParams.set("task", slug) : u.searchParams.delete("task");
    history.replaceState(null, "", u);
  }, [project, slug]);

  const loadList = useCallback(async () => {
    if (!project) return;
    try {
      const d = await api(`/api/tasks?${qs({ project })}`);
      setRoot(d.root);
      setTasks(d.tasks);
      setError("");
      if (!slug && d.tasks[0]) setSlug(d.tasks[0].slug);
    } catch (e) {
      setError(e.message);
      setTasks([]);
    }
  }, [project, slug]);

  const loadTask = useCallback(async () => {
    if (!project || !slug) return setTask(null);
    try {
      const d = await api(`/api/tasks/${slug}?${qs({ project })}`);
      setTask(d);
      setRun(d.run);
      if (d.run) setLog(d.run.log);
      else if (d.state.lastRun?.log && !logRef.current.length) setLog(d.state.lastRun.log);
      setError("");
    } catch (e) {
      setError(e.message);
    }
  }, [project, slug]);
  const logRef = useRef(log);
  logRef.current = log;

  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => { setLog([]); setSel(null); setView(null); loadTask(); }, [slug, project]); // eslint-disable-line react-hooks/exhaustive-deps

  // live updates
  const refresh = useRef({});
  refresh.current = { loadTask, loadList, slug };
  useEffect(() => {
    if (!project) return;
    const es = new EventSource(`/api/tasks/events?${qs({ project })}`);
    let t;
    es.onmessage = (m) => {
      const ev = JSON.parse(m.data);
      const cur = refresh.current;
      if (ev.type === "changed") {
        clearTimeout(t);
        t = setTimeout(() => { if (ev.slug === cur.slug) cur.loadTask(); cur.loadList(); }, 120);
      } else if (ev.type === "log" && ev.slug === cur.slug) setLog((l) => [...l.slice(-400), ev.entry]);
      else if (ev.type === "run" && ev.slug === cur.slug) { setRun(ev.run); if (ev.run) setLog(ev.run.log); }
    };
    return () => { es.close(); clearTimeout(t); };
  }, [project]);

  const act = async (path, body, method = "POST") => {
    setBusy(true);
    try {
      const d = await api(`/api/tasks/${slug}/${path}`, { method, body: { project, ...body } });
      if (d.state) setTask(d);
      return d;
    } catch (e) {
      setError(e.message);
      throw e;
    } finally {
      setBusy(false);
    }
  };
  // Open Claude's revision for review as soon as a run delivers a new one.
  const seenProposal = useRef(null);
  useEffect(() => {
    if (!task) return;
    const stamps = Object.fromEntries(Object.entries(task.proposals || {}).map(([k, p]) => [k, p.at || 0]));
    const prev = seenProposal.current;
    seenProposal.current = { slug: task.slug, stamps };
    if (!prev || prev.slug !== task.slug) return;
    const fresh = Object.keys(stamps).find((k) => stamps[k] && stamps[k] !== prev.stamps[k]);
    if (fresh) setView({ kind: "proposal", doc: fresh, at: stamps[fresh] });
  }, [task]);

  // The task's own whiteboard, opened in a new tab; `ask` makes Claude draw on it as soon as it opens.
  const openBoard = async (ask) => {
    const w = window.open("about:blank", "_blank");
    try {
      const id = task.board?.id || (await act("board")).board?.id;
      if (!id) throw new Error("Could not create the task's board.");
      const u = `/?board=${encodeURIComponent(id)}${ask ? `&ask=${encodeURIComponent(ask)}` : ""}`;
      if (w) w.location.href = u; else location.href = u;
    } catch (e) {
      w?.close();
      setError(e.message);
    }
  };
  // Claude's runs read the board, so pick up drawing done in the other tab.
  useEffect(() => {
    const onFocus = () => refresh.current.loadTask();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const startRun = (kind) => {
    // A new revision of a doc replaces the one still waiting for review.
    const doc = { "spec-review": "spec", "design-check": "design", "design-draft": "design" }[kind];
    if (doc && task?.proposals?.[doc] && !window.confirm(`Claude's earlier revision of the ${doc} is still waiting for your review. Running this replaces it. Continue?`)) return;
    return act("run", { kind, model, effort }).then((d) => { setRun(d.run); setLog(d.run.log); setLogOpen(true); }).catch(() => {});
  };
  const decide = (id, decision, note) => act("decide", { id, decision, note }).catch(() => {});

  const openProject = () => { const p = projectInput.trim(); LS.set("gw.project", p); setSlug(""); setTask(null); setProject(p); };

  if (!project || (error && !root)) {
    return (
      <div className="gw gw-empty">
        <div className="gw-welcome">
          <h1>Guided tasks</h1>
          <p>You write the problem and your design. Claude reasons on it against the code, you approve each item, then it builds in a review worktree and shows you what it did.</p>
          <label>Project folder (a git repository)</label>
          <div className="gw-row">
            <input value={projectInput} onChange={(e) => setProjectInput(e.target.value)} placeholder="C:\Users\you\src\repo" onKeyDown={(e) => e.key === "Enter" && openProject()} autoFocus />
            <button className="gw-btn primary" onClick={openProject}>Open</button>
          </div>
          {error && <p className="gw-error"><RefText text={error} /></p>}
          <a className="gw-link" href="/">← Back to the whiteboard</a>
        </div>
      </div>
    );
  }

  const s = task?.state, d = task?.derived;
  return (
    <RefBase.Provider value={refBases}>
    <div className="gw">
      <header className="gw-top">
        <a className="gw-brand" href="/" title="Back to the whiteboard">✦ margin</a>
        <span className="gw-sep">/</span>
        <button className="gw-crumb" title={root} onClick={() => { setProject(""); setRoot(""); }}>{root.split(/[\\/]/).pop() || project}</button>
        <span className="gw-sep">/</span>
        <TaskPicker tasks={tasks} slug={slug} setSlug={setSlug} />
        <button className="gw-btn" onClick={() => setCreating(true)}>＋ New task</button>
        <div className="gw-spacer" />
        <label className="gw-mini">Model <select value={model} onChange={(e) => { setModel(e.target.value); LS.set("gw.model", e.target.value); }}>{MODELS.map((m) => <option key={m} value={m}>{m || "Default"}</option>)}</select></label>
        <label className="gw-mini">Effort <select value={effort} onChange={(e) => { setEffort(e.target.value); LS.set("gw.effort", e.target.value); }}>{EFFORTS.map((m) => <option key={m} value={m}>{m || "Default"}</option>)}</select></label>
        {task && <button className="gw-btn" onClick={() => openBoard()} title="This task's own whiteboard (new tab). Claude reads it in the task's runs and can draw on it.">✎ Sketch board</button>}
      </header>

      {creating && <NewTask project={project} model={model} effort={effort} onClose={() => setCreating(false)} onCreated={(sl) => { setCreating(false); setSlug(sl); loadList(); }} />}
      {error && <div className="gw-banner" onClick={() => setError("")}><RefText text={error} /> <span>✕</span></div>}

      {!task ? (
        <div className="gw-placeholder">{tasks.length ? "Loading…" : <>No tasks in this repository yet. <button className="gw-btn primary" onClick={() => setCreating(true)}>Create the first task</button></>}</div>
      ) : (
        <>
          <StatusStrip d={d} s={s} run={run} onCancel={() => act("cancel").catch(() => {})} onJump={(st) => document.getElementById(`lane-${st}`)?.scrollIntoView({ behavior: "smooth", inline: "start" })} />
          <div className="gw-body">
            <div className="gw-lanes">
              <SpecLane task={task} sel={sel} setSel={setSel} setView={setView} startRun={startRun} act={act} run={run} />
              <DesignLane task={task} sel={sel} setSel={setSel} setView={setView} startRun={startRun} act={act} run={run} project={project} openBoard={openBoard} />
              <PlanLane task={task} sel={sel} setSel={setSel} startRun={startRun} run={run} act={act} openBoard={openBoard} />
              <BuildLane task={task} sel={sel} setSel={setSel} setView={setView} startRun={startRun} act={act} run={run} />
              <ReviewLane task={task} sel={sel} setSel={setSel} setView={setView} startRun={startRun} act={act} run={run} />
            </div>
            <aside className="gw-side">
              {sel && <Inspector task={task} sel={sel} setSel={setSel} decide={decide} busy={busy} setView={setView} act={act} />}
              <EditorPane key={JSON.stringify(view)} project={project} slug={slug} task={task} view={view} setView={setView} act={act} setError={setError} />
            </aside>
          </div>
          <RunLog log={log} run={run} open={logOpen} setOpen={setLogOpen} last={s.lastRun} buildStatus={s.build.status} />
        </>
      )}
    </div>
    </RefBase.Provider>
  );
}

// The task switcher: a list rather than a <select>, so code refs in task titles are links.
function TaskPicker({ tasks, slug, setSlug }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (!box.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", esc);
    return () => { window.removeEventListener("pointerdown", close, true); window.removeEventListener("keydown", esc); };
  }, [open]);
  const cur = tasks.find((t) => t.slug === slug);
  const pick = (s) => { setSlug(s); setOpen(false); };
  return (
    <div className="gw-picker" ref={box}>
      <div role="button" tabIndex={0} aria-haspopup="listbox" aria-expanded={open} className="gw-select gw-picker-cur"
        onClick={() => tasks.length && setOpen((o) => !o)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") { e.preventDefault(); tasks.length && setOpen(true); } }}>
        {cur ? <><RefText text={cur.title} />{cur.running ? " ●" : ""}</> : tasks.length ? "Pick a task" : "No tasks yet"} <span className="gw-picker-caret">▾</span>
      </div>
      {open && (
        <div className="gw-picker-list" role="listbox">
          {tasks.map((t) => (
            <div key={t.slug} role="option" tabIndex={0} aria-selected={t.slug === slug} className={`gw-picker-opt ${t.slug === slug ? "on" : ""}`}
              onClick={() => pick(t.slug)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(t.slug); } }}>
              <RefText text={t.title} />{t.running ? " ●" : ""}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function NewTask({ project, model, effort, onClose, onCreated }) {
  const [title, setTitle] = useState("");
  const [problem, setProblem] = useState("");
  const [draft, setDraft] = useState(() => LS.get("gw.draftSpec", true));
  const [err, setErr] = useState("");
  const create = async () => {
    try {
      const d = await api("/api/tasks", { method: "POST", body: { project, title, problem } });
      LS.set("gw.draftSpec", draft);
      if (draft) await api(`/api/tasks/${d.slug}/run`, { method: "POST", body: { project, kind: "spec-review", model, effort } });
      onCreated(d.slug);
    } catch (e) {
      setErr(e.message);
    }
  };
  return (
    <div className="gw-modal" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="gw-dialog">
        <h2>New task</h2>
        <label>Title</label>
        <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Cursor jumps to column 0 when soft-wrap toggles" />
        <label>Problem (optional, you can write it in the spec)</label>
        <textarea rows={4} value={problem} onChange={(e) => setProblem(e.target.value)} />
        <label className="gw-check"><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} /> Let Claude draft the acceptance criteria, non-goals and constraints. You review its draft as a diff.</label>
        {err && <p className="gw-error">{err}</p>}
        <div className="gw-row end">
          <button className="gw-btn" onClick={onClose}>Cancel</button>
          <button className="gw-btn primary" disabled={!title.trim()} onClick={create}>Create</button>
        </div>
      </div>
    </div>
  );
}

function StatusStrip({ d, s, run, onCancel, onJump }) {
  const order = STAGES.map(([k]) => k);
  const at = order.indexOf(d.stage);
  const seg = {
    spec: d.specStatus === "ready" ? "✓" : "draft",
    design: d.designStatus === "ready" ? "✓" : "draft",
    plan: s.plan ? `${d.approved}/${d.decidable} decided` : "–",
    build: s.plan ? `${d.progress.done}/${d.progress.total}${s.build.status === "running" ? " ●" : s.build.status === "paused" ? " ⏸" : s.build.status === "failed" ? " ✗" : ""}` : "–",
    review: s.review.pr ? "ready" : "–",
  };
  return (
    <div className="gw-strip">
      {STAGES.map(([k, label], i) => (
        <button key={k} className={`gw-seg ${i < at ? "past" : i === at ? "now" : ""}`} onClick={() => onJump(k)}>
          <b>{label}</b> <span>{seg[k]}</span>
        </button>
      ))}
      <div className="gw-spacer" />
      {run ? (
        <span className="gw-running"><span className="gw-dot" /> {RUN_LABEL[run.kind] || run.kind}{run.task ? ` · ${run.task}` : ""} <button className="gw-link" onClick={onCancel}>Cancel</button></span>
      ) : (
        <span className="gw-waiting"><span>Waiting on you:</span> {d.waiting}</span>
      )}
    </div>
  );
}

const Lane = ({ id, title, sub, actions, children }) => (
  <section className="gw-lane" id={`lane-${id}`}>
    <header><h3>{title}</h3>{sub && <span className="gw-sub">{sub}</span>}</header>
    <div className="gw-cards">{children}</div>
    {actions && <footer>{actions}</footer>}
  </section>
);
// A clickable card: a div with a button's role, so it can hold links (code refs) and buttons of its own.
const Card = ({ id, sel, onClick, tone, children, className = "" }) => (
  <div role="button" tabIndex={0} className={`gw-card ${sel ? "sel" : ""} ${tone ? `edge-${tone}` : ""} ${className}`} onClick={onClick} data-id={id}
    onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onClick?.(e); } }}>{children}</div>
);

const PROPOSAL_LABEL = { "spec-review": "Claude's revision", board: "From your sketch board", "design-check": "Claude filled the gaps", "design-draft": "Claude's design", terminal: "Proposed from the terminal" };
function ProposalCard({ task, doc, setView, act }) {
  const p = task.proposals?.[doc];
  if (!p) return null;
  return (
    <Card id={`proposal-${doc}`} tone="accent" className="proposal" onClick={() => setView({ kind: "proposal", doc, at: p.at })}>
      <div className="gw-card-top"><b>{PROPOSAL_LABEL[p.kind] || "Proposal"}</b><Chip tone="accent">{p.changes.length ? `${p.changes.length} change${p.changes.length === 1 ? "" : "s"}` : "review"}</Chip>{p.stale && <Chip tone="warn" title="You edited the doc after Claude proposed this">stale</Chip>}</div>
      {p.summary && <div className="gw-card-text"><RefText text={p.summary} /></div>}
      <div className="gw-row" onClick={(e) => e.stopPropagation()}>
        <button className="gw-btn primary" onClick={() => setView({ kind: "proposal", doc, at: p.at })}>Review diff</button>
        <button className="gw-btn" onClick={() => act("proposal", { doc, action: "accept" }).catch(() => {})} title="Take every change as proposed">Accept all</button>
        <button className="gw-btn ghost" onClick={() => act("proposal", { doc, action: "discard" }).catch(() => {})}>Discard</button>
      </div>
    </Card>
  );
}

function SpecLane({ task, sel, setSel, setView, startRun, act, run }) {
  const { derived: d, state: s } = task;
  const review = d.specReviewFresh ? s.spec.review : null;
  const verdict = (id) => review?.acs?.find((a) => a.id === id);
  const empty = !d.acs.length || /<[^>\n]+>/.test(task.spec);
  return (
    <Lane id="spec" title="1 · Spec" sub={d.specStatus === "ready" ? <Chip tone="good">ready</Chip> : <Chip tone="warn">draft</Chip>}
      actions={<>
        <button className="gw-btn" onClick={() => setView({ kind: "doc", name: "spec" })}>Edit spec</button>
        <button className="gw-btn" disabled={!!run} onClick={() => startRun("spec-review")} title="Claude checks every AC against the code and proposes a revised spec you review as a diff">{run?.kind === "spec-review" ? "Revising…" : empty ? "✦ Draft with Claude" : "✦ Review & revise"}</button>
        {d.specStatus === "ready"
          ? <button className="gw-btn ghost" onClick={() => act("status", { doc: "spec", status: "draft" })}>Reopen</button>
          : <button className="gw-btn primary" onClick={() => act("status", { doc: "spec", status: "ready" })}>Mark ready</button>}
      </>}>
      <ProposalCard task={task} doc="spec" setView={setView} act={act} />
      {!d.acs.length && <p className="gw-hint">No acceptance criteria yet. Write lines like <code>- **AC-1:** Given…, when…, then…</code>, or let Claude draft them from your problem.</p>}
      {d.acs.map((a) => {
        const v = verdict(a.id);
        return (
          <Card key={a.id} id={a.id} sel={sel?.id === a.id} onClick={() => setSel({ kind: "ac", id: a.id })} tone={v ? (v.testable ? "good" : "bad") : undefined}>
            <div className="gw-card-top"><b>{a.id}</b>{v && (v.testable ? <Chip tone="good">testable</Chip> : <Chip tone="bad">✗ vague</Chip>)}</div>
            <div className="gw-card-text"><RefText text={a.text} /></div>
          </Card>
        );
      })}
      {review?.gaps?.length > 0 && (
        <div className="gw-note ink"><b>Claude's notes</b>{review.gaps.map((g, i) => <div key={i}>• {g}</div>)}</div>
      )}
    </Lane>
  );
}

function DesignLane({ task, sel, setSel, setView, startRun, act, run, openBoard }) {
  const { derived: d, state: s } = task;
  const [name, setName] = useState("");
  const check = d.designCheckFresh ? s.design.check : null;
  return (
    <Lane id="design" title="2 · Design" sub={d.designStatus === "ready" ? <Chip tone="good">ready</Chip> : <Chip tone="warn">draft</Chip>}
      actions={<>
        <button className="gw-btn" onClick={() => setView({ kind: "doc", name: "design" })}>Edit design</button>
        <button className="gw-btn" disabled={!!run || d.specStatus !== "ready"} title={d.specStatus !== "ready" ? "Mark the spec ready first" : "Claude writes the design from its own reading of the code, keeping anything you wrote. You review it as a diff."} onClick={() => startRun("design-draft")}>{run?.kind === "design-draft" ? "Drafting…" : "✦ Draft with Claude"}</button>
        <button className="gw-btn" disabled={!!run} title="Completeness check; Claude proposes text for the gaps only" onClick={() => startRun("design-check")}>Check gaps</button>
        {d.designStatus === "ready"
          ? <button className="gw-btn ghost" onClick={() => act("status", { doc: "design", status: "draft" })}>Reopen</button>
          : <button className="gw-btn primary" disabled={d.specStatus !== "ready"} title={d.specStatus !== "ready" ? "Mark the spec ready first" : ""} onClick={() => act("status", { doc: "design", status: "ready" })}>Mark ready</button>}
      </>}>
      <ProposalCard task={task} doc="design" setView={setView} act={act} />
      {d.ds.map((x) => (
        <Card key={x.id} id={x.id} sel={sel?.id === x.id} onClick={() => setSel({ kind: "d", id: x.id })}>
          <div className="gw-card-top"><b>{x.id}</b></div>
          <div className="gw-card-text"><RefText text={x.text} /></div>
        </Card>
      ))}
      {check && !check.complete && check.issues.length > 0 && (
        <div className="gw-note ink"><b>Gaps</b>{check.issues.map((i, k) => <div key={k}>• <b>{i.item}</b>: {i.issue}</div>)}</div>
      )}
      <SketchBoard task={task} act={act} openBoard={openBoard} />
      <div className="gw-group">
        <div className="gw-group-title">Code sketches</div>
        {task.sketches.map((f) => (
          <Card key={f} id={f} className="code" onClick={() => setView({ kind: "sketch", path: f })}><span className="gw-mono">{"{ }"} {f}</span></Card>
        ))}
        <div className="gw-row">
          <input className="gw-input" placeholder="new-sketch.rs" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="gw-btn" disabled={!/^[\w.-]+\.\w+$/.test(name)} onClick={() => { setView({ kind: "sketch", path: name, fresh: true }); setName(""); }}>Add</button>
        </div>
      </div>
      <div className="gw-group">
        <div className="gw-group-title">Code</div>
        <button className="gw-btn wide" onClick={() => setView({ kind: "browse", where: "main" })}>Browse the repo (pin lines)</button>
        {s.build.worktree
          ? <button className="gw-btn wide" onClick={() => setView({ kind: "browse", where: "worktree" })}>Edit in the worktree</button>
          : <button className="gw-btn wide" onClick={() => act("worktree").catch(() => {})} title="Create code-reviews/<task>/ to write real code before the build">Open a worktree to write code</button>}
      </div>
    </Lane>
  );
}

const ASK_SKETCH_DESIGN = "Sketch this task's design on the board as a diagram: the parts of the code it touches (real files, functions and types), how they connect, and each design choice labelled with its D-n id. If the design is still empty, sketch the approach you would propose from the spec and the code, and title it as your proposal. If I already drew something here, build on my drawing instead of redrawing it.";
const ASK_SKETCH_PLAN = "Draw the plan as a flow on the board: one box per task T-n in build order with its files and its decision, arrows for the order, and the ACs each serves. Mark concerns C-n next to the tasks they affect. Put it beside anything already on the board.";

function SketchBoard({ task, act, openBoard }) {
  const b = task.board;
  return (
    <div className="gw-group">
      <div className="gw-group-title">Sketch board</div>
      {b?.thumb && b.elements > 0 && (
        <button className="gw-thumb" onClick={() => openBoard()} title="Open the task's board">
          <img src={`/api/board/thumb?name=${encodeURIComponent(b.id)}&t=${b.thumb}`} alt="The task's sketch board" />
        </button>
      )}
      <p className="gw-hint">
        {b?.elements ? `${b.elements} item${b.elements === 1 ? "" : "s"} · edited ${ago(b.updated)}. ` : "Draw your hypothesis or design by hand. "}
        Asks on the board know this task, and Claude can propose spec or design revisions from it.
      </p>
      <div className="gw-row wrap">
        <button className="gw-btn" onClick={() => openBoard()}>Open board</button>
        <button className="gw-btn" onClick={() => openBoard(ASK_SKETCH_DESIGN)} title="Opens the board and has Claude draw the design there">✦ Sketch the design</button>
      </div>
      {b && (
        <label className="gw-check">
          <input type="checkbox" checked={b.use} onChange={(e) => act("board", { useBoard: e.target.checked }).catch(() => {})} />
          Claude reads the board in this task's runs (spec review, design, plan)
        </label>
      )}
    </div>
  );
}

function PlanLane({ task, sel, setSel, startRun, run, act, openBoard }) {
  const { derived: d, state: s } = task;
  const p = s.plan;
  const dec = (id) => s.decisions[id]?.decision || "pending";
  const ready = d.specStatus === "ready" && d.designStatus === "ready";
  const pending = p?.tasks.filter((t) => dec(t.id) === "pending").length || 0;
  return (
    <Lane id="plan" title="3 · Plan" sub={p ? <span className="gw-sub">rev {p.revision}</span> : null}
      actions={<>
        {!p && <button className="gw-btn primary" disabled={!ready || !!run} title={ready ? "" : "Mark the spec and design ready first"} onClick={() => startRun("plan")}>Generate plan</button>}
        {pending > 0 && <button className="gw-btn" disabled={!!run} title="Approve every task you haven't decided. Concerns still need your accept or dismiss." onClick={() => act("decide-all").catch(() => {})}>Approve {pending} pending</button>}
        {p && <button className={`gw-btn ${d.canRevise ? "primary" : ""}`} disabled={!!run || !d.canRevise} title={d.canRevise ? "" : "Reject, modify or accept an item first"} onClick={() => startRun("plan")}>Revise plan</button>}
      </>}>
      {!p && <p className="gw-hint">Claude reads your spec, design and sketches, maps them onto the code and proposes tasks. Nothing is built until you approve every one.</p>}
      {p?.summary && <p className="gw-hint clamp" title={p.summary}><RefText text={p.summary} /></p>}
      {p && <button className="gw-link gw-left" onClick={() => openBoard(ASK_SKETCH_PLAN)} title="Opens the task's board and has Claude draw the plan there">✦ Sketch the plan on the board</button>}
      {p?.tasks.map((t) => (
        <Card key={t.id} id={t.id} sel={sel?.id === t.id} onClick={() => setSel({ kind: "task", id: t.id })}>
          <div className="gw-card-top"><b>{t.id}</b><Chip tone={DECISION_TONE[dec(t.id)]}>{dec(t.id)}</Chip></div>
          <div className="gw-card-text"><RefText text={t.title} /></div>
          <div className="gw-card-meta">{t.acs.join(" ")} · {t.files.length} file{t.files.length === 1 ? "" : "s"}</div>
        </Card>
      ))}
      {p?.concerns.length > 0 && <div className="gw-group-title">Concerns with your design</div>}
      {p?.concerns.map((c) => (
        <Card key={c.id} id={c.id} sel={sel?.id === c.id} onClick={() => setSel({ kind: "concern", id: c.id })} className="concern">
          <div className="gw-card-top"><b>{c.id}</b><Chip tone={DECISION_TONE[dec(c.id)]}>{dec(c.id)}{s.decisions[c.id]?.applied ? " ✓" : ""}</Chip></div>
          <div className="gw-card-text"><RefText text={c.text} /></div>
        </Card>
      ))}
      {p?.coverage?.some((c) => !c.tasks.length || /missing/i.test(c.proof)) && (
        <div className="gw-note bad"><b>Uncovered ACs</b>{p.coverage.filter((c) => !c.tasks.length || /missing/i.test(c.proof)).map((c) => <div key={c.ac}>• {c.ac}</div>)}</div>
      )}
    </Lane>
  );
}

function BuildLane({ task, sel, setSel, setView, startRun, run }) {
  const { derived: d, state: s } = task;
  const b = s.build;
  const started = Object.keys(b.tasks).length > 0;
  return (
    <Lane id="build" title="4 · Build" sub={b.worktree ? <span className="gw-sub gw-mono" title="Review it in vaayu with :worktrees">{b.worktree}</span> : null}
      actions={<>
        <button className="gw-btn primary" disabled={!d.gate.ok || !!run || b.status === "done"} title={d.gate.ok ? "" : d.gate.reasons.join("\n")} onClick={() => startRun("build")}>
          {run?.kind === "build" ? "Building…" : b.status === "done" ? "Built" : started ? "Resume build" : "Start build"}
        </button>
        {b.worktree && <button className="gw-btn" onClick={() => setView({ kind: "diff" })}>Whole diff</button>}
      </>}>
      {!d.gate.ok && s.plan && (
        <div className="gw-note"><b>Gate closed</b>{d.gate.reasons.map((r) => <div key={r}>• <RefText text={r} /></div>)}</div>
      )}
      {s.plan?.tasks.map((t) => {
        const r = b.tasks[t.id];
        const st = r?.status || "pending";
        return (
          <Card key={t.id} id={t.id} sel={sel?.id === `b-${t.id}`} tone={BUILD_TONE[st]} onClick={() => { setSel({ kind: "built", id: `b-${t.id}`, task: t.id }); if (r?.endTree) setView({ kind: "diff", task: t.id }); }}>
            <div className="gw-card-top"><b>{t.id}</b><Chip tone={BUILD_TONE[st]}>{st === "running" ? "● running" : st}</Chip></div>
            <div className="gw-card-text"><RefText text={t.title} /></div>
            {r?.files?.length > 0 && <div className="gw-card-meta">{r.files.map((f) => `${f.path.split("/").pop()} +${f.adds} −${f.dels}`).join(" · ")}</div>}
          </Card>
        );
      })}
      {s.deviations.map((x) => (
        <Card key={x.id} id={x.id} sel={sel?.id === x.id} tone={x.decision === "pending" ? "bad" : undefined} onClick={() => setSel({ kind: "dev", id: x.id })} className="dev">
          <div className="gw-card-top"><b>{x.id}</b><Chip tone={DECISION_TONE[x.decision]}>{x.decision}</Chip></div>
          <div className="gw-card-text"><RefText text={x.what} /></div>
          <div className="gw-card-meta">during {x.task}</div>
        </Card>
      ))}
    </Lane>
  );
}

function ReviewLane({ task, sel, setSel, setView, startRun, act, run }) {
  const { state: s } = task;
  const r = s.review;
  const [step, setStep] = useState(-1);
  const steps = r.steps || [];
  const built = s.build.status === "done";
  const open = r.comments.filter((c) => c.status === "open");
  const showStep = (i) => {
    setStep(i);
    const st = steps[i];
    if (st?.files?.[0]) setView({ kind: "diff", task: s.build.tasks[st.task]?.endTree ? st.task : undefined, path: st.files[0] });
  };
  return (
    <Lane id="review" title="5 · Review"
      actions={<>
        <button className="gw-btn primary" disabled={!built || !!run} onClick={() => startRun("review")}>{r.pr ? "Refresh walkthrough" : "Prepare walkthrough"}</button>
        <button className="gw-btn" disabled={!open.length || !!run} onClick={() => startRun("fix")}>Fix {open.length || ""} comment{open.length === 1 ? "" : "s"}</button>
      </>}>
      {!built && <p className="gw-hint">After the build: a step-by-step walkthrough, an AC checklist and a PR draft. Comment on diff lines to ask for fixes.</p>}
      {steps.length > 0 && (
        <div className="gw-player">
          <div className="gw-row">
            <button className="gw-btn" disabled={step <= 0} onClick={() => showStep(step - 1)}>◀</button>
            <span className="gw-player-pos">{step < 0 ? "Walk me through it" : `Step ${step + 1} of ${steps.length}`}</span>
            <button className="gw-btn primary" disabled={step >= steps.length - 1} onClick={() => showStep(step + 1)}>{step < 0 ? "Start ▶" : "Next ▶"}</button>
          </div>
          {step >= 0 && (
            <div className="gw-step">
              <b>{steps[step].task} · <RefText text={steps[step].title} /></b>
              <p><RefText text={steps[step].narration} /></p>
              <div className="gw-files">{steps[step].files.map((f) => <button key={f} className="gw-link gw-mono" onClick={() => setView({ kind: "diff", task: s.build.tasks[steps[step].task]?.endTree ? steps[step].task : undefined, path: f })}>{f}</button>)}</div>
            </div>
          )}
        </div>
      )}
      {r.acTable?.length > 0 && (
        <div className="gw-group">
          <div className="gw-group-title">Acceptance criteria</div>
          {r.acTable.map((a) => (
            <div key={a.ac} className="gw-ac"><Chip tone={a.status === "met" ? "good" : a.status === "partly" ? "warn" : "bad"}>{a.ac.split(":")[0]} {a.status}</Chip><span><RefText text={a.evidence} /></span></div>
          ))}
        </div>
      )}
      {r.pr && (
        <Card sel={sel?.id === "pr"} onClick={() => setSel({ kind: "pr", id: "pr" })}><div className="gw-card-top"><b>PR draft</b></div><div className="gw-card-text"><RefText text={r.pr.title} /></div></Card>
      )}
      {r.comments.length > 0 && <div className="gw-group-title">Review comments</div>}
      {r.comments.map((c) => (
        <Card key={c.id} id={c.id} tone={c.status === "open" ? "warn" : "good"} onClick={() => setView({ kind: "diff", path: c.file, line: c.line })}>
          <div className="gw-card-top"><b>#{c.id}</b><span className="gw-mono gw-card-meta" onClick={(e) => e.target.closest(".code-ref") && e.stopPropagation()}><RefText text={`${c.file}:${c.line}`} /></span><Chip tone={c.status === "open" ? "warn" : "good"}>{c.status}</Chip></div>
          <div className="gw-card-text"><RefText text={c.text} /></div>
          {c.reply && <div className="gw-card-meta">↳ <RefText text={c.reply} /></div>}
          <div className="gw-row" onClick={(e) => e.stopPropagation()}>
            {c.status !== "resolved" && <button className="gw-link" onClick={() => act("comments", { id: c.id, status: "resolved" })}>Resolve</button>}
            <button className="gw-link" onClick={() => act("comments", { id: c.id, delete: true })}>Delete</button>
          </div>
        </Card>
      ))}
    </Lane>
  );
}

function Inspector({ task, sel, setSel, decide, busy, setView }) {
  const s = task.state;
  const [note, setNote] = useState("");
  const item =
    sel.kind === "task" || sel.kind === "built" ? s.plan?.tasks.find((t) => t.id === (sel.task || sel.id))
      : sel.kind === "concern" ? s.plan?.concerns.find((c) => c.id === sel.id)
        : sel.kind === "dev" ? s.deviations.find((x) => x.id === sel.id)
          : sel.kind === "ac" ? task.derived.acs.find((a) => a.id === sel.id)
            : sel.kind === "d" ? task.derived.ds.find((a) => a.id === sel.id) : null;
  const decided = s.decisions[item?.id] || (sel.kind === "dev" ? item : null);
  useEffect(() => setNote(decided?.note || ""), [sel.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const close = <button className="gw-x" onClick={() => setSel(null)}>✕</button>;
  const files = (list) => <div className="gw-files">{list.map((f) => <button key={f} className="gw-link gw-mono" onClick={() => setView({ kind: "file", where: s.build.worktree ? "worktree" : "main", path: f })}>{f}</button>)}</div>;
  const decisionBar = (opts) => (
    <div className="gw-decide">
      <textarea rows={2} placeholder="Note (required for reject / modify)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="gw-row">
        {opts.map(([v, label, tone]) => (
          <button key={v} className={`gw-btn tone-${tone} ${decided?.decision === v ? "on" : ""}`} disabled={busy || ((v === "reject" || v === "modify") && !note.trim())} onClick={() => decide(item.id, v, note)}>{label}</button>
        ))}
      </div>
    </div>
  );
  if (sel.kind === "pr" && s.review.pr) {
    const text = `${s.review.pr.title}\n\n${s.review.pr.body}`;
    return (
      <div className="gw-inspector">
        <div className="gw-insp-head"><b>PR draft</b>{close}</div>
        <pre className="gw-pre"><RefText text={text} /></pre>
        <button className="gw-btn" onClick={() => navigator.clipboard.writeText(text)}>Copy</button>
      </div>
    );
  }
  if (!item) return null;
  const built = s.build.tasks[item.id];
  return (
    <div className="gw-inspector">
      <div className="gw-insp-head"><b>{item.id}</b>{close}</div>
      {sel.kind === "ac" && (() => {
        const v = (task.derived.specReviewFresh ? s.spec.review.acs : null)?.find((a) => a.id === item.id);
        return <>
          <p><RefText text={item.text} /></p>
          {v && <div className="gw-note ink"><div><b>{v.testable ? "Testable" : "Not testable yet"}:</b> <RefText text={v.note} /></div><div><b>Test:</b> <RefText text={v.test} /></div>{v.rewording && <div><b>Suggested wording:</b> <RefText text={v.rewording} /></div>}</div>}
        </>;
      })()}
      {sel.kind === "d" && (() => {
        const m = s.plan?.mapping?.find((x) => x.design === item.id);
        return <><p><RefText text={item.text} /></p>{m && <div className="gw-note"><b>Where it lands</b><div><RefText text={m.where} /></div></div>}</>;
      })()}
      {(sel.kind === "task" || sel.kind === "built") && <>
        <p><b><RefText text={item.title} /></b></p>
        {item.detail && <p><RefText text={item.detail} /></p>}
        <div className="gw-kv"><span>Serves</span>{item.acs.join(", ")}</div>
        <div className="gw-kv"><span>Design</span>{item.design.join(", ")}</div>
        <div className="gw-kv"><span>Proof</span><code><RefText text={item.proof} /></code></div>
        <div className="gw-kv"><span>Files</span>{files(item.files)}</div>
        {built?.finishedAt && <div className="gw-note">
          <div><b>What changed:</b> <RefText text={built.summary} /></div>
          {built.why && <div><b>Why:</b> <RefText text={built.why} /></div>}
          {built.proof && <div><b>Proof:</b> <code><RefText text={built.proof.command} /></code> → {built.proof.passed ? "passed" : "failed"}</div>}
          {built.proof?.output && <pre className="gw-pre small"><RefText text={built.proof.output} /></pre>}
          {built.surprises && built.surprises !== "none" && <div><b>Surprises:</b> <RefText text={built.surprises} /></div>}
        </div>}
        {sel.kind === "task" && decisionBar([["approve", "Approve", "good"], ["modify", "Modify", "warn"], ["reject", "Reject", "bad"]])}
      </>}
      {sel.kind === "concern" && <>
        <p><RefText text={item.text} /></p>
        <div className="gw-kv"><span>Evidence</span><RefText text={item.evidence} /></div>
        <div className="gw-kv"><span>Proposal</span><RefText text={item.proposal} /></div>
        <p className="gw-hint">Accept to have the plan apply this proposal (then revise), dismiss to keep your design.</p>
        {decisionBar([["accept", "Accept", "good"], ["dismiss", "Keep my design", "quiet"], ["modify", "Modify", "warn"]])}
      </>}
      {sel.kind === "dev" && <>
        <p><b><RefText text={item.what} /></b></p>
        <div className="gw-kv"><span>Why</span><RefText text={item.why} /></div>
        <div className="gw-kv"><span>Task</span>{item.task}</div>
        {item.files?.length > 0 && <div className="gw-kv"><span>Files</span>{files(item.files)}</div>}
        <p className="gw-hint">Approve to let the build use these files, reject to make it stay within the plan. Then resume the build.</p>
        {decisionBar([["approve", "Approve", "good"], ["reject", "Reject", "bad"]])}
      </>}
    </div>
  );
}

// --------------------------------------------------------------- editor --
function EditorPane({ project, slug, task, view, setView, act, setError }) {
  const [files, setFiles] = useState(null);
  const [query, setQuery] = useState("");
  const [doc, setDoc] = useState(null); // {content} | {before, after, editable}
  const [dirty, setDirty] = useState(false);
  const [selection, setSelection] = useState(null);
  const [diffFiles, setDiffFiles] = useState(null);
  const [comment, setComment] = useState("");
  const draft = useRef("");

  const kind = view?.kind;
  const where = view?.where || (task.state.build.worktree ? "worktree" : "main");
  useEffect(() => {
    let off = false;
    setDoc(null); setDirty(false); setSelection(null);
    (async () => {
      try {
        if (kind === "doc") setDoc({ content: view.name === "spec" ? task.spec : task.design });
        else if (kind === "proposal") {
          const p = task.proposals?.[view.doc];
          if (p) { draft.current = p.content; setDoc({ before: view.doc === "spec" ? task.spec : task.design, after: p.content, path: `x.md` }); }
          else setDoc({ gone: true });
        }
        else if (kind === "sketch") {
          const d = view.fresh ? { content: "" } : await api(`/api/fs/read?${qs({ project, slug, where: "sketch", path: view.path })}`);
          if (!off) setDoc({ content: d.content });
        } else if (kind === "browse") {
          const d = await api(`/api/fs/list?${qs({ project, slug, where: view.where })}`);
          if (!off) setFiles(d.files);
        } else if (kind === "file") {
          const d = await api(`/api/fs/read?${qs({ project, slug, where: view.where, path: view.path })}`);
          if (!off) setDoc({ content: d.content });
        } else if (kind === "diff") {
          const d = await api(`/api/tasks/${slug}/diff?${qs({ project, task: view.task })}`);
          if (off) return;
          setDiffFiles(d.files);
          const p = view.path || d.files[0]?.path;
          if (p) {
            const f = await api(`/api/tasks/${slug}/diff/file?${qs({ project, task: view.task, path: p })}`);
            if (!off) setDoc({ ...f, path: p });
          }
        }
      } catch (e) {
        if (!off) setError(e.message);
      }
    })();
    return () => { off = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (text) => {
    const content = text ?? draft.current;
    try {
      if (kind === "doc") await act("doc", { name: view.name, content }, "PUT");
      else if (kind === "sketch") await api("/api/fs/write", { method: "PUT", body: { project, slug, where: "sketch", path: view.path, content } });
      else if (kind === "file" && view.where === "worktree") await api("/api/fs/write", { method: "PUT", body: { project, slug, where: "worktree", path: view.path, content } });
      else if (kind === "diff" && doc?.editable) await api("/api/fs/write", { method: "PUT", body: { project, slug, where: "worktree", path: doc.path, content } });
      else return;
      setDirty(false);
    } catch (e) {
      setError(e.message);
    }
  };
  const resolveProposal = async (action) => {
    try {
      await act("proposal", { doc: view.doc, action, ...(action === "accept" ? { content: draft.current } : {}) });
      setView(action === "accept" ? { kind: "doc", name: view.doc, at: Date.now() } : null);
    } catch {}
  };
  const pin = async () => {
    if (!selection) return;
    const ext = view.path.split(".").pop();
    const block = `\n- \`${view.path}:${selection.from}-${selection.to}\`\n\n  \`\`\`${ext}\n${selection.text.split("\n").map((l) => "  " + l).join("\n")}\n  \`\`\`\n`;
    const md = task.design.includes("## Pinned code") ? task.design.trimEnd() + "\n" + block : task.design.trimEnd() + "\n\n## Pinned code\n" + block;
    await act("doc", { name: "design", content: md }, "PUT");
  };
  const addComment = async () => {
    if (!selection || !comment.trim()) return;
    await act("comments", { file: doc.path, line: selection.from, code: selection.text.slice(0, 600), text: comment.trim() });
    setComment("");
  };

  const matches = useMemo(() => {
    if (!files) return [];
    const q = query.toLowerCase().trim();
    if (!q) return files.slice(0, 80);
    const parts = q.split(/\s+/);
    return files.filter((f) => parts.every((p) => f.toLowerCase().includes(p))).sort((a, b) => a.length - b.length).slice(0, 80);
  }, [files, query]);

  if (!view) {
    return (
      <div className="gw-editor empty">
        <p>The editor opens your spec and design, code sketches, repository files and diffs.</p>
        <div className="gw-row wrap">
          <button className="gw-btn" onClick={() => setView({ kind: "doc", name: "spec" })}>Spec</button>
          <button className="gw-btn" onClick={() => setView({ kind: "doc", name: "design" })}>Design</button>
          <button className="gw-btn" onClick={() => setView({ kind: "browse", where: "main" })}>Browse code</button>
          {task.state.build.worktree && <button className="gw-btn" onClick={() => setView({ kind: "diff" })}>Diff</button>}
        </div>
      </div>
    );
  }
  const proposal = kind === "proposal" ? task.proposals?.[view.doc] : null;
  const title = kind === "proposal" ? `${view.doc === "spec" ? "01-spec.md" : "02-design.md"} · ${PROPOSAL_LABEL[proposal?.kind] || "proposal"}`
    : kind === "doc" ? (view.name === "spec" ? "01-spec.md" : "02-design.md")
    : kind === "sketch" ? `sketches/${view.path}`
      : kind === "browse" ? (view.where === "worktree" ? "Worktree files" : "Repository files")
        : kind === "file" ? view.path
          : `Diff${view.task ? ` · ${view.task}` : " · whole task"}${doc?.path ? ` · ${doc.path}` : ""}`;
  const writable = kind === "doc" || kind === "sketch" || (kind === "file" && view.where === "worktree") || (kind === "diff" && doc?.editable);
  return (
    <div className="gw-editor">
      <div className="gw-ed-head">
        <span className="gw-mono gw-ed-title" title={title}>{title}</span>
        {kind === "file" && <Chip tone={view.where === "worktree" ? "accent" : "quiet"}>{view.where === "worktree" ? "worktree" : "read-only"}</Chip>}
        {dirty && <Chip tone="warn">unsaved</Chip>}
        <div className="gw-spacer" />
        {writable && <button className="gw-btn" disabled={!dirty} onClick={() => save()}>Save</button>}
        {kind === "proposal" && proposal && <>
          <button className="gw-btn ghost" onClick={() => resolveProposal("discard")}>Discard</button>
          <button className="gw-btn primary" onClick={() => resolveProposal("accept")} title="Write the right side, with any chunks you reverted or edited, into your doc">{dirty ? "Accept edited" : "Accept"}</button>
        </>}
        {kind === "file" && view.where === "main" && <button className="gw-btn" disabled={!selection} title="Add the selected lines to your design as pinned code" onClick={pin}>📌 Pin {selection ? `L${selection.from}–${selection.to}` : "lines"}</button>}
        <button className="gw-x" onClick={() => setView(null)}>✕</button>
      </div>
      {kind === "browse" && (
        <div className="gw-browse">
          <input className="gw-input" autoFocus placeholder="Filter files…" value={query} onChange={(e) => setQuery(e.target.value)} />
          <div className="gw-filelist">
            {!files && <p className="gw-hint">Loading…</p>}
            {matches.map((f) => <button key={f} className="gw-file gw-mono" onClick={() => setView({ kind: "file", where: view.where, path: f })}>{f}</button>)}
          </div>
        </div>
      )}
      {kind === "diff" && diffFiles && (
        <div className="gw-difffiles">
          {!diffFiles.length && <span className="gw-hint">No changes yet.</span>}
          {diffFiles.map((f) => (
            <button key={f.path} className={`gw-file gw-mono ${doc?.path === f.path ? "on" : ""}`} onClick={() => setView({ ...view, path: f.path })}>
              {f.path} <span className="add">+{f.adds}</span> <span className="del">−{f.dels}</span>
            </button>
          ))}
        </div>
      )}
      {(kind === "doc" || kind === "sketch" || kind === "file") && doc && (
        <CodeEditor docKey={title} value={doc.content} file={kind === "doc" ? "x.md" : view.path} readOnly={!writable}
          onChange={(t) => { draft.current = t; setDirty(true); }} onSave={save} onSelection={setSelection} />
      )}
      {kind === "proposal" && doc && (doc.gone || !proposal ? <p className="gw-hint pad">This proposal was accepted or discarded.</p> : (
        <>
          <div className="gw-changes">
            <div className="gw-changes-head">
              <span>Your doc on the left, Claude's version on the right. Press <b>↶</b> on a change to reject it, or edit the right side; then accept.</span>
              {proposal.stale && <Chip tone="warn">You edited the doc after this was proposed. The left side shows your current text.</Chip>}
            </div>
            {proposal.changes.map((c, i) => <div key={i} className="gw-change"><b><RefText text={c.where} /></b> <RefText text={c.what} /> <span className="gw-muted">— <RefText text={c.why} /></span></div>)}
          </div>
          <DiffEditor docKey={`proposal|${view.doc}|${proposal.at}`} before={doc.before} after={doc.after} file="x.md" editable revert
            onChange={(t) => { draft.current = t; setDirty(true); }} />
        </>
      ))}
      {kind === "diff" && doc && (
        <>
          <DiffEditor docKey={`${view.task}|${doc.path}`} before={doc.before} after={doc.after} file={doc.path} editable={doc.editable}
            onChange={(t) => { draft.current = t; setDirty(true); }} onSave={save} onSelection={setSelection} />
          <div className="gw-comment-bar">
            <span className="gw-mono">{selection ? `${doc.path.split("/").pop()}:${selection.from}${selection.to > selection.from ? `–${selection.to}` : ""}` : "Select lines on the right"}</span>
            <input className="gw-input" placeholder="Comment for Claude on the selected lines…" value={comment} onChange={(e) => setComment(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addComment()} />
            <button className="gw-btn" disabled={!selection || !comment.trim()} onClick={addComment}>Comment</button>
          </div>
        </>
      )}
      {(kind === "diff" || kind === "file" || kind === "doc" || kind === "sketch" || kind === "proposal") && !doc && <p className="gw-hint pad">Loading…</p>}
    </div>
  );
}

function RunLog({ log, run, open, setOpen, last, buildStatus }) {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [log, open]);
  const outcome = (l) => l.error ? `failed: ${l.error}` : l.kind === "build" && buildStatus !== "done" ? `stopped (${buildStatus})` : "finished";
  const summary = run ? `${RUN_LABEL[run.kind] || run.kind}…` : last ? `${RUN_LABEL[last.kind] || last.kind} ${outcome(last)} · ${ago(last.finishedAt)}${last.cost ? ` · $${last.cost.toFixed(3)}` : ""}` : "No runs yet";
  return (
    <div className={`gw-log ${open ? "open" : ""}`}>
      <button className="gw-log-head" onClick={() => setOpen(!open)}>{open ? "▾" : "▸"} Activity <span className="gw-sub">{summary}</span></button>
      {open && <div className="gw-log-body" ref={ref}>{log.map((l, i) => <div key={i}><span className="gw-time">{new Date(l.t).toLocaleTimeString()}</span> <RefText text={l.line} /></div>)}</div>}
    </div>
  );
}
