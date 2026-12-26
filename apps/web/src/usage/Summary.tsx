import React from "react";
import { compactNumber, formatMoney, type UsageCapabilities, type UsageMetric, type UsageSnapshot } from "@bosun/client-core";
import "../styles/usage.css";

interface Tile { id: string; label: string; value: string | null; note?: string; saved?: boolean; tip?: string }

const SAVED_TIP = "缓存读取折扣减去缓存写入溢价。按短上下文和短期缓存写入价格估算。未定价模型及未按模型报告的用量不计入。";
/** A whole percent, "<1%" below one. */
const wholePercent = (share: number) => (share > 0 && share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`);

/** The total of the view and what it is made of. Null values are unknown and show a dash. */
export function Summary({ data, metric, known, caps, phone, compact }: {
  data: UsageSnapshot; metric: UsageMetric; known: boolean; caps: UsageCapabilities; phone: boolean; compact: boolean;
}) {
  const priced = metric === "cost";
  const split = data.tokenSplit;
  const count = (value: number, there = true) => (caps.tokenSplitAvailable && there ? compactNumber(value) : null);
  const input = split.cacheRead + split.cacheWrite + split.uncachedInput;
  const saved = caps.cacheSavingsAvailable ? split.cacheSavingsUsd : null;
  const requests = data.requests ?? 0;
  const unpriced = data.buckets.some(bucket => Object.values(bucket.byRuntimeUnpriced ?? {}).some(n => n > 0));
  const tokens: Tile = {
    id: "tokens", label: "处理的 token", value: caps.historyAvailable === false ? null : compactNumber(data.totalTokens),
    ...(caps.tokenSplitAvailable && input > 0 && { note: `${wholePercent(split.cacheRead / input)} 来自缓存` }),
  };
  const cacheSaved: Tile = {
    id: "cache-saved", label: "缓存节省", value: saved === null ? null : saved < 0 ? `−${formatMoney(-saved)}` : formatMoney(saved), tip: SAVED_TIP,
    ...(saved !== null && saved > 0 && data.totalCostUsd > 0 && { saved: true, note: `相当于不用缓存时的 ${wholePercent(saved / (data.totalCostUsd + saved))}` }),
  };
  const read: Tile = { id: "read", label: "缓存读取", value: count(split.cacheRead) };
  const output: Tile = { id: "output", label: "输出", value: count(split.output) };
  const uncached: Tile = { id: "uncached", label: "未缓存输入", value: count(split.uncachedInput) };
  const tiles = phone
    ? [read, output, priced ? cacheSaved : { id: "requests", label: "请求", value: data.requests === undefined ? null : compactNumber(requests) }]
    : priced
      ? [tokens, read, uncached, output, cacheSaved]
      : [{ id: "input", label: "总输入", value: count(input) }, read, uncached, output, { id: "write", label: "缓存写入", value: count(split.cacheWrite, caps.cacheWriteAvailable) }];
  const facts = [
    requests > 0 && `${requests.toLocaleString("en-US")} 次请求`,
    data.sessions > 0 && `${data.sessions} 个会话`,
    data.activeRuntimes.length > 0 && `${data.activeRuntimes.length} 个运行时`,
    known && priced && `按 API 价格估算${unpriced ? "，部分请求缺少价格" : ""}`,
    known && !priced && caps.tokenSplitAvailable && `输入 ${compactNumber(input)} · 输出 ${compactNumber(split.output)}`,
  ].filter(Boolean).join(" · ");
  return (
    <section data-testid="usage-summary" className={`usage-summary tabular${phone ? " usage-summary--phone" : compact ? " usage-summary--compact" : ""}`}>
      <div className="usage-summary__total">
        <span>{priced ? "总费用" : "处理的 token"}</span>
        <b data-testid="usage-headline-total">{!known ? "—" : priced ? formatMoney(data.totalCostUsd) : compactNumber(data.totalTokens)}</b>
        <small>{facts}</small>
      </div>
      <div className="usage-summary__tiles">
        {tiles.map((tile: Tile) => (
          <div key={tile.id} data-testid={`tile-${tile.id}`} title={tile.tip}>
            <span>{tile.label}</span>
            <b className={tile.value === null ? "usage-summary__none" : undefined}>{tile.value ?? "—"}</b>
            {tile.note && <small className={tile.saved ? "usage-summary__saved" : undefined}>{tile.note}</small>}
          </div>
        ))}
      </div>
    </section>
  );
}
