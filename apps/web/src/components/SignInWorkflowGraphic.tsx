import React, { useEffect, useId, useRef } from "react";
import antigravityLogo from "../assets/runtimes/antigravity-color.svg";
import claudeLogo from "../assets/runtimes/claude-color.svg";
import codexLogo from "../assets/runtimes/codex-color.svg";

interface EdgeSpec {
  id: string;
  path: string;
  color: string;
  strokeKeyTimes: string;
  trails: readonly {
    r: number;
    peakOpacity: string;
    opacityKeyTimes: string;
    motionKeyTimes: string;
  }[];
}

interface AgentCardSpec {
  id: string;
  y: number;
  title: string;
  runtimeLabel: string;
  logoSrc: string;
  color: string;
  cardHighlightKeyTimes: string;
  idleDotKeyTimes: string;
  spinnerKeyTimes: string;
  doneKeyTimes: string;
  rippleOpacityKeyTimes: string;
  rippleGrowKeyTimes: string;
}

const EDGES: readonly EdgeSpec[] = [
  {
    id: "dispatch-claude",
    path: "M92 260H122Q158 260 158 224V147Q158 111 194 111H228",
    color: "var(--series-claude)",
    strokeKeyTimes: "0.00000;0.02083;0.04583;0.15000;0.19167;1.00000",
    trails: [
      {
        r: 4.5,
        peakOpacity: "1",
        opacityKeyTimes: "0.00000;0.02083;0.02750;0.14000;0.15000;1.00000",
        motionKeyTimes: "0;0.02083;0.15000;1",
      },
      {
        r: 3.3,
        peakOpacity: "0.46",
        opacityKeyTimes: "0.00000;0.02708;0.03375;0.14625;0.15625;1.00000",
        motionKeyTimes: "0;0.02708;0.15625;1",
      },
      {
        r: 2.35,
        peakOpacity: "0.22",
        opacityKeyTimes: "0.00000;0.03333;0.04000;0.15250;0.16250;1.00000",
        motionKeyTimes: "0;0.03333;0.16250;1",
      },
    ],
  },
  {
    id: "claude-review",
    path: "M436 111H465Q501 111 501 147V224Q501 260 537 260H556",
    color: "var(--series-claude)",
    strokeKeyTimes: "0.00000;0.35833;0.38333;0.48750;0.52917;1.00000",
    trails: [
      {
        r: 4.5,
        peakOpacity: "1",
        opacityKeyTimes: "0.00000;0.35833;0.36500;0.47750;0.48750;1.00000",
        motionKeyTimes: "0;0.35833;0.48750;1",
      },
      {
        r: 3.3,
        peakOpacity: "0.46",
        opacityKeyTimes: "0.00000;0.36458;0.37125;0.48375;0.49375;1.00000",
        motionKeyTimes: "0;0.36458;0.49375;1",
      },
      {
        r: 2.35,
        peakOpacity: "0.22",
        opacityKeyTimes: "0.00000;0.37083;0.37750;0.49000;0.50000;1.00000",
        motionKeyTimes: "0;0.37083;0.50000;1",
      },
    ],
  },
  {
    id: "dispatch-codex",
    path: "M92 260H228",
    color: "var(--series-codex)",
    strokeKeyTimes: "0.00000;0.11167;0.13667;0.19500;0.23667;1.00000",
    trails: [
      {
        r: 4.5,
        peakOpacity: "1",
        opacityKeyTimes: "0.00000;0.11167;0.11833;0.18500;0.19500;1.00000",
        motionKeyTimes: "0;0.11167;0.19500;1",
      },
      {
        r: 3.3,
        peakOpacity: "0.46",
        opacityKeyTimes: "0.00000;0.11792;0.12458;0.19125;0.20125;1.00000",
        motionKeyTimes: "0;0.11792;0.20125;1",
      },
      {
        r: 2.35,
        peakOpacity: "0.22",
        opacityKeyTimes: "0.00000;0.12417;0.13083;0.19750;0.20750;1.00000",
        motionKeyTimes: "0;0.12417;0.20750;1",
      },
    ],
  },
  {
    id: "codex-review",
    path: "M436 260H556",
    color: "var(--series-codex)",
    strokeKeyTimes: "0.00000;0.48833;0.51333;0.57167;0.61333;1.00000",
    trails: [
      {
        r: 4.5,
        peakOpacity: "1",
        opacityKeyTimes: "0.00000;0.48833;0.49500;0.56167;0.57167;1.00000",
        motionKeyTimes: "0;0.48833;0.57167;1",
      },
      {
        r: 3.3,
        peakOpacity: "0.46",
        opacityKeyTimes: "0.00000;0.49458;0.50125;0.56792;0.57792;1.00000",
        motionKeyTimes: "0;0.49458;0.57792;1",
      },
      {
        r: 2.35,
        peakOpacity: "0.22",
        opacityKeyTimes: "0.00000;0.50083;0.50750;0.57417;0.58417;1.00000",
        motionKeyTimes: "0;0.50083;0.58417;1",
      },
    ],
  },
  {
    id: "dispatch-agy",
    path: "M92 260H122Q158 260 158 296V373Q158 409 194 409H228",
    color: "var(--series-agy)",
    strokeKeyTimes: "0.00000;0.19833;0.22333;0.32750;0.36917;1.00000",
    trails: [
      {
        r: 4.5,
        peakOpacity: "1",
        opacityKeyTimes: "0.00000;0.19833;0.20500;0.31750;0.32750;1.00000",
        motionKeyTimes: "0;0.19833;0.32750;1",
      },
      {
        r: 3.3,
        peakOpacity: "0.46",
        opacityKeyTimes: "0.00000;0.20458;0.21125;0.32375;0.33375;1.00000",
        motionKeyTimes: "0;0.20458;0.33375;1",
      },
      {
        r: 2.35,
        peakOpacity: "0.22",
        opacityKeyTimes: "0.00000;0.21083;0.21750;0.33000;0.34000;1.00000",
        motionKeyTimes: "0;0.21083;0.34000;1",
      },
    ],
  },
  {
    id: "agy-review",
    path: "M436 409H465Q501 409 501 373V296Q501 260 537 260H556",
    color: "var(--series-agy)",
    strokeKeyTimes: "0.00000;0.58750;0.61250;0.71667;0.75833;1.00000",
    trails: [
      {
        r: 4.5,
        peakOpacity: "1",
        opacityKeyTimes: "0.00000;0.58750;0.59417;0.70667;0.71667;1.00000",
        motionKeyTimes: "0;0.58750;0.71667;1",
      },
      {
        r: 3.3,
        peakOpacity: "0.46",
        opacityKeyTimes: "0.00000;0.59375;0.60042;0.71292;0.72292;1.00000",
        motionKeyTimes: "0;0.59375;0.72292;1",
      },
      {
        r: 2.35,
        peakOpacity: "0.22",
        opacityKeyTimes: "0.00000;0.60000;0.60667;0.71917;0.72917;1.00000",
        motionKeyTimes: "0;0.60000;0.72917;1",
      },
    ],
  },
  {
    id: "review-merge",
    path: "M612 260H693",
    color: "var(--success)",
    strokeKeyTimes: "0.00000;0.79583;0.82083;0.87500;0.91667;1.00000",
    trails: [
      {
        r: 4.5,
        peakOpacity: "1",
        opacityKeyTimes: "0.00000;0.79583;0.80250;0.86500;0.87500;1.00000",
        motionKeyTimes: "0;0.79583;0.87500;1",
      },
      {
        r: 3.3,
        peakOpacity: "0.46",
        opacityKeyTimes: "0.00000;0.80208;0.80875;0.87125;0.88125;1.00000",
        motionKeyTimes: "0;0.80208;0.88125;1",
      },
      {
        r: 2.35,
        peakOpacity: "0.22",
        opacityKeyTimes: "0.00000;0.80833;0.81500;0.87750;0.88750;1.00000",
        motionKeyTimes: "0;0.80833;0.88750;1",
      },
    ],
  },
];

