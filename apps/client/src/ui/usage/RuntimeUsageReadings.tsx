import type { JSX } from "nsh";
import { computed, Text, View } from "nsh";
import type { RuntimeSummary } from "@bosun/identity";
import type { UsageSourceReport } from "@bosun/protocol";
import { rangeLength } from "../../data/usageModel";
import { runtimeNames } from "../../data/runtime-registry";
import { windowLabel } from "../../data/limits";
import { formatTokens } from "../../data/subagentGroup";
import type { Store } from "../../store";
import { asGroup } from "../a11y";
import { RuntimeMark } from "../ModelPicker";
import { FishCard } from "../charts/fish/Card";
import { runtimeToken } from "../charts/fish/runtimes";
import { resetText } from "../settings/machine-model";
import { QuotaTrack } from "./LiveQuotaTab";

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });
const tokens = (value: number) => number.format(value) + " tokens";
type Line = { label: string; value: string; percent?: number };
type Block = { title: string; lines: Line[]; error?: string };

function quotaBlocks(runtime: RuntimeSummary, now: number): Block[] {
  const groups = new Map<string, Line[]>();
  for (const item of runtime.nativeUsage ?? []) {
    if (item.unit !== "%") continue;
    const match = /^(.*) · (.+) 剩余$/.exec(item.label);
    const group = match?.[1] ?? "额度";
    const window = match?.[2] ?? item.label;
    const label = /^(5h|five_hour)$/i.test(window) ? windowLabel("five_hour") :
      /^weekly$/i.test(window) ? windowLabel("weekly") : window;
    const lines = groups.get(group) ?? [];
    lines.push({ label, percent: item.value, value: [`剩余 ${item.value}%`, item.resetAt && resetText(item.resetAt, now)].filter(Boolean).join(" · ") });
    groups.set(group, lines);
  }
  return [...groups].map(([title, lines]) => ({ title, lines }));
}

function tokenBlocks(runtime: RuntimeSummary, firstDay: string): Block[] {
  const lines = (runtime.nativeUsage ?? []).filter(r => r.unit === "tokens").map(r => ({ label: r.label, value: tokens(r.value) }));
  const rows = (runtime.turnUsage ?? []).filter(row => row.day >= firstDay);
  const daysWithTotals = new Set(rows.filter(row => !row.thread).map(row => row.day));
  const selected = rows.filter(row => !row.thread || !daysWithTotals.has(row.day));
  if (selected.length) {
    for (const [key, label] of [["input", "输入"], ["output", "输出"], ["cached", "缓存读取"]] as const) {
      lines.push({ label, value: tokens(selected.reduce((sum, row) => sum + row[key], 0)) });
    }
  }
  const context = runtime.contextUsage;
  if (context) lines.push({ label: "上下文", value: [context.used, context.size].map(n => formatTokens(n).toUpperCase()).join(" / ") });
  return lines.length ? [{ title: "", lines }] : [];
}

function sourceBlock(report: UsageSourceReport, quota: boolean, now: number): Block | null {
  const { used, limit, reset, tokens: count, balance } = report.values;
  const lines: Line[] = [];
  if (quota) {
    if (used !== undefined || limit !== undefined) lines.push({
      label: used === undefined ? "上限" : "已用",
      value: [used, limit].filter((v): v is number => v !== undefined).map(v => number.format(v)).join(" / "),
      percent: used !== undefined && limit && limit > 0 ? used / limit * 100 : undefined,
    });
    if (reset !== undefined) lines.push({ label: "重置", value: resetText(reset < 1e12 ? reset * 1000 : reset, now) });
    if (balance !== undefined) lines.push({ label: "余额", value: number.format(balance) });
  } else if (count !== undefined) lines.push({ label: "Tokens", value: tokens(count) });
  const error = quota ? report.error : undefined;
  return lines.length || error ? { title: report.host, lines, error } : null;
}

function ReadingBlock(props: { quota: boolean; title: string; children: JSX.Element }) {
  return <If when={props.quota} else={<FishCard title={props.title}>{props.children}</FishCard>}>
    <View class="flex-row flex-wrap gap-x-8 gap-y-3 border-t border-hairline py-5">
      <Text class="w-[200px] max-w-full text-sm font-semibold text-title">{props.title}</Text>
      <View class="min-w-[180px] flex-1 gap-2">{props.children}</View>
    </View>
  </If>;
}

export function runtimeReadingSections(store: Store) {
  const limits = store.limits;
  return computed(() => {
    const tab = limits.usageTab();
    if (tab === "cost" || limits.usageAccount()) return [];
    limits.now();
    const now = limits.source.now();
    const firstDay = new Date(now - (rangeLength(limits.usageRange()) - 1) * 86_400_000).toISOString().slice(0, 10);
    const machines = store.machines().filter(m => !limits.usageMachine() || limits.usageMachine() === m.id);
    const result = new Map<string, Block[]>();
    for (const m of machines) {
      const enabled = (m.runtimes ?? []).filter(rt => !m.machineSettings?.runtimePreferences?.disabled.includes(rt.id) &&
        (!limits.usageRuntime() || limits.usageRuntime() === runtimeNames[rt.id]));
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

export function RuntimeUsageReadings(props: { sections: ReturnType<typeof runtimeReadingSections>; quota: boolean }) {
  return <Each of={props.sections()} key={s => s.runtime}>{s =>
    <View {...asGroup} accessibilityLabel={s().runtime} class="gap-3 py-2">
      <View class="flex-row items-center gap-2"><RuntimeMark runtime={s().runtime} /><Text class="text-[15px] font-semibold text-title">{s().runtime}</Text></View>
      <Each of={s().blocks}>{block =>
        <ReadingBlock title={block().title} quota={props.quota}>
          <Each of={block().lines}>{line =>
            <View class="gap-2 border-t border-hairline py-2">
              <View class="flex-row flex-wrap items-baseline justify-between gap-2">
                <Text class="text-sm text-title">{line().label}</Text>
                <Text class="text-sm text-subtitle" style={{ fontVariant: ["tabular-nums"] }}>{line().value}</Text>
              </View>
              <If when={line().percent !== undefined}>
                <View role="progressbar" accessibilityLabel={line().label + " · " + line().value}>
                  <QuotaTrack id={line().label} token={runtimeToken(s().runtime)} percent={Math.max(0, Math.min(100, line().percent ?? 0))} />
                </View>
              </If>
            </View>
          }</Each>
          <If when={block().error}><View class="rounded-[10px] border border-danger-border bg-danger-bg px-3 py-2.5"><Text class="text-sm text-danger">{block().error}</Text></View></If>
        </ReadingBlock>
      }</Each>
    </View>
  }</Each>;
}
