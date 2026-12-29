import React, { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DemoDataSource } from "@bosun/client-core";
import { App } from "./App.tsx";
import { MobileComposer } from "./components/MobileComposer.tsx";
import { VoiceSection } from "./settings/VoiceSettings.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";
import type { Heard, VoiceLanguageChoice } from "./voice/engine.ts";
import { filesFor, type ModelFile } from "./voice/models.ts";

/** The microphone, the recognition and the disk of this test. */
const fake = vi.hoisted(() => ({
  supported: true,
  denied: undefined as string | undefined,
  kept: new Set<string>(),
  open: 0,
  sound: undefined as ((pcm: Float32Array) => void) | undefined,
  unplug: undefined as (() => void) | undefined,
  choices: [] as string[],
  hear: undefined as ((heard: { settled: string; pending: string }) => void) | undefined,
  fail: undefined as (() => void) | undefined,
  text: "" as string | Error,
  download: undefined as ((files: readonly { sha256: string; bytes: number }[], onProgress: (bytes: number) => void, signal: AbortSignal) => Promise<void>) | undefined,
}));

vi.mock("./voice/microphone.ts", async original => ({
  ...await original<typeof import("./voice/microphone.ts")>(),
  canListen: () => fake.supported,
  openMicrophone: async (onSound: (pcm: Float32Array) => void, onEnd: () => void) => {
    if (fake.denied) throw new DOMException("", fake.denied);
    fake.open++;
    fake.sound = onSound;
    fake.unplug = onEnd;
    let closed = false;
    return { close: () => { if (!closed) fake.open--; closed = true; } };
  },
}));
vi.mock("./voice/recognizer.ts", () => ({
  releaseRecognizer: () => {},
  recognize: (choice: VoiceLanguageChoice, hear: (heard: Heard) => void, fail: () => void) => {
    fake.choices.push(choice);
    fake.hear = hear;
    fake.fail = fail;
    return {
      push: () => {},
      use: (next: VoiceLanguageChoice) => fake.choices.push(next),
      finish: async () => { if (fake.text instanceof Error) throw fake.text; return fake.text; },
      cancel: () => {},
    };
  },
}));
vi.mock("./voice/models.ts", async original => ({
  ...await original<typeof import("./voice/models.ts")>(),
  openModelStore: () => ({
    list: async () => [...fake.kept], read: async () => undefined, write: async () => {}, remove: async (name: string) => void fake.kept.delete(name),
  }),
  downloadModels: (_store: unknown, files: readonly ModelFile[], onProgress: (bytes: number) => void, signal: AbortSignal) => fake.download!(files, onProgress, signal),
}));

const keep = (choice: VoiceLanguageChoice) => { for (const file of filesFor(choice)) fake.kept.add(file.sha256); };

beforeEach(() => {
  Object.assign(fake, { supported: true, denied: undefined, kept: new Set(), open: 0, choices: [], text: "" });
  Object.defineProperty(window, "innerWidth", { value: 1440, writable: true, configurable: true });
});

function Composer({ start = "" }: { start?: string }) {
  const [draft, setDraft] = useState(start);
  return (
    <PreferencesProvider>
      <MobileComposer machine={null} modelChoice={null} permissionMode="auto_edit" desktop draft={draft} onDraftChange={setDraft}
        onModelChange={() => {}} onModeChange={() => {}} onSend={onSend} />
    </PreferencesProvider>
  );
}
const onSend = vi.fn(async () => {});
const input = () => screen.getByTestId<HTMLTextAreaElement>("composer-input");
const record = async () => {
  fireEvent.click(screen.getByTestId("voice-start"));
  await screen.findByTestId("voice-finish");
};