const AGENT_CARDS: readonly AgentCardSpec[] = [
  {
    id: "claude",
    y: 111,
    title: "实现接口",
    runtimeLabel: "Claude Code",
    logoSrc: claudeLogo,
    color: "var(--series-claude)",
    cardHighlightKeyTimes: "0.00000;0.13833;0.15333;0.35000;0.36833;1.00000",
    idleDotKeyTimes: "0.00000;0.14167;0.15500;0.97000;0.99333;1.00000",
    spinnerKeyTimes: "0.00000;0.14167;0.15667;0.34583;0.36417;1.00000",
    doneKeyTimes: "0.00000;0.35833;0.37333;0.97000;0.98833;1.00000",
    rippleOpacityKeyTimes: "0.00000;0.13333;0.14833;0.19000;0.20833;1.00000",
    rippleGrowKeyTimes: "0.00000;0.13333;0.19000;1.00000",
  },
  {
    id: "codex",
    y: 260,
    title: "更新界面",
    runtimeLabel: "Codex",
    logoSrc: codexLogo,
    color: "var(--series-codex)",
    cardHighlightKeyTimes: "0.00000;0.18333;0.19833;0.48000;0.49833;1.00000",
    idleDotKeyTimes: "0.00000;0.18667;0.20000;0.97000;0.99333;1.00000",
    spinnerKeyTimes: "0.00000;0.18667;0.20167;0.47583;0.49417;1.00000",
    doneKeyTimes: "0.00000;0.48833;0.50333;0.97000;0.98833;1.00000",
    rippleOpacityKeyTimes: "0.00000;0.17833;0.19333;0.23500;0.25333;1.00000",
    rippleGrowKeyTimes: "0.00000;0.17833;0.23500;1.00000",
  },
  {
    id: "agy",
    y: 409,
    title: "补充测试",
    runtimeLabel: "Antigravity",
    logoSrc: antigravityLogo,
    color: "var(--series-agy)",
    cardHighlightKeyTimes: "0.00000;0.31583;0.33083;0.57917;0.59750;1.00000",
    idleDotKeyTimes: "0.00000;0.31917;0.33250;0.97000;0.99333;1.00000",
    spinnerKeyTimes: "0.00000;0.31917;0.33417;0.57500;0.59333;1.00000",
    doneKeyTimes: "0.00000;0.58750;0.60250;0.97000;0.98833;1.00000",
    rippleOpacityKeyTimes: "0.00000;0.31083;0.32583;0.36750;0.38583;1.00000",
    rippleGrowKeyTimes: "0.00000;0.31083;0.36750;1.00000",
  },
];

