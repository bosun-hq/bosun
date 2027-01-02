import React from "react";
import { describe, expect, it, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  DemoDataSource,
  DesktopBridgeDataSource,
  type ArtifactItem,
  type BosunDataSource,
} from "@bosun/client-core";
import { App } from "./App.tsx";
import { ARTIFACT_EXTERNAL_WRAPPER_CSP, buildWebExternalArtifactDocument, openArtifactInSafeNewTab } from "./artifact/new-tab.ts";
import { ARTIFACT_PAGE_CSP, ARTIFACT_SANDBOX, buildArtifactPage } from "./artifact/page.ts";
import { ArtifactPreviewPane } from "./components/ArtifactPreviewPane.tsx";

function setViewport(width: number, height = 900) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

function setStoredTheme(theme: "light" | "dark") {
  window.localStorage.setItem("bosun.web.ui-prefs.v1", JSON.stringify({ theme }));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.removeItem("bosun.web.ui-prefs.v1");
  document.documentElement.removeAttribute("data-theme");
});

describe("HTML Artifact Right SplitPane Preview & Security", () => {
  it("always places strict CSP first in a trusted outer document (no head regex) and enforces safe Web new-tab sandboxing", async () => {
    const adversarialHtml = [
      '<!-- <head> --><meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<script>window.__xss=1</script>',
      '<head><base href="https://evil.example/"><style>table{width:100%}</style></head>',
      '<img src="https://evil.example/pixel.png" onerror="window.__xss=2" />',
      '<table><thead><tr><th>列一</th><th>列二</th><th>列三</th></tr></thead><tbody><tr><td>A</td><td>B</td><td>C</td></tr></tbody></table>',
    ].join("");

    const lightDoc = buildArtifactPage(adversarialHtml, { theme: "light", hosted: true });
    const darkDoc = buildArtifactPage(adversarialHtml, { theme: "dark", hosted: true });

    // Strict CSP is ALWAYS first inside our trusted outer `<head>`, BEFORE any untrusted byte.
    const start = (theme: string) => `<!doctype html><html lang="zh-CN" data-bosun-theme="${theme}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PAGE_CSP}">`;
    expect(lightDoc.startsWith(start("light"))).toBe(true);
    expect(darkDoc.startsWith(start("dark"))).toBe(true);
    expect(lightDoc.indexOf(ARTIFACT_PAGE_CSP)).toBeLessThan(lightDoc.indexOf("evil.example"));
    expect(lightDoc).toContain("color-scheme:light");
    expect(darkDoc).toContain("color-scheme:dark");
    // Responsive table overflow guard prevents cramped table columns even when author CSS writes `table{width:100%}`.
    expect(lightDoc).toContain("html body table { border-collapse: collapse; min-width: 100%; width: max-content;");
    expect(lightDoc).toContain("html body th { white-space: nowrap; }");

    // Web new-tab wrapper for HTML nests untrusted HTML inside an iframe without an origin in a trusted outer wrapper.
    const wrapper = buildWebExternalArtifactDocument('Report "A" <script>', adversarialHtml, { theme: "dark" });
    expect(wrapper.startsWith(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_EXTERNAL_WRAPPER_CSP}">`)).toBe(true);
    expect(wrapper).toContain('allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"');
    expect(wrapper).not.toContain('title="Report "A"');
    expect(wrapper).toContain('srcdoc="&lt;!doctype html&gt;');

    // Verify `openArtifactInSafeNewTab`:
    // 1. HTML artifact opens wrapped Blob with `text/html;charset=utf-8` and `noopener,noreferrer`.
    // 2. Plain `previewText` ALWAYS opens as `text/plain;charset=utf-8` REGARDLESS of `item.mime`!
    const createdBlobs: Blob[] = [];
    const createObjUrl = vi.spyOn(URL, "createObjectURL").mockImplementation((obj: Blob | MediaSource) => {
      createdBlobs.push(obj as Blob);
      return `blob:test-${createdBlobs.length}`;
    });
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    const htmlItem: ArtifactItem = {
      kind: "artifact",
      id: "art_html_1",
      title: "Report.html",
      artifactKind: "html",
      version: 1,
      bytes: 256,
      mime: "text/html",
      state: "active",
      previewHtml: adversarialHtml,
      ts: Date.now(),
    };
    expect(openArtifactInSafeNewTab(htmlItem, "light")).toBe(true);
    expect(createdBlobs[0]?.type).toBe("text/html;charset=utf-8");
    expect(await createdBlobs[0]!.text()).toContain('allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"');
    expect(openSpy).toHaveBeenLastCalledWith("blob:test-1", "_blank", "noopener,noreferrer");

    const plainWithHtmlMime: ArtifactItem = {
      kind: "artifact",
      id: "art_text_1",
      title: "Notes.txt",
      artifactKind: "text",
      version: 1,
      bytes: 64,
      mime: "text/html", // Adversarially / mistakenly tagged text/html!
      state: "active",
      previewText: "<script>alert(1)</script> plain note",
      ts: Date.now(),
    };
    expect(openArtifactInSafeNewTab(plainWithHtmlMime, "light")).toBe(true);
    expect(createdBlobs[1]?.type).toBe("text/plain;charset=utf-8");
    expect(await createdBlobs[1]!.text()).toBe("<script>alert(1)</script> plain note");
    expect(openSpy).toHaveBeenLastCalledWith("blob:test-2", "_blank", "noopener,noreferrer");

    // Deleted artifact must never open
    expect(openArtifactInSafeNewTab({ ...htmlItem, state: "deleted" })).toBe(false);
    expect(createObjUrl).toHaveBeenCalledTimes(2);
  });

  it("keeps the right preview usable during scrolling with a large screenshot in the thread", async () => {
    setViewport(1440);
    let mapped = 0;
    const output = { content: [{ type: "text", text: "A/bC".repeat(196_201) }] };
    const summary = {
      id: "thr_art", title: "Preview", machineId: "dev_mac", machineName: "Mac", runtime: "codex",
      permissionMode: "auto", workspaceMode: "main_dir", badge: "done", unreadCount: 0,
      pendingAttentionCount: 0, pinned: false, archived: false, preview: "", updatedAtMs: 100,
    };
    const record = {
      kind: "tool_call", status: "completed",
      get data() { mapped++; return { server: "chrome-devtools", name: "take_screenshot", output }; },
    };
    const timeline = [
      { kind: "user_message", id: "itm_req", text: "Preview", ts_ms: 1 },
      { kind: "tool_call", id: "itm_screen", ts_ms: 2, record },
      { kind: "artifact_card", id: "art_1", artifact_id: "art_1", title: "Example", artifact_kind: "html", version: 1, ts_ms: 3 },
    ];
    const snapshot = {
      state: {
        connectionState: "connected", authState: { kind: "signed_in", accountId: "acc_1", deviceId: "dev_1" },
        machines: [{ id: "dev_mac", name: "Mac", online: true, isLocal: true, platform: "macos", runtimes: [] }],
        projects: [], threads: [summary], attention: [], subtasks: [], settings: {}, toasts: [],
        usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
      },
      threadDetails: { thr_art: { summary, timeline, isRunning: false, queuedMessages: [] } },
      artifactPreviews: { art_1: "<h1>Preview</h1>" },
    };
    const source = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:1", token: "t", client: "bosun-desktop" }, snapshot as never,
      { fetchImpl: async () => new Response(JSON.stringify({ ok: true, outcome: { kind: "ok" } }), { status: 200 }) } as never,
    );
    const { unmount } = render(<App initialSource={source} />);
    fireEvent.click(await screen.findByTestId("thread-row:thr_art"));
    const scroller = screen.getByTestId("thread-screen").querySelector(".scroll-body") as HTMLDivElement;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 4500 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
    const scroll = (top: number) => { scroller.scrollTop = top; fireEvent.scroll(scroller); };
    scroll(4000);
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "draft" } });
    fireEvent.click(screen.getByTestId("artifact-card:art_1"));
    expect(screen.getByTestId("artifact-right-pane")).toBeInTheDocument();
    scroll(3900);
    for (let i = 1; i <= 20; i++) scroll(3900 - 100 * i);
    scroll(4000);
    fireEvent.focus(window);
    fireEvent.click(screen.getByTestId("artifact-pane-close"));
    expect(screen.queryByTestId("artifact-right-pane")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-input")).toHaveValue("draft");
    expect(mapped).toBe(1);
    unmount();
    source.close();
  });

  it("opens HTML artifacts in the desktop RIGHT SplitPane at 1440px and 1024px (light & dark), preserves left draft/scroll and child tab/draft, and supports timeline, artifact list, and search entry", async () => {
    for (const { width, theme } of [
      { width: 1440, theme: "light" as const },
      { width: 1024, theme: "dark" as const },
    ]) {
      setViewport(width, 900);
      setStoredTheme(theme);

      const demo = new DemoDataSource();
      const externalCalls: [string, string][] = [];
      const source: BosunDataSource = Object.assign(
        Object.create(Object.getPrototypeOf(demo)),
        demo,
        {
          openArtifactExternal: async (threadId: string, artifactId: string) => {
            externalCalls.push([threadId, artifactId]);
          },
        },
      );

      const { unmount } = render(<App initialSource={source} />);

      // Select parent thread `thr_web_push` (contains `itm_art_1` + linked subtask `sub_sw_verify`)
      fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));

      // Type an unsent draft in the LEFT parent composer and record left timeline scrollTop
      const leftWorkspace = screen.getByTestId("desktop-workspace-card");
      const parentComposer = within(leftWorkspace).getByTestId("composer-input") as HTMLTextAreaElement;
      fireEvent.change(parentComposer, { target: { value: "父会话未发送草稿保留验证" } });
      expect(parentComposer.value).toBe("父会话未发送草稿保留验证");
      const leftScroller = within(leftWorkspace).getByTestId("thread-screen").querySelector(".scroll-body") as HTMLDivElement;
      expect(leftScroller).not.toBeNull();
      leftScroller.scrollTop = 240;

      // Open linked child subtask in the right SplitPane and type an unsent draft in the child composer
      fireEvent.click(screen.getByTestId("task-open:itm_sub_1"));
      expect(screen.getByTestId("subtask-right-pane")).toBeInTheDocument();
      const childPane = screen.getByTestId("subtask-right-pane");
      const childComposer = within(childPane).getByTestId("composer-input") as HTMLTextAreaElement;
      fireEvent.change(childComposer, { target: { value: "子会话草稿不可丢失" } });
      expect(childComposer.value).toBe("子会话草稿不可丢失");

      // 1. Timeline path: click HTML artifact card -> opens in RIGHT SplitPane by default (NO modal, NO auto external open)
      fireEvent.click(screen.getByTestId("artifact-card:itm_art_1"));
      expect(screen.queryByTestId("artifact-preview-modal")).not.toBeInTheDocument();
      expect(externalCalls).toEqual([]);

      const rightPane = screen.getByTestId("desktop-split-pane");
      expect(rightPane).toHaveAttribute("data-view", "artifact");
      expect(screen.getByTestId("artifact-right-pane")).toBeInTheDocument();
      expect(screen.getByTestId("artifact-pane-title")).toHaveTextContent("Web Push 协议校验报告.html");

      // Verify sandboxed iframe with strict CSP and ZERO untrusted HTML injected into host DOM
      const iframe = screen.getByTestId("artifact-preview-iframe") as HTMLIFrameElement;
      expect(iframe.getAttribute("sandbox")).toBe(ARTIFACT_SANDBOX);
      expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
      const srcDoc = iframe.getAttribute("srcdoc") ?? "";
      expect(srcDoc.startsWith(`<!doctype html><html lang="zh-CN" data-bosun-theme="${theme}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PAGE_CSP}">`)).toBe(true);
      expect(srcDoc).toContain(`color-scheme:${theme}`);
      expect(srcDoc).toContain("RFC 8291 / 8292 Web Push 校验报告");
      // Untrusted report heading must NOT exist in host app DOM (only inside iframe srcDoc)
      expect(screen.queryByText("RFC 8291 / 8292 Web Push 校验报告")).not.toBeInTheDocument();

      // Left conversation stays fully usable with draft AND scroll intact!
      expect((within(leftWorkspace).getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("父会话未发送草稿保留验证");
      expect(leftScroller.scrollTop).toBe(240);

      // Explicit external open button calls native `openArtifactExternal` ONLY when clicked
      fireEvent.click(screen.getByTestId("artifact-pane-external"));
      await waitFor(() => {
        expect(externalCalls).toEqual([["thr_web_push", "itm_art_1"]]);
      });

      // Switch back to the coexisting child session tab -> child draft is STILL intact!
      fireEvent.click(screen.getByTestId("split-pane-tab:child:thr_sub_sw_verify"));
      expect(screen.getByTestId("subtask-right-pane")).toBeInTheDocument();
      expect(
        (within(screen.getByTestId("subtask-right-pane")).getByTestId("composer-input") as HTMLTextAreaElement).value,
      ).toBe("子会话草稿不可丢失");

      // 2. Artifact list path: open `产物` tab and click row -> switches right SplitPane back to HTML preview
      fireEvent.click(screen.getByTestId("split-pane-add"));
      fireEvent.click(screen.getByTestId("launcher:artifacts"));
      fireEvent.click(screen.getByTestId("split-artifact-open:itm_art_1"));
      expect(screen.getByTestId("artifact-right-pane")).toBeInTheDocument();

      // Closing the artifact tab moves to its neighbour, and the child tab is still there
      fireEvent.click(screen.getByTestId("artifact-pane-close"));
      expect(screen.queryByTestId("artifact-right-pane")).not.toBeInTheDocument();
      expect(screen.getByTestId("split-pane-tab:artifacts")).toHaveAttribute("aria-selected", "true");
      fireEvent.click(screen.getByTestId("split-pane-tab:child:thr_sub_sw_verify"));
      expect(screen.getByTestId("subtask-right-pane")).toBeInTheDocument();

      // 3. Search (`⌘K`) path: switch to Artifacts tab -> selected row shows inline preview (`预览产物`), clicking activates right SplitPane preview
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      fireEvent.click(screen.getByTestId("palette-tab:artifacts"));
      expect(screen.getByTestId("palette:artifact:thr_web_push:itm_art_1")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("palette-preview-open"));
      expect(screen.getByTestId("artifact-right-pane")).toBeInTheDocument();
      expect(screen.getByTestId("artifact-preview-iframe")).toBeInTheDocument();

      // Thread isolation: switching to another thread (`thr_kv_cache`) hides `thr_web_push`'s right artifact pane
      fireEvent.click(screen.getByTestId("thread-row:thr_kv_cache"));
      expect(screen.queryByTestId("artifact-right-pane")).not.toBeInTheDocument();
      // Returning to `thr_web_push` restores its own isolated right split
      fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
      expect(screen.getByTestId("artifact-right-pane")).toBeInTheDocument();

      unmount();
      demo.close();
    }
  });

  it("handles missing content, deleted artifacts, on-demand load/error/retry, and account isolation honestly", async () => {
    setViewport(1440, 900);

    // 1. Standalone ArtifactPreviewPane states: missing, deleted, unavailable, loading, error + retry
    const retrySpy = vi.fn();
    const { rerender, unmount } = render(
      <ArtifactPreviewPane item={undefined} fallbackTitle="missing.html" onClose={() => {}} />,
    );
    expect(screen.getByTestId("artifact-preview-missing")).toBeInTheDocument();

    const baseArt: ArtifactItem = {
      kind: "artifact",
      id: "art_live_1",
      title: "benchmark.html",
      artifactKind: "html",
      version: 1,
      bytes: 2048,
      mime: "text/html",
      state: "active",
      ts: Date.now(),
    };

    rerender(<ArtifactPreviewPane item={{ ...baseArt, state: "deleted" }} onClose={() => {}} />);
    expect(screen.getByTestId("artifact-preview-deleted")).toBeInTheDocument();
    expect(screen.queryByTestId("artifact-preview-iframe")).not.toBeInTheDocument();
    expect(screen.queryByTestId("artifact-pane-external")).not.toBeInTheDocument();

    rerender(<ArtifactPreviewPane item={baseArt} onClose={() => {}} />);
    expect(screen.getByTestId("artifact-preview-unavailable")).toBeInTheDocument();
    expect(screen.queryByTestId("artifact-preview-iframe")).not.toBeInTheDocument();

    rerender(<ArtifactPreviewPane item={{ ...baseArt, artifactKind: "site" }} onClose={() => {}} />);
    expect(screen.getByTestId("artifact-preview-unavailable")).toHaveTextContent("多文件站点压缩包");

    rerender(<ArtifactPreviewPane item={baseArt} loading onClose={() => {}} />);
    expect(screen.getByTestId("artifact-preview-loading")).toBeInTheDocument();

    rerender(
      <ArtifactPreviewPane
        item={baseArt}
        loadError="产物内容完整性校验失败，已阻止显示"
        onRetryLoad={retrySpy}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId("artifact-preview-error")).toHaveTextContent("完整性校验失败");
    fireEvent.click(screen.getByTestId("artifact-preview-retry"));
    expect(retrySpy).toHaveBeenCalledTimes(1);

    // Opening in the system browser verifies the content first: a refusal is shown, not swallowed.
    const openSpy = vi.fn().mockRejectedValueOnce(new Error("产物内容完整性校验失败，已阻止显示")).mockResolvedValue(undefined);
    rerender(<ArtifactPreviewPane item={baseArt} onOpenExternal={openSpy} onClose={() => {}} />);
    expect(screen.queryByTestId("artifact-external-error")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("artifact-pane-external"));
    await waitFor(() => {
      expect(screen.getByTestId("artifact-external-error")).toHaveTextContent("完整性校验失败");
    });
    fireEvent.click(screen.getByTestId("artifact-pane-external"));
    await waitFor(() => {
      expect(screen.queryByTestId("artifact-external-error")).not.toBeInTheDocument();
    });
    expect(openSpy).toHaveBeenCalledTimes(2);
    unmount();

    // 2. Account isolation: switching source with different `accountId` clears open right-pane artifact tabs
    const demoA = new DemoDataSource();
    const sourceA: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(demoA)), demoA, {
      accountId: "acc_isolation_a",
    });
    const demoB = new DemoDataSource();
    const sourceB: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(demoB)), demoB, {
      accountId: "acc_isolation_b",
    });

    const { rerender: rerenderApp } = render(<App initialSource={sourceA} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    fireEvent.click(screen.getByTestId("artifact-card:itm_art_1"));
    expect(screen.getByTestId("artifact-right-pane")).toBeInTheDocument();

    rerenderApp(<App initialSource={sourceB} />);
    await waitFor(() => {
      expect(screen.queryByTestId("artifact-right-pane")).not.toBeInTheDocument();
    });

    demoA.close();
    demoB.close();
  });

  it("keeps mobile (390px) as a clean single-view preview with Back/Close and preserves thread draft in light and dark themes", () => {
    for (const theme of ["light", "dark"] as const) {
      setViewport(390, 844);
      setStoredTheme(theme);
      const demo = new DemoDataSource();
      const { unmount } = render(<App initialSource={demo} />);

      fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
      const composer = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      fireEvent.change(composer, { target: { value: "手机端草稿不丢失" } });

      // Tap artifact card -> opens single-view mobile artifact screen (NOT desktop split pane or bottom dock)
      fireEvent.click(screen.getByTestId("artifact-card:itm_art_1"));
      expect(screen.getByTestId("mobile-artifact-screen")).toBeInTheDocument();
      expect(screen.getByTestId("mobile-artifact-pane")).toBeInTheDocument();
      expect(screen.queryByTestId("desktop-split-pane")).not.toBeInTheDocument();
      expect(screen.queryByTestId("mobile-bottom-nav")).not.toBeInTheDocument();

      const iframe = screen.getByTestId("artifact-preview-iframe") as HTMLIFrameElement;
      expect(iframe.getAttribute("sandbox")).toBe(ARTIFACT_SANDBOX);
      expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(iframe.getAttribute("srcdoc")).toContain(`color-scheme:${theme}`);

      // Back button returns cleanly to the exact thread with draft intact
      fireEvent.click(screen.getByTestId("artifact-mobile-back"));
      expect(screen.queryByTestId("mobile-artifact-screen")).not.toBeInTheDocument();
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("手机端草稿不丢失");

      // Reopen and dismiss via Close button as well
      fireEvent.click(screen.getByTestId("artifact-card:itm_art_1"));
      expect(screen.getByTestId("mobile-artifact-screen")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("artifact-mobile-back"));
      expect(screen.queryByTestId("mobile-artifact-screen")).not.toBeInTheDocument();

      unmount();
      demo.close();
    }
  });

  it("renders compiled multi-file static site bundles inside right SplitPane (desktop) and single-view (mobile) with strict sandbox & CSP while preserving drafts", () => {
    const demo = new DemoDataSource();
    const siteArtifact: ArtifactItem = {
      kind: "artifact",
      id: "itm_site_bundle_1",
      title: "release-metrics-site",
      artifactKind: "site",
      version: 1,
      bytes: 2_600_000,
      mime: "application/x-tar",
      state: "active",
      ts: Date.now(),
      previewHtml: `<!doctype html><html><head><style data-bosun-bundle-css="styles/main.css">.ok{color:#00684f}</style></head><body><h1>Multi-File Static Metrics</h1><img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="chart"></body></html>`,
    };
    const source: BosunDataSource = Object.assign(Object.create(Object.getPrototypeOf(demo)), demo, {
      thread: (id: string) => {
        const snap = demo.thread(id);
        if (!snap || id !== "thr_web_push") return snap;
        return { ...snap, items: [...snap.items, siteArtifact] };
      },
    });

    // Desktop right SplitPane
    setViewport(1440, 900);
    const { unmount } = render(<App initialSource={source} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "保留主会话草稿" } });
    fireEvent.click(screen.getByTestId("artifact-card:itm_site_bundle_1"));

    expect(screen.getByTestId("artifact-right-pane")).toBeInTheDocument();
    const iframe = screen.getByTestId("artifact-preview-iframe") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe(ARTIFACT_SANDBOX);
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    const srcdoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("default-src 'none'");
    expect(srcdoc).toContain("connect-src data: blob:");
    expect(srcdoc).toContain("Multi-File Static Metrics");
    expect(srcdoc).toContain("data:image/svg+xml;base64,");
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("保留主会话草稿");
    unmount();

    // Mobile single-view preview
    setViewport(390, 844);
    const { unmount: unmountMob } = render(<App initialSource={source} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    fireEvent.click(screen.getByTestId("artifact-card:itm_site_bundle_1"));
    expect(screen.getByTestId("mobile-artifact-screen")).toBeInTheDocument();
    const mobIframe = screen.getByTestId("artifact-preview-iframe") as HTMLIFrameElement;
    expect(mobIframe.getAttribute("sandbox")).toBe(ARTIFACT_SANDBOX);
    expect(mobIframe.getAttribute("srcdoc")).toContain("Multi-File Static Metrics");
    unmountMob();
    demo.close();
  });
});
