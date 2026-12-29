import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { mobileShell } from "../mobile/shell.ts";
import { usePreferences } from "../state/preferences.tsx";
import { desktopHost } from "./desktopHost.ts";
import type { Heard, VoiceLanguageChoice } from "./engine.ts";
import { loudness, openMicrophone, type Microphone } from "./microphone.ts";
import { downloadModels, missingFiles, ModelStoreError, openModelStore, type ModelFile } from "./models.ts";
import { recognize, type Recognition } from "./recognizer.ts";

export type VoiceView = "idle" | "setup" | "downloading" | "opening" | "recording" | "finishing";

/** A bar of the waveform stands for this long. */
export const BAR_MS = 100;
const BAR_SAMPLES = BAR_MS * 16;
const NOTHING: Heard = { settled: "", pending: "" };

const DENIED = "没有麦克风权限。";
const deniedText = () => {
  if (desktopHost()) return `${DENIED}在系统设置的「隐私与安全性」里允许 Bosun 使用麦克风，再点一次。`;
  if (mobileShell()) return `${DENIED}在系统设置的 Bosun 里允许使用麦克风，再点一次。`;
  return `${DENIED}在浏览器的网站设置里允许使用麦克风，再点一次。`;
};

function microphoneError(error: unknown): string {
  const name = error instanceof Error || error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return deniedText();
  if (name === "NotFoundError") return "没有找到麦克风。接上麦克风后再试一次。";
  return "麦克风没有打开。关闭正在使用它的应用，再试一次。";
}

/** Levels of the waveform, for a drawing that does not go through React. */
export interface Levels { bars: number[]; at: number }

export interface VoiceInput {
  view: VoiceView;
  error: string | undefined;
  heard: Heard;
  seconds: number;
  levels: { readonly current: Levels };
  /** What has to be downloaded first, and how much of it is there. */
  files: readonly ModelFile[];
  downloaded: number;
  language: VoiceLanguageChoice;
  setLanguage(language: VoiceLanguageChoice): void;
  start(): void;
  download(): void;
  finish(): void;
  cancel(): void;
}

