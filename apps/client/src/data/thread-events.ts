import { normalizePermissionMode, type RecordBody } from "@bosun/protocol";
import { MODE_LABEL, MODE_RANK } from "./permissions";
import { comparePoints, firstPoint, type HeaderEvent, type LogPoint } from "./run-labels";
import { subagentTag } from "./subagent";
import { errorTitles } from "./record-rows";
import type { TimelineRecord } from "./types";

export type EventChip = { text: string; old?: boolean; mono?: boolean; level?: number; info?: boolean };
export type ThreadEvent = {
  kind: "thread_event"; id: string; position: LogPoint; ts?: number;
  event: "stopped" | "interrupted" | "model" | "effort" | "settings" | "runtime" | "permission";
  label: string; note: string; chips: EventChip[]; from?: string; to?: string; offline?: boolean; replaces?: string;
};

const efforts = new Map<string, [string, number]>([
  ["low", ["低", 1]], ["medium", ["中", 2]], ["high", ["高", 3]], ["xhigh", ["最高", 4]], ["max", ["最高", 4]],
]);
const word = (v: unknown) => typeof v === "string" && v ? v : undefined;
function effortChip(value: string | undefined): EventChip {
  const entry = efforts.get(value ?? "");
  return { text: entry?.[0] ?? value ?? "默认", ...(entry && { level: entry[1] }) };
}

export type ModeChange = { from: unknown; to: unknown; at: LogPoint; ts: number };
export function permissionEvent(previous: unknown, current: unknown, at: LogPoint, ts: number): ModeChange | undefined {
  const from = normalizePermissionMode(previous);
  const to = normalizePermissionMode(current);
  return from && to && from !== to ? { from, to, at, ts } : undefined;
}

function permissionRows(changes: unknown): ThreadEvent[] {
  if (!Array.isArray(changes)) return [];
  return changes.flatMap(change => {
    if (!change || !Number.isSafeInteger(change.at?.epoch) || !Number.isSafeInteger(change.at?.seq)) return [];
    const from = normalizePermissionMode(change.from), to = normalizePermissionMode(change.to);
    if (!from || !to || from === to) return [];
    return [{ kind: "thread_event", id: `permission:${change.at.epoch}:${change.at.seq}`, position: change.at, ts: change.ts,
      event: "permission", label: "权限", note: "", chips: [
        { text: MODE_LABEL[from], old: true }, { text: MODE_LABEL[to], info: MODE_RANK[to] > MODE_RANK[from] },
      ] }];
  });
}

const interruptionReasons: Record<string, string> = {
  ...errorTitles, machine_offline: "机器已离线", server_restarted: "守护进程已重启", worktree_missing: "工作区已丢失",
  runtime_crashed: "运行时意外退出", connection_lost: "与运行时的连接中断", runtime_restarted: "运行时已重启",
};
const interruptedFailures = new Set(["transport_error", "runtime_unavailable", "runtime_crashed", "machine_offline", "connection_lost", "runtime_restarted"]);

// Cancelling an approval can end the turn without a separate interrupt_requested
// notice. A withdrawn request alone is not a user decision.
export function isApprovalStop(body: RecordBody): boolean {
  if (body.kind !== "approval_request" || body.status !== "cancelled" || !body.run) return false;
  const resolution = body.data.resolution;
  return !!resolution && typeof resolution === "object" && !Array.isArray(resolution) &&
    "decision" in resolution && resolution.decision === "cancel" && "by" in resolution && !!word(resolution.by);
}

