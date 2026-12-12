// Mobile-Usage 限制: the quota the machines reported, as the board's sections. One section per runtime across all
// machines; one block per window (会话（5 小时）, 每周, 每周 · <model>) with the remaining share as a headline, a bar per
// account when several accounts report that window, and a line saying when it resets. Nothing here invents a number:
// a window nobody reported is not a block, and a machine that cannot report says so in its own words (the desktop's).
import { LIMIT_WINDOWS, type RuntimeLimitSummary } from "@bosun/identity";
import { formatLimitReset } from "../../data/limitReset";
import { pct, untilText, windowLabel } from "../../data/limits";
import { quotaGapMessage, type QuotaRefreshState } from "../../data/loading-copy";
import type { MachineQuota } from "../../data/usage-quota";
import type { ConnectionState, Runtime } from "../../data/types";
import { RUNTIMES } from "../../data/runtime-registry";
import { LOW_REMAINING } from "../../data/usage-quota-groups";
import { notices, pace } from "../usage/quotaPace";

/** A reported window; `model` is for the per-model weekly windows (the board's 每周 · Fable) once a machine reports them. */
export type ReportedWindow = RuntimeLimitSummary & { model?: string };

/** At or below this share left a bar is amber (the desktop's threshold). */
export { LOW_REMAINING };

export type LimitRow = {
  /** The account (or, without account ids, the machine) this row is. */
  entry: string;
  label: string;
  remaining: number | null;
  limited: boolean;
  low: boolean;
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
  silent: { machine: string; text: string; retryable?: boolean; loading?: boolean; error?: boolean }[];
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

const windowKey = (w: ReportedWindow) => `${w.window}${w.model ? `:${w.model}` : ""}`;
const windowRank = (w: ReportedWindow) => LIMIT_WINDOWS.indexOf(w.window);

function row(entry: Entry, w: ReportedWindow, now: number): LimitRow {
  const low = w.limited || (w.remaining !== null && w.remaining <= LOW_REMAINING);
  return {
    entry: entry.key, label: entry.label, remaining: w.remaining, limited: w.limited, low,
    pace: w.remaining === null ? null : pace(w, now), resetAt: w.resetAt,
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
  const timed = rows.filter((r) => r.resetAt !== null);
  if (timed.length === 0) return "重置时间未知";
  const until = (r: LimitRow) => untilText(r.resetAt! - now);
  const date = (r: LimitRow) => formatLimitReset(r.resetAt, now).date;
  if (rows.length === 1) return [`${until(timed[0]!)}重置`, date(timed[0]!)].filter(Boolean).join(" · ");
  return timed.map((r, i) => {
    const at = date(r);
    return `${r.label} 在 ${until(r)}${i === 0 ? "重置" : ""}${at ? `（${at}）` : ""}`;
  }).join("，");
}

const minutes = (t: number | null) => t === null ? "?" : String(Math.round(t / 60_000));
// Minutes alone can hide a different calendar date (23:59:55 and 00:00:05 round to one minute), so the date text is part of it.
const signature = (rows: LimitRow[], now: number) =>
  rows.map((r) => `${r.entry}@${minutes(r.resetAt)}@${formatLimitReset(r.resetAt, now).date ?? ""}`).join("|");

function blocksOf(entries: Entry[], now: number): LimitBlock[] {
  const all = new Map<string, ReportedWindow>();
  for (const entry of entries) for (const [key, w] of entry.windows) if (!all.has(key)) all.set(key, w);
  const keys = [...all.entries()].sort(([, a], [, b]) =>
    windowRank(a) - windowRank(b) || (a.model ? 1 : 0) - (b.model ? 1 : 0) || (a.model ?? "").localeCompare(b.model ?? "")).map(([key]) => key);
  let previous = "";
  return keys.map((key) => {
    const sample = all.get(key)!;
    const rows = entries.flatMap((entry) => {
      const w = entry.windows.get(key);
      return w ? [row(entry, w, now)] : [];
    });
    const sig = signature(rows, now);
    // A model's weekly window that resets exactly when the weekly window above it does says so once.
    const reset = sig === previous ? null : resetLine(rows, now);
    previous = sig;
    return { key, label: sample.model ? `${windowLabel(sample.window)} · ${sample.model}` : windowLabel(sample.window), headline: headlineOf(rows), rows, reset };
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
  login: "logged_in" | "logged_out" | "unknown",
  refresh?: Partial<QuotaRefreshState>,
  now = Date.now(),
) => {
  const state = login === "logged_out" ? "logged_out" : login === "unknown" ? "login_unknown" : "no_figures";
  const display = quotaGapMessage(state, refresh, now);
  return {
    machine,
    text: display.text,
    ...(display.retryable && { retryable: true }),
    ...(display.loading && { loading: true }),
    ...(refresh?.error && display.retryable && { error: true }),
  };
};

export function limitsView(
  machines: readonly MachineQuota[],
  connection: ConnectionState,
  now: number,
  refresh?: Partial<QuotaRefreshState>,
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
      const sources = [
        ...(runtime.accounts ?? []).map((a) => ({ key: `a:${a.id}`, id: a.id as string | null, label: machine.name, windows: a.windows })),
        ...(runtime.windows.length > 0 ? [{ key: `m:${machine.id}`, id: null, label: machine.name, windows: runtime.windows }] : []),
      ].filter((source) => source.windows.length > 0);
      if (sources.length === 0) slot.silent.push(silentEntry(machine.name, runtime.login, refresh, now));
      for (const source of sources) {
        const entry = slot.entries.get(source.key) ?? { key: source.key, id: source.id, label: source.label, machines: new Set<string>(), windows: new Map<string, ReportedWindow>() };
        slot.entries.set(source.key, entry);
        entry.machines.add(machine.id);
        // The same account reported by several machines: each window keeps the latest observation.
        for (const w of source.windows as ReportedWindow[]) {
          const known = entry.windows.get(windowKey(w));
          if (!known || (w.observedAt ?? 0) >= (known.observedAt ?? 0)) entry.windows.set(windowKey(w), w);
        }
      }
    }
  }
  const sections = RUNTIMES.flatMap(({ label: runtime }) => {
    const slot = byRuntime.get(runtime);
    if (!slot) return [];
    const identified = [...slot.entries.values()].filter((e) => e.id !== null).sort((a, b) => a.id!.localeCompare(b.id!));
    identified.forEach((entry, i) => { entry.label = `账号 ${i + 1}`; });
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
