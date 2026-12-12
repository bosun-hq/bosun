import { computed, Text, View } from "nsh";
import { shiftUsageDay, type RuntimeSummary } from "@bosun/identity";
import type { UsageSourceReport } from "@bosun/protocol";
import { compact, localDay, rangeLength, sourceBalance } from "../../data/usageModel";
import { runtimeNames } from "../../data/runtime-registry";
import { windowLabel } from "../../data/limits";
import { quotaUpdatedText } from "../../data/status";
import { visibleRuntimes } from "../../models";
import type { Store } from "../../store";
import { asGroup } from "../a11y";
import { runtimeColor } from "../charts/fish/color";
import { runtimeToken } from "../charts/fish/runtimes";
import { resetText } from "../settings/machine-model";
import { LOW_REMAINING } from "../../data/usage-quota-groups";
import { QuotaTrack } from "./QuotaTrack";
import { pace } from "./quotaPace";

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });
const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };
type Line = { label: string; value: string; exact?: string; percent?: number; marker?: number | null; remaining?: boolean };
type Block = { title: string; lines: Line[]; error?: string; headline?: string; unit?: string; caption?: string; updated?: string; exact?: string };
const remaining = (line: Line) => line.percent === undefined ? Infinity :
  Math.max(0, line.remaining ? line.percent : 100 - line.percent) / 100;
export const readingPriority = (block: Block) => Math.min(...block.lines.map(remaining));
export const lowReading = (block: Block) => readingPriority(block) <= LOW_REMAINING;
export const lowLine = (line: Line) => remaining(line) <= LOW_REMAINING;
const tokenLine = (label: string, value: number): Line => ({
  label, value: `${compact(value)} token`, exact: `${number.format(value)} token`,
});

function quotaBlocks(runtime: RuntimeSummary, now: number): Block[] {
  const blocks: Block[] = [];
  const counts: Line[] = [];
  let firstCount: Pick<Block, "caption" | "headline" | "unit" | "updated" | "exact"> | undefined;
  for (const item of runtime.nativeUsage ?? []) {
    if (item.unit !== "%") {
      if (!firstCount) {
        firstCount = {
          caption: item.label, headline: compact(item.value), unit: item.unit === "tokens" ? "token" : "次",
          exact: number.format(item.value), updated: quotaUpdatedText(item.at, now),
        };
      } else {
        counts.push(item.unit === "tokens" ? tokenLine(item.label, item.value) :
          { label: item.label, value: `${compact(item.value)} 次`, exact: `${number.format(item.value)} 次` });
      }
      continue;
    }
    const match = /^(.*) · (.+) 剩余$/.exec(item.label);
    const period = match?.[2] ?? item.label;
    const window = /^(5h|five_hour)$/i.test(period) ? "five_hour" : /^weekly$/i.test(period) ? "weekly" : undefined;
    const label = window ? windowLabel(window) : period;
    const marker = window ? pace({ window, remaining: item.value / 100, resetAt: item.resetAt ?? null, limited: false }, now) : null;
    const value = [`剩余 ${item.value}%`, item.resetAt && resetText(item.resetAt, now)].filter(Boolean).join(" · ");
    blocks.push({
      updated: quotaUpdatedText(item.at, now),
      title: match?.[1] ?? "额度", caption: label, headline: `${item.value}%`, unit: "剩余",
      lines: [{ label, value, percent: item.value, marker, remaining: true }],
    });
  }
  if (firstCount) blocks.push({ title: "", ...firstCount, lines: counts });
  return blocks;
}

function tokenBlocks(runtime: RuntimeSummary, firstDay: string): Block[] {
  const lines = (runtime.nativeUsage ?? []).filter(r => r.unit === "tokens").map(r => tokenLine(r.label, r.value));
  const rows = (runtime.turnUsage ?? []).filter(row => row.day >= firstDay);
  const daysWithTotals = new Set(rows.filter(row => !row.thread).map(row => row.day));
  const selected = rows.filter(row => !row.thread || !daysWithTotals.has(row.day));
  if (selected.length) {
    for (const [key, label] of [["input", "输入"], ["output", "输出"], ["cached", "缓存读取"]] as const) {
      lines.push(tokenLine(label, selected.reduce((sum, row) => sum + row[key], 0)));
    }
  }
  const context = runtime.contextUsage;
  if (context) lines.push({
    label: "上下文", value: [context.used, context.size].map(compact).join(" / "),
    exact: [context.used, context.size].map(n => number.format(n)).join(" / "),
  });
  return lines.length ? [{ title: "", lines }] : [];
}

function sourceBlock(report: UsageSourceReport, quota: boolean, now: number): Block | null {
  const { used, limit, reset, tokens: count, balance } = report.values;
  const lines: Line[] = [];
  if (quota) {
    if (used !== undefined || limit !== undefined) lines.push({
      label: used === undefined ? "上限" : "已用",
      value: [used, limit].filter((v): v is number => v !== undefined)
        .map(v => balance !== undefined ? sourceBalance(v) : number.format(v)).join(" / "),
      percent: used !== undefined && limit && limit > 0 ? used / limit * 100 : undefined,
    });
    if (reset !== undefined) lines.push({ label: "重置", value: resetText(reset < 1e12 ? reset * 1000 : reset, now) });
  } else if (count !== undefined) lines.push(tokenLine("token", count));
  const error = quota ? report.error : undefined;
  const headline = quota && balance !== undefined ? sourceBalance(balance) : undefined;
  const updated = report.at != null ? quotaUpdatedText(report.at, now) : undefined;
  return lines.length || error || headline ? { title: report.host, lines, error, headline, unit: headline ? "余额" : undefined, updated } : null;
}

