// Code refs (path:line) in margin's output become links that open the file with vaayu in a new terminal.
// Only refs that name a file on this machine are linked; relative ones are looked up in the given folders.
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { findRefs, lookupRef, onRefsResolved, openRef } from "./terminal.js";

/** The folders relative refs are looked up in (the project, the board's folder…), for everything inside. */
export const RefBase = createContext([]);

function useRefsTick() {
  const [, tick] = useState(0);
  useEffect(() => onRefsResolved(() => tick((n) => n + 1)), []);
}

const title = (hit) => `Open ${hit.path}${hit.line ? `:${hit.line}` : ""} in vaayu (new terminal in margin)`;

/** Text with its code refs linked. */
export function RefText({ text, base, also }) {
  const ctx = useContext(RefBase);
  // `also`: a folder to try first (e.g. where Claude ran for this thread)
  const bases = useMemo(() => [also, ...[].concat(base ?? ctx)].filter(Boolean), [also, base, ctx]);
  useRefsTick();
  const str = typeof text === "string" ? text : null;
  const refs = useMemo(() => (str ? findRefs(str) : []), [str]);
  if (!str || !refs.length) return text ?? null;
  const out = [];
  let at = 0;
  refs.forEach((r, i) => {
    const hit = lookupRef(r.ref, bases);
    if (!hit) return;
    if (r.start > at) out.push(str.slice(at, r.start));
    out.push(
      <a key={i} className="code-ref" href="#" role="button" title={title(hit)}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); openRef(r.ref, bases); }}>{r.ref}</a>,
    );
    at = r.end;
  });
  out.push(str.slice(at));
  return <>{out}</>;
}

// ---------------------------------------------------------------- on the board
// Claude's text on the canvas: each code ref gets a clickable, underlined hotspot laid exactly over it.
const FONTS = { 1: "Virgil", 2: "Helvetica", 3: "Cascadia", 5: "Excalifont", 6: "Nunito", 7: "Lilita One", 8: "Comic Shanns", 9: "Liberation Sans" };
const ctx2d = document.createElement("canvas").getContext("2d");
const layoutCache = new Map(); // element id → { version, spans: [{ ref, x, y, w, h }] } in scene units
// Measured with the board's own fonts, so only once they have loaded (the cache is redone when one loads).
let fontsEpoch = 0;
const fontListeners = new Set();
document.fonts?.addEventListener?.("loadingdone", () => { fontsEpoch++; fontListeners.forEach((f) => f()); });

// Where each character of the original text landed in the wrapped lines: { orig, pos: [{ line, col } | null] }.
// Wrapping only inserts line breaks and drops the spaces it breaks at; anything else means the texts differ.
function locate(orig, lines) {
  const pos = new Array(orig.length).fill(null);
  let i = 0;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    for (let col = 0; col < line.length; col++) {
      while (i < orig.length && orig[i] !== line[col] && /\s/.test(orig[i])) i++;
      if (orig[i] !== line[col]) return null;
      pos[i++] = { line: li, col };
    }
  }
  return { orig, pos };
}

function spansOf(e) {
  const hit = layoutCache.get(e.id);
  if (hit && hit.version === e.version && hit.epoch === fontsEpoch) return hit.spans;
  const spans = [];
  const font = `${e.fontSize}px ${FONTS[e.fontFamily] || "sans-serif"}`;
  if (document.fonts && !document.fonts.check(font)) document.fonts.load(font).then(() => { fontsEpoch++; fontListeners.forEach((f) => f()); }).catch(() => {});
  ctx2d.font = `${font}, "Segoe UI Emoji"`;
  const lh = e.fontSize * (e.lineHeight || 1.25);
  const lines = String(e.text || "").split("\n");
  // Excalidraw sizes a text element to its widest line: scaling to that corrects any difference between this
  // measurement and how the board actually rendered the text.
  const widest = Math.max(...lines.map((l) => ctx2d.measureText(l).width));
  const ratio = widest > 0 ? e.width / widest : 1;
  const k = ratio > 0.8 && ratio < 1.25 ? ratio : 1;
  const w = (s) => ctx2d.measureText(s).width * k;
  const offOf = (line) => {
    const lineW = w(line);
    return e.textAlign === "center" ? (e.width - lineW) / 2 : e.textAlign === "right" ? e.width - lineW : 0;
  };
  // Refs are found in the text as Claude wrote it (originalText): Excalidraw may break a long path across lines
  // when it wraps a card, and then each piece gets its own hotspot.
  const located = locate(String(e.originalText ?? e.text ?? ""), lines);
  if (located) {
    for (const r of findRefs(located.orig)) {
      const pieces = new Map(); // line → [first col, last col]
      for (let p = r.start; p < r.end; p++) {
        const at = located.pos[p];
        if (!at) continue;
        const piece = pieces.get(at.line);
        if (piece) piece[1] = at.col; else pieces.set(at.line, [at.col, at.col]);
      }
      for (const [li, [c0, c1]] of pieces) {
        const line = lines[li];
        spans.push({ ref: r.ref, x: offOf(line) + w(line.slice(0, c0)), y: li * lh, w: w(line.slice(c0, c1 + 1)), h: lh });
      }
    }
  } else {
    lines.forEach((line, i) => {
      for (const r of findRefs(line)) spans.push({ ref: r.ref, x: offOf(line) + w(line.slice(0, r.start)), y: i * lh, w: w(r.ref), h: lh });
    });
  }
  layoutCache.set(e.id, { version: e.version, epoch: fontsEpoch, spans });
  return spans;
}

/** The hotspots over code refs in Claude's cards, notes and diagrams on the board. */
export function CanvasRefs({ view, bases }) {
  useRefsTick();
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); fontListeners.add(f); return () => fontListeners.delete(f); }, []);
  if (!view) return null;
  const { a, els } = view;
  const z = a.zoom.value;
  const byId = new Map(els.map((e) => [e.id, e]));
  const busy = !!(a.editingTextElement || a.newElement || a.selectedElementsAreBeingDragged || a.resizingElement);
  const W = a.width, H = a.height;
  const hots = [];
  for (const e of els) {
    if (e.type !== "text" || e.isDeleted || e.angle || e.opacity === 0 || a.editingTextElement?.id === e.id) continue;
    const owner = e.customData?.claude ? e : e.containerId && byId.get(e.containerId)?.customData?.claude ? byId.get(e.containerId) : null;
    if (!owner) continue;
    const sx = (e.x + a.scrollX) * z + (a.offsetLeft || 0), sy = (e.y + a.scrollY) * z + (a.offsetTop || 0);
    if (sx > W + (a.offsetLeft || 0) || sy > H + (a.offsetTop || 0) || sx + e.width * z < 0 || sy + e.height * z < 0) continue;
    const spans = spansOf(e);
    if (!spans.length) continue;
    const base = [owner.customData?.cwd, ...bases].filter(Boolean);
    spans.forEach((s, i) => {
      const hit = lookupRef(s.ref, base);
      if (!hit) return;
      hots.push(
        <a key={`${e.id}:${i}`} className="ref-hot" href="#" title={title(hit)}
          style={{ left: sx + s.x * z, top: sy + s.y * z, width: s.w * z, height: s.h * z }}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={(ev) => { ev.preventDefault(); ev.stopPropagation(); openRef(s.ref, base); }} />,
      );
    });
  }
  if (!hots.length) return null;
  return <div className={`ref-layer ${busy ? "busy" : ""}`}>{hots}</div>;
}