function WorkflowEdge({ edge }: { edge: EdgeSpec }) {
  return (
    <>
      <path d={edge.path} stroke="var(--divider)" strokeWidth={1.5} fill="none" />
      <path
        d={edge.path}
        stroke={edge.color}
        strokeWidth={1.6}
        fill="none"
        opacity={0}
        className="bosun-wf__anim"
      >
        <animate
          attributeName="opacity"
          values="0;0;0.64;0.64;0;0"
          keyTimes={edge.strokeKeyTimes}
          dur="12s"
          repeatCount="indefinite"
        />
      </path>
      {edge.trails.map((trail, idx) => (
        <g key={`${edge.id}-trail-${idx}`} className="bosun-wf__anim" opacity={0}>
          <animate
            attributeName="opacity"
            values={`0;0;${trail.peakOpacity};${trail.peakOpacity};0;0`}
            keyTimes={trail.opacityKeyTimes}
            dur="12s"
            repeatCount="indefinite"
          />
          <circle fill={edge.color} r={trail.r}>
            <animateMotion
              path={edge.path}
              dur="12s"
              calcMode="linear"
              keyPoints="0;0;1;1"
              keyTimes={trail.motionKeyTimes}
              repeatCount="indefinite"
            />
          </circle>
        </g>
      ))}
    </>
  );
}

