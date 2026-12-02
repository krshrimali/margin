// The built-in terminal panel, like VS Code's: Ctrl+` shows or hides it, Ctrl+Shift+` opens another terminal.
// Drag its top edge to resize it; ⤢ (or a double-click on its bar) makes it fill the window. Shells keep running
// while it's hidden and across reloads. Colours follow margin's light or dark theme.
import { useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import "./terminal.css";
import { useStore } from "./store.js";
import { appTheme, closeTerminal, notify, openTerminal, term, termNotice, terminalInfo, toggleTerminal } from "./terminal.js";

// margin's palette (Excalidraw's open-color hues, the violet accent) as terminal colours.
const THEMES = {
  light: {
    background: "#ffffff", foreground: "#1b1b1f", cursor: "#6741d9", cursorAccent: "#ffffff",
    selectionBackground: "#d0bfff99", selectionInactiveBackground: "#e5dbff88",
    black: "#1b1b1f", red: "#e03131", green: "#2f9e44", yellow: "#e67700", blue: "#1971c2", magenta: "#6741d9", cyan: "#0c8599", white: "#868e96",
    brightBlack: "#495057", brightRed: "#f03e3e", brightGreen: "#37b24d", brightYellow: "#f08c00", brightBlue: "#1c7ed6", brightMagenta: "#7950f2", brightCyan: "#1098ad", brightWhite: "#adb5bd",
  },
  dark: {
    background: "#232329", foreground: "#e3e3e8", cursor: "#a8a5ff", cursorAccent: "#232329",
    selectionBackground: "#5f3dc488", selectionInactiveBackground: "#403e6a88",
    black: "#2e2d39", red: "#ff8787", green: "#69db7c", yellow: "#ffd43b", blue: "#74c0fc", magenta: "#b197fc", cyan: "#66d9e8", white: "#ced4da",
    brightBlack: "#868e96", brightRed: "#ffa8a8", brightGreen: "#8ce99a", brightYellow: "#ffe066", brightBlue: "#a5d8ff", brightMagenta: "#d0bfff", brightCyan: "#99e9f2", brightWhite: "#f8f9fa",
  },
};
const FONT_FALLBACK = '"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", ui-monospace, monospace';
const MIN_H = 120;

// Ctrl+` and Ctrl+Shift+` work everywhere, inside the terminal too (registered before any other key handler).
window.addEventListener("keydown", (e) => {
  if (!e.ctrlKey || e.altKey || e.metaKey || e.code !== "Backquote") return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (e.shiftKey) openTerminal();
  else toggleTerminal();
}, true);

export default function TerminalDock() {
  const s = useStore(term);
  const theme = useStore(appTheme);
  const notice = useStore(termNotice);
  const [info, setInfo] = useState(null);
  const [menu, setMenu] = useState(false);
  const [dragging, setDragging] = useState(false);
  useEffect(() => { terminalInfo().then(setInfo); }, []);

  // Keys and clipboard events typed in the terminal stop here: Excalidraw's document-wide shortcuts never see them.
  const panel = useRef(null);
  const hasPanel = s.tabs.length > 0;
  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    const stop = (e) => e.stopPropagation();
    const kinds = ["keydown", "keyup", "keypress", "paste", "copy", "cut", "wheel"];
    kinds.forEach((k) => el.addEventListener(k, stop));
    return () => kinds.forEach((k) => el.removeEventListener(k, stop));
  }, [hasPanel]);

  // The page above the panel shrinks to make room for it.
  const shown = s.open && s.tabs.length > 0;
  const height = Math.max(MIN_H, Math.min(s.height, innerHeight - 80));
  useEffect(() => {
    document.documentElement.style.setProperty("--mterm-h", shown && !s.max ? `${height}px` : "0px");
  }, [shown, s.max, height]);

  useEffect(() => {
    if (!menu) return;
    const close = (e) => { if (!e.target.closest?.(".mterm-menu, .mterm-caret")) setMenu(false); };
    window.addEventListener("pointerdown", close, true);
    return () => window.removeEventListener("pointerdown", close, true);
  }, [menu]);

  const startResize = (e) => {
    if (s.max) return;
    e.preventDefault();
    const y0 = e.clientY, h0 = height;
    setDragging(true);
    const move = (ev) => term.set((st) => ({ ...st, height: Math.max(MIN_H, Math.min(innerHeight - 80, h0 + (y0 - ev.clientY))) }));
    const up = () => { setDragging(false); window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const setMax = (max) => term.set((st) => ({ ...st, max, focusSignal: st.focusSignal + 1 }));
  const active = s.tabs.find((t) => t.key === s.active) || s.tabs[0];

  return (
    <>
      {notice && <div className={`mterm-notice mterm-${theme}`} role="status">{notice}</div>}
      {s.tabs.length > 0 && (
        <div ref={panel} className={`mterm mterm-${theme} ${s.max ? "max" : ""} ${dragging ? "dragging" : ""}`} style={{ height: s.max ? undefined : height, display: shown ? undefined : "none" }}
          role="region" aria-label="Terminal">
          {!s.max && <div className="mterm-resize" onPointerDown={startResize} onDoubleClick={() => setMax(true)} title="Drag to resize" />}
          <div className="mterm-bar" onDoubleClick={(e) => { if (e.target === e.currentTarget || e.target.classList.contains("mterm-tabs")) setMax(!s.max); }}>
            <span className="mterm-label">Terminal</span>
            <div className="mterm-tabs" role="tablist">
              {s.tabs.map((t) => (
                <div key={t.key} role="tab" aria-selected={t.key === active?.key} className={`mterm-tab ${t.key === active?.key ? "on" : ""} ${t.exited ? "exited" : ""}`}
                  onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); closeTerminal(t.key); } }}
                  onClick={() => term.set((st) => ({ ...st, active: t.key, focusSignal: st.focusSignal + 1 }))} title={t.cwd || t.title}>
                  <span className="mterm-tab-ic">{t.launch ? "✎" : "›_"}</span>
                  <span className="mterm-tab-name">{t.title}</span>
                  <button className="mterm-x" title="Kill terminal" onClick={(e) => { e.stopPropagation(); t.kill?.(); closeTerminal(t.key); }}>✕</button>
                </div>
              ))}
            </div>
            <div className="mterm-new">
              <button className="mterm-btn" title="New terminal (Ctrl+Shift+`)" onClick={() => openTerminal()}>＋</button>
              <button className="mterm-btn mterm-caret" title="New terminal with…" onClick={() => setMenu((m) => !m)}>▾</button>
              {menu && (
                <div className="mterm-menu">
                  {(info?.shells || []).map((sh, i) => (
                    <button key={sh.id} onClick={() => { setMenu(false); openTerminal({ shell: sh.id }); }}>
                      {sh.name}{i === 0 && <span className="mterm-muted"> default</span>}
                    </button>
                  ))}
                  {!info?.shells?.length && <div className="mterm-muted pad">{info?.error || "Loading…"}</div>}
                </div>
              )}
            </div>
            <div className="mterm-spacer" />
            <button className="mterm-btn" title={s.max ? "Restore panel size" : "Maximize (fill the window)"} onClick={() => setMax(!s.max)}>{s.max ? "⤡" : "⤢"}</button>
            <button className="mterm-btn" title="Hide (Ctrl+`). Terminals keep running." onClick={() => term.set((st) => ({ ...st, open: false, max: false }))}>⌄</button>
          </div>
          <div className="mterm-body">
            {s.tabs.map((t) => (
              <TermView key={t.key} tab={t} visible={shown && t.key === active?.key} theme={theme} info={info} focusSignal={s.focusSignal} size={`${s.max}:${height}`} />
            ))}
          </div>
        </div>
      )}
    </>
  );
}

