import type { NoticeItem, PermissionMode, RuntimeLabel, TimelineItem } from "../types.ts";
import { effortLabel, modelText, PERMISSION_MODE_META, runtimeById } from "./runtime-visibility.ts";

/**
 * What changed about a thread between two of its messages. The daemon writes it when the change takes effect, so its place among
 * the messages is the place of its record. A switch of runtimes is confirmed by a second record, once the new one has read the
 * conversation.
 */
export interface ThreadSettings {
  runtime?: RuntimeLabel;
  /** Null when nobody picked one, which says nothing about what the runtime takes. */
  model?: string | null;
  effort?: string | null;
  fast?: boolean;
  mode?: PermissionMode;
}

export interface ThreadChange {
  kind: "settings" | "runtime";
  /** Only what changed, or for a switch everything that is known. */
  from: ThreadSettings;
  to: ThreadSettings;
  /** The turn of the runtime that begins with a switch. */
  epoch?: number;
  /** A turn was going on. It keeps its model, and its permissions change at once. */
  running?: boolean;
  /** The new runtime has read the conversation. */
  delivered?: boolean;
}

type Data = Readonly<Record<string, unknown>>;
const SETTINGS = ["model", "effort", "fast", "mode"] as const;

const isRecord = (value: unknown): value is Data => !!value && typeof value === "object" && !Array.isArray(value);

function readSettings(value: Data): ThreadSettings {
  const read: ThreadSettings = {};
  for (const key of ["model", "effort"] as const) {
    const entry = value[key];
    if (entry === null || (typeof entry === "string" && entry && entry.length <= 200)) read[key] = entry;
  }
  if (typeof value.fast === "boolean") read.fast = value.fast;
  if (typeof value.mode === "string" && Object.hasOwn(PERMISSION_MODE_META, value.mode)) read.mode = value.mode as PermissionMode;
  const runtime = runtimeById(value.runtime);
  if (runtime) read.runtime = runtime.label;
  return read;
}

/** The change without the settings that are the same on both sides, or null when none is left. */
function reduced(change: ThreadChange): ThreadChange | null {
  const from: ThreadSettings = {};
  const to: ThreadSettings = {};
  for (const key of SETTINGS) {
    if (!(key in change.from) || !(key in change.to) || change.from[key] === change.to[key]) continue;
    Object.assign(from, { [key]: change.from[key] });
    Object.assign(to, { [key]: change.to[key] });
  }
  return Object.keys(to).length ? { ...change, from, to } : null;
}

/** The change that a notice tells of, or null when it tells of none. A daemon before 0.1.15 does not say what was there before. */
export function readThreadChange(data: Data): ThreadChange | null {
  const from = isRecord(data.from) ? readSettings(data.from) : undefined;
  if (!from) return null;
  if (data.code === "settings_changed") {
    return reduced({ kind: "settings", from, to: readSettings(data), ...(data.running === true && { running: true }) });
  }
  if (data.code !== "runtime_switched" || !isRecord(data.to)) return null;
  const to = readSettings(data.to);
  if (!from.runtime || !to.runtime || from.runtime === to.runtime) return null;
  return { kind: "runtime", from, to, ...(Number.isSafeInteger(data.runtimeEpoch) && { epoch: data.runtimeEpoch as number }) };
}

/** A setting in words. */
export function settingText(key: (typeof SETTINGS)[number], value: ThreadSettings): string {
  switch (key) {
    case "model": return modelText(value.model ?? undefined);
    case "effort": return value.effort ? effortLabel(value.effort) : "默认";
    case "fast": return value.fast ? "开启" : "关闭";
    case "mode": return value.mode ? PERMISSION_MODE_META[value.mode].label : "";
  }
}

export const SETTING_NAMES = { model: "模型", effort: "思考强度", fast: "快速模式", mode: "权限" } as const;

export type ChangedSetting = (typeof SETTINGS)[number];
export const changedSettings = (change: ThreadChange): ChangedSetting[] => SETTINGS.filter(key => key in change.to && key in change.from);

export function changeTitle(change: ThreadChange): string {
  if (change.kind === "runtime") return `换到 ${change.to.runtime}`;
  const keys = changedSettings(change);
  return keys.length === 1 ? SETTING_NAMES[keys[0]!] : "设置已更新";
}

