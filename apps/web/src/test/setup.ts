import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { pressGuard } from "../components/cards/Card.tsx";
import { clearKept } from "../state/kept.ts";

// A test presses a button as soon as it is drawn.
pressGuard.ms = 0;

afterEach(() => {
  cleanup();
  clearKept();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// Unit tests never reach the real relay: the sign-in screen asks its server which sign-in methods
// are enabled, and a test that renders it without a fake `fetchImpl` must not do a DNS lookup.
if (typeof globalThis.fetch === "function") {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (/^https?:\/\/relay\.bosun\.sh(?:[/:?#]|$)/.test(url)) {
      return Promise.reject(new TypeError("Network access to the relay is disabled in unit tests"));
    }
    return realFetch(input, init);
  }) as typeof fetch;
}