export function runtimeReadingSections(store: Store) {
  const limits = store.limits;
  return computed(() => {
    const tab = limits.usageTab();
    // These machine-reported readings are not account scoped. Never attach them to a selected account.
    if (tab === "cost" || limits.usageAccount()) return [];
    limits.now();
    const now = limits.source.now();
    const firstDay = shiftUsageDay(localDay(now), 1 - rangeLength(limits.usageRange()));
    const machines = store.machines().filter(m => !limits.usageMachine() || limits.usageMachine() === m.id);
    const result = new Map<string, Block[]>();
    for (const m of machines) {
      const enabled = visibleRuntimes(m).filter(rt => !limits.usageRuntime() || limits.usageRuntime() === runtimeNames[rt.id]);
      const add = (runtime: string, blocks: Block[]) => {
        if (!blocks.length) return;
        const group = result.get(runtime) ?? [];
        for (const block of blocks) group.push({ ...block, title: [machines.length > 1 && m.name, block.title].filter(Boolean).join(" · ") });
        result.set(runtime, group);
      };
      for (const rt of enabled) add(runtimeNames[rt.id], tab === "limits" ? quotaBlocks(rt, now) : tokenBlocks(rt, firstDay));
      for (const source of m.machineSettings?.usageSources ?? []) {
        const rt = enabled.find(r => r.id === source.runtime);
        if (!rt && !(source.runtime === "all" && enabled.length)) continue;
        const block = sourceBlock(source, tab === "limits", now);
        if (block) add(rt ? runtimeNames[rt.id] : "所有运行时", [block]);
      }
    }
    return [...result].map(([runtime, blocks]) => ({ runtime, blocks }));
  });
}

export function RuntimeUsageReadings(props: { sections: () => ReturnType<ReturnType<typeof runtimeReadingSections>>; quota: boolean }) {
  return <Each of={props.sections()} key={s => s.runtime}>{s =>
    <View {...asGroup} testID={`usage-readings:${s().runtime}`} accessibilityLabel={s().runtime} class="gap-1">
      <View class="flex-row items-center gap-2">
        <View class="h-2 w-2 rounded-full" style={{ backgroundColor: runtimeColor(s().runtime) }} />
        <Text class="text-[14.5px] font-semibold text-title">{s().runtime}</Text>
        <Text class="text-xs text-description">{props.quota ? "来源上报" : "来源单独上报"}</Text>
      </View>
      <Each of={s().blocks}>{(block, i) =>
        <View class="flex-row flex-wrap items-center gap-x-8 gap-y-3 py-4" classList={{ "border-t border-hairline": i() > 0 }}>
          <View class="w-[200px] max-w-full gap-1">
            <Text class="text-[13px] font-medium text-title" style={num}>{block().caption || block().title || "用量"}</Text>
            <If when={block().headline}>
              <View class="flex-row flex-wrap items-baseline gap-1.5" tooltip={block().exact}>
                <Text class={`text-[30px] font-semibold leading-9 ${lowReading(block()) ? "text-warning-fg" : "text-title"}`} style={num}>{block().headline}</Text>
                <Text class="text-xs text-description">{block().unit}</Text>
              </View>
            </If>
          </View>
          <View class="min-w-[240px] flex-1 gap-3">
            <If when={block().updated}>
              <View class="flex-row flex-wrap justify-between gap-2">
                <If when={block().caption && block().title && !block().lines.some(line => line.remaining)}><Text class="text-[13px] text-subtitle" style={num}>{block().title}</Text></If>
                <Text class="text-xs text-description" style={num}>{block().updated}</Text>
              </View>
            </If>
            <Each of={block().lines}>{line =>
              <View class="gap-2" tooltip={line().exact}>
                <View class="flex-row flex-wrap items-baseline justify-between gap-2">
                  <Text class="text-[13px] text-subtitle" style={num}>{line().remaining && block().title ? block().title : line().label}</Text>
                  <Text class={`text-[13px] ${lowLine(line()) ? "font-semibold text-warning-fg" : "text-description"}`}
                    style={num}>{line().value}</Text>
                </View>
                <If when={line().percent !== undefined}>
                  <View role="progressbar" accessibilityLabel={`${line().label} · ${line().value}`}>
                    <QuotaTrack id={line().label} warning={lowLine(line())} token={runtimeToken(s().runtime)} marker={line().marker}
                      percent={Math.max(0, Math.min(100, line().percent ?? 0))} />
                  </View>
                </If>
              </View>
            }</Each>
            <If when={block().error}><Text class="text-[13px] text-danger">{block().error}</Text></If>
          </View>
        </View>
      }</Each>
    </View>
  }</Each>;
}
