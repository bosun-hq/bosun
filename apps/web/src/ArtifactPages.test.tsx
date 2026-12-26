import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProtocolError } from "@bosun/protocol";
import { DemoDataSource, type AccountSettingsStore, type ArtifactItem, type ArtifactReply } from "@bosun/client-core";
import desktopHost from "../../desktop/crates/bosun-desktop/src/web_host.rs?raw";
import iosHost from "../../ios/Sources/PageAssets.swift?raw";
import { App } from "./App.tsx";
import { ArtifactBridge, isPrivateHost, type ReplyStatus } from "./artifact/bridge.ts";
import { artifactFileName } from "./artifact/export.ts";
import { ARTIFACT_PAGE_CSP, ARTIFACT_SANDBOX } from "./artifact/page.ts";
import { ArtifactPreviewPane } from "./components/ArtifactPreviewPane.tsx";
import { openArtifactStorage } from "./state/artifact-storage.ts";

const item: ArtifactItem = {
  kind: "artifact", id: "art_vote", title: "投票", artifactKind: "html", version: 2, bytes: 10, mime: "text/html", state: "active", replies: true,
  previewHtml: "<h1>选一个</h1>", ts: 1,
};
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function bridge(reply: (reply: ArtifactReply) => Promise<{ disposition: "dispatched" | "queued" | "applied" }>, replies = true) {
  const posted: Record<string, unknown>[] = [];
  const said: ReplyStatus[] = [];
  const kept: Record<string, string>[] = [];
  const opened: string[] = [];
  const full = vi.fn();
  let now = 1_000_000;
  const side = new ArtifactBridge({
    item: { ...item, replies }, pass: "pressed", reply, kept: {}, now: () => now,
    post: message => posted.push(message), onReply: status => said.push(status), onKept: values => kept.push(values), onStorageFull: full,
    onReady: () => {}, onBlocked: () => {}, onOpenPage: () => {}, onOpenLink: url => opened.push(url) > 0,
  });
  return { side, posted, said, kept, opened, full, later: (ms: number) => { now += ms; } };
}

