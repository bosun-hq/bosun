import { describe, expect, test } from "bun:test";
import { shiftUsageDay, USAGE_DAYS, type RuntimeSummary, type UsageSummary } from "@bosun/identity";
import { chatSettingsRepository } from "../../apps/client/src/data/chatSettings";
import { machineName } from "../../apps/client/src/data/machine-name";
import {
  disambiguateMachineNames,
  isMachineRetired,
  partitionMachines,
  readRetiredMachines,
  supersededMachines,
} from "../../apps/client/src/data/machine-roster";
import { buildPopoverQuotaView } from "../../apps/client/src/data/quota-view-model";
import { buildSidebarGroups, machineFilterChoices } from "../../apps/client/src/data/sidebar-tasks";
import { targetWho } from "../../apps/client/src/data/subtask-target";
import { taskBoard } from "../../apps/client/src/data/task-board";
import type { Machine, ThreadSummary } from "../../apps/client/src/data/types";
import { usageBarRuntimes, usageHistory } from "../../apps/client/src/data/usage-history";
import { usageQuota } from "../../apps/client/src/data/usage-quota";
import { quotaGroups } from "../../apps/client/src/data/usage-quota-groups";
import { runtimeNeedsLoginRecheck, updateVerifiedLogins, usageQuotaRuntimes } from "../../apps/client/src/models";
import { limitsView } from "../../apps/client/src/ui/mobile/usageLimitsModel";
import { withLiveState } from "../../apps/client/src/ui/settings/account-model";
import type { SettingsAccount } from "../../apps/client/src/ui/settings/account-types";

const NOW = Date.UTC(2026, 11, 14, 14, 0);
const DAY = "2026-12-14";
const FROM = shiftUsageDay(DAY, 1 - USAGE_DAYS);
const HOUR = 3_600_000;

const ACCT_A = "use_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const ACCT_B = "use_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const SRC_MBP = "logsrc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const SRC_MINI = "logsrc_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const SRC_OTHER_MINI = "logsrc_cccccccccccccccccccccccccc";
const SRC_CLAUDE_DIFF = "logsrc_dddddddddddddddddddddddddd";

function makeUsage(opts: {
  requests: number;
  costUsd: number;
  account: string;
  sources?: Partial<Record<"claude" | "codex" | "agy", string>>;
  remaining?: number;
}): UsageSummary {
  return {
    v: 1,
    ...(opts.sources && { sources: opts.sources }),
    accounts: [{
      id: opts.account,
      runtime: "codex",
      windows: [{
        window: "weekly",
        remaining: opts.remaining ?? 0.58,
        resetAt: NOW + 5 * 24 * HOUR,
        observedAt: NOW - 60_000,
        limited: false,
      }],
    }],
    history: {
      at: NOW,
      from: FROM,
      through: DAY,
      foldedAccounts: false,
      days: [{
        day: DAY,
        runtime: "codex",
        account: opts.account,
        input: opts.requests * 1000,
        output: opts.requests * 100,
        costUsd: opts.costUsd,
        requests: opts.requests,
        unpriced: 0,
      }],
    },
  };
}

function makeMachine(partial: Partial<Machine> & { id: string; name: string; online: boolean }): Machine {
  return {
    lastSeen: partial.online ? "" : "2 小时前",
    runtimes: [{
      id: "codex",
      version: "0.174.0",
      login: "logged_in",
      accountCount: 1,
      limits: [],
    }],
    ...partial,
  };
}