type Row = TimelineRecord["position"] & { item: RecordBody };
export function threadEvents(headers: HeaderEvent[], records: Iterable<Row>, permissions: unknown): ThreadEvent[] {
  const events = permissionRows(permissions);
  const settings: Row[] = [], runs: Row[] = [];
  const stops = new Map<string, string>();
  const approvalStops = new Set<string>();
  const snapshotEnds = new Map<string, LogPoint>();
  for (const row of records) {
    const { kind, data, run, status } = row.item;
    if (subagentTag(data)) continue;
    if (run && row.seedOrder !== undefined) {
      const point = firstPoint(row);
      const last = snapshotEnds.get(run);
      if (!last || comparePoints(point, last) > 0) snapshotEnds.set(run, point);
    }
    if (kind === "notice" && data.code === "interrupt_requested" && run) stops.set(run, row.item.item);
    // Keep the approval receipt in the timeline. Only the transient interrupt notice is replaced.
    if (run && isApprovalStop(row.item)) approvalStops.add(run);
    if (kind === "notice" && data.code === "settings_changed" && status === "completed") settings.push(row);
    if (kind === "run" && ["failed", "cancelled", "interrupted"].includes(status)) runs.push(row);
  }
  let index = 0, model: string | undefined, effort: string | undefined;
  for (const row of settings.sort((a, b) => comparePoints(firstPoint(a), firstPoint(b)))) {
    const position = firstPoint(row);
    while (index < headers.length && comparePoints(headers[index]!.at, position) <= 0) {
      ({ model, effort } = headers[index++]!);
    }
    const { data, item: id, ts } = row.item;
    const nextModel = "model" in data ? word(data.model) : model;
    const nextEffort = "effort" in data ? word(data.effort) : effort;
    const modelChanged = model !== nextModel;
    const effortChanged = effort !== nextEffort;
    if (!modelChanged && !effortChanged) continue;
    const next = effortChip(nextEffort);
    const modelChip = { text: nextModel ?? "默认", mono: true };
    const chips = modelChanged && effortChanged ? [modelChip, { text: `推理 ${next.text}` }] : modelChanged
      ? [...(index || model ? [{ text: model ?? "默认", mono: true, old: true }] : []), modelChip]
      : [...(index || effort ? [{ ...effortChip(effort), old: true }] : []), next];
    events.push({ kind: "thread_event", id, position, ts, event: modelChanged && effortChanged ? "settings" : modelChanged ? "model" : "effort",
      label: modelChanged && effortChanged ? "设置已更新" : modelChanged ? "模型" : "推理强度", chips, note: "从下一条消息开始" });
    model = nextModel;
    effort = nextEffort;
  }
  for (let i = 1; i < headers.length; i++) {
    const { runtime: to, at: position, ts, model, effort } = headers[i]!, from = headers[i - 1]!.runtime;
    if (!from || !to || from === to) continue;
    events.push({ kind: "thread_event", event: "runtime", id: `runtime:${position.epoch}:${position.seq}`, position, ...(ts !== undefined && { ts }),
      from, to, label: `换到 ${to}`, chips: [], note: ["从下一条消息接手，前面的对话和工作区状态以摘要带入", model, effort && effortChip(effort).text].filter(Boolean).join(" · ") });
  }
  for (const row of runs) {
    const { item: id, ts, status, data } = row.item;
    const failure = data.failure as { class?: string } | undefined;
    const reason = word(data.reason) ?? failure?.class;
    if (status === "failed" && !interruptedFailures.has(reason ?? "")) continue;
    const run = row.item.run ?? id;
    const user = reason === "user" || reason === "user_requested" || reason === "user_cancelled" ||
      (!reason && (stops.has(run) || approvalStops.has(run)));
    const end = typeof data.endedAt === "number" ? data.endedAt : ts;
    const seconds = typeof data.startedAt === "number" && end >= data.startedAt ? Math.round((end - data.startedAt) / 1000) : undefined;
    const position: LogPoint = { epoch: row.epoch, seq: row.seq, ...(row.seedOrder !== undefined && { seedOrder: row.seedOrder }) };
    // A snapshot may put a terminal run in its original slot before its output.
    const last = snapshotEnds.get(row.item.run ?? id);
    const endPosition = last?.epoch === row.epoch && last.seq === row.seq && comparePoints(last, position) > 0 ? last : position;
    events.push({ kind: "thread_event", event: user ? "stopped" : "interrupted", id, position: endPosition, ...(user && stops.has(row.item.run ?? id) && { replaces: stops.get(row.item.run ?? id)! }),
      ts, ...(reason === "machine_offline" && { offline: true }), label: user ? "你停止了这一轮" : "运行中断", chips: [], note: user ? seconds === undefined ? "" : `已运行 ${seconds} 秒`
        : reason && Object.hasOwn(interruptionReasons, reason) ? interruptionReasons[reason]! : "运行时已停止响应" });
  }
  return events.sort((a, b) => comparePoints(a.position,b.position));
}

/** Keep synthetic boundaries inside the loaded page, without changing its storage cursors. */
export function insertThreadEvents(window: { records: TimelineRecord[]; older: boolean; newer: boolean }, events: readonly ThreadEvent[]) {
  const items = [];
  const replaced = new Set(events.flatMap(event => event.replaces ? [event.replaces] : []));
  const rows = window.records;
  let i = 0;
  for (const event of events) {
    if (window.older && (!rows.length || comparePoints(event.position, firstPoint(rows[0]!.position)) < 0)) continue;
    if (window.newer && (!rows.length || comparePoints(event.position, firstPoint(rows.at(-1)!.position)) > 0)) break;
    while (i < rows.length && comparePoints(firstPoint(rows[i]!.position), event.position) <= 0) items.push(rows[i++]!.item);
    items.push(event);
  }
  while (i < rows.length) items.push(rows[i++]!.item);
  return replaced.size ? items.filter(item => !replaced.has(item.id)) : items;
}
