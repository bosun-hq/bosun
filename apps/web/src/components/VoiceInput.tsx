import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { shortcutHint } from "../state/shortcuts.ts";
import type { VoiceLanguageChoice } from "../voice/engine.ts";
import { megabytes, SPEECH, sizeOf } from "../voice/models.ts";
import { BAR_MS, type VoiceInput } from "../voice/useVoiceInput.ts";
import { Icon } from "./Icon.tsx";
import { Button, Spinner } from "./kit.tsx";
import { Menu } from "./Menu.tsx";

import "../styles/voice.css";

export const VOICE_LANGUAGES: readonly { id: VoiceLanguageChoice; label: string }[] = [
  { id: "auto", label: "自动识别" }, { id: "zh", label: "中文" }, { id: "en", label: "English" },
];
export const VOICE_PRIVACY = "识别在这台设备上完成，录音不上传，也不保存。";

const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The microphone in the toolbar, and what it asks for the first time. */
export function VoiceButton({ voice, desktop }: { voice: VoiceInput; desktop: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const open = voice.view === "setup";
  const { cancel } = voice;
  const latest = useRef(cancel);
  latest.current = cancel;
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) latest.current();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);
  // The focus was in the bar, which is gone. Text that arrives takes it to the text field afterwards.
  const speaking = voice.view !== "idle" && !open;
  const spoke = useRef(false);
  useEffect(() => {
    if (spoke.current && !speaking && document.activeElement === document.body) root.current?.querySelector("button")?.focus({ preventScroll: true });
    spoke.current = speaking;
  }, [speaking]);
  const missing = new Set(voice.files.map(file => file.sha256));
  const names = [missing.has(SPEECH.zh.sha256) && "中文", missing.has(SPEECH.en.sha256) && "英文"].filter(Boolean).join("和");
  return (
    <div
      ref={root} className="voice-start"
      onKeyDown={event => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        cancel();
        root.current?.querySelector("button")?.focus();
      }}
    >
      <button
        type="button" className="bosun-icon-btn bosun-icon-btn--round" data-testid="voice-start" data-open={open || undefined}
        aria-label="语音输入" aria-haspopup={open ? "dialog" : undefined} aria-expanded={open || undefined}
        title={desktop ? `语音输入（${shortcutHint("voice")}）` : "语音输入"} onClick={open ? cancel : voice.start}
      >
        <Icon name="mic" size={desktop ? 17 : 20} />
      </button>
      {open && (
        <div role="dialog" aria-label="下载语音识别模型" className="voice-setup" data-testid="voice-setup">
          <strong>先下载{names}识别模型</strong>
          <p>约 {megabytes(sizeOf(voice.files))} MB，只需下载一次。{VOICE_PRIVACY}</p>
          <div className="voice-setup__actions">
            <Button compact variant="tertiary" label="取消" onClick={cancel} />
            <Button compact variant="primary" label="下载并开始" testId="voice-download" autoFocus onClick={voice.download} />
          </div>
        </div>
      )}
    </div>
  );
}

/** Characters that fade in. What stands before them is one piece of text. */
const FRESH = 80;

