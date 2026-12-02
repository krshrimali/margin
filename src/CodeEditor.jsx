// CodeMirror 6 editor and side-by-side diff for the Tasks view.
import { useEffect, useRef } from "react";
import { EditorView, basicSetup } from "codemirror";
import { EditorState, Prec } from "@codemirror/state";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { Decoration, MatchDecorator, ViewPlugin, keymap } from "@codemirror/view";
import { REF_PATTERN, editorRefBases, openRef } from "./terminal.js";
import { MergeView } from "@codemirror/merge";
import { rust } from "@codemirror/lang-rust";
import { python } from "@codemirror/lang-python";
import { javascript } from "@codemirror/lang-javascript";
import { markdown } from "@codemirror/lang-markdown";

export function langFor(file = "") {
  const ext = String(file).toLowerCase().split(".").pop();
  if (ext === "rs") return [rust()];
  if (ext === "py") return [python()];
  if (["js", "mjs", "cjs", "jsx"].includes(ext)) return [javascript({ jsx: true })];
  if (["ts", "tsx"].includes(ext)) return [javascript({ jsx: ext === "tsx", typescript: true })];
  if (["md", "markdown"].includes(ext)) return [markdown()];
  return [];
}

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "13px", backgroundColor: "var(--gw-code-bg)", color: "var(--gw-fg)" },
  ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", lineHeight: "1.5" },
  ".cm-gutters": { backgroundColor: "var(--gw-code-gutter)", color: "var(--gw-muted)", border: "none" },
  ".cm-activeLine": { backgroundColor: "var(--gw-code-active)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--gw-code-active)" },
  "&.cm-focused": { outline: "none" },
  ".cm-content": { caretColor: "var(--gw-fg)" },
});

// Markdown headings bold rather than underlined; links not underlined.
const quietMarkdown = Prec.high(syntaxHighlighting(HighlightStyle.define([
  { tag: tags.heading, fontWeight: "bold", textDecoration: "none", color: "var(--gw-fg)" },
  { tag: [tags.link, tags.url], textDecoration: "none" },
  { tag: tags.meta, color: "var(--gw-muted)" },
])));

// Code refs (path:line) in the docs: Ctrl+click (⌘+click) opens one with vaayu in a new terminal.
const refMatcher = new MatchDecorator({
  regexp: REF_PATTERN,
  decoration: (m) => (/[\\/]|:\d|#L\d/.test(m[1]) ? Decoration.mark({ class: "cm-ref", attributes: { "data-ref": m[1].replace(/\.+$/, ""), title: "Ctrl+click to open in vaayu" } }) : null),
});
const refLinks = [
  ViewPlugin.define((view) => ({ decorations: refMatcher.createDeco(view), update(u) { this.decorations = refMatcher.updateDeco(u, this.decorations); } }), { decorations: (v) => v.decorations }),
  EditorView.domEventHandlers({
    mousedown(e) {
      const el = (e.ctrlKey || e.metaKey) && e.target.closest?.(".cm-ref");
      if (!el) return false;
      e.preventDefault();
      openRef(el.dataset.ref, editorRefBases.get());
      return true;
    },
  }),
];

const selectionInfo = (state) => {
  const r = state.selection.main;
  const a = state.doc.lineAt(r.from), b = state.doc.lineAt(r.to);
  return { from: a.number, to: b.number, text: state.sliceDoc(a.from, b.to), empty: r.empty };
};

/** Plain editor. Re-created when `docKey` changes; `value` is only read then. */
export function CodeEditor({ docKey, value, file, readOnly, onChange, onSave, onSelection }) {
  const host = useRef(null);
  const cbs = useRef({});
  cbs.current = { onChange, onSave, onSelection };
  useEffect(() => {
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value ?? "",
        extensions: [
          keymap.of([{ key: "Mod-s", preventDefault: true, run: (v) => (cbs.current.onSave?.(v.state.doc.toString()), true) }]),
          basicSetup,
          theme,
          quietMarkdown,
          refLinks,
          ...langFor(file),
          EditorView.lineWrapping,
          EditorState.readOnly.of(!!readOnly),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) cbs.current.onChange?.(u.state.doc.toString());
            if (u.selectionSet || u.docChanged) cbs.current.onSelection?.(selectionInfo(u.state));
          }),
        ],
      }),
    });
    return () => view.destroy();
  }, [docKey, readOnly]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="gw-cm" ref={host} />;
}

const revertButton = () => {
  const b = document.createElement("button");
  b.className = "gw-revert";
  b.title = "Reject this change: put my original back";
  b.textContent = "↶";
  return b;
};

/** Side-by-side diff: base on the left, change on the right (editable when `editable`).
 *  With `revert`, each changed chunk gets a button that puts the left side back into the right. */
export function DiffEditor({ docKey, before, after, file, editable, revert, onChange, onSave, onSelection }) {
  const host = useRef(null);
  const cbs = useRef({});
  cbs.current = { onChange, onSave, onSelection };
  useEffect(() => {
    const common = [basicSetup, theme, quietMarkdown, refLinks, ...langFor(file), ...(/\.md$/i.test(file || "") ? [EditorView.lineWrapping] : [])];
    const mv = new MergeView({
      parent: host.current,
      a: { doc: before ?? "", extensions: [...common, EditorState.readOnly.of(true), EditorView.editable.of(false)] },
      b: {
        doc: after ?? "",
        extensions: [
          keymap.of([{ key: "Mod-s", preventDefault: true, run: (v) => (cbs.current.onSave?.(v.state.doc.toString()), true) }]),
          ...common,
          EditorState.readOnly.of(!editable),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) cbs.current.onChange?.(u.state.doc.toString());
            if (u.selectionSet || u.docChanged) cbs.current.onSelection?.(selectionInfo(u.state));
          }),
        ],
      },
      collapseUnchanged: { margin: 3, minSize: 6 },
      gutter: true,
      ...(revert ? { revertControls: "a-to-b", renderRevertControl: revertButton } : {}),
    });
    return () => mv.destroy();
  }, [docKey, editable]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="gw-cm gw-merge" ref={host} />;
}
