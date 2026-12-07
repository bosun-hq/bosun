// What the iPhone settings pages show, as pure functions of facts the client really has (the verified account,
// the machine directory, the runtime inventories, the preferences). A fact that is missing yields `undefined` or an
// empty list and the page does not draw that piece: nothing here is made up.
import { runtimeLimitIsCurrent, type RuntimeSummary } from "@bosun/identity";
import type { Machine } from "../../../data/types";
import { EXPERIMENTAL_TAG, runtimeNames } from "../../../data/runtime-labels";
import { agyRowBlock } from "../../../data/native-profiles";
import type { AccountChatSettings } from "../../../data/chatSettings";
import type { SettingsAccount, SettingsDevice } from "../../settings/AccountPage";
import { resetText } from "../../settings/machine-model";

const RUNTIME_ORDER: readonly RuntimeSummary["id"][] = ["claude", "dsh", "codex"];
/** Shown only where a machine reports it: an experimental runtime is not listed as missing everywhere. */
const REPORTED_ONLY: readonly RuntimeSummary["id"][] = ["agy"];

/** "2 小时前" reads "2 小时" after the word 离线 ("离线 2 小时"); anything else (刚刚, empty) says nothing about how long. */
function offlineFor(lastSeen: string): string | undefined {
  const match = /^(\d+ ?(?:分钟|小时|天))前$/.exec(lastSeen.trim());
  return match?.[1];
}

/** Whether the directory knows this machine's presence (a live directory has none while the relay is down). */
export const presenceKnown = (machine: Pick<Machine, "presenceUnknown">): boolean => !machine.presenceUnknown;

export const machineIsOnline = (machine: Pick<Machine, "online" | "presenceUnknown">): boolean => presenceKnown(machine) && machine.online;

/** The runtimes a machine reports as installed: "Claude Code、DSH". */
export function installedRuntimes(machine: Pick<Machine, "runtimes">): string[] {
  const reported = machine.runtimes ?? [];
  return [...RUNTIME_ORDER, ...REPORTED_ONLY].filter(id => reported.some(runtime => runtime.id === id)).map(id => runtimeNames[id]);
}

/** The second line of a machine row (Mobile-Settings): "在线 · Claude Code、DSH", "离线 2 小时". */
export function machineRowText(machine: Pick<Machine, "online" | "presenceUnknown" | "lastSeen" | "runtimes">): string {
  if (!presenceKnown(machine)) return installedRuntimes(machine).join("、");
  if (machine.online) return ["在线", installedRuntimes(machine).join("、")].filter(Boolean).join(" · ");
  const age = offlineFor(machine.lastSeen);
  return age ? `离线 ${age}` : "离线";
}

/** The presence line under the machine's name (Mobile-Machine): "在线 · 刚刚", "离线 · 2 小时前". */
export function machinePresenceText(machine: Pick<Machine, "online" | "presenceUnknown" | "lastSeen">): string {
  const state = !presenceKnown(machine) ? undefined : machine.online ? "在线" : "离线";
  return [state, machine.lastSeen || undefined].filter(Boolean).join(" · ");
}

export type RuntimeFacts = {
  id: RuntimeSummary["id"];
  name: string;
  /** False when a non-null inventory has no entry for it: the row says 未安装. */
  installed: boolean;
  version?: string;
  login?: "已登录" | "未登录";
  /** DSH only: what the machine reports about log upload and telemetry. */
  privacy?: string;
  /** Antigravity: "实验性". */
  tag?: string;
  /** Antigravity: why its CLI cannot run on this machine now (too old, stopped by Bosun, signed out). */
  blocked?: string;
  quota?: { remaining: number; text: string };
};

/** "日志上传和遥测已关闭" when both are off (the board's wording), else each reported part on its own. */
export function privacyText(privacy: RuntimeSummary["privacy"] | undefined): string | undefined {
  const upload = privacy?.sessionLogUpload;
  const telemetry = privacy?.telemetry;
  if (upload === false && telemetry === false) return "日志上传和遥测已关闭";
  if (upload === true && telemetry === true) return "日志上传和遥测已开启";
  const state = (value: boolean | undefined) => value === false ? "已关闭" : "已开启";
  const parts = [upload !== undefined && `日志上传${state(upload)}`, telemetry !== undefined && `遥测${state(telemetry)}`].filter(Boolean);
  return parts.length > 0 ? parts.join("，") : undefined;
}

