// Mobile-Usage 限制: the quota the machines reported, as the board's sections. One section per runtime across all
// machines; one block per window (会话（5 小时）, 每周, 每周 · <model>) with the remaining share as a headline, a bar per
// account when several accounts report that window, and a line saying when it resets. Nothing here invents a number:
// a window nobody reported is not a block, and a machine that cannot report says so in its own words (the desktop's).
import { LIMIT_WINDOWS, type RuntimeQuotaWindow } from "@bosun/identity";
import { formatLimitReset } from "../../data/limitReset";
import { pct, untilText, windowLabel } from "../../data/limits";
import { quotaGapMessage, type QuotaRefreshState } from "../../data/loading-copy";
import { LOW_REMAINING, isLowRemaining } from "../../data/quota-view-model";
import type { MachineQuota } from "../../data/usage-quota";
import type { ConnectionState, Runtime } from "../../data/types";
import { VISIBLE_RUNTIMES } from "../../data/runtime-registry";
import { notices, pace } from "../usage/quotaPace";

/** A reported window; `model` is for per-model weekly windows, `groupKey`/`groupLabel` for structured `quotaGroups`. */
export type ReportedWindow = RuntimeQuotaWindow & { model?: string; groupKey?: string; groupLabel?: string };

/** At or below this share left a bar is amber (the desktop's threshold). */
export { LOW_REMAINING };

export type LimitRow = {
  /** The account (or, without account ids, the machine) this row is. */
  entry: string;
  label: string;
  remaining: number | null;
  limited: boolean;
  low: boolean;
  notStarted?: boolean;
  /** What would be left if the window were used evenly, 0..1; null when the reset or the length is unknown. */
  pace: number | null;
  resetAt: number | null;
  /** "76%", "已达上限" or "未知". */
  value: string;
};

export type Headline = { kind: "remaining" | "limited" | "unknown"; share: number | null; text: string; low: boolean };

export type LimitBlock = {
  key: string;
  label: string;
  headline: Headline;
  /** The rows, one per account; drawn as separate bars only when more than one account reports the window. */
  rows: LimitRow[];
  /** "3 小时 41 分钟后重置 · 今天 20:21"; null when it would repeat the block above or no time is known and nothing else is said. */
  reset: string | null;
};

export type RuntimeSection = {
  runtime: Runtime;
  /** "Claude Code · 2 个账号", "Codex · 3 台机器共用", or just the runtime's name. */
  title: string;
  blocks: LimitBlock[];
  /** Machines that have this runtime but no usable figures, with loading/error/unavailable reason (never 「未知」). */
  silent: {
    machine: string;
    machineId?: string;
    state?: "logged_out" | "login_unknown" | "no_figures";
    text: string;
    retryable?: boolean;
    loading?: boolean;
    error?: boolean;
  }[];
};

export type LimitsView = {
  sections: RuntimeSection[];
  /** Machines that could not report anything at all (offline, presence unknown, no inventory yet). */
  machines: { id: string; name: string; text: string }[];
  /** Said instead of everything when there is no machine to ask. */
  empty: string | null;
  /** Some bar has an even-pace marker, so the footnote explains it. */
  paced: boolean;
};

type Entry = { key: string; id: string | null; label: string; machines: Set<string>; windows: Map<string, ReportedWindow> };

const windowKey = (w: ReportedWindow) => `${w.groupKey ? `${w.groupKey}:` : ""}${w.window}${w.model ? `:${w.model}` : ""}`;
const windowRank = (w: ReportedWindow) => LIMIT_WINDOWS.indexOf(w.window);

function row(entry: Entry, w: ReportedWindow, now: number): LimitRow {
  const low = isLowRemaining(w.remaining, w.limited);
  return {
    entry: entry.key, label: entry.label, remaining: w.remaining, limited: w.limited, low,
    ...(w.notStarted && { notStarted: true }),
    pace: w.remaining === null || w.notStarted ? null : pace(w, now), resetAt: w.resetAt,
    value: w.remaining !== null ? pct(w.remaining) : w.limited ? "已达上限" : "未知",
  };
}

function headlineOf(rows: LimitRow[]): Headline {
  const known = rows.filter((r) => r.remaining !== null);
  if (known.length > 0) {
    // One account: its own figure. Several: the mean of those that report (the board's 45% over 7% and 83%).
    const share = known.reduce((sum, r) => sum + r.remaining!, 0) / known.length;
    return { kind: "remaining", share, text: pct(share), low: rows.length === 1 && rows[0]!.low };
  }
  return rows.some((r) => r.limited)
    ? { kind: "limited", share: null, text: "已达上限", low: true }
    : { kind: "unknown", share: null, text: "未知", low: false };
}

