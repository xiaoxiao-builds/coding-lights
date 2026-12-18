import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/doto/latin-500.css";
import "@fontsource/doto/latin-700.css";
import "@fontsource/space-grotesk/latin-400.css";
import "@fontsource/space-grotesk/latin-500.css";
import "@fontsource/space-grotesk/latin-700.css";
import "@fontsource/space-mono/latin-400.css";
import "@fontsource/space-mono/latin-700.css";
import "./index.css";
import "./demo.css";
import { applyLanguage } from "./language";
import { DemoApp } from "./DemoApp";

const initialLang = new URLSearchParams(window.location.search).get("lang");
applyLanguage(initialLang === "zh" || initialLang === "en" ? initialLang : "system", navigator.language || "en");

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <DemoApp />
  </React.StrictMode>,
);