describe("what the page of an artifact may ask for", () => {
  it("sends its reply to the thread, one at a time and five a minute", async () => {
    let release = () => {};
    const send = vi.fn(() => new Promise<{ disposition: "queued" }>(resolve => { release = () => resolve({ disposition: "queued" }); }));
    const { side, posted, said, later } = bridge(send);
    const ask = (requestId: string, more: object) => side.handle({ type: "bosun.reply", requestId, pass: "pressed", ...more });
    ask("r1", { text: "选 A", data: { slot: 1 } });
    ask("r2", { text: "再来" });
    expect(posted).toEqual([{ type: "bosun.replyResult", requestId: "r2", ok: false, reason: "busy", message: "上一条回复正在发送，请稍候" }]);
    release();
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ artifact: "art_vote", version: 2, text: "选 A", data: { slot: 1 } });
    expect(posted.at(-1)).toEqual({ type: "bosun.replyResult", requestId: "r1", ok: true, disposition: "queued" });
    expect(said.at(-1)).toEqual({ state: "sent", disposition: "queued" });

    for (let i = 0; i < 4; i++) { ask(`m${i}`, { text: "x" }); release(); await tick(); }
    ask("over", { text: "x" });
    expect(posted.at(-1)).toMatchObject({ requestId: "over", ok: false, reason: "rate_limited" });
    later(60_001);
    ask("again", { text: "x" });
    expect(send).toHaveBeenCalledTimes(6);
  });

  it("refuses what the machine would refuse, and says why in the pane's words", async () => {
    const send = vi.fn(async () => { throw new ProtocolError("artifact_deleted", "gone"); });
    const { side, posted, said } = bridge(send);
    side.handle({ type: "bosun.reply", requestId: "r1", pass: "pressed", text: "  " });
    side.handle({ type: "bosun.reply", requestId: "r2", pass: "pressed", text: "x".repeat(70_000) });
    expect(posted.map(entry => entry.reason)).toEqual(["invalid", "too_large"]);
    expect(send).not.toHaveBeenCalled();
    side.handle({ type: "bosun.reply", requestId: "r3", pass: "pressed", text: "x" });
    await tick();
    expect(said.at(-1)).toEqual({ state: "error", message: "该产物已被删除，无法回复" });

    const mute = bridge(send, false);
    mute.side.handle({ type: "bosun.reply", requestId: "r4", pass: "pressed", text: "x" });
    expect(mute.posted[0]).toMatchObject({ reason: "invalid" });
  });

  it("sends nothing and opens nothing that no press in the page asked for", () => {
    const send = vi.fn(async () => ({ disposition: "applied" as const }));
    const { side, posted, opened } = bridge(send);
    for (const pass of [undefined, "", "guess", { toString: () => "pressed" }]) {
      side.handle({ type: "bosun.reply", requestId: "r", text: "我自己发的", pass });
      side.handle({ type: "bosun.openLink", url: "https://example.com/", pass });
    }
    expect(posted.map(entry => entry.reason)).toEqual(Array(4).fill("needs_press"));
    expect([send.mock.calls, opened]).toEqual([[], []]);
  });

  it("keeps text only, up to 5 MiB, and opens public sites only, one at a time", () => {
    const { side, kept, opened, full, later } = bridge(async () => ({ disposition: "applied" }));
    const write = (more: object) => side.handle({ type: "bosun.storageWrite", ...more });
    write({ op: "set", key: "a", value: "1" });
    write({ op: "set", key: "__proto__", value: "x" });
    write({ op: "set", key: "b", value: { not: "text" } });
    write({ op: "set", key: "big", value: "x".repeat(5 * 1024 * 1024) });
    write({ op: "remove", key: "a" });
    expect(kept).toHaveLength(3);
    expect(Object.keys(kept[1]!)).toEqual(["a", "__proto__"]);
    expect(Object.keys(kept[2]!)).toEqual(["__proto__"]);
    expect(full).toHaveBeenCalledTimes(1);

    for (const url of ["http://127.0.0.1:8080/", "http://[::1]/", "http://192.168.1.1/", "http://printer.local/", "https://user:pw@example.com/", "javascript:alert(1)", "file:///etc/passwd"]) {
      side.handle({ type: "bosun.openLink", pass: "pressed", url });
    }
    expect(opened).toEqual([]);
    side.handle({ type: "bosun.openLink", pass: "pressed", url: "https://example.com/a" });
    side.handle({ type: "bosun.openLink", pass: "pressed", url: "https://example.com/b" });
    later(5_000);
    side.handle({ type: "bosun.openLink", pass: "pressed", url: "https://example.com/c" });
    expect(opened).toEqual(["https://example.com/a", "https://example.com/c"]);
    expect([isPrivateHost("fd00::1"), isPrivateHost("172.20.0.1"), isPrivateHost("fdic.gov"), isPrivateHost("172.40.0.1")]).toEqual([true, true, false, false]);
  });

  it("has the same policy in the browser and in both apps", () => {
    expect(ARTIFACT_SANDBOX).not.toMatch(/same-origin|top-navigation|popups/);
    const rules = [`sandbox ${ARTIFACT_SANDBOX}`, ...ARTIFACT_PAGE_CSP.split("; "), "frame-ancestors 'self'"];
    expect(desktopHost).toContain(`Content-Security-Policy: ${rules.join("; ")}\\r\\n`);
    const ios = /artifactFramePolicy = \[([\s\S]*?)\]\.joined/.exec(iosHost)![1]!;
    expect([...ios.matchAll(/"([^"]+)"/g)].map(found => found[1])).toEqual(rules);
  });
});