describe("Issue (1): verified physical-source supersession, reversible retirement, and same-name disambiguation", () => {
  test("never merges separate hosts by identical name when sources are distinct or missing", () => {
    const miniA = makeMachine({
      id: "dev_alpha000000000000000000aaaa",
      name: "demo-Mac-mini.local",
      online: true,
      usage: makeUsage({ requests: 143, costUsd: 1.5, account: ACCT_A, sources: { codex: SRC_MINI } }),
    });
    const miniB = makeMachine({
      id: "dev_beta0000000000000000000bbbb",
      name: "demo-Mac-mini.local",
      online: false,
      usage: makeUsage({ requests: 80, costUsd: 0.8, account: ACCT_A, sources: { codex: SRC_OTHER_MINI } }),
    });
    const miniLegacy = makeMachine({
      id: "dev_legacy00000000000000000cccc",
      name: "demo-Mac-mini.local",
      online: false,
      usage: makeUsage({ requests: 143, costUsd: 1.5, account: ACCT_B }),
    });

    expect(supersededMachines([miniA, miniB, miniLegacy]).size).toBe(0);

    const partitioned = partitionMachines([miniA, miniB, miniLegacy], new Set());
    expect(partitioned.active).toHaveLength(3);
    expect(partitioned.inactive).toHaveLength(0);
    // Distinct same-name hosts receive compact non-`dev_` distinguishing tags and preserve rawName.
    expect(partitioned.active.map(m => m.name)).toEqual([
      "demo-Mac-mini.local (aaaa)",
      "demo-Mac-mini.local (bbbb)",
      "demo-Mac-mini.local (cccc)",
    ]);
    for (const m of partitioned.active) {
      expect(m.name).not.toContain("dev_");
      expect(m.rawName).toBe("demo-Mac-mini.local");
    }
  });

  test("cryptographically matching logsrc_* supersedes offline duplicate without matching by name", () => {
    const mbp = makeMachine({
      id: "dev_mbp00000000000000000000mbp1",
      name: "MacBook Pro",
      online: true,
      usage: makeUsage({ requests: 2734, costUsd: 20, account: ACCT_A, sources: { codex: SRC_MBP } }),
    });
    const miniOnline = makeMachine({
      id: "dev_mini0000000000000000000lvus",
      name: "demo-Mac-mini.local",
      online: true,
      usage: makeUsage({ requests: 143, costUsd: 1.5, account: ACCT_A, sources: { codex: SRC_MINI } }),
    });
    // Even under a different display name, matching authenticated logsrc_* proves same physical source.
    const miniOldDup = makeMachine({
      id: "dev_mini0000000000000000000mc63",
      name: "Old Mini Enrollment",
      online: false,
      usage: makeUsage({ requests: 143, costUsd: 1.5, account: ACCT_A, sources: { codex: SRC_MINI } }),
    });

    const sup = supersededMachines([mbp, miniOnline, miniOldDup]);
    expect(sup.get(miniOldDup.id)).toBe(miniOnline.id);

    const partitioned = partitionMachines([mbp, miniOnline, miniOldDup], new Set());
    expect(partitioned.active.map(m => m.id)).toEqual([mbp.id, miniOnline.id]);
    expect(partitioned.inactive).toHaveLength(1);
    expect(partitioned.inactive[0]!.reason).toBe("superseded");

    // Online count and Usage Limits offline status agree (2/2 online, zero offline quota entries).
    expect(partitioned.active.filter(m => m.online).length).toBe(2);
    const quotas = usageQuota(partitioned.active, "connected", { machineId: null, runtime: null }, NOW);
    expect(quotas.some(q => q.state === "offline")).toBe(false);
  });

  test("partial source conflict fails closed and does NOT supersede offline device", () => {
    const online = makeMachine({
      id: "dev_online000000000000000001111",
      name: "demo-Mac-mini.local",
      online: true,
      usage: makeUsage({ requests: 100, costUsd: 1, account: ACCT_A, sources: { codex: SRC_MINI } }),
    });
    const offlineWithExtraClaude = makeMachine({
      id: "dev_offline00000000000000002222",
      name: "demo-Mac-mini.local",
      online: false,
      usage: makeUsage({
        requests: 100,
        costUsd: 1,
        account: ACCT_A,
        sources: { codex: SRC_MINI, claude: SRC_CLAUDE_DIFF },
      }),
    });
    expect(supersededMachines([online, offlineWithExtraClaude]).size).toBe(0);
  });

  test("safe reversible retirement hides offline legacy duplicate from online count and quota offline status while preserving history and restoring cleanly", () => {
    const mbp = makeMachine({
      id: "dev_mbp00000000000000000000mbp1",
      name: "example-MacBook-Pro.local",
      online: true,
      usage: makeUsage({ requests: 2734, costUsd: 20, account: ACCT_A, sources: { codex: SRC_MBP } }),
    });
    const miniNative = makeMachine({
      id: "dev_native00000000000000000lvus",
      name: "demo-Mac-mini.local",
      online: true,
      usage: makeUsage({ requests: 143, costUsd: 1.5, account: ACCT_A, sources: { codex: SRC_MINI } }),
    });
    const miniLegacy = makeMachine({
      id: "dev_legacy00000000000000000mc63",
      name: "demo-Mac-mini.local",
      online: false,
      usage: makeUsage({ requests: 143, costUsd: 1.5, account: ACCT_B }),
    });
    const raw = [mbp, miniNative, miniLegacy];

    // Before retirement: both Mac minis are disambiguated, online count = 2/3, quota has 1 offline machine.
    const before = partitionMachines(raw, new Set());
    expect(before.active).toHaveLength(3);
    expect(before.active.filter(m => m.online).length).toBe(2);
    expect(before.active[1]!.name).toBe("demo-Mac-mini.local (lvus)");
    expect(before.active[2]!.name).toBe("demo-Mac-mini.local (mc63)");
    expect(usageQuota(before.active, "connected", { machineId: null, runtime: null }, NOW).filter(q => q.state === "offline")).toHaveLength(1);

    // Retire the offline legacy enrollment: online count = 2/2, quota has 0 offline machines, surviving Mac mini returns to clean unadorned name!
    const retired = partitionMachines(raw, new Set([miniLegacy.id]));
    expect(retired.active).toHaveLength(2);
    expect(retired.active.filter(m => m.online).length).toBe(2);
    expect(retired.active[1]!.name).toBe("demo-Mac-mini.local");
    expect(retired.inactive).toHaveLength(1);
    expect(retired.inactive[0]!.reason).toBe("retired");
    expect(usageQuota(retired.active, "connected", { machineId: null, runtime: null }, NOW).filter(q => q.state === "offline")).toHaveLength(0);

    // Legitimate historical usage remains intact in `all` (multi-machine total stays 2,877; single-machine inspection sees 143).
    const allTotal = usageHistory(retired.all, { machineId: null, runtime: "Codex" }, NOW, "30d");
    expect(allTotal?.usage.reduce((s, r) => s + r.requests, 0)).toBe(2877);
    const singleLegacy = usageHistory(retired.all, { machineId: miniLegacy.id, runtime: "Codex" }, NOW, "30d");
    expect(singleLegacy?.usage.reduce((s, r) => s + r.requests, 0)).toBe(143);

    // Safety invariant: if the retired enrollment ever comes back confirmed online, it surfaces immediately!
    expect(isMachineRetired({ id: miniLegacy.id, online: true }, new Set([miniLegacy.id]))).toBe(false);
    const cameBack = partitionMachines([mbp, miniNative, { ...miniLegacy, online: true }], new Set([miniLegacy.id]));
    expect(cameBack.active).toHaveLength(3);
    expect(cameBack.inactive).toHaveLength(0);

    // Presence-unknown safety: a machine with `presenceUnknown: true` is NEVER auto-superseded,
    // preserves `presenceUnknown: true` while retired, and reports `presence_unknown` (never `offline`) when restored.
    const unknownMini = { ...miniLegacy, online: false, presenceUnknown: true };
    const unknownSourceDup = makeMachine({
      id: "dev_unknown_dup0000000000000001",
      name: "demo-Mac-mini.local",
      online: false,
      presenceUnknown: true,
      usage: makeUsage({ requests: 143, costUsd: 1.5, account: ACCT_A, sources: { codex: SRC_MINI } }),
    });
    expect(supersededMachines([miniNative, unknownSourceDup]).size).toBe(0);

    const retiredUnknown = partitionMachines([mbp, miniNative, unknownMini], new Set([miniLegacy.id]));
    expect(retiredUnknown.inactive).toHaveLength(1);
    expect(retiredUnknown.inactive[0]!.reason).toBe("retired");
    expect(retiredUnknown.inactive[0]!.machine.presenceUnknown).toBe(true);

    const restoredUnknown = partitionMachines([mbp, miniNative, unknownMini], new Set());
    const restoredQuotas = usageQuota(restoredUnknown.active, "connected", { machineId: null, runtime: null }, NOW);
    const restoredRow = restoredQuotas.find(q => q.id === miniLegacy.id);
    expect(restoredRow?.state).toBe("presence_unknown");
  });

  test("retired machines persist per account scope without leaking across accounts", async () => {
    const bag = new Map<string, unknown>();
    const storage = {
      async read(scope: { kind: "device" } | { kind: "account"; id: string }, key: string) {
        return bag.get(JSON.stringify([scope, key]));
      },
      async write(scope: { kind: "device" } | { kind: "account"; id: string }, key: string, value: unknown) {
        bag.set(JSON.stringify([scope, key]), value);
      },
    };
    const acct1 = chatSettingsRepository(storage, "acc_one");
    const acct2 = chatSettingsRepository(storage, "acc_two");

    await acct1.writeRetiredMachines(["dev_old_1", "dev_old_1", "  ", "dev_old_2"]);
    expect(await acct1.readRetiredMachines()).toEqual(["dev_old_1", "dev_old_2"]);
    expect(await acct2.readRetiredMachines()).toEqual([]);
    expect(readRetiredMachines(["a", 42, null, "a", "b"])).toEqual(["a", "b"]);
  });

  test("two distinct same-name legacy hosts sharing one canonical account stay separate reporters in quotaGroups", () => {
    const h1 = makeMachine({
      id: "dev_host1",
      name: "Mac mini",
      online: true,
      usage: makeUsage({ requests: 10, costUsd: 1, account: ACCT_A }),
    });
    const h2 = makeMachine({
      id: "dev_host2",
      name: "Mac mini",
      online: true,
      usage: makeUsage({ requests: 10, costUsd: 1, account: ACCT_A }),
    });
    const disambiguated = disambiguateMachineNames([h1, h2]);
    const quotas = usageQuota(disambiguated, "connected", { machineId: null, runtime: null }, NOW);
    const [group] = quotaGroups(quotas, ["Codex"]);
    expect(group!.shared).toBe(true);
    expect(group!.accounts).toBe(1);
    expect(group!.machines).toHaveLength(2);
  });
});

