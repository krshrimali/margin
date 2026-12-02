import React, { Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
// The built-in terminal (Ctrl+`) is on every view; loaded first so its shortcut wins over the views' own.
import TerminalDock from "./Terminal.jsx";

window.EXCALIDRAW_ASSET_PATH = "/";
// ?view=tasks opens the guided-workflow Tasks view; anything else is the whiteboard.
// Loaded lazily: the whiteboard module loads its board as soon as it is imported.
const tasksView = new URLSearchParams(location.search).get("view") === "tasks";
const View = tasksView ? lazy(() => import("./Tasks.jsx")) : lazy(() => import("./pens.js").then(() => import("./App.jsx")));
createRoot(document.getElementById("root")).render(
  <>
    <Suspense fallback={null}>
      <View />
    </Suspense>
    <TerminalDock />
  </>,
);
