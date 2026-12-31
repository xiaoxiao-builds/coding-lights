import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "@fontsource/doto/latin-500.css";
import "@fontsource/doto/latin-700.css";
import "@fontsource/space-grotesk/latin-400.css";
import "@fontsource/space-grotesk/latin-500.css";
import "@fontsource/space-grotesk/latin-700.css";
import "@fontsource/space-mono/latin-400.css";
import "@fontsource/space-mono/latin-700.css";
import "./index.css";
import { initializeLanguage } from "./language-settings";
import { App } from "./App";

function windowLabelFromQuery(): string | undefined {
  const query = new URLSearchParams(window.location.search);
  const value = query.get("codingLightsWindow") ?? query.get("window");
  if (value === "break") return "break";
  if (value === "setup") return "setup";
  if (value === "panel") return "panel";
  if (value === "main" || value === "signal") return "main";
  return undefined;
}

let tauriWindowLabel: string | undefined;
try {
  tauriWindowLabel = getCurrentWindow().label;
} catch {
  tauriWindowLabel = windowLabelFromQuery();
}
const localPreviewHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const isBrowserPreview = window.location.protocol.startsWith("http") && localPreviewHosts.has(window.location.hostname);

if (tauriWindowLabel) {
  document.documentElement.dataset.runtime = "tauri";
  document.documentElement.dataset.window = tauriWindowLabel;
} else if (isBrowserPreview) {
  document.documentElement.dataset.runtime = "browser";
} else {
  invoke("coding_lights_runtime")
    .then(() => {
      document.documentElement.dataset.runtime = "tauri";
    })
    .catch(() => {
      document.documentElement.dataset.runtime = "browser";
    });
}

void initializeLanguage().then(() => ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
));