describe("the pane around it", () => {
  const fromPage = (data: unknown, source = (screen.getByTestId("artifact-preview-iframe") as HTMLIFrameElement).contentWindow) =>
    fireEvent(window, new MessageEvent("message", { data, source: source as Window }));

  /** What the page's own script adds after a press. */
  const passOf = () => /"pass":"([^"]+)"/.exec((screen.getByTestId("artifact-preview-iframe").getAttribute("srcdoc") ?? "").replaceAll("&quot;", '"'))![1]!;

  it("takes messages from its own frame only, sends the reply and shows where the message came from", async () => {
    const demo = new DemoDataSource();
    const reply = vi.spyOn(demo, "replyArtifact");
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getByTestId("thread-row:thr_web_push"));
    expect(screen.getByTestId("artifact-card:itm_art_1")).toHaveTextContent("可回复");
    fireEvent.click(screen.getByTestId("artifact-card:itm_art_1"));
    fromPage({ type: "bosun.reply", requestId: "r0", text: "冒充", pass: passOf() }, window);
    fromPage({ type: "bosun.reply", requestId: "r0", text: "没人点" });
    expect(reply).not.toHaveBeenCalled();
    fromPage({ type: "bosun.reply", requestId: "r1", text: "就按这份报告发", pass: passOf() });
    expect(await screen.findByText("回复已送达会话")).toBeInTheDocument();
    expect(reply).toHaveBeenCalledWith("thr_web_push", { artifact: "itm_art_1", version: 2, text: "就按这份报告发" });
    const chip = await screen.findByTestId("user-via-artifact");
    expect(chip).toHaveTextContent("来自产物 · Web Push 协议校验报告.html v2");
    fireEvent.click(screen.getByTestId("artifact-pane-close"));
    fireEvent.click(chip);
    expect(screen.getByTestId("artifact-right-pane")).toBeInTheDocument();
    demo.close();
  });

  it("gives a page back what it kept on this device", async () => {
    const settings = new Map<string, unknown>([["artifact_storage.v0:art_vote", { pick: "b" }]]);
    const store: AccountSettingsStore = {
      getSetting: async (_account, key) => settings.get(key) ?? null,
      setSetting: async (_account, key, value) => void settings.set(key, value),
      updateSetting: async (_account, key, update) => void settings.set(key, update(settings.get(key) ?? null)),
    };
    const close = openArtifactStorage("acc", store);
    render(<ArtifactPreviewPane item={item} onClose={() => {}} />);
    expect(screen.queryByTestId("artifact-preview-iframe")).toBeNull();
    const frame = await screen.findByTestId("artifact-preview-iframe");
    expect(frame.getAttribute("srcdoc")).toContain("&quot;kept&quot;:{&quot;pick&quot;:&quot;b&quot;}");
    fromPage({ type: "bosun.storageWrite", op: "set", key: "pick", value: "c" });
    close();
    await waitFor(() => expect(settings.get("artifact_storage.v0:art_vote")).toEqual({ pick: "c" }));
  });

  it("shows the source, saves the file and deletes the artifact after a question", async () => {
    const demo = new DemoDataSource();
    const remove = vi.fn<(...args: unknown[]) => Promise<void>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const save = vi.fn(async () => {});
    const source = Object.assign(demo, { deleteArtifact: remove, saveFile: save });
    render(<ArtifactPreviewPane item={item} source={source} threadId="thr_1" onClose={() => {}} />);
    expect(screen.getByTestId("artifact-pane-meta")).toHaveTextContent("HTML · v2 · 10 B");
    fireEvent.click(screen.getByTestId("artifact-toggle-source"));
    expect(screen.getByTestId("artifact-source")).toHaveTextContent("<h1>选一个</h1>");
    expect(screen.queryByTestId("artifact-preview-iframe")).toBeNull();

    fireEvent.click(screen.getByTestId("artifact-more"));
    fireEvent.click(screen.getByText("导出文件"));
    expect(await screen.findByText("已保存导出文件")).toBeInTheDocument();
    expect(save).toHaveBeenCalledWith("投票.html", expect.any(Uint8Array));

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.click(screen.getByTestId("artifact-more"));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除产物" }));
    const dialog = screen.getByTestId("artifact-delete-dialog");
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId("artifact-delete-confirm"));
    expect(await screen.findByTestId("artifact-delete-error")).toHaveTextContent("删除失败，请检查网络连接后重试。");
    fireEvent.click(within(dialog).getByTestId("artifact-delete-confirm"));
    await waitFor(() => expect(screen.queryByTestId("artifact-delete-dialog")).toBeNull());
    expect(remove).toHaveBeenLastCalledWith("thr_1", "art_vote");
    demo.close();
  });

  it("stops a page that opens itself again and again, until it is loaded again", () => {
    render(<ArtifactPreviewPane item={item} onClose={() => {}} />);
    const frame = () => screen.queryByTestId("artifact-preview-iframe") as HTMLIFrameElement | null;
    const first = frame();
    fromPage({ type: "bosun.frameReady" });
    expect(frame()).toBe(first);
    for (let i = 0; i < 5; i++) { fromPage({ type: "bosun.frameReady" }); fromPage({ type: "bosun.frameReady" }); }
    expect(frame()).not.toBeNull();
    expect(frame()).not.toBe(first);
    for (let i = 0; i < 2 && frame(); i++) fromPage({ type: "bosun.frameReady" });
    expect(frame()).toBeNull();
    expect(screen.getByText(/已停止运行/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("artifact-refresh"));
    expect(frame()).not.toBeNull();
  });

  it("draws Markdown, and says when a page needs the network", () => {
    const { rerender } = render(<ArtifactPreviewPane item={{ ...item, artifactKind: "markdown", previewHtml: undefined!, previewText: "# 标题" }} onClose={() => {}} />);
    expect(screen.getByRole("heading", { name: "标题" })).toBeInTheDocument();
    rerender(<ArtifactPreviewPane item={item} onClose={() => {}} />);
    fromPage({ type: "bosun.blocked", what: "network" });
    expect(screen.getByTestId("artifact-nav-blocked")).toHaveTextContent("预览不联网，这个产物用到的外部资源没有加载。");
    expect([artifactFileName({ id: "art_1", title: "a/b.html", artifactKind: "html" }), artifactFileName({ id: "art_1", title: "..", artifactKind: "site" })]).toEqual(["a_b.html", "art_1.html"]);
  });
});
