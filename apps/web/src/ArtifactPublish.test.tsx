import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProtocolError } from "@bosun/protocol";
import type { ArtifactItem, BosunDataSource, PublishProgress, WebsiteChange, WebsitePublishPort } from "@bosun/client-core";
import { ArtifactPreviewPane } from "./components/ArtifactPreviewPane.tsx";
import { PublishPage } from "./settings/PublishPage.tsx";

const item = (more: Partial<ArtifactItem> = {}): ArtifactItem => ({
  kind: "artifact", id: "art_1", title: "报告", artifactKind: "html", version: 1, bytes: 10, mime: "text/html", state: "active", previewHtml: "<h1>x</h1>", ts: 1, ...more,
});

function port(over: Partial<WebsitePublishPort> = {}): WebsitePublishPort {
  return {
    configured: vi.fn(async () => true),
    saveCredential: vi.fn(async () => {}),
    deleteCredential: vi.fn(async () => {}),
    preview: vi.fn(async () => ({
      id: "here.now", destination: "here.now · 个人站点", account: "own" as const, access: "public_link" as const, digest: "d1", skipped: [".env.js"],
      files: [{ path: "index.html", size: 1200, contentType: "text/html; charset=utf-8" }, { path: "app.js", size: 300, contentType: "text/javascript; charset=utf-8" }],
    })),
    publish: vi.fn(async () => "https://calm-sun.here.now/"),
    clearUnknownCreate: vi.fn(async () => {}),
    withdraw: vi.fn(async () => {}),
    ...over,
  };
}

