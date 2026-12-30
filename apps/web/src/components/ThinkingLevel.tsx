import React, { useEffect, useRef, useState } from "react";
import { drawThinkingWave, thinkingDepth, type Rgb } from "./thinking-wave.ts";

export interface ThinkingLevelProps {
  levels: readonly { id: string; label: string }[];
  /** None while the agent decides, and does not say what it takes. */
  value: string | undefined;
  /** False while `value` is only what the model takes by default. */
  picked: boolean;
  /** Called once per choice: when a drag ends, or for each key. */
  onChange: (id: string) => void;
}

const NOTES: Readonly<Record<string, string>> = {
  low: "直接作答，最快",
  medium: "想一想再动手",
  high: "多想几步，适合难题",
  xhigh: "反复推敲，明显更慢",
  max: "想到底，最慢也最费额度",
};

/** Seconds at full speed after a change, before the wave slows to a stop. */
const LIVELY = 1.2;

const prefersStill = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

function readRgb(color: string): Rgb {
  const [r = 0, g = 0, b = 0] = (color.match(/[\d.]+/g) ?? []).map(Number);
  return [r, g, b];
}

/** The rail's distance to the sides and the bottom of the control, and the room its wave has. Matches `.bosun-think__rail`. */
const RAIL = { side: 28, bottom: 62, wave: 64 };

/** Where level `index` of `count` sits on the rail. The first one is not at the very start, so that it has a wave too. */
const partOf = (index: number, count: number) => (index + 1) / count;