/** From when on the change counts, and what goes along with it. */
export function changeNote(change: ThreadChange): string {
  if (change.kind === "runtime") {
    const { from, to } = change;
    return [
      change.delivered ? "已接手，对话以摘要带入" : "从下一条消息接手，对话以摘要带入",
      from.mode && to.mode && from.mode !== to.mode ? `权限改为${PERMISSION_MODE_META[to.mode].label}` : "",
    ].filter(Boolean).join("。");
  }
  const later = changedSettings(change).some(key => key !== "mode");
  const now = change.running && !!change.to.mode;
  if (now && later) return "权限立即生效，其余从下一条消息开始";
  return now ? "立即生效" : "从下一条消息开始";
}

/** The whole change as one sentence, for a screen reader. `text` says a value as the page shows it. */
export function changeSummary(change: ThreadChange, text: typeof settingText = settingText): string {
  if (change.kind === "runtime") {
    const { from, to } = change;
    return [`从 ${from.runtime} 换到 ${to.runtime}`, to.model ? `模型 ${text("model", to)}` : "", to.effort ? `思考强度 ${text("effort", to)}` : "",
      changeNote(change)].filter(Boolean).join("，");
  }
  return [...changedSettings(change).map(key => `${SETTING_NAMES[key]}从${text(key, change.from)}改为${text(key, change.to)}`), changeNote(change)].join("，");
}

const isReceipt = (item: TimelineItem): item is NoticeItem => item.kind === "notice" && item.code === "runtime_handoff";
const startsTurn = (item: TimelineItem) => item.kind === "user" && !item.steer;

/**
 * Puts each change between the turn before it and the first message that it counts for.
 *
 * - A change made while a turn goes on counts for the next message, so it stands under that turn. `waiting` has the ones whose
 *   turn is not over: they come after everything that the turn still writes.
 * - Changes of settings that follow each other are one, and none at all when the last one takes the first one back.
 * - The receipt of a switch confirms the card of the switch, and has no line of its own next to it. A receipt that warns stays. One
 *   without its card, from an older daemon or from a page that is not loaded, goes above the turn that the new runtime answered.
 */
export function placeChanges(items: readonly TimelineItem[], working: boolean): { items: readonly TimelineItem[]; waiting: readonly NoticeItem[] } {
  if (!items.some(item => item.kind === "notice" && (item.change || isReceipt(item)))) return { items, waiting: [] };
  const switched = new Set<number>();
  const delivered = new Set<number>();
  for (const item of items) {
    if (item.kind !== "notice") continue;
    if (item.change?.kind === "runtime" && item.change.epoch !== undefined) switched.add(item.change.epoch);
    if (isReceipt(item) && item.epoch !== undefined) delivered.add(item.epoch);
  }

  const out: TimelineItem[] = [];
  let held: NoticeItem[] = [];
  for (const item of items) {
    if (item.kind === "notice" && item.change) {
      const { epoch } = item.change;
      held.push(epoch !== undefined && delivered.has(epoch) ? { ...item, change: { ...item.change, delivered: true } } : item);
    } else if (isReceipt(item)) {
      if (item.quiet && item.epoch !== undefined && switched.has(item.epoch)) continue;
      const turn = out.findLastIndex(startsTurn);
      out.splice(turn < 0 ? out.length : turn, 0, item);
    } else {
      if (startsTurn(item)) out.push(...joined(held.splice(0)));
      out.push(item);
    }
  }
  if (working && items.some(startsTurn)) return { items: out, waiting: joined(held) };
  return { items: [...out, ...joined(held)], waiting: [] };
}

/** One row for the changes of settings that follow each other. It keeps the first ID, so that it stays the same row. */
function joined(changes: readonly NoticeItem[]): NoticeItem[] {
  const out: NoticeItem[] = [];
  // The row that still takes changes, also when they took each other back.
  let open: { first: NoticeItem; from: ThreadSettings; to: ThreadSettings; at: number } | undefined;
  for (const item of changes) {
    const change = item.change!;
    if (change.kind === "runtime") {
      open = undefined;
      out.push(item);
      continue;
    }
    open = open
      ? { ...open, from: { ...change.from, ...open.from }, to: { ...open.to, ...change.to } }
      : { first: item, from: change.from, to: change.to, at: out.length };
    const whole = reduced({ ...change, from: open.from, to: open.to });
    out.splice(open.at, 1, ...(whole ? [{ ...item, id: open.first.id, change: whole, title: changeTitle(whole) }] : []));
  }
  return out;
}