describe("voice input", () => {
  it("shows what it hears and leaves the text in the box to be sent", async () => {
    keep("auto");
    render(<Composer start="看一下输入框" />);
    input().focus();
    input().setSelectionRange(2, 2);
    fireEvent.select(input());
    await record();
    expect(input()).not.toBeVisible();
    expect(screen.getByTestId("voice-text")).toHaveTextContent("看一请说话下输入框");
    expect(screen.getByTestId("voice-finish")).toHaveFocus();
    act(() => fake.hear!({ settled: "定的", pending: "未定" }));
    expect(screen.getByTestId("voice-text")).toHaveTextContent("看一定的未定下输入框");
    expect([...document.querySelectorAll(".voice-text__new[data-pending]")].map(part => part.textContent).join("")).toBe("未定");
    act(() => { for (let piece = 0; piece < 50; piece++) fake.sound!(new Float32Array(640)); });
    expect(screen.getByRole("timer")).toHaveTextContent("0:02");

    fake.text = "整句";
    fireEvent.click(screen.getByTestId("voice-finish"));
    expect(screen.getByRole("status")).toHaveTextContent("正在整理文字");
    expect(fake.open).toBe(0);
    await waitFor(() => expect(input()).toHaveValue("看一整句下输入框"));
    await waitFor(() => expect(input()).toHaveFocus());
    expect(input().selectionStart).toBe(4);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("goes after a draft that nobody has touched yet", async () => {
    keep("auto");
    fake.text = "and this";
    render(<Composer start="Fix that" />);
    await record();
    fireEvent.click(screen.getByTestId("voice-finish"));
    await waitFor(() => expect(input()).toHaveValue("Fix that and this"));
  });

  it("asks before the first download, shows how far it is, and then records", async () => {
    let finish = () => {};
    fake.download = (files, onProgress) => new Promise(resolve => {
      onProgress(41_000_000);
      finish = () => { for (const file of files) fake.kept.add(file.sha256); resolve(); };
    });
    render(<Composer />);
    fireEvent.click(screen.getByTestId("voice-start"));
    expect(await screen.findByTestId("voice-setup")).toHaveTextContent("先下载中文和英文识别模型约 76 MB，只需下载一次。识别在这台设备上完成，录音不上传，也不保存。");
    fireEvent.keyDown(screen.getByTestId("voice-download"), { key: "Escape" });
    expect(screen.queryByTestId("voice-setup")).not.toBeInTheDocument();
    expect(screen.getByTestId("voice-start")).toHaveFocus();

    fireEvent.click(screen.getByTestId("voice-start"));
    fireEvent.click(await screen.findByTestId("voice-download"));
    expect(screen.getByTestId("voice-bar")).toHaveTextContent("正在下载识别模型，41 / 76 MB");
    expect(fake.open).toBe(0);
    await act(async () => finish());
    await screen.findByTestId("voice-finish");
    expect(fake.open).toBe(1);
  });

  it("stops a download that is cancelled, and says when one fails", async () => {
    let stopped: AbortSignal | undefined;
    fake.download = (_files, _progress, signal) => { stopped = signal; return new Promise(() => {}); };
    render(<Composer />);
    fireEvent.click(screen.getByTestId("voice-start"));
    fireEvent.click(await screen.findByTestId("voice-download"));
    fireEvent.click(screen.getByTestId("voice-cancel"));
    expect(stopped!.aborted).toBe(true);
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("voice-error")).not.toBeInTheDocument();

    fake.download = async () => { throw new TypeError("Failed to fetch"); };
    fireEvent.click(screen.getByTestId("voice-start"));
    fireEvent.click(await screen.findByTestId("voice-download"));
    expect(await screen.findByTestId("voice-error")).toHaveTextContent("识别模型没有下载完。检查网络后再试一次。");
  });

  it("drops the recording on Escape, and with the page", async () => {
    keep("auto");
    const { unmount } = render(<Composer start="草稿" />);
    await record();
    act(() => fake.hear!({ settled: "不要了", pending: "" }));
    fireEvent.keyDown(screen.getByTestId("voice-finish"), { key: "Escape" });
    expect(fake.open).toBe(0);
    expect(input()).toBeVisible();
    expect(input()).toHaveValue("草稿");
    await record();
    expect(fake.open).toBe(1);
    unmount();
    expect(fake.open).toBe(0);
  });

  it("says why there is no text", async () => {
    keep("auto");
    fake.denied = "NotAllowedError";
    render(<Composer />);
    fireEvent.click(screen.getByTestId("voice-start"));
    expect(await screen.findByTestId("voice-error")).toHaveTextContent("没有麦克风权限。在浏览器的网站设置里允许使用麦克风，再点一次。");
    fake.denied = undefined;
    await record();
    expect(screen.queryByTestId("voice-error")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("voice-finish"));
    expect(await screen.findByTestId("voice-error")).toHaveTextContent("没有听到说话。检查麦克风后再试一次。");
  });

  it("keeps what it understood when the recognition breaks off, and finishes when the microphone goes", async () => {
    keep("auto");
    render(<Composer />);
    await record();
    act(() => fake.hear!({ settled: "前半句", pending: "话" }));
    act(() => fake.fail!());
    expect(input()).toHaveValue("前半句话");
    expect(screen.getByTestId("voice-error")).toHaveTextContent("只留下了前面的文字");
    await record();
    fake.text = "，后半句";
    await act(async () => fake.unplug!());
    expect(input()).toHaveValue("前半句话，后半句");
  });

  it("changes the language while recording, and asks for a model that is missing", async () => {
    keep("zh");
    window.localStorage.setItem("bosun.web.ui-prefs.v1", JSON.stringify({ chat: { voiceLanguage: "zh" } }));
    render(<Composer />);
    await record();
    expect(fake.choices).toEqual(["zh"]);
    fireEvent.click(screen.getByTestId("voice-language"));
    fireEvent.click(screen.getByTestId("voice-language:en"));
    expect(await screen.findByTestId("voice-setup")).toHaveTextContent("先下载英文识别模型约 33 MB");
    expect(fake.open).toBe(0);
    keep("auto");
    fireEvent.click(screen.getByTestId("voice-start"));
    await record();
    fireEvent.click(screen.getByTestId("voice-language"));
    fireEvent.click(screen.getByTestId("voice-language:auto"));
    await waitFor(() => expect(fake.choices).toEqual(["zh", "en", "auto"]));
    expect(screen.getByTestId("voice-language")).toHaveTextContent("自动识别");
  });

  it("keeps what was said when the next language has to be downloaded first", async () => {
    keep("zh");
    window.localStorage.setItem("bosun.web.ui-prefs.v1", JSON.stringify({ chat: { voiceLanguage: "zh" } }));
    fake.download = async files => { for (const file of files) fake.kept.add(file.sha256); };
    onSend.mockClear();
    render(<Composer start="已有草稿。" />);
    for (const [text, draft] of [["说到一半", "已有草稿。说到一半"], [new Error("broke off"), "已有草稿。说到一半，听到的"]] as const) {
      await record();
      act(() => fake.hear!({ settled: "，听到", pending: "的" }));
      fake.text = text;
      fireEvent.click(screen.getByTestId("voice-language"));
      fireEvent.click(screen.getByTestId("voice-language:en"));
      await screen.findByTestId("voice-setup");
      expect(input()).toHaveValue(draft);
      expect(fake.open).toBe(0);
      // Enter answers the question and does not send the draft.
      await new Promise(requestAnimationFrame);
      expect(screen.getByTestId("voice-download")).toHaveFocus();
      if (text instanceof Error) break;
      // Back to Chinese, for the same with a recognition that breaks off.
      fireEvent.click(screen.getByTestId("voice-download"));
      await screen.findByTestId("voice-finish");
      expect(input()).toHaveValue(draft);
      fireEvent.click(screen.getByTestId("voice-language"));
      fireEvent.click(screen.getByTestId("voice-language:zh"));
      await waitFor(() => expect(fake.choices.at(-1)).toBe("zh"));
      fireEvent.click(screen.getByTestId("voice-cancel"));
      for (const file of filesFor("en")) if (!filesFor("zh").includes(file)) fake.kept.delete(file.sha256);
    }
    fake.text = "and English";
    fireEvent.click(screen.getByTestId("voice-download"));
    fireEvent.click(await screen.findByTestId("voice-finish"));
    await waitFor(() => expect(input()).toHaveValue("已有草稿。说到一半，听到的and English"));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("is not offered where it cannot work", () => {
    fake.supported = false;
    render(<Composer />);
    expect(screen.queryByTestId("voice-start")).not.toBeInTheDocument();
  });

  it("starts and finishes with its shortcut", async () => {
    keep("auto");
    fake.text = "用快捷键说的";
    const demo = new DemoDataSource();
    render(<App initialSource={demo} />);
    fireEvent.click(screen.getAllByTestId("new-thread-btn")[0]!);
    const press = () => fireEvent.keyDown(window, { key: "E", code: "KeyE", ctrlKey: true, shiftKey: true });
    press();
    await screen.findByTestId("voice-finish");
    press();
    await waitFor(() => expect(input()).toHaveValue("用快捷键说的"));
    demo.close();
  });

  it("lists the models in the settings and removes them", async () => {
    keep("zh");
    render(<PreferencesProvider><VoiceSection /></PreferencesProvider>);
    expect(await screen.findByText("37 MB，已下载")).toBeInTheDocument();
    expect(screen.getByText("33 MB，第一次使用时下载")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("voice-model-remove:zh"));
    expect(await screen.findByText("37 MB，第一次使用时下载")).toBeInTheDocument();
    expect(fake.kept.size).toBe(0);
  });
});
