import React, { useEffect, useId, useRef } from "react";

type WorkflowRuntimeId = "claude" | "codex" | "agy";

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
  id: WorkflowRuntimeId;
  y: number;
  title: string;
  runtimeLabel: string;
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
    color: "var(--series-agy)",
    cardHighlightKeyTimes: "0.00000;0.31583;0.33083;0.57917;0.59750;1.00000",
    idleDotKeyTimes: "0.00000;0.31917;0.33250;0.97000;0.99333;1.00000",
    spinnerKeyTimes: "0.00000;0.31917;0.33417;0.57500;0.59333;1.00000",
    doneKeyTimes: "0.00000;0.58750;0.60250;0.97000;0.98833;1.00000",
    rippleOpacityKeyTimes: "0.00000;0.31083;0.32583;0.36750;0.38583;1.00000",
    rippleGrowKeyTimes: "0.00000;0.31083;0.36750;1.00000",
  },
];

/**
 * Pure vector product runtime logos matching `apps/web/src/assets/runtimes/{claude,codex,antigravity}-color.svg`
 * with instance-scoped SVG IDs so Retina / WKWebView rendering stays razor-sharp at any scale.
 */
function WorkflowRuntimeLogo({ runtime, uid }: { runtime: WorkflowRuntimeId; uid: string }) {
  if (runtime === "claude") {
    return (
      <svg x={18} y={-13} width={26} height={26} viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"
          fill="#D97757"
          fillRule="nonzero"
        />
      </svg>
    );
  }
  if (runtime === "codex") {
    const gradId = `bosun-wf-codex-grad-${uid}`;
    return (
      <svg x={18} y={-13} width={26} height={26} viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M19.503 0H4.496A4.496 4.496 0 000 4.496v15.007A4.496 4.496 0 004.496 24h15.007A4.496 4.496 0 0024 19.503V4.496A4.496 4.496 0 0019.503 0z"
          fill="#fff"
        />
        <path
          d="M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z"
          fill={`url(#${gradId})`}
        />
        <defs>
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1={12} x2={12} y1={3} y2={21}>
            <stop stopColor="#B1A7FF" />
            <stop offset={0.5} stopColor="#7A9DFF" />
            <stop offset={1} stopColor="#3941FF" />
          </linearGradient>
        </defs>
      </svg>
    );
  }
  const maskId = `bosun-wf-agy-m-${uid}`;
  const f = (n: number) => `bosun-wf-agy-f${n}-${uid}`;
  return (
    <svg x={18} y={-13} width={26} height={26} viewBox="0 0 24 24" aria-hidden="true">
      <mask id={maskId} height={23} width={24} x={0} y={1} maskUnits="userSpaceOnUse">
        <path
          d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z"
          fill="#fff"
        />
      </mask>
      <g mask={`url(#${maskId})`}>
        <g filter={`url(#${f(1)})`}>
          <path d="M-1.018-3.992c-.408 3.591 2.686 6.89 6.91 7.37 4.225.48 7.98-2.043 8.387-5.633.408-3.59-2.686-6.89-6.91-7.37-4.225-.479-7.98 2.043-8.387 5.633z" fill="#FFE432" />
        </g>
        <g filter={`url(#${f(2)})`}>
          <path d="M15.269 7.747c1.058 4.557 5.691 7.374 10.348 6.293 4.657-1.082 7.575-5.653 6.516-10.21-1.058-4.556-5.691-7.374-10.348-6.292-4.657 1.082-7.575 5.653-6.516 10.21z" fill="#FC413D" />
        </g>
        <g filter={`url(#${f(3)})`}>
          <path d="M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z" fill="#00B95C" />
        </g>
        <g filter={`url(#${f(4)})`}>
          <path d="M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z" fill="#00B95C" />
        </g>
        <g filter={`url(#${f(5)})`}>
          <path d="M-7.608 14.703c3.352 3.424 9.126 3.208 12.896-.483 3.77-3.69 4.108-9.459.756-12.883C2.69-2.087-3.083-1.871-6.853 1.82c-3.77 3.69-4.108 9.458-.755 12.883z" fill="#00B95C" />
        </g>
        <g filter={`url(#${f(6)})`}>
          <path d="M9.932 27.617c1.04 4.482 5.384 7.303 9.7 6.3 4.316-1.002 6.971-5.448 5.93-9.93-1.04-4.483-5.384-7.304-9.7-6.301-4.316 1.002-6.971 5.448-5.93 9.93z" fill="#3186FF" />
        </g>
        <g filter={`url(#${f(7)})`}>
          <path d="M2.572-8.185C.392-3.329 2.778 2.472 7.9 4.771c5.122 2.3 11.042.227 13.222-4.63 2.18-4.855-.205-10.656-5.327-12.955-5.122-2.3-11.042-.227-13.222 4.63z" fill="#FBBC04" />
        </g>
        <g filter={`url(#${f(8)})`}>
          <path d="M-3.267 38.686c-5.277-2.072 3.742-19.117 5.984-24.83 2.243-5.712 8.34-8.664 13.616-6.592 5.278 2.071 11.533 13.482 9.29 19.195-2.242 5.713-23.613 14.298-28.89 12.227z" fill="#3186FF" />
        </g>
        <g filter={`url(#${f(9)})`}>
          <path d="M28.71 17.471c-1.413 1.649-5.1.808-8.236-1.878-3.135-2.687-4.531-6.201-3.118-7.85 1.412-1.649 5.1-.808 8.235 1.878s4.532 6.2 3.119 7.85z" fill="#749BFF" />
        </g>
        <g filter={`url(#${f(10)})`}>
          <path d="M18.163 9.077c5.81 3.93 12.502 4.19 14.946.577 2.443-3.612-.287-9.727-6.098-13.658-5.81-3.931-12.502-4.19-14.946-.577-2.443 3.612.287 9.727 6.098 13.658z" fill="#FC413D" />
        </g>
        <g filter={`url(#${f(11)})`}>
          <path d="M-.915 2.684c-1.44 3.473-.97 6.967 1.05 7.804 2.02.837 4.824-1.3 6.264-4.772 1.44-3.473.97-6.967-1.05-7.804-2.02-.837-4.824 1.3-6.264 4.772z" fill="#FFEE48" />
        </g>
      </g>
      <defs>
        <filter id={f(1)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={17.587} width={19.838} x={-3.288} y={-11.917}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={1.117} />
        </filter>
        <filter id={f(2)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={38.565} width={38.9} x={4.251} y={-13.493}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={5.4} />
        </filter>
        <filter id={f(3)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={36.517} width={40.955} x={-21.889} y={-10.592}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={4.591} />
        </filter>
        <filter id={f(4)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={36.517} width={40.955} x={-21.889} y={-10.592}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={4.591} />
        </filter>
        <filter id={f(5)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={36.595} width={36.632} x={-19.099} y={-10.278}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={4.591} />
        </filter>
        <filter id={f(6)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={34.087} width={33.533} x={0.981} y={8.758}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={4.363} />
        </filter>
        <filter id={f(7)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={35.276} width={35.978} x={-6.143} y={-21.659}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={3.954} />
        </filter>
        <filter id={f(8)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={46.523} width={45.114} x={-11.96} y={-0.46}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={3.531} />
        </filter>
        <filter id={f(9)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={24.054} width={25.094} x={10.485} y={0.58}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={3.159} />
        </filter>
        <filter id={f(10)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={30.007} width={33.508} x={5.833} y={-12.467}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={2.669} />
        </filter>
        <filter id={f(11)} colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height={26.151} width={22.194} x={-8.355} y={-8.876}>
          <feFlood floodOpacity={0} result="bg" />
          <feBlend in="SourceGraphic" in2="bg" result="shape" />
          <feGaussianBlur stdDeviation={3.303} />
        </filter>
      </defs>
    </svg>
  );
}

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

function WorkflowAgentCard({ card, uid }: { card: AgentCardSpec; uid: string }) {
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
        <WorkflowRuntimeLogo runtime={card.id} uid={uid} />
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
        <WorkflowAgentCard key={card.id} card={card} uid={uid} />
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
