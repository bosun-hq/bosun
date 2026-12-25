import React, { useEffect, useRef } from "react";
import {
  compactNumber, formatBalance, formatResetCountdown, isLowRemaining, quotaGapMessage, runtimeMeta,
  type BosunDataSource, type Machine, type QuotaGap, type QuotaLimitItem, type UsageSnapshot,
} from "@bosun/client-core";
import { Button } from "../components/kit.tsx";
import { RuntimeLogo } from "../components/RuntimeLogo.tsx";
import { isLow, limitGroups, silentMachines, type LimitGroup, type LimitWindow } from "./limits.ts";
import { useRecheck } from "./useRecheck.ts";
import "../styles/usage.css";

const amount = (limit: QuotaLimitItem) => (limit.kind === "tokens" ? compactNumber(limit.tokenCount ?? 0) : formatBalance(limit.balanceUsd ?? 0));
const balance = (limit: QuotaLimitItem) => {
  if (limit.kind === "tokens") return `${amount(limit)} token`;
  if (limit.kind === "balance") return amount(limit);
  return `${limit.limited ? "已达上限 · " : ""}剩余 ${limit.remainingPct ?? 0}%`;
};
const reset = (limit: QuotaLimitItem) => {
  if (limit.notStarted) return "未开始";
  if (limit.resetAt) return formatResetCountdown(limit.resetAt);
  return limit.kind === "percent" ? "重置时间未知" : limit.tokenPeriodLabel;
};
const barName = (limit: QuotaLimitItem) => [limit.accountLabel, limit.machineName].filter(Boolean).join(" · ");

function Track({ limit }: { limit: QuotaLimitItem }) {
  if (limit.kind !== "percent") return null;
  const left = Math.max(0, Math.min(100, limit.remainingPct ?? 0));
  return (
    <div className="usage-bar-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={left} aria-label={`${limit.windowLabel} · ${balance(limit)}`}>
      <div className="usage-bar-fill" style={{ width: `${left}%`, background: isLow(limit) ? "var(--warning)" : limit.cached ? "var(--helper)" : runtimeMeta(limit.runtime).colorVar }} />
      {limit.pacePct !== undefined && <span className="usage-pace-tick" title={`均匀节奏参考 ${limit.pacePct}%`} style={{ left: `clamp(0px, ${limit.pacePct}%, calc(100% - 2px))` }} />}
    </div>
  );
}

function Figure({ window }: { window: LimitWindow }) {
  const low = window.remaining !== null && isLowRemaining(window.remaining / 100, window.limited);
  const plain = window.remaining === null ? window.bars[0] : undefined;
  return (
    <span className={`usage-limit__figure tabular${low ? " usage-limit__figure--low" : ""}`}>
      <b>{plain ? amount(plain) : `${window.remaining}%`}</b>{plain?.kind === "tokens" ? " token" : !plain && " 剩余"}
    </span>
  );
}

function Warning({ window }: { window: LimitWindow }) {
  const text = window.limited ? (window.bars.length > 1 ? "有账号已达上限" : "已达上限") : window.bars.some(isLow) ? "低余量" : null;
  return text && <span className="usage-limit__warning">{text}</span>;
}

