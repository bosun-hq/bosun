// Per-agent usage access consent: gates system-wide reading of session history and sign-in/quota
// data on first visit to Usage, persists allow/deny decisions, and filters usage views strictly
// to approved agents.
import type { UsageSummary } from "@bosun/identity";
import { isVisibleRuntime, runtimeNames, VISIBLE_RUNTIMES, type RuntimeId } from "./runtime-registry";
import type { Machine, Runtime } from "./types";

export const USAGE_CONSENT_STORAGE_KEY = "bosun.usageConsent.v1";

export type UsageConsentPreference = {
  decided: boolean;
  allowedRuntimes: RuntimeId[];
};

export type ConsentAgentRow = {
  id: RuntimeId;
  label: Runtime;
  subtitle: string;
};

export const USAGE_CONSENT_COPY = {
  title: "是否显示 Agent 用量？",
  body: "Bosun 会从本机各 Agent 全局读取以下数据。请选择要允许的 Agent。",
  itemSubtitle: "会话历史与登录信息",
  settingsHintDesktop: "你可以随时在「设置 → 用量与来源」中为每个 Agent 修改此权限。",
  settingsHintMobile: "你可以随时在「设置 → 用量权限」或桌面端「设置 → 用量与来源」中为每个 Agent 修改此权限。",
  allow: "允许",
  deny: "不允许",
  saving: "正在保存…",
  deniedTitle: "未开启 Agent 用量读取",
  deniedBodyDesktop: "Bosun 不会读取本机 Agent 的会话历史或登录信息。你可以随时在「设置 → 用量与来源」中为单个 Agent 开启。",
  deniedBodyMobile: "Bosun 不会读取本机 Agent 的会话历史或登录信息。你可以随时在「设置 → 用量权限」或桌面端「设置 → 用量与来源」中为单个 Agent 开启。",
  openSettings: "前往设置",
  settingsSectionTitle: "Agent 用量访问权限",
  settingsSectionDescription: "允许 Bosun 从本机全局读取所选 Agent 的会话历史与登录信息，用于统计费用、token 与额度。关闭后立即停止读取并隐藏对应数据。",
  saveFailed: "未能保存权限设置，请重试。",
} as const;

export function normalizeAllowedRuntimes(list: readonly unknown[]): RuntimeId[] {
  const seen = new Set<RuntimeId>();
  for (const item of list) {
    if (typeof item === "string" && isVisibleRuntime(item)) seen.add(item as RuntimeId);
  }
  return VISIBLE_RUNTIMES.map((rt) => rt.id).filter((id) => seen.has(id));
}

export function allVisibleRuntimeIds(): RuntimeId[] {
  return VISIBLE_RUNTIMES.map((rt) => rt.id);
}

export function readUsageConsent(raw: unknown): UsageConsentPreference | null {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.decided !== "boolean") return null;
  const allowedRuntimes = Array.isArray(obj.allowedRuntimes) ? normalizeAllowedRuntimes(obj.allowedRuntimes) : [];
  return { decided: obj.decided, allowedRuntimes: obj.decided ? allowedRuntimes : [] };
}

export function serializeUsageConsent(pref: UsageConsentPreference): string {
  return JSON.stringify({
    decided: pref.decided,
    allowedRuntimes: pref.decided ? normalizeAllowedRuntimes(pref.allowedRuntimes) : [],
  });
}

/** Agents presented on the consent screen and in Settings: active/logged-in visible runtimes across
 * connected machines (in canonical V1 order), falling back to detected installed runtimes or all
 * visible runtimes when discovery has none yet. */
export function consentAgentsForMachines(machines: readonly Machine[]): ConsentAgentRow[] {
  const active = new Set<RuntimeId>();
  const installed = new Set<RuntimeId>();
  for (const machine of machines) {
    const disabled = machine.machineSettings?.runtimePreferences?.disabled;
    for (const rt of machine.runtimes ?? []) {
      if (!isVisibleRuntime(rt.id) || disabled?.includes(rt.id)) continue;
      if (rt.login === "logged_in" || rt.apiKeyAuth === true) active.add(rt.id);
      installed.add(rt.id);
    }
    for (const rt of machine.installedRuntimes ?? []) {
      if (!isVisibleRuntime(rt.id) || disabled?.includes(rt.id)) continue;
      if (rt.login === "logged_in" || rt.apiKeyAuth === true) active.add(rt.id);
      installed.add(rt.id);
    }
    for (const acct of machine.usage?.accounts ?? []) {
      if (isVisibleRuntime(acct.runtime)) active.add(acct.runtime as RuntimeId);
    }
    for (const day of machine.usage?.history?.days ?? []) {
      if (isVisibleRuntime(day.runtime)) active.add(day.runtime as RuntimeId);
    }
  }
  const source = active.size > 0 ? active : installed;
  const ids = source.size > 0
    ? VISIBLE_RUNTIMES.map((rt) => rt.id).filter((id) => source.has(id))
    : allVisibleRuntimeIds();
  return ids.map((id) => ({
    id,
    label: runtimeNames[id],
    subtitle: USAGE_CONSENT_COPY.itemSubtitle,
  }));
}

