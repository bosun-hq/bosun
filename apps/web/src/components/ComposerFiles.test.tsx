import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileNode } from "@bosun/client-core";
import { PreferencesProvider } from "../state/preferences.tsx";
import type { UploadAttachment } from "../state/attachment-uploads.ts";
import { clearRecentFiles } from "../state/recent-files.ts";
import { MobileComposer } from "./MobileComposer.tsx";
import type { ProjectFiles } from "./useProjectFiles.ts";

const tree: FileNode[] = [
  { name: "src", path: "src", kind: "directory", children: [{ name: "main.ts", path: "src/main.ts", kind: "file" }] },
  { name: "README.md", path: "README.md", kind: "file" },
];

function open(files: Partial<ProjectFiles> = {}, onSend = vi.fn(async () => {}), onUpload?: UploadAttachment) {
  render(
    <PreferencesProvider>
      <MobileComposer
        machine={null}
        inThread
        desktop
        modelChoice={null}
        permissionMode="auto_edit"
        files={{ scope: "m:p", machineName: "Mac mini", machineOnline: true, connection: "connected", list: async () => tree, ...files }}
        onModelChange={() => {}}
        onModeChange={() => {}}
        onSend={onSend}
        onUpload={onUpload}
      />
    </PreferencesProvider>,
  );
  const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
  fireEvent.focus(input);
  const type = (value: string) => fireEvent.change(input, { target: { value, selectionStart: value.length } });
  return { input, type, onSend };
}

afterEach(clearRecentFiles);

describe("files in the composer", () => {
  it("opens a directory, goes back up and puts the picked file into the message", async () => {
    const { input, type, onSend } = open();
    type("看 @");
    expect(await screen.findByTestId("composer-menu-file:src")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("看 @src/");
    expect(screen.getByTestId("composer-menu-dir-path")).toHaveTextContent("src/");
    fireEvent.click(screen.getByTestId("composer-menu-dir-up"));
    expect(input.value).toBe("看 @");
    fireEvent.click(screen.getByTestId("composer-menu-file:src"));
    fireEvent.click(screen.getByTestId("composer-menu-file:src/main.ts"));
    expect(input.value).toBe("看 @src/main.ts ");
    expect(screen.queryByTestId("composer-menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-mention:src/main.ts")).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("看 @src/main.ts", []));
  });

  it("removes a file name with its chip and lists the file as recent the next time", async () => {
    const { input, type } = open();
    type("@READ");
    fireEvent.click(await screen.findByTestId("composer-menu-file:README.md"));
    fireEvent.click(screen.getByRole("button", { name: "移除 @README.md" }));
    expect(input.value.trim()).toBe("");
    type("@");
    expect(within(await screen.findByTestId("composer-menu-file:README.md")).getByText("最近")).toBeInTheDocument();
  });

  it("says why the files cannot be read and reads them again on request", async () => {
    const list = vi.fn<() => Promise<FileNode[]>>().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(tree);
    const { type } = open({ list });
    type("@");
    fireEvent.click(await screen.findByTestId("composer-menu-error-retry"));
    expect(await screen.findByTestId("composer-menu-file:src")).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
  });
});

describe("attachments in the composer", () => {
  it("shows long pasted text as a file that can be removed, and keeps it when sending fails", async () => {
    const { input } = open({}, vi.fn(async () => { throw new Error("离线"); }));
    fireEvent.paste(input, { clipboardData: { files: [], getData: () => "一行日志\n".repeat(60_000) } });
    expect(screen.getByTestId("paste-notice")).toHaveTextContent("粘贴文本转为文件附件");
    const chip = within(screen.getByTestId("attachment-tray")).getByRole("group");
    expect(chip).toHaveTextContent("发送时上传");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent("消息发送失败。离线");
    expect(within(screen.getByTestId("attachment-tray")).getByRole("group")).toHaveTextContent("未发送");
    fireEvent.click(screen.getByRole("button", { name: /^移除附件/ }));
    expect(screen.queryByTestId("attachment-tray")).not.toBeInTheDocument();
  });

  it("uploads a pasted picture at once, tries again on request and sends it along", async () => {
    let settle!: (error?: Error) => void;
    const upload = vi.fn<UploadAttachment>(() => new Promise((resolve, reject) => { settle = error => (error ? reject(error) : resolve()); }));
    const { input, type, onSend } = open({}, undefined, upload);
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    // The desktop web view hands it out only as an item.
    fireEvent.paste(input, { clipboardData: { files: [], items: [{ kind: "file", getAsFile: () => file }], getData: () => "" } });
    expect(upload).toHaveBeenCalledTimes(1);
    const chip = screen.getByTestId("attachment-chip:shot.png");
    expect(chip).toHaveAccessibleName(/上传中/);
    settle(new Error("附件上传失败，请检查网络后重试。"));
    expect(await screen.findByText("附件上传失败，请检查网络后重试。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新上传 shot.png" }));
    expect(upload).toHaveBeenCalledTimes(2);
    settle();
    await waitFor(() => expect(chip).toHaveAccessibleName(/已上传/));
    type("看这张图");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("看这张图", [expect.objectContaining({ name: "shot.png", blob: file })]));
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("stops the upload of a file that is taken out", () => {
    const upload = vi.fn<UploadAttachment>(() => new Promise(() => {}));
    const { input } = open({}, undefined, upload);
    fireEvent.paste(input, { clipboardData: { files: [new File(["x"], "a.log", { type: "text/plain" })], getData: () => "" } });
    fireEvent.click(screen.getByRole("button", { name: "移除附件 a.log" }));
    expect(upload.mock.calls[0]![1].signal!.aborted).toBe(true);
    expect(screen.queryByTestId("attachment-tray")).not.toBeInTheDocument();
  });
});

describe("Enter while an input method chooses words", () => {
  it.each([
    ["Chrome, during the composition", { isComposing: true, keyCode: 13 }],
    ["Safari and the desktop app, after its end", { isComposing: false, keyCode: 229 }],
  ])("does not send: %s", async (_, key) => {
    const { input, type, onSend } = open();
    type("这些 image");
    fireEvent.keyDown(input, { key: "Enter", ...key });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  });
});