/** One composer's voice input: downloads the models the first time, records, and hands over the text. */
export function useVoiceInput(onText: (text: string, more?: { focus: boolean }) => void): VoiceInput {
  const { chat, setChat } = usePreferences();
  const language = chat.voiceLanguage;
  const [view, setView] = useState<VoiceView>("idle");
  const [error, setError] = useState<string>();
  const [heard, setHeard] = useState(NOTHING);
  const [seconds, setSeconds] = useState(0);
  const [files, setFiles] = useState<readonly ModelFile[]>([]);
  const [downloaded, setDownloaded] = useState(0);
  const levels = useRef<Levels>({ bars: [], at: 0 });
  const latest = useRef({ onText, heard });
  latest.current.onText = onText;

  /** What goes on now. Work that finds another one here is over. */
  const run = useRef<{ abort: AbortController; microphone?: Microphone; recognition?: Recognition; recording?: boolean }>(undefined);

  const stop = () => {
    const { current } = run;
    run.current = undefined;
    current?.abort.abort();
    current?.microphone?.close();
    current?.recognition?.cancel();
  };
  useEffect(() => stop, []);

  const hear = (next: Heard) => {
    latest.current.heard = next;
    setHeard(next);
  };
  const end = (message?: string) => {
    stop();
    setView("idle");
    setError(message);
  };

  /** Leaves the recording with its text. The box is drawn at once, because the cursor can only go to a visible one. */
  const deliver = (text: string, leave: () => void, focus = true) => flushSync(() => {
    leave();
    if (text) latest.current.onText(text, { focus });
  });

  const record = async (choice: VoiceLanguageChoice) => {
    stop();
    const mine: NonNullable<typeof run.current> = { abort: new AbortController() };
    run.current = mine;
    const on = () => run.current === mine;
    setError(undefined);
    setView("opening");
    hear(NOTHING);
    setSeconds(0);
    levels.current = { bars: [], at: 0 };
    let samples = 0;
    let loudest = 0;
    let microphone: Microphone;
    try {
      microphone = await openMicrophone(pcm => {
        if (!on() || !mine.recording) return;
        loudest = Math.max(loudest, loudness(pcm));
        const bars = Math.floor((samples + pcm.length) / BAR_SAMPLES);
        if (bars > levels.current.bars.length) {
          levels.current.bars.push(loudest);
          levels.current.at = performance.now();
          loudest = 0;
        }
        samples += pcm.length;
        setSeconds(Math.floor(samples / 16_000));
        mine.recognition?.push(pcm);
      }, () => { if (on()) void finish(); });
    } catch (reason) {
      if (on()) end(microphoneError(reason));
      return;
    }
    if (!on()) return microphone.close();
    mine.microphone = microphone;
    mine.recognition = recognize(choice, next => { if (on()) hear(next); }, () => { if (on()) giveUp(); });
    mine.recording = true;
    setView("recording");
  };

  /** The recognition broke off. What it has understood so far is not lost. */
  const giveUp = () => {
    const { settled, pending } = latest.current.heard;
    const text = (settled + pending).trim();
    deliver(text, () => end(text ? "识别中断了，只留下了前面的文字。" : "没有识别出来。请再试一次。"));
  };

  const finish = async () => {
    const mine = run.current;
    if (!mine?.recording || !mine.recognition) return;
    mine.recording = false;
    mine.microphone?.close();
    setView("finishing");
    try {
      const text = await mine.recognition.finish();
      if (run.current !== mine) return;
      deliver(text, () => end(text ? undefined : "没有听到说话。检查麦克风后再试一次。"));
    } catch {
      if (run.current === mine) giveUp();
    }
  };

  /** Ends a recording to ask for the models of another language. What was said so far goes into the box first. */
  const askFor = async (missing: ModelFile[], mine: NonNullable<typeof run.current>) => {
    mine.recording = false;
    mine.microphone?.close();
    setView("finishing");
    const text = await mine.recognition!.finish().catch(() => {
      const { settled, pending } = latest.current.heard;
      return (settled + pending).trim();
    });
    if (run.current !== mine) return;
    // The focus stays with the question, so that Enter answers it and does not send the draft.
    deliver(text, () => {
      stop();
      setFiles(missing);
      setView("setup");
    }, false);
  };

  /** Records, or asks for the models first. */
  const begin = async (choice: VoiceLanguageChoice) => {
    stop();
    const mine = { abort: new AbortController() };
    run.current = mine;
    setError(undefined);
    let missing: ModelFile[];
    try {
      missing = await missingFiles(openModelStore(desktopHost()), choice);
    } catch {
      if (run.current === mine) end("没有读到识别模型。请再试一次。");
      return;
    }
    if (run.current !== mine) return;
    if (missing.length === 0) return record(choice);
    setFiles(missing);
    setView("setup");
  };

  const download = async () => {
    stop();
    const mine = { abort: new AbortController() };
    run.current = mine;
    setDownloaded(0);
    setView("downloading");
    try {
      await downloadModels(openModelStore(desktopHost()), files, bytes => { if (run.current === mine) setDownloaded(bytes); }, mine.abort.signal);
      if (run.current === mine) await record(language);
    } catch (reason) {
      if (run.current !== mine) return;
      end(reason instanceof ModelStoreError ? "识别模型没有存下来。检查剩余空间后再试一次。" : "识别模型没有下载完。检查网络后再试一次。");
    }
  };

  return {
    view, error, heard, seconds, levels, files, downloaded, language,
    setLanguage: next => {
      setChat({ voiceLanguage: next });
      const mine = run.current;
      if (!mine?.recording) return;
      void missingFiles(openModelStore(desktopHost()), next).then(missing => {
        if (run.current !== mine) return;
        if (missing.length === 0) return mine.recognition?.use(next);
        return askFor(missing, mine);
      }, () => { if (run.current === mine) giveUp(); });
    },
    start: () => { if (view === "idle") void begin(language); },
    download: () => void download(),
    finish: () => void finish(),
    cancel: () => end(),
  };
}