/** Version, login, privacy and quota of one runtime on one machine. Quota only while its observation is current. */
export function runtimeFacts(machine: Pick<Machine, "runtimes">, id: RuntimeSummary["id"], now: number): RuntimeFacts {
  const runtime = machine.runtimes?.find(entry => entry.id === id);
  const name = runtimeNames[id];
  const tag = id === "agy" ? { tag: EXPERIMENTAL_TAG } : {};
  if (!runtime) return { id, name, installed: false, ...tag };
  const blocked = id === "agy" ? agyRowBlock(runtime, "") : undefined;
  const dshPrivacy = privacyText(runtime.privacy);
  const limit = runtime.limits.find(entry => entry.remaining !== null && runtimeLimitIsCurrent(entry, now));
  return {
    id, name, installed: true, ...tag, ...(blocked && { blocked }),
    ...(runtime.version && { version: runtime.version }),
    ...(runtime.login !== "unknown" && { login: runtime.login === "logged_in" ? "已登录" as const : "未登录" as const }),
    ...(id === "dsh" && dshPrivacy && { privacy: dshPrivacy }),
    ...(limit && {
      quota: {
        remaining: limit.remaining ?? 0,
        text: `剩余 ${Math.round((limit.remaining ?? 0) * 100)}%${limit.resetAt ? `，${resetText(limit.resetAt, now)}` : ""}`,
      },
    }),
  };
}

/** All three runtimes in the board's order and Antigravity where the machine reports it, or none while the machine has reported
 * no inventory at all. */
export function runtimeSection(machine: Pick<Machine, "runtimes">, now: number): RuntimeFacts[] {
  const runtimes = machine.runtimes;
  if (!runtimes) return [];
  const ids = [...RUNTIME_ORDER, ...REPORTED_ONLY.filter(id => runtimes.some(runtime => runtime.id === id))];
  return ids.map(id => runtimeFacts(machine, id, now));
}

// ---- the account ----

const visibleDevices = (account: SettingsAccount): SettingsDevice[] => (account.devices ?? []).filter(device => !device.removed);

/** "4 台设备 · 恢复码已保存": each part only when the account really says so. */
export function accountSummary(account: SettingsAccount): string {
  const count = visibleDevices(account).length;
  return [count > 0 && `${count} 台设备`, account.recoverySaved && "恢复码已保存"].filter(Boolean).join(" · ");
}

export const accountTitle = (account: SettingsAccount): string => account.name ?? account.email ?? "账号";

export const accountInitial = (account: SettingsAccount): string => accountTitle(account).slice(0, 1).toUpperCase();

/** The account row is drawn only when the account says who it is or lists devices. */
export const hasAccount = (account: SettingsAccount | undefined): account is SettingsAccount =>
  !!account && !!(account.name || account.email || visibleDevices(account).length > 0);

export const deviceGroups = (devices: readonly SettingsDevice[] | undefined) => [
  { id: "clients", title: "客户端", items: (devices ?? []).filter(device => device.kind === "client" && !device.removed) },
  { id: "machines", title: "机器", items: (devices ?? []).filter(device => device.kind === "machine" && !device.removed) },
  { id: "removed", title: "已移除", items: (devices ?? []).filter(device => !!device.removed) },
].filter(group => group.items.length > 0);

/** "macOS 16.1 · 添加于 9 月 3 日"; the group it sits in already says client or machine. */
export function deviceDetail(device: SettingsDevice): string {
  return [device.platform, device.removed ? `已于 ${device.removed}移除` : device.added ? `添加于 ${device.added}` : undefined].filter(Boolean).join(" · ");
}

export function deviceStatus(device: SettingsDevice): string | undefined {
  if (device.removed) return "已移除";
  if (device.online === true) return "在线";
  if (device.online === false) return device.lastSeen ? `${device.lastSeen}在线` : "离线";
  return undefined;
}

// ---- this iPhone ----

/** The value of the 聊天 row (Mobile-Settings): "插话 · 同步草稿". */
export function chatSummary(account: Pick<AccountChatSettings, "duringRun" | "syncDrafts">): string {
  return [account.duringRun === "steer" ? "插话" : "排队", account.syncDrafts && "同步草稿"].filter(Boolean).join(" · ");
}

export const duringRunOptions = [{ id: "steer", label: "插话" }, { id: "queue", label: "排队" }] as const;
export const subtaskTargetOptions = [{ id: "child", label: "引用内容的来源" }, { id: "parent", label: "主线程" }] as const;
export const toolCallOptions = [{ id: "all", label: "全部显示" }, { id: "failures", label: "隐藏成功的调用" }, { id: "focus", label: "专注模式" }] as const;
export const onLimitOptions = [{ id: "ask", label: "询问我" }, { id: "auto", label: "重置后自动继续" }] as const;

export const onOff = (on: boolean): string => on ? "已开启" : "已关闭";