function WorkflowAgentCard({ card }: { card: AgentCardSpec }) {
  return (
    <>
      <g transform={`translate(228 ${card.y})`}>
        <rect x={0} y={-36} width={208} height={72} rx={16} className="bosun-wf__paper" />
        <g className="bosun-wf__anim" opacity={0}>
          <animate
            attributeName="opacity"
            values="0;0;1;1;0;0"
            keyTimes={card.cardHighlightKeyTimes}
            dur="12s"
            repeatCount="indefinite"
          />
          <rect
            x={0}
            y={-36}
            width={208}
            height={72}
            rx={16}
            fill="none"
            stroke={card.color}
            strokeOpacity={0.55}
            strokeWidth={1.3}
          />
        </g>
        <image
          href={card.logoSrc}
          x={18}
          y={-13}
          width={26}
          height={26}
          preserveAspectRatio="xMidYMid meet"
        />
        <text x={58} y={-3} textAnchor="start" className="bosun-wf__text">
          {card.title}
        </text>
        <text x={58} y={17} textAnchor="start" className="bosun-wf__text bosun-wf__sub">
          {card.runtimeLabel}
        </text>
        <g transform="translate(182 0)">
          <g className="bosun-wf__anim">
            <circle r={3.5} fill="var(--divider)" />
            <animate
              attributeName="opacity"
              values="1;1;0;0;1;1"
              keyTimes={card.idleDotKeyTimes}
              dur="12s"
              repeatCount="indefinite"
            />
          </g>
          <g className="bosun-wf__anim" opacity={0}>
            <animate
              attributeName="opacity"
              values="0;0;1;1;0;0"
              keyTimes={card.spinnerKeyTimes}
              dur="12s"
              repeatCount="indefinite"
            />
            <circle r={7} fill="none" stroke={card.color} opacity={0.18} strokeWidth={2} />
            <path d="M0 -7 A7 7 0 0 1 7 0" fill="none" strokeLinecap="round" stroke={card.color} strokeWidth={2}>
              <animateTransform
                attributeName="transform"
                type="rotate"
                from="0"
                to="360"
                dur="1.3s"
                repeatCount="indefinite"
              />
            </path>
          </g>
          <g className="bosun-wf__done" opacity={0}>
            <animate
              attributeName="opacity"
              values="0;0;1;1;0;0"
              keyTimes={card.doneKeyTimes}
              dur="12s"
              repeatCount="indefinite"
            />
            <circle r={8} fill="var(--success-bg)" />
            <g color="var(--success-fg)">
              <svg
                x={-6.5}
                y={-6.5}
                width={13}
                height={13}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2.6}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M20 6 9 17l-5-5" />
              </svg>
            </g>
          </g>
        </g>
        <circle cx={0} cy={0} r={3} fill="var(--surface-strong)" stroke="var(--divider)" strokeWidth={1.4} />
        <circle cx={208} cy={0} r={3} fill="var(--surface-strong)" stroke="var(--divider)" strokeWidth={1.4} />
      </g>
      <g transform={`translate(228 ${card.y})`}>
        <g opacity={0} className="bosun-wf__anim">
          <animate
            attributeName="opacity"
            values="0;0;1;1;0;0"
            keyTimes={card.rippleOpacityKeyTimes}
            dur="12s"
            repeatCount="indefinite"
          />
          <circle r={4} fill={card.color}>
            <animate
              attributeName="r"
              values="4;4;24;24"
              keyTimes={card.rippleGrowKeyTimes}
              dur="12s"
              repeatCount="indefinite"
            />
            <animate
              attributeName="opacity"
              values="0.18;0.18;0;0"
              keyTimes={card.rippleGrowKeyTimes}
              dur="12s"
              repeatCount="indefinite"
            />
          </circle>
        </g>
      </g>
    </>
  );
}

/**
 * Approved 12-second animated agent workflow vector for the Sign-In screen.
 * - Preserves all 5 stages (拆分任务 -> Claude Code / Codex / Antigravity -> 审查变更 -> 合并)
 *   in left-to-right reading order without mirroring or external network resources.
 * - Uses Bosun semantic CSS variables and real product runtime assets.
 * - Supports explicit user pause, document visibility/viewport auto-pause, and
 *   `prefers-reduced-motion: reduce` static completed rendering.
 */
