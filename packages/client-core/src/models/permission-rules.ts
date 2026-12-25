import type { ManagedPermissionRule, PermissionCaps, PermissionMode, PermissionRule, RuleEffect } from "@bosun/protocol";
import type { Machine } from "../types.ts";

export type { ManagedPermissionRule, PermissionCaps, PermissionRule };

export const RULE_EFFECT_LABEL: Readonly<Record<RuleEffect, string>> = { allow: "允许", ask: "询问", deny: "拒绝" };

/** A rule with a pattern. The others remember one approval, or trust the read-only tools of a server. */
const isPatterned = (rule: ManagedPermissionRule): rule is PermissionRule => !("kind" in rule);

export const ruleEffect = (rule: ManagedPermissionRule): RuleEffect => (isPatterned(rule) ? rule.effect : "allow");

export function ruleText(rule: ManagedPermissionRule): string {
  if (!isPatterned(rule)) return rule.kind === "exact" ? "精确批准" : `${rule.server} 的只读工具`;
  const { pattern, tool } = rule;
  if (pattern.kind === "argv_prefix") return `${tool}(${pattern.argv.join(" ")}:*)`;
  if (pattern.kind === "path_glob") return `${tool === "Read" ? "读取" : "编辑"} ${pattern.glob}`;
  return `${pattern.server}.${pattern.name}`;
}

const two = (n: number) => String(n).padStart(2, "0");

/** "来自 工作笔记本 · 11 月 25 日 14:32" */
export function ruleSourceText(rule: ManagedPermissionRule, deviceName: (id: string) => string | undefined): string {
  const at = new Date(rule.source.at);
  return `来自 ${deviceName(rule.source.device) ?? "其他设备"} · ${at.getMonth() + 1} 月 ${at.getDate()} 日 ${two(at.getHours())}:${two(at.getMinutes())}`;
}

export type RuleGroup = { key: string; label: string; rules: ManagedPermissionRule[] };

/** The rules that outlive a session: those for the whole machine first, then by project name. */
export function rulesByProject(rules: readonly ManagedPermissionRule[], machine: Pick<Machine, "projects">): RuleGroup[] {
  const groups = new Map<string, RuleGroup>();
  for (const rule of rules) {
    if (rule.scope === "session") continue;
    const key = rule.scope === "project" ? rule.project : "";
    const label = key ? machine.projects.find(project => project.id === key)?.name ?? "其他项目" : "所有项目";
    const group = groups.get(key) ?? { key, label, rules: [] };
    group.rules.push(rule);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => (a.key === "" ? -1 : b.key === "" ? 1 : a.label.localeCompare(b.label)));
}

/** The machines whose agents obey rules. */
export const ruleMachines = (machines: readonly Machine[]): Machine[] =>
  machines.filter(machine => Object.values(machine.modeCaps ?? {}).some(caps => caps.rules));

const MODES: readonly PermissionMode[] = ["read_only", "approval_required", "auto_edit", "full_access"];

/** The modes that some agent on some machine offers, strictest first. */
export function offeredModes(machines: readonly Machine[]): PermissionMode[] {
  const offered = new Set(machines.flatMap(machine => Object.values(machine.modeCaps ?? {})).flatMap(caps => caps.modes));
  return MODES.filter(mode => offered.has(mode));
}