/** What is understood so far, where the text field was: between the text before and after the cursor. */
export function VoiceText({ voice, before, after, tall }: { voice: VoiceInput; before: string; after: string; tall: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const { settled, pending } = voice.heard;
  const characters = Array.from(settled + pending);
  const sure = Array.from(settled).length;
  const old = Math.min(sure, Math.max(0, characters.length - FRESH));
  useLayoutEffect(() => {
    box.current?.querySelector("[data-end]")?.scrollIntoView?.({ block: "nearest" });
  }, [characters.length]);
  const on = voice.view === "recording";
  return (
    <div ref={box} className={`composer-textarea${tall ? " composer-textarea--tall" : ""} voice-text`} data-testid="voice-text">
      {before}
      {characters.slice(0, old).join("")}
      {characters.slice(old).map((character, index) => (
        <span key={old + index} className="voice-text__new" data-pending={old + index >= sure || undefined}>{character}</span>
      ))}
      {on && <span className="voice-text__caret" aria-hidden="true" />}
      <span data-end="" className="voice-text__hint">{on && characters.length === 0 ? "请说话" : ""}</span>
      {after}
    </div>
  );
}

const PITCH = 4;

/** The volume of the last seconds. It moves to the left as time goes by. */
function Waveform({ levels }: { levels: VoiceInput["levels"] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    let frame = 0;
    let drawn = "";
    const still = calm();
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      const { bars, at } = levels.current;
      const moved = still || bars.length === 0 ? 0 : Math.min(1, (now - at) / BAR_MS);
      const { clientWidth: width, clientHeight: height } = canvas;
      const state = `${bars.length} ${moved} ${width}`;
      if (state === drawn) return;
      drawn = state;
      const scale = window.devicePixelRatio || 1;
      canvas.width = width * scale;
      canvas.height = height * scale;
      context.scale(scale, scale);
      context.fillStyle = getComputedStyle(canvas).color;
      for (let back = 0; back * PITCH < width + PITCH; back++) {
        const tall = 2 + (height - 4) * (bars[bars.length - 1 - back] ?? 0);
        context.beginPath();
        context.roundRect(width - 2 - (back + moved - 1) * PITCH - PITCH, (height - tall) / 2, 2, tall, 1);
        context.fill();
      }
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [levels]);
  return <canvas ref={ref} className="voice-wave" aria-hidden="true" />;
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** Takes the place of the toolbar from the first press of the microphone until the text is there. */
export function VoiceBar({ voice, desktop }: { voice: VoiceInput; desktop: boolean }) {
  const { view, language } = voice;
  const [choosing, setChoosing] = useState(false);
  const languageButton = useRef<HTMLButtonElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  // Enter ends the recording, and Escape drops it. The text field is gone, so the focus needs a new place.
  useEffect(() => (view === "recording" ? done : bar).current?.focus({ preventScroll: true }), [view]);
  const total = sizeOf(voice.files);
  const amount = `${megabytes(voice.downloaded)} / ${megabytes(total)} MB`;
  return (
    <div
      ref={bar} tabIndex={-1} className={`composer-toolbar composer-toolbar--${desktop ? "desktop" : "mobile"} voice-bar`} data-testid="voice-bar" data-view={view}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        voice.cancel();
      }}
    >
      <button type="button" className="bosun-icon-btn bosun-icon-btn--round" data-testid="voice-cancel"
        aria-label={view === "downloading" ? "取消下载" : "取消语音输入"} title="取消（Esc）" onClick={voice.cancel}>
        <Icon name="x" />
      </button>
      {view === "recording" && <>
        <button ref={languageButton} type="button" className="voice-language" data-testid="voice-language" aria-haspopup="menu"
          aria-expanded={choosing} aria-label={`识别语言：${VOICE_LANGUAGES.find(({ id }) => id === language)!.label}`} onClick={() => setChoosing(open => !open)}>
          {VOICE_LANGUAGES.find(({ id }) => id === language)!.label}
          <Icon name="chevron-down" size={14} />
        </button>
        {choosing && (
          <Menu label="识别语言" testId="voice-language-menu" anchor={languageButton} align="start" width={176} onClose={() => setChoosing(false)}
            items={VOICE_LANGUAGES.map(({ id, label }) => ({
              id: `voice-language:${id}`, label, ...(id === language ? { hint: "当前" } : {}),
              onSelect: () => { if (id !== language) voice.setLanguage(id); },
            }))} />
        )}
        <Waveform levels={voice.levels} />
        <span className="voice-clock" role="timer">{clock(voice.seconds)}</span>
        <button ref={done} type="button" className="bosun-action-slot bosun-action-slot--primary" data-testid="voice-finish"
          aria-label="完成，把文字放进输入框" title="完成（Enter）" onClick={voice.finish}>
          <Icon name="check" />
        </button>
      </>}
      {view === "downloading" && <>
        <span className="voice-status">{desktop ? "正在下载识别模型，" : "下载模型 "}{amount}</span>
        <div className="voice-progress" role="progressbar" aria-label="下载进度" aria-valuemin={0} aria-valuemax={megabytes(total)} aria-valuenow={megabytes(voice.downloaded)}>
          <div style={{ width: `${(voice.downloaded / total) * 100}%` }} />
        </div>
      </>}
      {(view === "opening" || view === "finishing") && <>
        <Spinner size={14} />
        <span className="voice-status" role="status">{view === "opening" ? "正在打开麦克风" : "正在整理文字"}</span>
      </>}
    </div>
  );
}
