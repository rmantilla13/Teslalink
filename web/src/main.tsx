import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/fonts.css";
import "./styles/components.css";
import "./styles/app.css";
import { App } from "./App";
import { applyTheme } from "./data/prefs";

try {
  const saved = JSON.parse(localStorage.getItem("teslalink.prefs.v1") ?? "{}") as { theme?: "system" | "dark" | "light" };
  applyTheme(saved.theme ?? "system");
} catch {
  applyTheme("system");
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