const pane = (websites: WebsitePublishPort | undefined, more: Partial<ArtifactItem> = {}, extra: object = {}) => (
  <ArtifactPreviewPane item={item(more)} source={{ websites, thread: () => undefined } as unknown as BosunDataSource} threadId="thr_1" onOpenPublishSettings={() => {}} onClose={() => {}} {...extra} />
);

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("发布网站", () => {
  it("shows every file first, then the progress and the address", async () => {
    let finish = (_url: string) => {};
    let report = (_progress: PublishProgress) => {};
    const websites = port({ publish: vi.fn((_t, _i, _d, progress) => { report = progress!; return new Promise<string>(resolve => { finish = resolve; }); }) });
    const { rerender } = render(pane(websites));
    fireEvent.click(screen.getByTestId("artifact-publish"));
    await waitFor(() => screen.getByTestId("publish-confirm"));
    expect(screen.getByTestId("publish-files-total").textContent).toBe("2 个文件 · 共 1.5 KB");
    expect(screen.getByTestId("publish-files").textContent).toContain("app.js");
    expect(screen.getByTestId("publish-skipped").textContent).toContain(".env.js");
    expect(screen.getByTestId("publish-access").textContent).toBe("知道链接的人都能访问，无需登录");
    expect(websites.publish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("publish-confirm"));
    act(() => report({ phase: "uploading", uploaded: 1, total: 2 }));
    expect(screen.getByTestId("publish-phase").textContent).toBe("正在上传 1/2");
    // It goes on without the dialog.
    fireEvent.click(screen.getByTestId("publish-hide"));
    expect(screen.queryByTestId("artifact-publish-dialog")).toBeNull();
    fireEvent.click(screen.getByTestId("artifact-publish"));
    await act(async () => finish("https://calm-sun.here.now/"));
    expect(screen.getByTestId("publish-url").textContent).toBe("https://calm-sun.here.now/");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    fireEvent.click(screen.getByTestId("publish-open"));
    expect(open).toHaveBeenCalledWith("https://calm-sun.here.now/", "_blank", "noopener,noreferrer");
    expect(websites.publish).toHaveBeenCalledTimes(1);
    rerender(pane(websites));
  });

  it("asks again when the artifact changed under the dialog", async () => {
    const websites = port();
    const { rerender } = render(pane(websites));
    fireEvent.click(screen.getByTestId("artifact-publish"));
    await waitFor(() => screen.getByTestId("publish-confirm"));
    rerender(pane(websites, { version: 2 }));
    expect(screen.getByTestId("publish-stale")).toBeTruthy();
    expect(screen.queryByTestId("publish-confirm")).toBeNull();
    fireEvent.click(screen.getByTestId("publish-repreview"));
    await waitFor(() => screen.getByTestId("publish-confirm"));
    expect(websites.preview).toHaveBeenCalledTimes(2);
  });

  it("needs no key of one's own, names the account of Bosun, and can take the site down", async () => {
    const mine = port();
    const websites = port({ configured: async () => false, preview: vi.fn(async (thread, artifact) => ({
      ...await mine.preview(thread, artifact), account: "bosun" as const, destination: "here.now · Bosun 的账户",
    })) });
    render(pane(websites));
    fireEvent.click(screen.getByTestId("artifact-publish"));
    await screen.findByTestId("publish-confirm");
    expect(screen.getByTestId("publish-destination").textContent).toBe("here.now · Bosun 的账户");
    expect(screen.queryByTestId("publish-open-settings")).toBeNull();
    expect(websites.publish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("publish-confirm"));
    fireEvent.click(await screen.findByTestId("publish-withdraw"));
    await screen.findByTestId("publish-withdrawn");
    expect(websites.withdraw).toHaveBeenCalledWith("d1");
  });

  it("shows the public page of an earlier version and takes it down", async () => {
    const mine = port();
    const websites = port({ preview: vi.fn(async (thread, artifact) => ({
      ...await mine.preview(thread, artifact), earlier: [{ digest: "d0", url: "https://old-sun.here.now/" }],
    })) });
    render(pane(websites));
    fireEvent.click(screen.getByTestId("artifact-publish"));
    expect((await screen.findByTestId("publish-earlier")).textContent).toContain("https://old-sun.here.now/");
    fireEvent.click(screen.getByTestId("publish-earlier-withdraw"));
    await waitFor(() => expect(screen.queryByTestId("publish-earlier")).toBeNull());
    expect(websites.withdraw).toHaveBeenCalledWith("d0");
    expect(screen.getByTestId("publish-confirm")).toBeTruthy();
  });

  it("says when the service has no websites, with another try first and a key only as a choice", async () => {
    const settings = vi.fn();
    let ready = false;
    const mine = port();
    const websites = port({ preview: vi.fn(async (thread, artifact) => {
      if (!ready) throw new ProtocolError("service_unavailable", "");
      return mine.preview(thread, artifact);
    }) });
    render(pane(websites, {}, { onOpenPublishSettings: settings }));
    fireEvent.click(screen.getByTestId("artifact-publish"));
    const again = await screen.findByTestId("publish-try-again");
    expect(screen.getByTestId("publish-error").textContent).toContain("和你的密钥无关");
    ready = true;
    fireEvent.click(again);
    await screen.findByTestId("publish-confirm");
    fireEvent.click(screen.getByTestId("publish-cancel"));
    ready = false;
    fireEvent.click(screen.getByTestId("artifact-publish"));
    fireEvent.click(await screen.findByTestId("publish-open-settings"));
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it("leads to the settings when the key is refused, and to here.now when nobody knows", async () => {
    const settings = vi.fn();
    const refused = port({ publish: async () => { throw new ProtocolError("credentials_rejected", ""); } });
    const { unmount } = render(pane(refused, {}, { onOpenPublishSettings: settings }));
    fireEvent.click(screen.getByTestId("artifact-publish"));
    fireEvent.click(await screen.findByTestId("publish-confirm"));
    fireEvent.click(await screen.findByTestId("publish-open-settings"));
    expect(settings).toHaveBeenCalledTimes(1);
    unmount();

    const websites = port({ publish: async () => { throw new ProtocolError("create_unknown", "?sig=secret"); } });
    render(pane(websites));
    fireEvent.click(screen.getByTestId("artifact-publish"));
    fireEvent.click(await screen.findByTestId("publish-confirm"));
    await screen.findByTestId("publish-clear-unknown");
    expect(screen.getByTestId("publish-error").textContent).toBe("创建结果未知。请先到 here.now 控制台检查是否已创建站点。");
    expect(screen.queryByTestId("publish-retry")).toBeNull();
  });

  it("is only there for a page or a site, on a computer that can publish", () => {
    for (const element of [pane(undefined), pane(port(), { artifactKind: "markdown" }), pane(port(), { state: "deleted" }), pane(port(), {}, { mobile: true })]) {
      const { unmount } = render(element);
      expect(screen.queryByTestId("artifact-publish")).toBeNull();
      unmount();
    }
  });

  it("shows the address of a page that is on the web already", () => {
    const website = "https://calm-sun.here.now/";
    const { rerender } = render(pane(port(), { website }));
    const link = screen.getByTestId("artifact-website-link") as HTMLAnchorElement;
    expect([link.textContent, link.href]).toEqual(["calm-sun.here.now", website]);
    expect(screen.queryByTestId("artifact-publish")).toBeNull();
    rerender(pane(port(), { website, state: "deleted" }));
    expect(screen.queryByTestId("artifact-website")).toBeNull();
  });

  it("keeps the choice and the own key in the account", async () => {
    let choice = { auto: true, ownKey: false };
    const setWebsiteChoice = vi.fn(async ({ auto = choice.auto, key }: WebsiteChange) => {
      choice = { auto, ownKey: key === undefined ? choice.ownKey : key !== null };
    });
    const source = { websiteChoice: () => choice, setWebsiteChoice };
    // The key that this computer already has is only for 发布网站 beside an artifact.
    const websites = port();
    const { rerender } = render(<PublishPage port={websites} source={source} />);
    await waitFor(() => expect(screen.getByTestId("publish-key-status").textContent).toBe("仅用于手动发布"));
    fireEvent.click(screen.getByTestId("publish-key-edit"));
    fireEvent.change(screen.getByTestId("publish-key-input"), { target: { value: "synthetic-local-test-key" } });
    fireEvent.click(screen.getByTestId("publish-key-save"));
    await waitFor(() => expect(screen.getByTestId("publish-key-status").textContent).toBe("已配置"));
    expect(setWebsiteChoice).toHaveBeenLastCalledWith({ key: "synthetic-local-test-key" });
    // The account keeps it now. The older one of this computer is gone, so it cannot come back later.
    expect(websites.saveCredential).not.toHaveBeenCalled();
    expect(websites.deleteCredential).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId("publish-auto"));
    await waitFor(() => expect(setWebsiteChoice).toHaveBeenLastCalledWith({ auto: false }));
    rerender(<PublishPage port={websites} source={source} />);
    expect(screen.getByTestId("publish-auto").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByTestId("publish-key-delete"));
    expect(screen.getByTestId("publish-key-delete-dialog").textContent).toContain("之后自动和手动发布都用 Bosun 的 here.now 账户");
    fireEvent.click(screen.getByTestId("publish-key-delete-confirm"));
    await waitFor(() => expect(screen.getByTestId("publish-key-status").textContent).toBe("使用 Bosun 的账户"));
    expect(setWebsiteChoice).toHaveBeenLastCalledWith({ key: null });
  });

  it("keeps the key out of sight once it is saved", async () => {
    const websites = port({ configured: async () => false });
    render(<PublishPage port={websites} />);
    await waitFor(() => expect(screen.getByTestId("publish-key-status").textContent).toBe("未配置"));
    fireEvent.click(screen.getByTestId("publish-key-edit"));
    const input = screen.getByTestId("publish-key-input") as HTMLInputElement;
    expect(input.type).toBe("password");
    fireEvent.change(input, { target: { value: "short" } });
    expect(screen.getByTestId("publish-key-format")).toBeTruthy();
    expect((screen.getByTestId("publish-key-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "synthetic-local-test-key" } });
    fireEvent.click(screen.getByTestId("publish-key-save"));
    await waitFor(() => expect(screen.getByTestId("publish-key-status").textContent).toBe("已配置"));
    expect(websites.saveCredential).toHaveBeenCalledWith("synthetic-local-test-key");
    expect(document.body.innerHTML).not.toContain("synthetic-local");
    fireEvent.click(screen.getByTestId("publish-key-delete"));
    fireEvent.click(screen.getByTestId("publish-key-delete-confirm"));
    await waitFor(() => expect(screen.getByTestId("publish-key-status").textContent).toBe("未配置"));
  });
});
