import React, { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TimelineItem } from "@bosun/client-core";
import { isShortcut } from "../state/shortcuts.ts";
import "../styles/prompt-nav.css";

export interface Prompt {
  id: string;
  text: string;
  from: string;
  ts: number;
  /** Something waits for the person between this prompt and the next. */
  waiting: boolean;
}

const isWaiting = (item: TimelineItem) =>
  (item.kind === "approval" && item.state === "pending") ||
  ((item.kind === "question" || item.kind === "plan_review" || item.kind === "secret") && item.state === "waiting") ||
  (item.kind === "subtask" && (item.state === "waiting_approval" || item.state === "waiting_input"));

/** What the person asked in a thread, in order. */
export function promptsOf(items: readonly TimelineItem[]): Prompt[] {
  const prompts: Prompt[] = [];
  for (const item of items) {
    if (item.kind === "user" && !item.subtaskResult) {
      prompts.push({ id: item.id, text: item.md, from: item.from ?? "这台设备", ts: item.ts, waiting: false });
    }
    const last = prompts.at(-1);
    if (last && isWaiting(item)) last.waiting = true;
  }
  return prompts;
}

/** The widest the messages get, the room beside them that the marks need, and how close two marks may be. */
const COLUMN = 808;
const GUTTER = 44;
const GAP = 28;
const MIN_GAP = 8;

interface View { width: number; height: number; rows: number; first: number; last: number; /** The row of each prompt. */ at: readonly number[] }

/** `above` are the rows before the first one on the page. They count, so that the marks keep their places. */
function measure(scroller: HTMLElement, prompts: readonly Prompt[], above: readonly { id: string }[]): View {
  const rows = [...scroller.querySelectorAll<HTMLElement>("[data-row]")];
  const box = scroller.getBoundingClientRect();
  let first = -1;
  let last = 0;
  const rowOf = new Map(above.map((row, index) => [`timeline-item-${row.id}`, index]));
  rows.forEach((row, position) => {
    const index = above.length + position;
    if (row.id) rowOf.set(row.id, index);
    const { top, bottom } = row.getBoundingClientRect();
    if (bottom <= box.top || top >= box.bottom) return;
    if (first < 0) first = index;
    last = index;
  });
  return {
    width: scroller.clientWidth, height: scroller.clientHeight, rows: above.length + rows.length, first: Math.max(0, first), last,
    at: prompts.map(prompt => rowOf.get(`timeline-item-${prompt.id}`) ?? -1),
  };
}

const time = (ts: number) => new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * A mark for every message the person sent, beside the messages and never over them. The mark of the prompt being read is
 * longer; a dot follows one that something waits after. ⌥↑ and ⌥↓ step through them, also from an empty message field.
 */
export function PromptNav({ scroller, items, above, active, onJump }: {
  scroller: RefObject<HTMLElement | null>;
  items: readonly TimelineItem[];
  above: readonly { id: string }[];
  /** The keys belong to this thread. */
  active: boolean;
  onJump: (itemId: string) => void;
}) {
  const prompts = promptsOf(items);
  const [view, setView] = useState<View | null>(null);
  /** The prompt that was jumped to stays the current one until the person scrolls it out of view. */
  const [picked, setPicked] = useState<string | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const latest = useRef({ prompts, above });
  latest.current = { prompts, above };

  const update = () => {
    const el = scroller.current;
    if (!el) return;
    const next = measure(el, latest.current.prompts, latest.current.above);
    setView(before => (JSON.stringify(before) === JSON.stringify(next) ? before : next));
  };
  useLayoutEffect(update);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    el.addEventListener("scroll", later, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
    observer?.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("scroll", later);
      observer?.disconnect();
    };
  }, [scroller]);

  const rowOf = (index: number) => view?.at[index] ?? -1;
  const pickedIndex = prompts.findIndex(prompt => prompt.id === picked);
  const inView = (index: number) => !!view && rowOf(index) >= view.first && rowOf(index) <= view.last;
  const current = pickedIndex >= 0 && inView(pickedIndex) ? pickedIndex
    : Math.max(0, prompts.findLastIndex((_, index) => rowOf(index) >= 0 && rowOf(index) <= (view?.last ?? 0)));

  const jump = (index: number) => {
    const prompt = prompts[index];
    if (!prompt) return;
    setPicked(prompt.id);
    onJump(prompt.id);
  };
  const step = useRef<(by: 1 | -1) => void>(() => {});
  step.current = by => {
    // Inside a long answer the first step goes back to the question it answers.
    const above = by < 0 && current !== pickedIndex && !!view && rowOf(current) < view.first;
    jump(above ? current : Math.min(prompts.length - 1, Math.max(0, current + by)));
  };
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const by = isShortcut(event, "prompt-previous") ? -1 : isShortcut(event, "prompt-next") ? 1 : 0;
      if (!by || event.defaultPrevented) return;
      const field = event.target;
      if ((field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) && field.value) return;
      event.preventDefault();
      step.current(by);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active]);

  if (!view || prompts.length < 2 || (view.width - Math.min(view.width, COLUMN)) / 2 < GUTTER) return null;
  const height = Math.max(40, Math.min(view.height - 48, prompts.length * GAP));
  const y = (row: number) => (view.rows > 1 ? (Math.max(0, row) / (view.rows - 1)) * height : 0);

  // A long thread keeps as many marks as there is room for.
  const room = Math.max(2, Math.floor(height / MIN_GAP));
  const shown = prompts.length <= room ? prompts.map((_, index) => index)
    : [...new Set([current, ...Array.from({ length: room }, (_, k) => Math.floor((k * prompts.length) / room))])].sort((a, b) => a - b);
  let previous = -Infinity;
  const marks = shown.map(index => {
    previous = Math.min(height, Math.max(y(rowOf(index)), previous + MIN_GAP));
    return { index, top: previous, prompt: prompts[index]! };
  });
  const open = marks.find(mark => mark.index === hovered);
  return (
    <nav className="prompt-nav" aria-label="提问导航" data-testid="prompt-nav" style={{ height: height + 12, top: Math.max(16, (view.height - height) / 2) }}>
      <span className="prompt-nav__view" style={{ top: Math.min(height, y(view.first)), height: Math.max(8, y(view.last) - y(view.first) + 6) }} />
      {marks.map(({ index, top, prompt }) => (
        <button key={prompt.id} type="button" data-testid={`nav-tick:${index + 1}`} style={{ top }}
          aria-label={`跳到第 ${index + 1} 条：${prompt.text.split("\n")[0]}`} aria-current={index === current || undefined}
          onMouseEnter={() => setHovered(index)} onMouseLeave={() => setHovered(null)}
          onFocus={() => setHovered(index)} onBlur={() => setHovered(null)} onClick={() => jump(index)}>
          <i />
          {prompt.waiting && <b data-testid={`nav-waiting:${index + 1}`} />}
        </button>
      ))}
      {open && (
        <div className="prompt-nav__tip" role="tooltip" style={{ top: open.top }}>
          <small>{`第 ${open.index + 1} / ${prompts.length} 条 · 你 · ${open.prompt.from} · ${time(open.prompt.ts)}`}</small>
          <p>{open.prompt.text}</p>
        </div>
      )}
    </nav>
  );
}