function resetLine(rows: LimitRow[], now: number): string {
  if (rows.length > 0 && rows.every((r) => r.notStarted)) return "未开始";
  const timed = rows.filter((r) => !r.notStarted && r.resetAt !== null);
  if (timed.length === 0) return "重置时间未知";
  const until = (r: LimitRow) => untilText(r.resetAt! - now);
  const date = (r: LimitRow) => formatLimitReset(r.resetAt, now).date;
  if (rows.length === 1) return [`${until(timed[0]!)}重置`, date(timed[0]!)].filter(Boolean).join(" · ");
  const parts: string[] = [];
  let timedIndex = 0;
  for (const r of rows) {
    if (r.notStarted) {
      parts.push(`${r.label} 未开始`);
      continue;
    }
    if (r.resetAt === null) continue;
    const at = date(r);
    parts.push(`${r.label} 在 ${until(r)}${timedIndex === 0 ? "重置" : ""}${at ? `（${at}）` : ""}`);
    timedIndex++;
  }
  return parts.join("，");
}

const minutes = (t: number | null) => t === null ? "?" : String(Math.round(t / 60_000));
// Minutes alone can hide a different calendar date (23:59:55 and 00:00:05 round to one minute), so the date text is part of it.
const signature = (rows: LimitRow[], now: number) =>
  rows.map((r) => `${r.entry}@${r.notStarted ? "ns" : minutes(r.resetAt)}@${r.notStarted ? "" : formatLimitReset(r.resetAt, now).date ?? ""}`).join("|");

function blocksOf(entries: Entry[], now: number): LimitBlock[] {
  const all = new Map<string, ReportedWindow>();
  const groupOrder = new Map<string, number>();
  for (const entry of entries) for (const [key, w] of entry.windows) {
    if (!all.has(key)) all.set(key, w);
    if (w.groupKey && !groupOrder.has(w.groupKey)) groupOrder.set(w.groupKey, groupOrder.size);
  }
  const keys = [...all.entries()].sort(([, a], [, b]) => {
    const ga = a.groupKey ? (groupOrder.get(a.groupKey) ?? 0) : -1;
    const gb = b.groupKey ? (groupOrder.get(b.groupKey) ?? 0) : -1;
    if (ga !== gb) return ga - gb;
    return windowRank(a) - windowRank(b) || (a.model ? 1 : 0) - (b.model ? 1 : 0) || (a.model ?? "").localeCompare(b.model ?? "");
  }).map(([key]) => key);
  let previous = "";
  return keys.map((key) => {
    const sample = all.get(key)!;
    const rows = entries.flatMap((entry) => {
      const w = entry.windows.get(key);
      return w ? [row(entry, w, now)] : [];
    });
    const sig = signature(rows, now);
    // A model's weekly window that resets exactly when the weekly window above it does says so once (never suppress 未开始).
    const reset = !rows.some((r) => r.notStarted) && sig === previous ? null : resetLine(rows, now);
    previous = sig;
    const base = sample.model ? `${windowLabel(sample.window)} · ${sample.model}` : windowLabel(sample.window);
    const label = sample.groupLabel ? `${sample.groupLabel} · ${base}` : base;
    return { key, label, headline: headlineOf(rows), rows, reset };
  });
}

function titleOf(runtime: Runtime, entries: Entry[]): string {
  const identified = entries.filter((e) => e.id !== null);
  if (entries.length > 1) return identified.length > 0 ? `${runtime} · ${entries.length} 个账号` : `${runtime} · ${entries.length} 台机器`;
  const only = entries[0];
  return only && only.id !== null && only.machines.size > 1 ? `${runtime} · ${only.machines.size} 台机器共用` : runtime;
}

const silentEntry = (
  machine: string,
  machineId: string,
  login: "logged_in" | "logged_out" | "unknown",
  refresh?: Partial<QuotaRefreshState>,
  now = Date.now(),
): RuntimeSection["silent"][number] => {
  const state = login === "logged_out" ? "logged_out" : login === "unknown" ? "login_unknown" : "no_figures";
  const display = quotaGapMessage(state, state === "login_unknown" ? undefined : refresh, now);
  return {
    machine,
    machineId,
    state,
    text: display.text,
    ...(display.retryable && { retryable: true }),
    ...(display.loading && { loading: true }),
    ...(state !== "login_unknown" && refresh?.error && display.retryable && { error: true }),
  };
};

