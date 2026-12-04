// Pure mapping from what machines advertise (PermissionCaps, per runtime) and their rules to what the 权限 page
// shows. Nothing here is made up: a machine, mode or rule that is not advertised is not listed.
import { modeView } from "../../data/modePicker";
import {
  MODE_RANK, offers, PERMISSION_MODES, type ManagedPermissionRule, type PermissionCaps, type PermissionMode, type RuleEffect,
} from "../../data/permissions";
import type { Machine } from "../../data/types";
import { shortDate } from "./account-model";

export const EFFECT_LABEL: Record<RuleEffect, string> = { allow: "允许", ask: "询问", deny: "拒绝" };

/** What a runtime advertises on a machine: the store's `permissionCaps`. */
export type CapsOf = (machine: string, runtime: string) => PermissionCaps | null;

function capsOf(caps: CapsOf, machine: Machine): PermissionCaps[] {
  return (machine.runtimes ?? []).map(runtime => caps(machine.id, runtime.id)).filter((entry): entry is PermissionCaps => entry !== null);
}

/** Machines where some runtime advertises rules. With none, the page is not in the navigation. */
export function ruleMachines(caps: CapsOf, machines: readonly Machine[]): Machine[] {
  return machines.filter(machine => capsOf(caps, machine).some(entry => offers.rules(entry)));
}

/** Modes some runtime on some machine offers (up to its cap), strictest first. */
export function offeredModes(caps: CapsOf, machines: readonly Machine[]): PermissionMode[] {
  const options = new Set(machines.flatMap(machine => capsOf(caps, machine)).flatMap(entry => modeView(undefined, entry)?.options ?? []));
  return PERMISSION_MODES.filter(mode => options.has(mode));
}

/** The mode a select shows: the saved one, or the strongest offered mode not above it. */
export function shownMode(saved: PermissionMode | null, offered: readonly PermissionMode[]): PermissionMode | undefined {
  const wanted = saved ?? "approval_required";
  if (offered.includes(wanted)) return wanted;
  return [...offered].reverse().find(mode => MODE_RANK[mode] <= MODE_RANK[wanted]) ?? offered[0];
}

export type RuleDevice = { id: string; name: string; current?: boolean; renamed?: boolean };

/** The device NAME from the verified roster ("这台 Mac" for this one unless it was renamed); never a device id. */
export function deviceName(id: string, devices: readonly RuleDevice[] | undefined, os?: string): string {
  const device = devices?.find(entry => entry.id === id);
  if (!device) return "其他设备";
  if (device.current && !device.renamed) return os === "macos" || os === undefined ? "这台 Mac" : "这台设备";
  return device.name;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "来自 demo-linux · 11 月 25 日 14:32", in local time. */
export function ruleSourceText(rule: ManagedPermissionRule, devices: readonly RuleDevice[] | undefined, os?: string): string {
  const at = new Date(rule.source.at);
  return `来自 ${deviceName(rule.source.device, devices, os)} · ${shortDate(rule.source.at)} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

export type RuleGroup = { key: string; label: string; rules: ManagedPermissionRule[] };

/** Persistent rules of one machine: machine-wide first, then by project NAME. Session rules and empty groups do not appear. */
export function groupByProject(rules: readonly ManagedPermissionRule[], projectName: (id: string) => string | undefined): RuleGroup[] {
  const groups = new Map<string, RuleGroup>();
  for (const rule of rules) {
    if (rule.scope === "session") continue;
    const key = rule.scope === "project" ? rule.project : "";
    const group = groups.get(key) ?? { key, label: key ? projectName(key) ?? "其他项目" : "所有项目", rules: [] };
    group.rules.push(rule);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => (a.key === "" ? -1 : b.key === "" ? 1 : a.label.localeCompare(b.label)));
}
