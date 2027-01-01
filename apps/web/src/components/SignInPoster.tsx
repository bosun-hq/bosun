import React, { useEffect, useLayoutEffect, useRef } from "react";
import { Pause, Play } from "lucide-react";
import { BosunMark } from "./Primitives.tsx";

/**
 * Sign-in poster: one mast, the Bosun flag and three runtime pennants.
 *
 * The flags are the only coloured thing on the sign-in screen and each colour already means a
 * runtime elsewhere in the product (`--series-claude`, `--series-codex`, `--series-agy`).
 * Motion: the mast rises and the flags unfurl once (CSS), then the cloth ripples slowly (SMIL path
 * morph, which WKWebView supports; CSS `d:` does not work there). With reduced motion, or when
 * paused, everything rests in its finished state.
 */

/** When the sign-in page came up, and when it was last taken away. */
let entrance = { from: 0, left: -Infinity };
/** A page that comes up this soon after the last one takes its place. */
const TAKES_PLACE_MS = 250;

/**
 * For the root of the sign-in page and of the page before it, while the session is checked. They look the same, and
 * the second goes on with the motion of the first instead of starting it again.
 */
export function useOneEntrance() {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const now = performance.now();
    if (now - entrance.left > TAKES_PLACE_MS) entrance.from = now;
    const elapsed = now - entrance.from;
    if (elapsed > 0) {
      for (const motion of ref.current?.getAnimations?.({ subtree: true }) ?? []) motion.currentTime = elapsed;
      ref.current?.querySelectorAll("svg").forEach(svg => svg.setCurrentTime?.(elapsed / 1000));
    }
    return () => void (entrance.left = performance.now());
  }, []);
  return ref;
}

interface FlagSpec {
  id: string;
  /** Resting outline, also the first and last frame of the ripple. */
  rest: string;
  /** Opposite phase of the ripple. Same commands as `rest`, so the path can morph. */
  swing: string;
  fill: string;
  seconds: number;
  offsetSeconds: number;
}

const FLAGS: readonly FlagSpec[] = [
  {
    id: "bosun",
    rest: "M40 20C110 12 180 30 250 24L212 76L250 128C180 134 110 116 40 124Z",
    swing: "M40 20C110 28 180 12 250 17L212 69L250 121C180 116 110 132 40 124Z",
    fill: "var(--poster-flag)",
    seconds: 4.4,
    offsetSeconds: 0,
  },
  {
    id: "claude",
    rest: "M40 156C90 150 140 164 190 159L190 211C140 216 90 202 40 208Z",
    swing: "M40 156C90 162 140 149 190 154L190 206C140 201 90 214 40 208Z",
    fill: "var(--series-claude)",
    seconds: 3.6,
    offsetSeconds: 1,
  },
  {
    id: "codex",
    rest: "M40 224C97 224 153 242 210 243L210 263C153 272 97 266 40 276Z",
    swing: "M40 224C97 234 153 229 210 237L210 257C153 259 97 276 40 276Z",
    fill: "var(--series-codex)",
    seconds: 4,
    offsetSeconds: 2,
  },
  {
    id: "agy",
    rest: "M40 292C93 286 147 300 200 295L176 321L200 347C147 352 93 338 40 344Z",
    swing: "M40 292C93 298 147 285 200 290L176 316L200 342C147 337 93 350 40 344Z",
    fill: "var(--series-agy)",
    seconds: 3.8,
    offsetSeconds: 0.5,
  },
];

interface LabelSpec {
  id: string;
  /** Vertical centre of the matching flag, as a share of the figure height. */
  top: string;
  title: string;
  runtime?: string;
  caption?: string;
  dot?: string;
}

const LABELS: readonly LabelSpec[] = [
  { id: "bosun", top: "18%", title: "拆分任务", caption: "你发出一条指令" },
  { id: "claude", top: "45.5%", title: "实现接口", runtime: "Claude Code", dot: "var(--series-claude)" },
  { id: "codex", top: "62.5%", title: "更新界面", runtime: "Codex", dot: "var(--series-codex)" },
  { id: "agy", top: "79.5%", title: "补充测试", runtime: "Antigravity", dot: "var(--series-agy)" },
];

const RIPPLE_SPLINES = "0.42 0 0.58 1;0.42 0 0.58 1";

