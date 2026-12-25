import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DemoDataSource } from "@bosun/client-core";

type Answers = Record<string, (params: Record<string, unknown>) => unknown>;

/** Puts the iOS app's message channel into the page, as the app does, and loads the page's modules after it. */
async function startInShell(answers: Answers) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const scope = window as unknown as {
    webkit?: unknown;
    __bosunShellReceive?: (message: string) => void;
  };
  const deliver = (message: unknown) => scope.__bosunShellReceive?.(JSON.stringify(message));
  scope.webkit = {
    messageHandlers: {
      bosunShell: {
        postMessage: (raw: string) => {
          const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
          calls.push({ method, params });
          queueMicrotask(() => deliver({ id, ok: true, result: answers[method]?.(params) ?? null }));
        },
      },
    },
  };
  vi.resetModules();
  const [{ startMobileShell }, { App }] = await Promise.all([import("./mobile/shell.ts"), import("./App.tsx")]);
  const services = await startMobileShell();
  return { calls, deliver, services: services!, App };
}

describe("inside the iOS app", () => {
  const width = window.innerWidth;
  beforeEach(() => {
    window.innerWidth = 390;
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    document.head.innerHTML = '<meta name="viewport" content="width=device-width">';
  });
  afterEach(() => {
    window.innerWidth = width;
    delete (window as { webkit?: unknown }).webkit;
    delete (window as { __bosunShellReceive?: unknown }).__bosunShellReceive;
    window.history.replaceState(null, "", "/");
    vi.resetModules();
  });

  it("opens the page of the link that started the app, and of links that arrive later", async () => {
    const { calls, deliver, services, App } = await startInShell({
      "app.start": () => ({ version: "1.0.0", build: "1", launchUrl: "bosun://usage" }),
    });
    expect(document.querySelector('meta[name="viewport"]')?.getAttribute("content")).toContain("viewport-fit=cover");
    render(<App initialSource={new DemoDataSource()} authServices={services} />);
    expect(screen.getByTestId("tab:usage")).toHaveAttribute("aria-current", "page");
    act(() => deliver({ event: "app.link", url: "bosun://settings" }));
    expect(screen.getByTestId("tab:settings")).toHaveAttribute("aria-current", "page");
    act(() => deliver({ event: "app.link", url: "https://example.test/settings" }));
    expect(screen.getByTestId("tab:settings")).toHaveAttribute("aria-current", "page");
    expect(calls.find(call => call.method === "app.theme")?.params).toMatchObject({ dark: expect.any(Boolean) });
  });

  it("opens the provider's page in the system browser and polls through the app's own connection", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { calls, deliver, services, App } = await startInShell({
      "app.start": () => ({ version: "1.0.0", build: "1", launchUrl: null }),
      "http.start": ({ request, url }) => {
        const providers = String(url).endsWith("/v0/auth/providers");
        queueMicrotask(() => {
          deliver({ event: "http.response", request, status: providers ? 200 : 404, headers: [["content-type", "application/json"]] });
          deliver({ event: "http.data", request, data: btoa(providers ? '{"google":true}' : "{}") });
          deliver({ event: "http.end", request });
        });
      },
    });
    render(<App authServices={services} />);
    fireEvent.click(await screen.findByTestId("signin-oauth-google-btn"));
    await waitFor(() => expect(calls.some(call => call.method === "browser.open")).toBe(true));
    const url = new URL(String(calls.find(call => call.method === "browser.open")!.params.url));
    expect([url.protocol, url.pathname, url.searchParams.get("provider")]).toEqual(["https:", "/v0/auth/oauth/start", "google"]);
    await waitFor(() => expect(calls.find(call => call.method === "http.start" && String(call.params.url).endsWith("/v0/auth/oauth/poll"))?.params)
      .toMatchObject({ method: "POST", credentials: true }));
    expect(open).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    open.mockRestore();
    fetchSpy.mockRestore();
  });
});

describe("on a phone", () => {
  it("hides the dock while a keyboard makes the page itself shorter", async () => {
    vi.resetModules();
    const { App } = await import("./App.tsx");
    const original = { width: window.innerWidth, height: window.innerHeight };
    const size = (width: number, height: number) => act(() => {
      Object.assign(window, { innerWidth: width, innerHeight: height });
      window.dispatchEvent(new Event("resize"));
    });
    size(390, 844);
    try {
      render(<App initialSource={new DemoDataSource()} />);
      expect(screen.getByTestId("mobile-tabbar")).toBeInTheDocument();
      act(() => screen.getByTestId("thread-search").focus());
      size(390, 500);
      expect(screen.queryByTestId("mobile-tabbar")).not.toBeInTheDocument();
      size(390, 844);
      expect(screen.getByTestId("mobile-tabbar")).toBeInTheDocument();
    } finally {
      size(original.width, original.height);
    }
  });
});