export function SignInWorkflowGraphic({
  paused,
  reducedMotion,
}: {
  paused: boolean;
  reducedMotion: boolean;
}) {
  const uid = useId().replace(/:/g, "");
  const titleId = `bosun-wf-title-${uid}`;
  const descId = `bosun-wf-desc-${uid}`;
  const dotsId = `bosun-wf-dots-${uid}`;
  const shadeId = `bosun-wf-shade-${uid}`;
  const maskId = `bosun-wf-mask-${uid}`;
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    if (typeof svg.setCurrentTime === "function") {
      try {
        svg.setCurrentTime(2.6);
      } catch {
        // Ignore engines where SMIL timeline API is stubbed.
      }
    }
  }, []);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;

    const sync = () => {
      const hasLayoutEngine = typeof document !== "undefined" && document.documentElement.clientWidth > 0;
      const hiddenByLayout = hasLayoutEngine
        ? svg.getBoundingClientRect().width === 0
        : typeof window !== "undefined" && window.innerWidth <= 959;
      const hiddenByVisibility = typeof document !== "undefined" && document.hidden;
      const off = reducedMotion || hiddenByVisibility || hiddenByLayout || paused;
      if (off) {
        if (typeof svg.pauseAnimations === "function") {
          try {
            svg.pauseAnimations();
          } catch {
            // Ignore stubbed SMIL pause errors.
          }
        }
      } else if (typeof svg.unpauseAnimations === "function") {
        try {
          svg.unpauseAnimations();
        } catch {
          // Ignore stubbed SMIL unpause errors.
        }
      }
    };

    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("resize", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("resize", sync);
    };
  }, [paused, reducedMotion]);

  return (
    <svg
      ref={svgRef}
      xmlns="http://www.w3.org/2000/svg"
      className="bosun-wf"
      data-testid="signin-workflow-svg"
      data-paused={paused ? "true" : "false"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      width={784}
      height={520}
      viewBox="0 0 784 520"
      fill="none"
      role="img"
      aria-labelledby={`${titleId} ${descId}`}
    >
      <title id={titleId}>Bosun 任务编排</title>
      <desc id={descId}>任务拆分后由三个 Agent 分别实现接口、更新界面和补充测试，再审查并合并改动。</desc>
      <defs>
        <pattern id={dotsId} width={20} height={20} x={11} y={10} patternUnits="userSpaceOnUse">
          <circle cx={1} cy={1} r={0.95} fill="var(--divider)" opacity={0.68} />
        </pattern>
        <radialGradient id={shadeId}>
          <stop offset="0" stopColor="white" />
          <stop offset="0.56" stopColor="white" />
          <stop offset="1" stopColor="white" stopOpacity={0} />
        </radialGradient>
        <mask id={maskId}>
          <rect width={784} height={520} fill={`url(#${shadeId})`} />
        </mask>
      </defs>

      <rect width={784} height={520} fill={`url(#${dotsId})`} mask={`url(#${maskId})`} />

      {EDGES.map(edge => (
        <WorkflowEdge key={edge.id} edge={edge} />
      ))}

      {AGENT_CARDS.map(card => (
        <WorkflowAgentCard key={card.id} card={card} />
      ))}

      {/* Stage 1: 拆分任务 (BosunMark) */}
      <g transform="translate(64 260)">
        <rect x={-28} y={-28} width={56} height={56} rx={16} className="bosun-wf__paper" />
        <g className="bosun-wf__anim" opacity={0}>
          <animate
            attributeName="opacity"
            values="0;0;1;1;0;0"
            keyTimes="0.00000;0.00167;0.01667;0.30417;0.32250;1.00000"
            dur="12s"
            repeatCount="indefinite"
          />
          <rect
            x={-28}
            y={-28}
            width={56}
            height={56}
            rx={16}
            stroke="var(--warning)"
            strokeOpacity={0.8}
            strokeWidth={1.45}
            fill="var(--warning-bg)"
          />
        </g>
        <svg x={-18} y={-18} width={36} height={36} viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <path d="M20 8.5 V55.5" stroke="var(--title)" strokeWidth={5} strokeLinecap="round" />
          <path
            d="M20 11 H50 L41.5 22.5 L50 34 H20 Z"
            fill="var(--warning)"
            stroke="var(--warning)"
            strokeWidth={4}
            strokeLinejoin="round"
          />
          <circle cx={30.5} cy={22.5} r={3.8} fill="var(--bg)" />
        </svg>
        <text x={0} y={56} textAnchor="middle" className="bosun-wf__text bosun-wf__caption">
          拆分任务
        </text>
        <circle cx={28} cy={0} r={3} fill="var(--surface-strong)" stroke="var(--divider)" strokeWidth={1.4} />
      </g>

      {/* Stage 3: 审查变更 */}
      <g transform="translate(584 260)">
        <rect x={-28} y={-28} width={56} height={56} rx={16} className="bosun-wf__paper" />
        <g className="bosun-wf__anim" opacity={0}>
          <animate
            attributeName="opacity"
            values="0;0;1;1;0;0"
            keyTimes="0.00000;0.71167;0.72667;0.96250;0.98083;1.00000"
            dur="12s"
            repeatCount="indefinite"
          />
          <rect
            x={-28}
            y={-28}
            width={56}
            height={56}
            rx={16}
            stroke="var(--success)"
            strokeOpacity={0.8}
            strokeWidth={1.45}
            fill="var(--success-bg)"
          />
        </g>
        <g color="var(--subtitle)">
          <svg
            x={-12}
            y={-12}
            width={24}
            height={24}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx={18} cy={18} r={3} />
            <circle cx={6} cy={6} r={3} />
            <path d="M13 6h3a2 2 0 0 1 2 2v7" />
            <line x1={6} x2={6} y1={9} y2={21} />
          </svg>
        </g>
        <text x={0} y={56} textAnchor="middle" className="bosun-wf__text bosun-wf__caption">
          审查变更
        </text>
        <circle cx={28} cy={0} r={3} fill="var(--surface-strong)" stroke="var(--divider)" strokeWidth={1.4} />
        <circle cx={-28} cy={0} r={3} fill="var(--surface-strong)" stroke="var(--divider)" strokeWidth={1.4} />
      </g>

      {/* Stage 4: 合并 */}
      <g transform="translate(721 260)">
        <rect x={-28} y={-28} width={56} height={56} rx={16} className="bosun-wf__paper" />
        <g className="bosun-wf__anim" opacity={0}>
          <animate
            attributeName="opacity"
            values="0;0;1;1;0;0"
            keyTimes="0.00000;0.86833;0.88333;0.96250;0.98083;1.00000"
            dur="12s"
            repeatCount="indefinite"
          />
          <rect
            x={-28}
            y={-28}
            width={56}
            height={56}
            rx={16}
            stroke="var(--success)"
            strokeOpacity={0.8}
            strokeWidth={1.45}
            fill="var(--success-bg)"
          />
        </g>
        <g color="var(--subtitle)">
          <svg
            x={-12}
            y={-12}
            width={24}
            height={24}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx={18} cy={18} r={3} />
            <circle cx={6} cy={6} r={3} />
            <path d="M6 21V9a9 9 0 0 0 9 9" />
          </svg>
        </g>
        <text x={0} y={56} textAnchor="middle" className="bosun-wf__text bosun-wf__caption">
          合并
        </text>
        <circle cx={-28} cy={0} r={3} fill="var(--surface-strong)" stroke="var(--divider)" strokeWidth={1.4} />
      </g>

      {/* Stage 5: Completion check badge */}
      <g transform="translate(742 238)">
        <g className="bosun-wf__done" opacity={0}>
          <animate
            attributeName="opacity"
            values="0;0;1;1;0;0"
            keyTimes="0.00000;0.88583;0.90083;0.97000;0.98833;1.00000"
            dur="12s"
            repeatCount="indefinite"
          />
          <circle r={10} fill="var(--success)" />
          <g color="var(--terminal-fg)">
            <svg
              x={-7.5}
              y={-7.5}
              width={15}
              height={15}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2.6}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M20 6 9 17l-5-5" />
            </svg>
          </g>
        </g>
      </g>
    </svg>
  );
}
