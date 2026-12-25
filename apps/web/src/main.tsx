import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/app.css";
import { App } from "./App.tsx";
import { startMobileShell } from "./mobile/shell.ts";

async function start(rootEl: HTMLElement) {
  const authServices = await startMobileShell();
  // The iOS app carries its own copy of the page and receives notifications natively.
  if (!authServices && "serviceWorker" in navigator) {
    const register = () => {
      void navigator.serviceWorker.register("/sw.js").catch(() => {
        // Service worker registration is best-effort in dev or restricted contexts.
      });
    };
    if (document.readyState === "complete") register();
    else window.addEventListener("load", register);
  }
  createRoot(rootEl).render(
    <React.StrictMode>
      <App {...(authServices ? { authServices } : {})} />
    </React.StrictMode>,
  );
}

const rootEl = document.getElementById("root");
if (rootEl) void start(rootEl);