/** Name and mean on the left, a bar for each account on the right. */
function WindowBlock({ window }: { window: LimitWindow }) {
  return (
    <div className="usage-limit">
      <div className="usage-limit__left">
        <span className="usage-limit__name">{window.label}</span>
        <Figure window={window} />
        <Warning window={window} />
      </div>
      <div className="usage-limit__bars tabular">
        {window.bars.map(limit => (
          <div key={limit.id} data-testid={`limit-row:${limit.id}`}>
            <div className="usage-limit__line">
              <span>{barName(limit)}</span>
              <span className={isLow(limit) ? "usage-limit__warning" : undefined}>{[balance(limit), limit.cached && "缓存", reset(limit)].filter(Boolean).join(" · ")}</span>
            </div>
            <Track limit={limit} />
            {limit.staleText && <span className="usage-muted">{limit.staleText}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

/** On a phone the agent, the window and the figure share one line. */
function PhoneWindow({ group, window }: { group: LimitGroup; window: LimitWindow }) {
  const several = window.bars.length > 1;
  return (
    <div className="usage-limit usage-limit--phone tabular" data-testid={`limit-row:${window.bars[0]!.id}`}>
      <div className="usage-limit__line">
        <span className="usage-limit__name">
          {group.runtimeId !== "custom" && <RuntimeLogo runtime={group.runtime} size={16} />}
          <span>{group.runtime} · {window.label}</span>
          <Warning window={window} />
        </span>
        <Figure window={window} />
      </div>
      {window.bars.map(limit => (
        <React.Fragment key={limit.id}>
          {several && <div className="usage-limit__line"><span>{barName(limit)}</span><span className={isLow(limit) ? "usage-limit__warning" : undefined}>{balance(limit)}</span></div>}
          <Track limit={limit} />
          <span className="usage-muted">{[!several && limit.machineName, limit.cached && "缓存", reset(limit), limit.staleText].filter(Boolean).join(" · ")}</span>
        </React.Fragment>
      ))}
    </div>
  );
}

function GapRow({ source, gap, refreshing, onRefresh }: { source: BosunDataSource; gap: QuotaGap; refreshing: boolean; onRefresh: () => Promise<void> }) {
  const recheck = useRecheck(source, gap.machineId);
  const unknown = gap.state === "login_unknown";
  const message = quotaGapMessage(gap.state, unknown ? undefined : { loading: refreshing });
  const failed = unknown && recheck.failed;
  return (
    <div className="usage-gap" data-testid={`quota-gap:${gap.runtime}:${gap.machineId}`}>
      <span>{gap.machineName}</span>
      <span className={failed ? "usage-gap__error" : undefined}>{recheck.busy ? "正在检测登录状态…" : failed ? "检测失败，请重试" : message.text}</span>
      {unknown
        ? recheck.run && <Button testId={`quota-recheck:${gap.runtime}:${gap.machineId}`} label="重新检测" busyLabel="检测中…" compact busy={recheck.busy} onClick={recheck.run} />
        : message.retryable && <Button testId={`quota-retry:${gap.runtime}:${gap.machineId}`} label="重试" compact onClick={onRefresh} />}
    </div>
  );
}

export function LimitsView({ source, data, machines, emptyText, phone = false, refreshing, onRefresh }: {
  source: BosunDataSource;
  data: UsageSnapshot;
  /** The machines the filter leaves. */
  machines: readonly Machine[];
  emptyText: string;
  phone?: boolean;
  refreshing: boolean;
  onRefresh: () => Promise<void>;
}) {
  const gaps = data.limitGaps ?? [];
  const groups = limitGroups(data.limits, gaps);
  const silent = silentMachines(machines, data.limits);
  // Whoever opens the page wants numbers, so ask once for the ones that are missing.
  const missing = gaps.some(gap => gap.state === "no_figures");
  const asked = useRef(false);
  useEffect(() => {
    if (!missing || asked.current) return;
    asked.current = true;
    void onRefresh();
  }, [missing, onRefresh]);
  return (
    <div data-testid="usage-limits-view" className={phone ? "usage-limits usage-limits--phone" : "usage-limits"}>
      {data.limits.some(limit => limit.pacePct !== undefined) && (
        <div className="usage-pace-legend"><i />{phone ? "均匀消耗节奏参考线" : "竖线表示按时间均匀使用时，此刻应剩余的位置。条在竖线右边说明用得比节奏慢。"}</div>
      )}
      {groups.length === 0 && (silent.length === 0 || silent.length === machines.length) && <div className="usage-muted">{emptyText}</div>}
      {groups.map(group => (
        <section key={group.runtime} data-testid={`quota-runtime:${group.runtime}`}>
          {(!phone || group.windows.length === 0) && (
            <div className="usage-limits__head">
              {group.runtimeId !== "custom" && <RuntimeLogo runtime={group.runtime} size={16} />}
              <b>{group.runtime}</b>
              <span className="tabular">{group.meta}</span>
            </div>
          )}
          {group.windows.map(window => (phone ? <PhoneWindow key={window.key} group={group} window={window} /> : <WindowBlock key={window.key} window={window} />))}
          {group.gaps.map(gap => <GapRow key={gap.machineId} source={source} gap={gap} refreshing={refreshing} onRefresh={onRefresh} />)}
        </section>
      ))}
      {silent.length < machines.length && silent.map(machine => (
        <div key={machine.id} className="usage-gap" data-testid={`quota-machine:${machine.id}`}>
          <b>{machine.name}</b>
          <span>{machine.presenceUnknown ? "在线状态未知，当前额度不可用" : "机器离线，当前额度不可用"}</span>
        </div>
      ))}
    </div>
  );
}