export type ResolvedUsageConsent = {
  decided: boolean;
  allowedRuntimes: RuntimeId[];
};

export type PendingMachineConsent = {
  allowedRuntimes: RuntimeId[];
  minRevision: number;
};

export function effectiveMachineConsent(
  machine: Machine,
  pending?: ReadonlyMap<string, PendingMachineConsent>,
) {
  const reported = machine.machineSettings?.usageConsent;
  const override = pending?.get(machine.id);
  if (override && (!reported || reported.revision < override.minRevision)) {
    return { decided: true, allowedRuntimes: override.allowedRuntimes, revision: override.minRevision };
  }
  return reported;
}

/** Reconciles client-local consent preference with machines' signed `machineSettings.usageConsent`. */
export function resolveUsageConsent(
  machines: readonly Machine[],
  localPref: UsageConsentPreference | null,
  pending?: ReadonlyMap<string, PendingMachineConsent>,
): ResolvedUsageConsent {
  const machineConsents = machines
    .map((m) => effectiveMachineConsent(m, pending))
    .filter((uc): uc is NonNullable<typeof uc> => Boolean(uc));

  if (localPref?.decided) {
    // A signed snapshot can predate a local revocation, especially on retired devices.
    // A machine can narrow the local selection but never expand it.
    return { decided: true, allowedRuntimes: normalizeAllowedRuntimes(localPref.allowedRuntimes) };
  }

  const decidedMachines = machineConsents.filter((uc) => uc.decided);
  if (decidedMachines.length > 0) {
    return {
      decided: true,
      allowedRuntimes: normalizeAllowedRuntimes(decidedMachines.flatMap((uc) => uc.allowedRuntimes)),
    };
  }

  return { decided: false, allowedRuntimes: [] };
}

export function isRuntimeUsageAllowedOnMachine(
  machine: Machine,
  runtimeId: RuntimeId,
  resolved: ResolvedUsageConsent,
  pending?: ReadonlyMap<string, PendingMachineConsent>,
): boolean {
  if (!resolved.decided || !resolved.allowedRuntimes.includes(runtimeId)) return false;
  const machineConsent = effectiveMachineConsent(machine, pending);
  if (machineConsent) {
    return machineConsent.decided && machineConsent.allowedRuntimes.includes(runtimeId);
  }
  return true;
}

function filterUsageSummary(usage: UsageSummary, allowed: ReadonlySet<RuntimeId>): UsageSummary | undefined {
  if (allowed.size === 0) return undefined;
  const keep = (rt: string) => isVisibleRuntime(rt) && allowed.has(rt as RuntimeId);
  return {
    ...usage,
    ...(usage.sources && { sources: Object.fromEntries(Object.entries(usage.sources).filter(([id]) => keep(id))) }),
    accounts: usage.accounts.filter((a) => keep(a.runtime)),
    ...(usage.history && {
      history: {
        ...usage.history,
        days: usage.history.days.filter((d) => keep(d.runtime)),
      },
    }),
    ...(usage.extended && {
      extended: {
        ...usage.extended,
        days: usage.extended.days.filter((d) => keep(d.runtime)),
        hours: usage.extended.hours.filter((h) => keep(h.runtime)),
      },
    }),
    ...(usage.calendar && {
      calendar: {
        ...usage.calendar,
        days: usage.calendar.days.filter((d) => keep(d.runtime)),
      },
    }),
    ...(usage.modelBreakdown && {
      modelBreakdown: {
        days: usage.modelBreakdown.days.filter((d) => keep(d.runtime)),
        hours: usage.modelBreakdown.hours.filter((h) => keep(h.runtime)),
      },
    }),
  };
}

/** Projects a machine snapshot for Usage/Quota consumers so unapproved agents never surface
 * history, sign-in accounts, live quotas, or custom sources. */
export function filterMachineForUsage(
  machine: Machine,
  resolved: ResolvedUsageConsent,
  pending?: ReadonlyMap<string, PendingMachineConsent>,
): Machine {
  const allowed = new Set<RuntimeId>(
    allVisibleRuntimeIds().filter((id) => isRuntimeUsageAllowedOnMachine(machine, id, resolved, pending)),
  );
  const nextRuntimes = machine.runtimes
    ? machine.runtimes.filter((rt) => isVisibleRuntime(rt.id) && allowed.has(rt.id))
    : machine.runtimes;
  const nextUsage = machine.usage ? filterUsageSummary(machine.usage, allowed) : undefined;
  const nextSettings = machine.machineSettings
    ? {
        ...machine.machineSettings,
        ...(machine.machineSettings.usageSources && {
          usageSources: machine.machineSettings.usageSources.filter((src) =>
            src.runtime === "all" ? allowed.size > 0 : isVisibleRuntime(src.runtime) && allowed.has(src.runtime as RuntimeId),
          ),
        }),
      }
    : undefined;
  const { usage: _dropped, ...rest } = machine;
  return {
    ...rest,
    ...(nextRuntimes !== undefined && { runtimes: nextRuntimes }),
    ...(nextUsage && { usage: nextUsage }),
    ...(nextSettings && { machineSettings: nextSettings }),
  };
}