describe("Issue (2): Antigravity transient unknown-login visibility, scoped retry, and zero stale balances", () => {
  const agyRow = (overrides: Partial<RuntimeSummary> = {}): RuntimeSummary => ({
    id: "agy",
    version: "1.5.25",
    login: "unknown",
    healthy: true,
    accountCount: null,
    profiles: ["agy_native_default"],
    limits: [],
    ...overrides,
  });

  test("Antigravity stays visible in runtime picker and Usage Limits during transient unknown-login with ZERO stale balance, then recovers live to 91%", () => {
    const staleHost: Machine = {
      id: "dev_mbp_agy",
      name: "MacBook Pro",
      online: true,
      lastSeen: "",
      runtimes: [
        { id: "codex", version: "0.174.0", login: "logged_in", accountCount: 1, limits: [
          { window: "weekly", remaining: 0.58, resetAt: NOW + 5 * 24 * HOUR, observedAt: NOW, limited: false },
        ] },
        agyRow({
          login: "unknown",
          loginProbeFailed: true,
          // Stale cached balances MUST NEVER pretend to be live while login is unknown!
          quotaGroups: [{
            key: "gemini",
            label: "Gemini",
            windows: [{ window: "weekly", remaining: 0.91, resetAt: NOW + 6 * 24 * HOUR, observedAt: NOW - HOUR, limited: false }],
          }],
          nativeUsage: [{ label: "Gemini · weekly 剩余", value: 91, unit: "%", at: NOW - HOUR, resetAt: NOW + 6 * 24 * HOUR }],
        }),
      ],
      usage: {
        v: 1,
        accounts: [{
          id: ACCT_A,
          runtime: "agy",
          windows: [{ window: "weekly", remaining: 0.91, resetAt: NOW + 6 * 24 * HOUR, observedAt: NOW - HOUR, limited: false }],
        }],
      },
    };

    // Runtime picker keeps Antigravity selectable under All Runtimes on limits tab.
    const picker = usageBarRuntimes([staleHost], null, "limits");
    expect(picker.map(r => r.label)).toContain("Antigravity");

    // Usage Limits (desktop + mobile) show explicit login_unknown gap with machineId & ZERO live windows/bars!
    const active = [{ ...staleHost, runtimes: usageQuotaRuntimes(staleHost) }];
    const quotas = usageQuota(active, "connected", { machineId: null, runtime: null }, NOW);
    const groups = quotaGroups(quotas, ["Claude Code", "Codex", "Antigravity"]);
    const agyGroup = groups.find(g => g.runtime === "Antigravity");
    expect(agyGroup).toBeDefined();
    expect(agyGroup!.windows).toEqual([]);
    expect(agyGroup!.gaps).toEqual([{
      machine: "MacBook Pro",
      machineId: "dev_mbp_agy",
      state: "login_unknown",
    }]);

    // Mobile limitsView agrees: explicit unavailable text, scoped machineId, zero blocks!
    const mobile = limitsView(quotas, "connected", NOW);
    const mobileAgy = mobile.sections.find(s => s.runtime === "Antigravity");
    expect(mobileAgy).toBeDefined();
    expect(mobileAgy!.blocks).toEqual([]);
    expect(mobileAgy!.silent).toEqual([
      expect.objectContaining({
        machine: "MacBook Pro",
        machineId: "dev_mbp_agy",
        state: "login_unknown",
        text: "未能确认登录状态",
        retryable: true,
      }),
    ]);

    // When Antigravity recovers live to weekly 91%, the gap clears and the live bar renders!
    const liveHost: Machine = {
      ...staleHost,
      runtimes: [
        staleHost.runtimes![0]!,
        agyRow({
          login: "logged_in",
          accountCount: 1,
          quotaGroups: [{
            key: "gemini",
            label: "Gemini",
            windows: [{ window: "weekly", remaining: 0.91, resetAt: NOW + 6 * 24 * HOUR, observedAt: NOW, limited: false }],
          }],
        }),
      ],
    };
    const liveActive = [{ ...liveHost, runtimes: usageQuotaRuntimes(liveHost) }];
    const liveQuotas = usageQuota(liveActive, "connected", { machineId: null, runtime: null }, NOW);
    const liveAgy = quotaGroups(liveQuotas, ["Claude Code", "Codex", "Antigravity"]).find(g => g.runtime === "Antigravity");
    expect(liveAgy!.gaps).toEqual([]);
    expect(liveAgy!.windows).toHaveLength(1);
    expect(liveAgy!.windows[0]!.remaining).toBe(0.91);
  });

  test("signed-out, disabled, outdated, quarantined, and profile-blocked Antigravity stay hidden", () => {
    const blockedCases: Machine[] = [
      makeMachine({ id: "m1", name: "M1", online: true, runtimes: [agyRow({ login: "logged_out" })] }),
      makeMachine({ id: "m2", name: "M2", online: true, runtimes: [agyRow({ profiles: [] })] }),
      makeMachine({ id: "m3", name: "M3", online: true, runtimes: [agyRow({ buildState: "outdated" })] }),
      makeMachine({ id: "m4", name: "M4", online: true, runtimes: [agyRow({ buildState: "quarantined" })] }),
      makeMachine({
        id: "m5",
        name: "M5",
        online: true,
        runtimes: [agyRow({ login: "unknown", loginProbeFailed: true })],
        machineSettings: { daemonVersion: "1", labelRevision: 1, registeredProjects: 0, runtimePreferences: { revision: 1, disabled: ["agy"] } },
      }),
    ];
    for (const host of blockedCases) {
      expect(usageQuotaRuntimes(host)).toEqual([]);
      expect(usageBarRuntimes([host], null, "limits")).toEqual([]);
    }
  });

  test("verifiedLogins preserves recheck eligibility when a logged-in runtime drops to unknown without loginProbeFailed, while keeping never-logged-in Codex hidden", () => {
    const loggedInCodex = makeMachine({ id: "m1", name: "M1", online: true });
    const logins = updateVerifiedLogins(new Map(), [loggedInCodex]);
    expect(logins.get("m1")?.has("codex")).toBe(true);

    const droppedCodex = makeMachine({
      id: "m1",
      name: "M1",
      online: true,
      runtimes: [{ id: "codex", version: "0.174.0", login: "unknown", accountCount: null, limits: [
        { window: "weekly", remaining: 0.77, resetAt: NOW + HOUR, observedAt: NOW, limited: false },
      ] }],
    });
    expect(runtimeNeedsLoginRecheck(droppedCodex, droppedCodex.runtimes![0]!, logins)).toBe(true);
    const recheckRows = usageQuotaRuntimes(droppedCodex, logins);
    expect(recheckRows).toHaveLength(1);
    expect(recheckRows[0]!.limits).toEqual([]);

    // Never-logged-in Codex with login: "unknown" and no loginProbeFailed stays hidden.
    expect(runtimeNeedsLoginRecheck(droppedCodex, droppedCodex.runtimes![0]!, new Map())).toBe(false);
    expect(usageQuotaRuntimes(droppedCodex, new Map())).toEqual([]);
  });
});

