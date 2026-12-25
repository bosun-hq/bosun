import React, { useState } from "react";
import { compactNumber, formatMoney, roundToTotal, type UsageMetric, type UsageSnapshot } from "@bosun/client-core";
import "../styles/usage.css";

interface Part { id: string; label: string; amount: number; value: string; color: string; note?: string; tip?: string }

/** One bar of parts with their names below. The part under the pointer explains itself. */
function Strip({ parts }: { parts: readonly Part[] }) {
  const [active, setActive] = useState<string | null>(null);
  const tip = parts.find(part => part.id === active)?.tip;
  const drawn = parts.filter(part => part.amount > 0);
  return (
    <div className="usage-strip" onMouseLeave={() => setActive(null)}>
      {drawn.length > 0 && (
        <div className="usage-strip__track">
          {drawn.map(part => <span key={part.id} style={{ flexGrow: part.amount, background: part.color }} onMouseEnter={() => setActive(part.id)} />)}
        </div>
      )}
      <div className="usage-strip__legend tabular">
        {parts.map(part => (
          <div key={part.id} data-testid={part.id} onMouseEnter={() => setActive(part.id)}>
            <i style={{ background: part.color }} />
            <span>{part.label}</span>
            <b>{part.value}</b>
            {part.note && <small>{part.note}</small>}
          </div>
        ))}
      </div>
      {tip && <div className="usage-tip usage-strip__tip tabular" role="status">{tip}</div>}
    </div>
  );
}

/** A type keeps its place and tone in both views. */
export function TypeBreakdown({ data, metric, cacheWrite, available }: {
  data: UsageSnapshot; metric: UsageMetric; cacheWrite: boolean; available: boolean;
}) {
  const { tokenSplit: tokens, tokenCosts: costs } = data;
  const types = available ? [
    { key: "output", label: "输出", tokens: tokens.output, cost: costs?.output ?? null, color: "var(--title)" },
    { key: "uncached", label: "未缓存输入", tokens: tokens.uncachedInput, cost: costs?.uncachedInput ?? null, color: "var(--subtitle)" },
    { key: "cacheRead", label: "缓存读取", tokens: tokens.cacheRead, cost: costs?.cacheRead ?? null, color: "var(--description)" },
    ...(cacheWrite ? [{ key: "cacheWrite", label: "缓存写入", tokens: tokens.cacheWrite, cost: costs?.cacheWrite ?? null, color: "var(--helper)" }] : []),
  ].filter(type => type.tokens > 0) : [];
  const priced = metric === "cost";
  if (priced && costs && costs.other >= 0.005) types.push({ key: "other", label: "未分类", tokens: 0, cost: costs.other, color: "var(--fill-strong)" });
  const cents = roundToTotal(types.map(type => type.cost ?? 0), data.totalCostUsd);
  const parts = types.map(({ key, label, color, ...type }, i): Part => {
    // Less than a cent keeps its own text.
    const cost = type.cost === null ? "—" : formatMoney(cents[i] || Math.min(type.cost, 0.009));
    return {
      id: `token-type:${key}`, label, color,
      amount: priced ? type.cost ?? 0 : type.tokens,
      value: priced ? cost : compactNumber(type.tokens),
      ...(priced && type.tokens > 0 && { note: `${compactNumber(type.tokens)} token` }),
      tip: [label, type.tokens > 0 && `${type.tokens.toLocaleString("en-US")} token`, priced && cost].filter(Boolean).join(" · "),
    };
  });
  return (
    <section data-testid="by-token-type" className="usage-breakdown">
      <span className="usage-heading">{priced ? "按类型统计的费用" : "按类型统计的 token"}</span>
      {parts.length === 0 ? <span className="usage-muted" data-testid="token-type-unavailable">暂无数据</span> : <Strip parts={parts} />}
    </section>
  );
}

const FAST_TIP = "同样的请求用标准速度跑可以少花的费用，按 API 价格估算。仅统计已记录速度的已定价请求。";

/** The rest is not the cost at standard speed: it holds unknown speeds and the plain cost of fast requests too. */
export function SpeedBreakdown({ data }: { data: UsageSnapshot }) {
  const extras = Object.values(data.fastExtraByRuntime ?? {});
  const extra = extras.reduce((sum, value) => sum + value, 0);
  const rest = Math.max(0, data.totalCostUsd - extra);
  return (
    <section data-testid="by-speed" className="usage-breakdown">
      <span className="usage-heading">按速度统计的费用</span>
      {extras.length === 0
        ? <span className="usage-muted" title={FAST_TIP}>快速模式额外花费 暂无数据</span>
        : <Strip parts={[
          { id: "speed-other", label: "其余费用", amount: rest, value: formatMoney(rest), color: "var(--title)", tip: "总费用减去已记录的快速模式溢价。" },
          { id: "tile-fast-extra", label: "快速模式额外花费", amount: extra, value: formatMoney(extra), color: "var(--subtitle)", tip: FAST_TIP },
        ]} />}
    </section>
  );
}