/** The thinking level of a model: a slider with a wave for its rail. Nothing is redrawn once the wave rests. */
export function ThinkingLevel({ levels, value, picked, onChange }: ThinkingLevelProps) {
  const [dragged, setDragged] = useState<string | null>(null);
  const shown = dragged ?? value;
  const set = levels.findIndex(l => l.id === shown);
  const at = Math.max(0, set);
  const last = levels.length - 1;
  const label = levels[set]?.label ?? "默认";
  const place = (index: number) => partOf(index, levels.length);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const press = useRef<{ x: number; moved: boolean } | null>(null);
  const levelsRef = useRef(levels);
  levelsRef.current = levels;
  const motion = useRef({ goal: at, position: at, depth: -1, phase: 2.1, lively: 0, energy: 0, frame: 0, time: 0 });

  const depthAt = (position: number) => {
    const all = levelsRef.current;
    const from = Math.min(all.length - 1, Math.max(0, Math.floor(position)));
    const to = Math.min(all.length - 1, from + 1);
    const a = thinkingDepth(all[from]!.id, from, all.length);
    const b = thinkingDepth(all[to]!.id, to, all.length);
    return a + (b - a) * Math.min(1, Math.max(0, position - from));
  };

  const paint = () => {
    const m = motion.current;
    const part = partOf(m.position, levelsRef.current.length);
    if (knobRef.current) knobRef.current.style.left = `${part * 100}%`;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext?.("2d");
    if (!canvas || !ctx || !canvas.clientWidth) return;
    const { clientWidth: width, clientHeight: height } = canvas;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const style = getComputedStyle(canvas);
    const ink = readRgb(style.color);
    const hot = readRgb(style.outlineColor);
    drawThinkingWave(
      ctx,
      { x: RAIL.side, y: height - RAIL.bottom - RAIL.wave / 2, width: width - 2 * RAIL.side, height: RAIL.wave },
      part,
      m.depth,
      m.phase,
      ink,
      hot,
    );
  };

  const settle = () => {
    const m = motion.current;
    cancelAnimationFrame(m.frame);
    m.frame = 0;
    m.energy = 0;
    m.position = m.goal;
    m.depth = depthAt(m.goal);
    paint();
  };

  const step = (now: number) => {
    const m = motion.current;
    const seconds = Math.min(0.05, Math.max(0, (now - m.time) / 1000));
    m.time = now;
    const target = depthAt(m.goal);
    m.position = press.current ? m.goal : m.position + (m.goal - m.position) * (1 - Math.exp(-seconds * 16));
    m.depth += (target - m.depth) * (1 - Math.exp(-seconds * 7));
    m.lively -= seconds;
    if (m.lively < 0) m.energy *= Math.exp(-seconds * 2.6);
    m.phase += seconds * m.energy * (0.7 + 1.4 * m.depth);
    if (m.energy > 0.015 || Math.abs(m.depth - target) > 0.002) {
      paint();
      m.frame = requestAnimationFrame(step);
    } else {
      settle();
    }
  };

  const wake = (goal: number) => {
    const m = motion.current;
    m.goal = goal;
    if (prefersStill()) {
      settle();
      return;
    }
    if (m.depth < 0) m.depth = 0;
    m.lively = LIVELY;
    m.energy = 1;
    if (!m.frame) {
      m.time = performance.now();
      m.frame = requestAnimationFrame(step);
    }
    paint();
  };

  const levelKey = levels.map(l => l.id).join();
  useEffect(() => {
    // Another model can have fewer levels than the knob's place on the way there.
    motion.current.position = Math.min(motion.current.position, last);
    if (!press.current) wake(at);
  }, [at, levelKey]);

  // The resting wave follows the theme and the size of its box.
  const paintRef = useRef(paint);
  paintRef.current = paint;
  useEffect(() => {
    const repaint = () => paintRef.current();
    const theme = new MutationObserver(repaint);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("resize", repaint);
    return () => {
      theme.disconnect();
      window.removeEventListener("resize", repaint);
      cancelAnimationFrame(motion.current.frame);
      motion.current.frame = 0;
    };
  }, []);

  const dragTo = (clientX: number): string => {
    const rect = railRef.current!.getBoundingClientRect();
    const part = rect.width ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0;
    const position = Math.min(last, Math.max(0, part * levels.length - 1));
    const id = levels[Math.round(position)]!.id;
    setDragged(id);
    wake(prefersStill() ? Math.round(position) : position);
    return id;
  };

  const endDrag = (id: string | null) => {
    press.current = null;
    setDragged(null);
    wake(Math.max(0, levels.findIndex(l => l.id === (id ?? value))));
    if (id && (id !== value || !picked)) onChange(id);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.altKey || e.metaKey || e.ctrlKey) return;
    const to = { ArrowLeft: Math.max(set, 0) - (set < 0 ? 0 : 1), ArrowRight: set + 1, Home: 0, End: last }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const level = levels[to];
    if (level && level.id !== value) onChange(level.id);
  };

  return (
    <div className="bosun-think" data-unset={set < 0 || undefined}>
      <canvas ref={canvasRef} className="bosun-think__wave" aria-hidden="true" />
      <div className="bosun-think__text">
        <span className="bosun-think__title">思考强度</span>
        <span className="bosun-think__level" data-testid="model-effort-label">{label}</span>
        <span className="bosun-think__note">{shown === undefined ? "没有选过，由智能体自己决定" : dragged === null && !picked ? "没有选过，这是模型的默认强度" : NOTES[shown]}</span>
      </div>
      <div
        className="bosun-think__slider"
        role="slider"
        tabIndex={0}
        aria-label="思考强度"
        aria-valuemin={set < 0 ? -1 : 0}
        aria-valuemax={last}
        aria-valuenow={set}
        aria-valuetext={label}
        data-testid="model-sheet-effort"
        onKeyDown={onKeyDown}
        onPointerDown={e => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          press.current = { x: e.clientX, moved: false };
          if (e.pointerType === "mouse") dragTo(e.clientX);
        }}
        onPointerMove={e => {
          const held = press.current;
          if (!held) return;
          if (Math.abs(e.clientX - held.x) > 4) held.moved = true;
          if (held.moved) dragTo(e.clientX);
        }}
        onPointerUp={e => {
          if (press.current) endDrag(dragTo(e.clientX));
        }}
        // The browser took the touch to scroll the sheet, so nothing was chosen.
        onPointerCancel={() => {
          if (press.current) endDrag(null);
        }}
      >
        <div ref={railRef} className="bosun-think__rail">
          {levels.map((level, i) => (
            <span
              key={level.id}
              className={`bosun-think__name${i === set ? " bosun-think__name--on" : ""}`}
              style={{ left: `${place(i) * 100}%` }}
              data-testid={`model-effort:${level.id}`}
            >
              {level.label}
            </span>
          ))}
          <div ref={knobRef} className="bosun-think__knob" />
        </div>
      </div>
    </div>
  );
}