export function SignInPoster({
  reducedMotion,
  paused,
  onTogglePaused,
  testId = "signin-workflow-visual",
}: {
  reducedMotion: boolean;
  paused: boolean;
  /** Left out while the page cannot be used yet. */
  onTogglePaused?: () => void;
  testId?: string;
}) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const still = reducedMotion || paused;

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || reducedMotion) return;
    try {
      if (paused) svg.pauseAnimations?.();
      else svg.unpauseAnimations?.();
    } catch {
      // SMIL timeline control is unavailable in some test DOMs.
    }
  }, [paused, reducedMotion]);

  const pauseLabel = paused ? "继续动画" : "暂停动画";

  return (
    <aside
      className="bosun-poster"
      data-testid={testId}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      data-paused={paused ? "true" : "false"}
    >
      <div className="bosun-poster__top">
        <div className="bosun-poster__wordmark">
          <BosunMark size={22} />
          <span>Bosun</span>
        </div>
        <span className="bosun-poster__tagline mono">本机优先 · 对话加密</span>
      </div>

      <div className="bosun-poster__figure">
        <svg
          ref={svgRef}
          className="bosun-poster__flags"
          data-testid="signin-workflow-svg"
          data-reduced-motion={reducedMotion ? "true" : "false"}
          data-paused={paused ? "true" : "false"}
          viewBox="0 0 260 400"
          role="img"
          aria-label="一面主旗和三面信号旗挂在同一根旗杆上：一个任务分给 Claude Code、Codex 和 Antigravity"
        >
          <rect className="bosun-poster__mast" x="37" y="8" width="6" height="384" rx="3" />
          {FLAGS.map((flag, index) => (
            <g
              key={flag.id}
              className="bosun-poster__unfurl"
              style={{ animationDelay: `${(0.15 + index * 0.14).toFixed(2)}s` }}
            >
              <path d={flag.rest} fill={flag.fill}>
                {!reducedMotion && (
                  <animate
                    attributeName="d"
                    dur={`${flag.seconds}s`}
                    begin={`-${flag.offsetSeconds}s`}
                    repeatCount="indefinite"
                    calcMode="spline"
                    keyTimes="0;0.5;1"
                    keySplines={RIPPLE_SPLINES}
                    values={`${flag.rest};${flag.swing};${flag.rest}`}
                  />
                )}
              </path>
              {flag.id === "bosun" && <circle className="bosun-poster__eye" cx="88" cy="72" r="12" />}
            </g>
          ))}
        </svg>

        <ul className="bosun-poster__labels" aria-hidden="true">
          {LABELS.map((label, index) => (
            <li
              key={label.id}
              className="bosun-poster__label"
              style={{ top: label.top, animationDelay: `${(0.45 + index * 0.15).toFixed(2)}s` }}
            >
              <span className="bosun-poster__label-title">{label.title}</span>
              {label.caption && <span className="bosun-poster__label-sub">{label.caption}</span>}
              {label.runtime && (
                <span className="bosun-poster__label-sub">
                  <span
                    className="bosun-poster__dot"
                    style={
                      {
                        "--poster-dot": label.dot,
                        animationDelay: `${((index - 1) * 1.1).toFixed(1)}s`,
                      } as React.CSSProperties
                    }
                  />
                  <span className="bosun-poster__status">
                    <span
                      className="bosun-poster__status-run"
                      style={{ animationDelay: `${((index - 1) * 1.1).toFixed(1)}s` }}
                    >
                      运行中
                    </span>
                    <span
                      className="bosun-poster__status-done"
                      style={{ animationDelay: `${((index - 1) * 1.1).toFixed(1)}s` }}
                    >
                      已完成
                    </span>
                  </span>
                  <span>· {label.runtime}</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>

      <div className="bosun-poster__bottom">
        <div className="bosun-poster__copy">
          <p className="bosun-poster__headline">
            <span className="bosun-poster__line-mask">
              <span className="bosun-poster__line" style={{ animationDelay: "0.7s" }}>
                一个任务，
              </span>
            </span>
            <span className="bosun-poster__line-mask">
              <span className="bosun-poster__line" style={{ animationDelay: "0.82s" }}>
                拆给多个智能体同时做。
              </span>
            </span>
          </p>
          <p className="bosun-poster__lede">在手机或另一台电脑上接着看、接着批。代码和工作树留在本机。</p>
        </div>
        <div className="bosun-poster__foot">
          <span className="bosun-poster__foot-text mono">Claude Code · Codex · Antigravity</span>
          {!reducedMotion && (
            <button
              type="button"
              className="bosun-poster__pause"
              data-testid="signin-workflow-pause"
              aria-pressed={paused}
              aria-label={pauseLabel}
              title={pauseLabel}
              disabled={!onTogglePaused}
              onClick={onTogglePaused}
            >
              {still ? (
                <Play size={14} strokeWidth={1.8} aria-hidden="true" />
              ) : (
                <Pause size={14} strokeWidth={1.8} aria-hidden="true" />
              )}
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