const patchTab = (key, patch) => term.set((s) => ({ ...s, tabs: s.tabs.map((t) => (t.key === key ? { ...t, ...patch } : t)) }));

function TermView({ tab, visible, theme, info, focusSignal, size }) {
  const host = useRef(null);
  const ref = useRef(null); // { xterm, fit, ws }

  // One xterm and one connection for the life of the tab.
  useEffect(() => {
    if (!info) return;
    if (!info.available) {
      host.current.textContent = info.error || "The terminal isn't available.";
      return;
    }
    const xterm = new XTerm({
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: info.font ? `"${info.font}", ${FONT_FALLBACK}` : FONT_FALLBACK,
      fontSize: 13,
      lineHeight: 1.15,
      scrollback: 10000,
      theme: THEMES[appTheme.get()],
      macOptionIsMeta: true,
      rightClickSelectsWord: true,
    });
    const fit = new FitAddon();
    xterm.loadAddon(fit);
    xterm.loadAddon(new WebLinksAddon((e, uri) => { e.preventDefault(); window.open(uri, "_blank", "noopener"); }));
    const unicode = new Unicode11Addon();
    xterm.loadAddon(unicode);
    xterm.unicode.activeVersion = "11";
    xterm.open(host.current);
    try { fit.fit(); } catch {}

    // Ctrl+C copies when there's a selection (else it interrupts), Ctrl+V pastes; with Shift too.
    xterm.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && k === "c" && (e.shiftKey || xterm.hasSelection())) {
        navigator.clipboard?.writeText(xterm.getSelection()).catch(() => {});
        if (!e.shiftKey) xterm.clearSelection();
        return false;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && k === "v") return false; // the browser's paste event delivers it
      return true;
    });

    let closed = false;
    let ws;
    const send = (m) => ws?.readyState === 1 && ws.send(JSON.stringify(m));
    const connect = () => {
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/terminal/ws`);
      ref.current.ws = ws;
      ws.onopen = () => {
        try { fit.fit(); } catch {}
        const cur = term.get().tabs.find((t) => t.key === tab.key) || tab;
        send({ type: "open", id: cur.id || undefined, shell: cur.shell, cwd: cur.cwd, launch: cur.id ? undefined : cur.launch, cols: xterm.cols, rows: xterm.rows });
      };
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === "ready") {
          if (m.replay) { xterm.reset(); xterm.write(m.replay); }
          patchTab(tab.key, { id: m.id, title: m.title || "shell", cwd: m.cwd });
        } else if (m.type === "data") xterm.write(m.data);
        else if (m.type === "title") patchTab(tab.key, { title: m.title });
        else if (m.type === "gone") {
          xterm.write("\x1b[2m[that terminal has ended; starting a new one]\x1b[0m\r\n");
          patchTab(tab.key, { id: null, launch: undefined });
        } else if (m.type === "error") {
          xterm.write(`\r\n\x1b[31m${m.message}\x1b[0m\r\n`);
          notify(m.message);
        } else if (m.type === "exit") {
          closed = true;
          if (!m.code) return closeTerminal(tab.key);
          xterm.write(`\r\n\x1b[2m[exited with code ${m.code}. Press any key to close]\x1b[0m`);
          patchTab(tab.key, { exited: true });
        }
      };
      ws.onclose = () => {
        if (closed) return;
        xterm.write("\r\n\x1b[2m[disconnected from margin; reconnecting…]\x1b[0m\r\n");
        setTimeout(() => !closed && connect(), 1500);
      };
    };
    ref.current = { xterm, fit, ws: null };
    connect();

    const input = xterm.onData((data) => {
      if (term.get().tabs.find((t) => t.key === tab.key)?.exited) return closeTerminal(tab.key);
      send({ type: "input", data });
    });
    const resized = xterm.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));
    // Titles the program sets (e.g. fish's cwd), but not Windows' default, the program's own path.
    const titled = xterm.onTitleChange((title) => {
      if (!title || /^([A-Za-z]:)?[\\/].*\.(exe|cmd|bat|com)$/i.test(title.trim())) return;
      patchTab(tab.key, { title: title.length > 40 ? `…${title.slice(-39)}` : title });
    });
    // ✕ on the tab kills the shell; closing the page only detaches from it.
    patchTab(tab.key, { kill: () => { closed = true; send({ type: "kill" }); } });

    const ro = new ResizeObserver(() => { if (host.current?.offsetParent) try { fit.fit(); } catch {} });
    ro.observe(host.current);
    return () => {
      closed = true;
      ro.disconnect();
      input.dispose(); resized.dispose(); titled.dispose();
      ws?.close();
      xterm.dispose();
    };
  }, [info]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (ref.current?.xterm) ref.current.xterm.options.theme = THEMES[theme]; }, [theme]);

  useEffect(() => {
    if (!visible || !ref.current?.xterm) return;
    const r = requestAnimationFrame(() => {
      try { ref.current.fit.fit(); } catch {}
      ref.current.xterm.focus();
    });
    return () => cancelAnimationFrame(r);
  }, [visible, focusSignal, size]);

  return <div className="mterm-view" ref={host} style={{ display: visible ? undefined : "none" }} />;
}
