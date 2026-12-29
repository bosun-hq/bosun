import React from "react";
import { fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DemoDataSource, LiveUserS3Storage, type LiveUserS3StorageOptions, type Machine } from "@bosun/client-core";
import { clearFilePreviews, filePreviewBytes, useFilePreview } from "../files/useFilePreview.ts";
import { AboutPage } from "./AboutPage.tsx";
import { ImportPage } from "./ImportPage.tsx";
import { PrivacyPage } from "./PrivacyPage.tsx";
import { PhoneStorage, StoragePage } from "./StoragePage.tsx";

const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

/** A bucket that keeps what is written to it. */
function bucket() {
  const objects = new Map<string, Uint8Array>();
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input)).pathname;
    if (init?.method === "PUT") objects.set(url, new Uint8Array(await new Response(init.body).arrayBuffer()));
    else if (init?.method === "DELETE") objects.delete(url);
    else return new Response(new Uint8Array(objects.get(url)!));
    return new Response(null, { status: init?.method === "DELETE" ? 204 : 200 });
  }) as typeof fetch;
}

function storage(options: Partial<LiveUserS3StorageOptions> = {}) {
  const saved: unknown[] = [];
  const port = new LiveUserS3Storage({
    readSnapshot: () => new Map(),
    publishSetting: async value => { saved.push(value); },
    nextHlc: () => ({ wall: 1, n: 0, dev: "d" }),
    blobFetch: bucket(),
    lookupHost: async () => ["203.0.113.7"],
    ...options,
  });
  return { port, saved };
}

afterEach(() => { delete window.__BOSUN_DESKTOP_BRIDGE__; });

describe("存储", () => {
  it("saves a bucket only after its test passed, and forgets the keys", async () => {
    const { port, saved } = storage();
    render(<StoragePage port={port} />);
    fireEvent.click(screen.getByTestId("storage-external-toggle"));
    type("storage-bucket", "blobs");
    type("storage-access-key", "AKIAEXAMPLE12345");
    type("storage-secret-key", "secret-secret-secret-1");
    expect(screen.getByTestId("storage-save")).toBeDisabled();
    fireEvent.click(screen.getByTestId("storage-test"));
    expect(await screen.findByText("连接测试全部通过。")).toBeInTheDocument();

    type("storage-bucket", "other-blobs");
    expect(screen.getByTestId("storage-save")).toBeDisabled();
    fireEvent.click(screen.getByTestId("storage-test"));
    await screen.findByText("连接测试全部通过。");
    fireEvent.click(screen.getByTestId("storage-save"));
    await waitFor(() => expect(screen.queryByTestId("storage-form")).toBeNull());
    expect(saved).toMatchObject([{ bucket: "other-blobs", enabled: true }]);
    expect(screen.getByTestId("storage-status-mode")).toHaveTextContent("外部 S3（AWS S3 · other-blobs）");
    expect(document.body.innerHTML).not.toContain("secret-secret");

    fireEvent.click(screen.getByTestId("storage-delete"));
    fireEvent.click(screen.getByTestId("storage-delete-confirm"));
    await waitFor(() => expect(screen.queryByTestId("storage-delete-dialog")).toBeNull());
    expect(saved.at(-1)).toBeNull();
    expect(screen.getByTestId("storage-external-toggle")).toHaveAttribute("aria-checked", "false");
  });

  it("says that a switch did not work, and leaves it as it was", async () => {
    const { port } = storage();
    await port.saveConfig({
      provider: "aws", endpoint: "https://s3.us-east-1.amazonaws.com", region: "us-east-1", bucket: "blobs", prefix: "",
      accessKeyId: "AKIAEXAMPLE12345", secretAccessKey: "secret-secret-secret-1", forcePathStyle: false, allowInsecureLocal: false,
    });
    vi.spyOn(port, "setEnabled").mockRejectedValue(new Error("offline"));
    render(<PhoneStorage port={port} />);
    fireEvent.click(screen.getByTestId("storage-external-toggle"));
    expect(await screen.findByTestId("storage-action-error")).toHaveTextContent("切回服务端内部默认存储失败，请重试。");
    expect(screen.getByTestId("storage-external-toggle")).toHaveAttribute("aria-checked", "true");
  });
});

describe("导入", () => {
  it("changes the consent of this computer, and lists what each machine imported", async () => {
    const source = new DemoDataSource();
    const [first] = source.machines();
    const machine: Machine = {
      ...first!, projects: [{ ...first!.projects[0]!, id: "prj_a", name: "bosun" }], nativeImportConsent: true,
      nativeImport: { at: 1, groups: [{ project: null, sessions: 2 }, { project: "prj_a", sessions: 5 }, { project: "prj_gone", sessions: 1 }], overflow: 0, candidateMatched: 0, skipped: 0, errors: 0 },
    };
    const set = vi.fn(async (_device: string, enabled: boolean) => ({ account: "a", device: "d", enabled }));
    Object.assign(source, { machines: () => [machine], nativeHistory: { read: async () => ({ account: "a", device: "d", enabled: false }), set } });
    render(<ImportPage source={source} />);
    const toggle = await screen.findByTestId("native-history-consent-switch");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(set).toHaveBeenCalledWith("d", true);
    const list = within(screen.getByTestId(`native-import:${machine.id}`));
    expect(list.getByText("无项目")).toBeInTheDocument();
    expect(list.getByText("5 个会话")).toBeInTheDocument();
    expect(list.getByText("已移除的项目")).toBeInTheDocument();
  });
});

describe("隐私 and 关于", () => {
  it("names the relay and where the keys are", () => {
    const source = Object.assign(new DemoDataSource(), { mode: "live", relayUrl: "wss://relay.example.test/ws", connection: () => "reconnecting" });
    render(<PrivacyPage source={source} />);
    expect(screen.getByTestId("settings-privacy-connection")).toHaveTextContent("重新连接中");
    expect(screen.getByTestId("settings-privacy-relay")).toHaveTextContent(/^relay\.example\.test$/);
    expect(screen.getByText("仅本机，在这个浏览器里")).toBeInTheDocument();
  });

  it("shows how much the opened pictures and files take, and lets go of them", async () => {
    clearFilePreviews();
    const source = Object.assign(new DemoDataSource(), { readFile: async () => ({ text: "x".repeat(2048), truncated: false }) });
    const { unmount } = renderHook(() => useFilePreview({ source, threadId: "thr_1", path: "a.ts", asked: 0, machineName: "a", reachable: true }));
    await waitFor(() => expect(filePreviewBytes()).toBe(2048));
    unmount();
    render(<PrivacyPage source={source} />);
    expect(screen.getByTestId("settings-cache-size")).toHaveTextContent(/^2(\.0)? KB/);
    fireEvent.click(screen.getByTestId("settings-cache-clear"));
    expect(screen.getByTestId("settings-cache-size")).toHaveTextContent(/^0 B/);
    expect(screen.getByTestId("settings-cache-clear")).toBeDisabled();
  });

  it("shows the version and build of the desktop app", () => {
    window.__BOSUN_DESKTOP_BRIDGE__ = { baseUrl: "http://127.0.0.1:4100", token: "t", client: "bosun-desktop", version: "9.9.9", build: "59" };
    render(<AboutPage source={new DemoDataSource()} />);
    expect(screen.getByTestId("about-version")).toHaveTextContent("9.9.9");
    expect(screen.getByTestId("about-build")).toHaveTextContent("59");
    expect(screen.getByTestId("about-client")).toHaveTextContent("Bosun 桌面版");
  });
});
