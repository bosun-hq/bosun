import React from "react";
import { Terminal } from "lucide-react";
import antigravityLogo from "../assets/runtimes/antigravity-color.svg";
import claudeLogo from "../assets/runtimes/claude-color.svg";
import codexLogo from "../assets/runtimes/codex-color.svg";
import cursorLogo from "../assets/runtimes/cursor.svg";
import deepSeekLogo from "../assets/runtimes/deepseek-color.svg";
import grokLogo from "../assets/runtimes/grok.svg";
import kiroLogo from "../assets/runtimes/kiro-color.svg";
import museLogo from "../assets/runtimes/muse-color.svg";
import openCodeLogo from "../assets/runtimes/opencode.svg";
import piLogo from "../assets/runtimes/pi.svg";

interface LogoSpec {
  src: string;
  mono: boolean;
  tileBg: string;
}

const LOGOS: Record<string, LogoSpec> = {
  claude: { src: claudeLogo, mono: false, tileBg: "rgba(235, 104, 52, 0.14)" },
  "claude code": { src: claudeLogo, mono: false, tileBg: "rgba(235, 104, 52, 0.14)" },
  codex: { src: codexLogo, mono: false, tileBg: "rgba(42, 120, 214, 0.14)" },
  agy: { src: antigravityLogo, mono: false, tileBg: "color-mix(in srgb, var(--fish-2) 15%, transparent)" },
  antigravity: { src: antigravityLogo, mono: false, tileBg: "color-mix(in srgb, var(--fish-2) 15%, transparent)" },
  dsh: { src: deepSeekLogo, mono: false, tileBg: "rgba(124, 92, 230, 0.14)" },
  deepseek: { src: deepSeekLogo, mono: false, tileBg: "rgba(124, 92, 230, 0.14)" },
  cursor: { src: cursorLogo, mono: true, tileBg: "var(--fill-weak)" },
  opencode: { src: openCodeLogo, mono: true, tileBg: "var(--fill-weak)" },
  grok: { src: grokLogo, mono: true, tileBg: "var(--fill-weak)" },
  kiro: { src: kiroLogo, mono: false, tileBg: "var(--fill-weak)" },
  muse: { src: museLogo, mono: false, tileBg: "var(--fill-weak)" },
  "muse code": { src: museLogo, mono: false, tileBg: "var(--fill-weak)" },
  pi: { src: piLogo, mono: true, tileBg: "var(--fill-weak)" },
};

function resolveLogo(runtime: string): LogoSpec | null {
  const key = runtime.trim().toLowerCase();
  if (LOGOS[key]) return LOGOS[key]!;
  if (key.includes("claude")) return LOGOS.claude!;
  if (key.includes("codex")) return LOGOS.codex!;
  if (key.includes("antigravity") || key === "agy") return LOGOS.agy!;
  if (key.includes("dsh") || key.includes("deepseek")) return LOGOS.dsh!;
  if (key.includes("cursor")) return LOGOS.cursor!;
  if (key.includes("opencode")) return LOGOS.opencode!;
  if (key.includes("grok")) return LOGOS.grok!;
  if (key.includes("kiro")) return LOGOS.kiro!;
  if (key.includes("muse")) return LOGOS.muse!;
  if (key === "pi") return LOGOS.pi!;
  return null;
}

export function RuntimeLogo({
  runtime,
  size = 14,
  testId,
  label,
}: {
  runtime: string;
  size?: number;
  testId?: string;
  label?: string;
}) {
  const spec = resolveLogo(runtime);
  if (!spec) {
    return (
      <Terminal
        size={size}
        strokeWidth={1.8}
        data-testid={testId}
        aria-label={label}
        aria-hidden={!label}
        style={{ color: "var(--body)", flexShrink: 0 }}
      />
    );
  }
  return (
    <img
      src={spec.src}
      alt={label ?? ""}
      aria-hidden={!label}
      data-testid={testId}
      className={spec.mono ? "runtime-logo runtime-logo--mono" : "runtime-logo"}
      style={{
        width: size,
        height: size,
        display: "block",
        objectFit: "contain",
        flexShrink: 0,
      }}
    />
  );
}

export type TileStatus = "waiting" | "running" | "new" | null;

const TILE_STATUS_COLOR: Record<Exclude<TileStatus, null>, string> = {
  waiting: "var(--warning)",
  running: "var(--success)",
  new: "var(--series-codex)",
};

/** Exact port of `apps/client/src/ui/kit.tsx` `RuntimeTile`: rounded tinted tile + optional corner status dot. */
export function RuntimeTile({
  runtime,
  status = null,
  size = 18,
  mark,
  label,
}: {
  runtime: string;
  status?: TileStatus;
  size?: number;
  /** The size of the logo in it. */
  mark?: number;
  label?: string;
}) {
  const spec = resolveLogo(runtime);
  const radius = mark ? 9 : size <= 14 ? 4 : 6;
  const iconSize = mark ?? Math.round(size * 0.72);
  return (
    <span
      className="runtime-tile"
      style={{
        position: "relative",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: size,
        height: size,
        borderRadius: radius,
        background: spec?.tileBg ?? "var(--fill-weak)",
        flexShrink: 0,
      }}
    >
      <RuntimeLogo runtime={runtime} size={iconSize} {...(label ? { label } : {})} />
      {status && (
        <span
          aria-label={status === "waiting" ? "等你处理" : status === "running" ? "运行中" : "新结果"}
          style={{
            position: "absolute",
            width: 11,
            height: 11,
            right: -5,
            top: -5,
            borderRadius: "50%",
            background: TILE_STATUS_COLOR[status],
            border: "2px solid var(--bg)",
          }}
        />
      )}
    </span>
  );
}