export function limitsView(
  machines: readonly MachineQuota[],
  connection: ConnectionState,
  now: number,
  refresh?: Partial<QuotaRefreshState>,
  numbers?: ReadonlyMap<string, { n: number }>,
): LimitsView {
  const byRuntime = new Map<Runtime, { entries: Map<string, Entry>; silent: RuntimeSection["silent"] }>();
  const unreported: LimitsView["machines"] = [];
  for (const machine of machines) {
    if (machine.state !== "reported") {
      unreported.push({ id: machine.id, name: machine.name, text: notices[machine.state] });
      continue;
    }
    for (const runtime of machine.runtimes) {
      const slot = byRuntime.get(runtime.runtime) ?? { entries: new Map<string, Entry>(), silent: [] };
      byRuntime.set(runtime.runtime, slot);
      const groupWindows: ReportedWindow[] = (runtime.quotaGroups ?? []).flatMap((group) =>
        group.windows.map((w) => ({
          ...w,
          ...(group.label ? { groupKey: group.key, groupLabel: group.label } : {}),
        })),
      );
      const sources = [
        ...(runtime.accounts ?? []).map((a) => ({ key: `a:${a.id}`, id: a.id as string | null, label: machine.name, windows: a.windows as ReportedWindow[] })),
        ...(groupWindows.length > 0 ? [{ key: `m:${machine.id}`, id: null, label: machine.name, windows: groupWindows }] : []),
        ...(groupWindows.length === 0 && runtime.windows.length > 0 ? [{ key: `m:${machine.id}`, id: null, label: machine.name, windows: runtime.windows as ReportedWindow[] }] : []),
      ].filter((source) => source.windows.length > 0);
      if (sources.length === 0) slot.silent.push(silentEntry(machine.name, machine.id, runtime.login, refresh, now));
      const reporterKey = runtime.sourceId ? `source:${runtime.sourceId}` : `machine:${machine.id}`;
      for (const source of sources) {
        const entry = slot.entries.get(source.key) ?? { key: source.key, id: source.id, label: source.label, machines: new Set<string>(), windows: new Map<string, ReportedWindow>() };
        slot.entries.set(source.key, entry);
        entry.machines.add(reporterKey);
        // The same account reported by several machines: each window keeps the latest observation,
        // breaking equal-timestamp ties deterministically (measured > null, limited > non-limited, known reset > null, lower remaining).
        for (const w of source.windows) {
          const known = entry.windows.get(windowKey(w));
          let prefer = false;
          if (!known) {
            prefer = true;
          } else if ((w.observedAt ?? 0) !== (known.observedAt ?? 0)) {
            prefer = (w.observedAt ?? 0) > (known.observedAt ?? 0);
          } else if ((w.remaining !== null) !== (known.remaining !== null)) {
            prefer = w.remaining !== null;
          } else if (w.limited !== known.limited) {
            prefer = w.limited;
          } else if ((w.resetAt !== null) !== (known.resetAt !== null)) {
            prefer = w.resetAt !== null;
          } else if (w.remaining !== null && known.remaining !== null && w.remaining !== known.remaining) {
            prefer = w.remaining < known.remaining;
          }
          if (prefer) entry.windows.set(windowKey(w), w);
        }
      }
    }
  }
  const sections = VISIBLE_RUNTIMES.flatMap(({ label: runtime }) => {
    const slot = byRuntime.get(runtime);
    if (!slot) return [];
    const identified = [...slot.entries.values()]
      .filter((e) => e.id !== null)
      .sort((a, b) =>
        (numbers?.get(a.id!)?.n ?? Number.MAX_SAFE_INTEGER) - (numbers?.get(b.id!)?.n ?? Number.MAX_SAFE_INTEGER) ||
        a.id!.localeCompare(b.id!),
      );
    identified.forEach((entry, i) => { entry.label = `账号 ${numbers?.get(entry.id!)?.n ?? i + 1}`; });
    const entries = [...identified, ...[...slot.entries.values()].filter((e) => e.id === null)];
    const blocks = blocksOf(entries, now);
    return [{ runtime, title: titleOf(runtime, entries), blocks, silent: slot.silent }];
  });
  const empty = machines.length > 0 ? null : connection === "connected" ? "尚无可查看的机器" : "未连接，当前额度不可用";
  return {
    sections, machines: unreported, empty,
    paced: sections.some((s) => s.blocks.some((b) => b.rows.some((r) => r.pace !== null))),
  };
}