describe("Build 49 canonical machine naming and custom rename propagation", () => {
  const claudeLimit = {
    window: "five_hour" as const,
    remaining: 0.72,
    resetAt: NOW + 4 * HOUR,
    observedAt: NOW - 30_000,
    limited: false,
  };

  function makeDualHostFixture(miniName = "demo-Mac-mini.local", labelRevision = 0) {
    const mbp = makeMachine({
      id: "dev_mbp00000000000000000000mbp1",
      name: "example-MacBook-Pro.local",
      online: true,
      machineSettings: { daemonVersion: "0.1.4", registeredProjects: 1, labelRevision: 0 },
      usage: makeUsage({ requests: 3363, costUsd: 24, account: ACCT_A, sources: { codex: SRC_MBP } }),
    });
    const miniActive = makeMachine({
      id: "dev_native00000000000000000lvus",
      name: miniName,
      online: true,
      machineSettings: { daemonVersion: "0.1.4", registeredProjects: 1, labelRevision },
      runtimes: [
        { id: "codex", version: "0.174.0", login: "logged_in", accountCount: 1, limits: [] },
        { id: "claude", version: "2.1.326", login: "logged_in", accountCount: 1, limits: [claudeLimit] },
      ],
      usage: makeUsage({ requests: 280, costUsd: 2.8, account: ACCT_A, sources: { codex: SRC_MINI } }),
    });
    const miniLegacy = makeMachine({
      id: "dev_legacy00000000000000000mc63",
      name: "demo-Mac-mini.local",
      online: false,
      usage: makeUsage({ requests: 143, costUsd: 1.5, account: ACCT_B }),
    });
    const threadOnMini = {
      id: "thr_parent_mini",
      title: "Dual-Mac QA",
      updatedAt: NOW,
      waiting: [],
      location: { machineId: miniActive.id, runtime: "Codex", project: "cleanup-demo", path: "/tmp/cleanup-demo" },
      subtasks: [{
        id: "itm_sub_1",
        task: "tsk_sub_1",
        attempt: "tsk_sub_1.a1",
        title: "Verify hostname",
        runtime: "Codex",
        machine: miniActive.id,
        state: "done",
        updatedAt: NOW,
      }],
    } as unknown as ThreadSummary;
    return { mbp, miniActive, miniLegacy, threadOnMini };
  }

  test("retiring or superseding offline legacy Mini canonicalizes active Mini in all, superseded.by, Codex+Claude quota, tasks, and sidebar while preserving inactive suffix", () => {
    const { mbp, miniActive, miniLegacy, threadOnMini } = makeDualHostFixture();
    const retired = partitionMachines([mbp, miniActive, miniLegacy], new Set([miniLegacy.id]));

    // Active, all, store.machine(id), and store.machineLabel(id) all agree on canonical unadorned name.
    const lookup = (id: string) => retired.all.find(m => m.id === id) ?? null;
    const labelOf = (id: string) => machineName(lookup(id), id);
    expect(retired.active.find(m => m.id === miniActive.id)?.name).toBe("demo-Mac-mini.local");
    expect(lookup(miniActive.id)?.name).toBe("demo-Mac-mini.local");
    expect(labelOf(miniActive.id)).toBe("demo-Mac-mini.local");
    // Inactive history entry preserves its distinguishing suffix.
    expect(retired.inactive).toHaveLength(1);
    expect(retired.inactive[0]!.machine.name).toBe("demo-Mac-mini.local (mc63)");
    expect(lookup(miniLegacy.id)?.name).toBe("demo-Mac-mini.local (mc63)");
    expect(labelOf(miniLegacy.id)).toBe("demo-Mac-mini.local (mc63)");

    // Codex shared quota popover + Claude quota popover both use canonical name (zero `(lvus)`).
    const popover = buildPopoverQuotaView(retired.active, "connected", NOW, { machineName: labelOf });
    const codexSection = popover.sections.find(s => s.runtime === "Codex");
    const claudeSection = popover.sections.find(s => s.runtime === "Claude Code");
    expect(codexSection?.groups).toHaveLength(1);
    expect(codexSection!.groups[0]!.machineName).toBe("example-MacBook-Pro.local、demo-Mac-mini.local");
    expect(codexSection!.groups[0]!.machineName).not.toContain("(lvus)");
    expect(claudeSection?.groups).toHaveLength(1);
    expect(claudeSection!.groups[0]!.machineName).toBe("demo-Mac-mini.local");
    expect(claudeSection!.groups[0]!.machineName).not.toContain("(lvus)");

    // Usage Limits quotaGroups agree for Codex + Claude.
    const qGroups = quotaGroups(usageQuota(retired.active, "connected", { machineId: null, runtime: null }, NOW), ["Claude Code", "Codex"]);
    expect(qGroups.find(g => g.runtime === "Codex")!.machines).toEqual(["example-MacBook-Pro.local", "demo-Mac-mini.local"]);
    expect(qGroups.find(g => g.runtime === "Claude Code")!.machines).toEqual(["demo-Mac-mini.local"]);

    // Task cards & task board route resolve active Mini without `(lvus)`.
    const who = targetWho({ target: `${miniActive.id} · Codex · prj_demo`, machineId: miniActive.id }, labelOf);
    expect(who.machine).toBe("demo-Mac-mini.local");
    expect(who.line).toBe("demo-Mac-mini.local · Codex");
    const board = taskBoard({ threads: [threadOnMini], machines: retired.active, now: NOW });
    expect(board.ended).toHaveLength(1);
    expect(labelOf(board.ended[0]!.machineId)).toBe("demo-Mac-mini.local");

    // Sidebar machine groups and machine filter choices show canonical unadorned name.
    const filterChoices = machineFilterChoices(retired.active, [threadOnMini], labelOf);
    expect(filterChoices.find(c => c.id === miniActive.id)?.label).toBe("demo-Mac-mini.local");
    const groups = buildSidebarGroups({
      threads: [threadOnMini],
      machines: retired.active,
      filter: { query: "", status: "all", machineId: null, runtime: null, groupBy: "machine" },
      statusOf: () => "idle",
      machineLabel: labelOf,
      expanded: new Set(),
      selectedId: null,
      limit: 20,
    });
    expect(groups.find(g => g.machineId === miniActive.id)?.name).toBe("demo-Mac-mini.local");

    // Auto-supersession via verified `logsrc_*` ALSO canonicalizes `superseded.by.name` and `all`!
    const miniSupersededDup = makeMachine({
      id: "dev_legacy00000000000000000mc63",
      name: "demo-Mac-mini.local",
      online: false,
      usage: makeUsage({ requests: 143, costUsd: 1.5, account: ACCT_A, sources: { codex: SRC_MINI } }),
    });
    const supPart = partitionMachines([mbp, miniActive, miniSupersededDup], new Set());
    expect(supPart.inactive).toHaveLength(1);
    expect(supPart.inactive[0]!.reason).toBe("superseded");
    expect(supPart.inactive[0]!.machine.name).toBe("demo-Mac-mini.local (mc63)");
    if (supPart.inactive[0]!.reason === "superseded") {
      expect(supPart.inactive[0]!.by.name).toBe("demo-Mac-mini.local");
    }
    expect(supPart.all.find(m => m.id === miniActive.id)?.name).toBe("demo-Mac-mini.local");
  });

  test("genuine two active same-name machines keep distinct suffixes across active, all, quota, tasks, and sidebar", () => {
    const miniA = makeMachine({
      id: "dev_active00000000000000000aaaa",
      name: "demo-Mac-mini.local",
      online: true,
      runtimes: [
        { id: "codex", version: "0.174.0", login: "logged_in", accountCount: 1, limits: [] },
        { id: "claude", version: "2.1.326", login: "logged_in", accountCount: 1, limits: [claudeLimit] },
      ],
      usage: makeUsage({ requests: 50, costUsd: 0.5, account: ACCT_A, sources: { codex: SRC_MINI } }),
    });
    const miniB = makeMachine({
      id: "dev_active00000000000000000bbbb",
      name: "demo-Mac-mini.local",
      online: true,
      runtimes: [
        { id: "codex", version: "0.174.0", login: "logged_in", accountCount: 1, limits: [] },
        { id: "claude", version: "2.1.326", login: "logged_in", accountCount: 1, limits: [claudeLimit] },
      ],
      usage: makeUsage({ requests: 60, costUsd: 0.6, account: ACCT_A, sources: { codex: SRC_OTHER_MINI } }),
    });
    const part = partitionMachines([miniA, miniB], new Set());
    const labelOf = (id: string) => machineName(part.all.find(m => m.id === id) ?? null, id);

    expect(part.active.map(m => m.name)).toEqual(["demo-Mac-mini.local (aaaa)", "demo-Mac-mini.local (bbbb)"]);
    expect(part.all.map(m => m.name)).toEqual(["demo-Mac-mini.local (aaaa)", "demo-Mac-mini.local (bbbb)"]);
    expect(labelOf(miniA.id)).toBe("demo-Mac-mini.local (aaaa)");
    expect(labelOf(miniB.id)).toBe("demo-Mac-mini.local (bbbb)");

    const popover = buildPopoverQuotaView(part.active, "connected", NOW, { machineName: labelOf });
    expect(popover.sections.find(s => s.runtime === "Codex")!.groups[0]!.machineName)
      .toBe("demo-Mac-mini.local (aaaa)、demo-Mac-mini.local (bbbb)");
    expect(targetWho({ target: `${miniB.id} · Codex · prj_demo`, machineId: miniB.id }, labelOf).machine)
      .toBe("demo-Mac-mini.local (bbbb)");
  });

  test("custom device rename becomes the single display name across quota, tasks, sidebar, and AccountPage (overriding stale local alias and routing online renames via renameMachine)", async () => {
    const { mbp, miniActive, miniLegacy, threadOnMini } = makeDualHostFixture("Lab Mini", 1);
    const part = partitionMachines([mbp, miniActive, miniLegacy], new Set([miniLegacy.id]));
    const labelOf = (id: string) => machineName(part.all.find(m => m.id === id) ?? null, id);

    // Codex shared quota, Claude quota, task card, and sidebar all display "Lab Mini" with zero stale hostnames.
    const popover = buildPopoverQuotaView(part.active, "connected", NOW, { machineName: labelOf });
    expect(popover.sections.find(s => s.runtime === "Codex")!.groups[0]!.machineName)
      .toBe("example-MacBook-Pro.local、Lab Mini");
    expect(popover.sections.find(s => s.runtime === "Claude Code")!.groups[0]!.machineName).toBe("Lab Mini");
    expect(targetWho({ target: `${miniActive.id} · Codex · prj_demo`, machineId: miniActive.id }, labelOf).machine)
      .toBe("Lab Mini");
    expect(machineFilterChoices(part.active, [threadOnMini], labelOf).find(c => c.id === miniActive.id)?.label)
      .toBe("Lab Mini");

    // AccountPage (`withLiveState`) prioritizes authoritative signed machine name over stale client-local alias,
    // and routes online machine renames through signed `renameMachine` while clearing stale local alias!
    const signedCalls: { id: string; name: string; rev: number }[] = [];
    const localCalls: { id: string; name: string }[] = [];
    const account: SettingsAccount = {
      devices: [
        { id: "dev_client_mac", name: "Mac", kind: "client", current: true, added: "今天" },
        { id: miniActive.id, name: "Stale Local Alias", kind: "machine", renamed: true, added: "今天" },
        { id: miniLegacy.id, name: "Offline Local Alias", kind: "machine", renamed: true, added: "今天" },
      ],
      rename: async (id, name) => { localCalls.push({ id, name }); },
    };
    const live = withLiveState(
      account,
      part.all,
      "connected",
      async (id, name, rev) => { signedCalls.push({ id, name, rev }); },
    );

    // Online signed-renamed Mini displays canonical "Lab Mini" (never "Stale Local Alias").
    expect(live.devices!.find(d => d.id === miniActive.id)?.name).toBe("Lab Mini");
    // Offline machine without signed rename keeps its local alias.
    expect(live.devices!.find(d => d.id === miniLegacy.id)?.name).toBe("Offline Local Alias");

    // Renaming the online machine from AccountPage signs `machine_rename` and clears any stale local alias.
    await live.rename!(miniActive.id, "  Studio Mini  ");
    expect(signedCalls).toEqual([{ id: miniActive.id, name: "Studio Mini", rev: 1 }]);
    expect(localCalls).toEqual([{ id: miniActive.id, name: "" }]);

    // Renaming a client device or an offline machine still falls back to local `baseRename`.
    await live.rename!("dev_client_mac", "My Laptop");
    await live.rename!(miniLegacy.id, "Old Mini");
    expect(signedCalls).toHaveLength(1);
    expect(localCalls).toEqual([
      { id: miniActive.id, name: "" },
      { id: "dev_client_mac", name: "My Laptop" },
      { id: miniLegacy.id, name: "Old Mini" },
    ]);

    // When two active hosts collide, AccountPage carries `rawName` so RenameDialog never prefills `(aaaa)`.
    const dupA = makeMachine({
      id: "dev_active00000000000000000aaaa",
      name: "Mac mini",
      online: true,
      machineSettings: { daemonVersion: "0.1.4", registeredProjects: 0, labelRevision: 0 },
    });
    const dupB = makeMachine({
      id: "dev_active00000000000000000bbbb",
      name: "Mac mini",
      online: true,
      machineSettings: { daemonVersion: "0.1.4", registeredProjects: 0, labelRevision: 0 },
    });
    const dupPart = partitionMachines([dupA, dupB], new Set());
    const dupLive = withLiveState(
      { devices: [{ id: dupA.id, name: "Stale Build 48 Local", kind: "machine", renamed: true, added: "今天" }] },
      dupPart.all,
      "connected",
      async () => {},
    );
    expect(dupLive.devices![0]!.name).toBe("Mac mini (aaaa)");
    expect(dupLive.devices![0]!.rawName).toBe("Mac mini");
  });
});
