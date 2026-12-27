import { useEffect, useRef, useState } from "react";

import { advance, arrive, cutText, liveText, nextDraw } from "../timeline/live-text.ts";
import { MarkdownBody } from "./MarkdownBody.tsx";

/** Calls back with all of the text whenever more of it is there, without a draw of the screen around it. */
export type FollowText = (onText: (text: string) => void) => () => void;

/** Frames closer than this were not held up. */
const SMOOTH_MS = 24;

const still = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** An answer that is being written. */
export function LiveMarkdown({ markdown, follow }: { markdown: string; follow?: FollowText | undefined }) {
  const [shown, setShown] = useState(markdown);
  const state = useRef(liveText(markdown, performance.now()));
  const wake = useRef<(text: string) => void>(() => {});

  useEffect(() => {
    let frame = 0;
    let last = 0;
    let due = 0;
    let drew = false;
    const draw = () => setShown(cutText(state.current.text, state.current.shown));
    const step = (now: number) => {
      const passed = Math.max(0, now - last);
      // The frame after a draw comes late by what the draw took, with its layout.
      if (drew) due = last + nextDraw(passed > SMOOTH_MS ? passed : 0);
      drew = false;
      state.current = advance(state.current, passed);
      last = now;
      const done = state.current.shown >= state.current.text.length;
      if (now >= due || done) {
        draw();
        drew = true;
      }
      frame = done ? 0 : requestAnimationFrame(step);
    };
    const all = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      drew = false;
      state.current = { ...state.current, shown: state.current.text.length };
      draw();
    };
    wake.current = text => {
      // The text of a draw of the whole screen can be older than what came since.
      if (text.length < state.current.text.length && state.current.text.startsWith(text)) return;
      const now = performance.now();
      state.current = arrive(state.current, text, now);
      // A page in the background draws no frames.
      if (still() || document.hidden) return all();
      if (frame) return;
      last = now;
      drew = false;
      frame = requestAnimationFrame(step);
    };
    document.addEventListener("visibilitychange", all);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", all);
    };
  }, []);
  useEffect(() => wake.current(markdown), [markdown]);
  useEffect(() => follow?.(text => wake.current(text)), [follow]);

  return <MarkdownBody markdown={shown} streaming />;
}
