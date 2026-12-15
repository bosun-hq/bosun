// The Usage-Limits board's grouping: runtime, then window, then one bar per account (no UI).
//   nsh test UsageQuotaGroups.test.ts
import { expect, test } from "nsh/test";
import type { RuntimeLimitSummary } from "@bosun/identity";
import type { MachineQuota, RuntimeQuota } from "./src/data/usage-quota";
import { accountLabels, accountNumbers, quotaGroups } from "./src/data/usage-quota-groups";

const limit = (window: RuntimeLimitSummary["window"], remaining: number | null, observedAt: number, limited = false): RuntimeLimitSummary =>
  ({ window, remaining, resetAt: 9e12, limited, observedAt });
const reported = (id: string, name: string, runtimes: RuntimeQuota[]): MachineQuota => ({ id, name, state: "reported", runtimes });
const listing = (runtime: RuntimeQuota["runtime"], count: number | null, accounts: { id: string; windows: RuntimeLimitSummary[] }[]): RuntimeQuota =>
  ({ runtime, accountCount: count, login: "logged_in", windows: [], accounts });
const active = (runtime: RuntimeQuota["runtime"], count: number | null, windows: RuntimeLimitSummary[]): RuntimeQuota =>
  ({ runtime, accountCount: count, login: "logged_in", windows });
const loggedOut = (runtime: RuntimeQuota["runtime"]): RuntimeQuota => ({ runtime, accountCount: 0, login: "logged_out", windows: [] });

test("an account several machines report is one bar with its newest figure, and the runtime says it is shared", () => {
  const shared = (at: number, remaining: number) => listing("Codex", 1, [{ id: "use_a", windows: [limit("weekly", remaining, at)] }]);
  const [codex] = quotaGroups([
    reported("mini", "Mac mini", [shared(100, 0.5)]), reported("mbp", "MacBook Pro", [shared(200, 0.9)]), reported("vm", "dev-vm", [shared(50, 0.1)]),
  ], ["Claude Code", "Codex"]);
  expect(codex!.shared).toBe(true);
  expect(codex!.accounts).toBe(1);
  expect(codex!.machines).toEqual(["Mac mini", "MacBook Pro", "dev-vm"]);
  expect(codex!.windows[0]!.bars.map(bar => [bar.label, bar.limit.remaining])).toEqual([["账号 1", 0.9]]);
});

test("the lowest account puts a window first while its headline still shows the mean", () => {
  const claude = (id: string, weekly: number, session?: number) => listing("Claude Code", 1, [{ id, windows: [...(session === undefined ? [] : [limit("five_hour", session, 1)]), limit("weekly", weekly, 1)] }]);
  const [group] = quotaGroups([reported("mini", "Mac mini", [claude("use_b", 0.83)]), reported("mbp", "MacBook Pro", [claude("use_a", 0.07, 0.96)])], ["Claude Code"]);
  expect(group!.shared).toBe(false);
  expect(group!.accounts).toBe(2);
  expect(group!.windows.map(row => row.key)).toEqual(["weekly", "five_hour"]);
  expect(group!.windows[0]!.bars.map(bar => bar.label)).toEqual(["账号 1", "账号 2"]);
  expect(Math.round(group!.windows[0]!.remaining! * 100)).toBe(45);
  expect(Math.round(group!.windows[1]!.remaining! * 100)).toBe(96);
});

test("binding windows, 7%, and exactly 15% rank ahead of healthy and unknown quotas across runtimes", () => {
  const runtimes = [
    active("Claude Code", 1, [limit("five_hour", 0.96, 1), limit("weekly", 0.15, 1)]),
    active("Codex", 1, [limit("primary", 0.07, 1), limit("secondary", null, 1, true)]),
  ];
  const order = ["Claude Code", "Codex"] as const;
  const groups = quotaGroups([reported("mini", "Mac mini", runtimes)], order);
  expect(groups.map(group => group.runtime)).toEqual(["Codex", "Claude Code"]);
  expect(groups[0]!.windows.map(row => row.key)).toEqual(["secondary", "primary"]);
  expect(groups[1]!.windows.map(row => row.key)).toEqual(["weekly", "five_hour"]);
  const other = quotaGroups([reported("mini", "Mac mini", [
    active("Claude Code", 1, [limit("weekly", null, 1), limit("five_hour", 0.7, 1)]),
    active("Codex", 1, [limit("primary", 0.15, 1)]),
  ])], order);
  expect(other.map(group => group.runtime)).toEqual(["Codex", "Claude Code"]);
  expect(other[1]!.windows.map(row => row.key)).toEqual(["five_hour", "weekly"]);
});

test("a machine with no current window for a runtime is a gap, and is not counted among the machines sharing an account", () => {
  const shared = (name: string) => reported(name, name, [listing("Codex", 1, [{ id: "use_a", windows: [limit("weekly", 0.9, 1)] }])]);
  const [group] = quotaGroups([shared("Mac mini"), shared("dev-vm"), reported("old", "Old Mac", [loggedOut("Codex")])], ["Codex"]);
  expect(group!.machines).toEqual(["Mac mini", "dev-vm"]);
  expect(group!.shared).toBe(true);
  expect(group!.gaps).toEqual([{ machine: "Old Mac", machineId: "old", state: "logged_out" }]);
  const [only] = quotaGroups([reported("mini", "Mac mini", [loggedOut("Claude Code")])], ["Claude Code"]);
  expect(only!.windows).toEqual([]);
  expect(only!.accounts).toBe(0);
  expect(only!.gaps).toEqual([{ machine: "Mac mini", machineId: "mini", state: "logged_out" }]);
});

test("accountCount from the machines sets the headline, never fewer than the accounts with figures", () => {
  const [group] = quotaGroups([reported("mini", "Mac mini", [active("Codex", 2, [limit("weekly", 0.75, 1)])])], ["Codex"]);
  expect(group!.accounts).toBe(2);
  const [listed] = quotaGroups([reported("mini", "Mac mini", [listing("Codex", null, [{ id: "use_a", windows: [limit("weekly", 0.5, 1)] }, { id: "use_b", windows: [limit("weekly", 0.5, 1)] }])])], ["Codex"]);
  expect(listed!.accounts).toBe(2);
});

test("an older writer's active-account window is not a second bar for an account a newer writer lists", () => {
  const [group] = quotaGroups([
    reported("new", "Mac mini", [listing("Codex", 1, [{ id: "use_a", windows: [limit("weekly", 0.6, 5)] }])]),
    reported("old", "dev-vm", [active("Codex", 1, [limit("weekly", 0.6, 4)])]),
  ], ["Codex"]);
  expect(group!.windows[0]!.bars.length).toBe(1);
  expect(group!.accounts).toBe(1);
  expect(group!.shared).toBe(false);
});

test("an older writer's windows are labelled by machine, never numbered or counted as accounts", () => {
  const [group] = quotaGroups([
    reported("a", "Mac mini", [active("Codex", null, [limit("weekly", 0.4, 1)])]),
    reported("b", "dev-vm", [active("Codex", null, [limit("weekly", 0.9, 1)])]),
  ], ["Codex"]);
  expect(group!.accounts).toBe(0);
  expect(group!.shared).toBe(false);
  expect(group!.windows[0]!.bars.map(bar => bar.label).sort()).toEqual(["Mac mini", "dev-vm"]);
  // A machine that does report its account count keeps it, and its bar is still the machine's.
  const [alone] = quotaGroups([reported("old", "dev-vm", [active("Codex", 1, [limit("weekly", 0.6, 4)])])], ["Codex"]);
  expect(alone!.windows[0]!.bars.map(bar => bar.label)).toEqual(["dev-vm"]);
  expect(alone!.accounts).toBe(1);
  expect(alone!.shared).toBe(false);
});

test("one listed account on several machines is not sharing when the machines report more accounts", () => {
  const shared = (name: string) => reported(name, name, [listing("Codex", 2, [{ id: "use_a", windows: [limit("weekly", 0.9, 1)] }])]);
  const [group] = quotaGroups([shared("Mac mini"), shared("dev-vm")], ["Codex"]);
  expect(group!.accounts).toBe(2);
  expect(group!.shared).toBe(false);
});

test("partial sharing is not announced as sharing", () => {
  const a = listing("Claude Code", 1, [{ id: "use_a", windows: [limit("weekly", 0.5, 1)] }]);
  const b = listing("Claude Code", 1, [{ id: "use_b", windows: [limit("weekly", 0.5, 1)] }]);
  const [group] = quotaGroups([reported("m1", "Mac mini", [a]), reported("m2", "dev-vm", [a]), reported("m3", "MacBook Pro", [b])], ["Claude Code"]);
  expect(group!.accounts).toBe(2);
  expect(group!.shared).toBe(false);
});

test("a limited account counts as 0 in the headline and is flagged", () => {
  const [group] = quotaGroups([reported("m1", "Mac mini", [listing("Claude Code", 2, [
    { id: "use_a", windows: [limit("weekly", null, 1, true)] }, { id: "use_b", windows: [limit("weekly", 0.8, 1)] },
  ])])], ["Claude Code"]);
  expect(group!.windows[0]!.limited).toBe(true);
  expect(Math.round(group!.windows[0]!.remaining! * 100)).toBe(40);
  const [all] = quotaGroups([reported("m1", "Mac mini", [listing("Claude Code", 1, [{ id: "use_a", windows: [limit("weekly", null, 1, true)] }])])], ["Claude Code"]);
  expect(all!.windows[0]!.remaining).toBe(0);
});

test("the filter and the bars number accounts the same way", () => {
  const machine = (accounts: { runtime: "claude" | "codex"; id: string }[]) => ({ usage: { v: 1 as const, accounts: accounts.map(account => ({ ...account, windows: [] })) } });
  const machines = [machine([{ runtime: "claude", id: "use_b" }, { runtime: "codex", id: "use_x" }]), machine([{ runtime: "claude", id: "use_a" }])];
  expect([...accountNumbers(machines)].map(([id, entry]) => [id, entry.n])).toEqual([["use_a", 1], ["use_b", 2], ["use_x", 1]]);
  expect(accountLabels(machines)("use_b")).toBe("Claude Code · 账号 2");
  expect(accountLabels([machine([{ runtime: "claude", id: "use_a" }])])("use_a")).toBe("账号 1");
  // A filtered view still shows an account under its own number.
  const numbers = accountNumbers(machines);
  const [group] = quotaGroups([reported("m1", "Mac mini", [listing("Claude Code", 1, [{ id: "use_b", windows: [limit("weekly", 0.5, 1)] }])])], ["Claude Code"], numbers);
  expect(group!.windows[0]!.bars.map(bar => bar.label)).toEqual(["账号 2"]);
});

test("two writers scanning the same physical sourceId deduplicate reporter count and break equal-observedAt ties deterministically", () => {
  const srcMini = "logsrc_bbbbbbbbbbbbbbbbbbbbbbbbbb";
  const srcMbp = "logsrc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const w1: RuntimeQuota = { ...listing("Codex", 1, [{ id: "use_a", windows: [limit("weekly", 0.60, 500)] }]), sourceId: srcMini };
  const w2: RuntimeQuota = { ...listing("Codex", 1, [{ id: "use_a", windows: [limit("weekly", 0.58, 500)] }]), sourceId: srcMini };
  // Same physical sourceId on two daemon entries -> NOT announced as shared across 2 machines!
  const [sameHost] = quotaGroups([
    reported("mini-a", "Mac mini", [w1]),
    reported("mini-b", "Mac mini (legacy)", [w2]),
  ], ["Codex"]);
  expect(sameHost!.accounts).toBe(1);
  expect(sameHost!.shared).toBe(false);
  expect(sameHost!.windows[0]!.bars).toHaveLength(1);
  expect(sameHost!.windows[0]!.bars[0]!.limit.remaining).toBe(0.58);

  // Reverse input order produces the exact same deterministic winner (0.58).
  const [sameHostRev] = quotaGroups([
    reported("mini-b", "Mac mini (legacy)", [w2]),
    reported("mini-a", "Mac mini", [w1]),
  ], ["Codex"]);
  expect(sameHostRev!.windows[0]!.bars[0]!.limit.remaining).toBe(0.58);

  // Two distinct physical sourceIds sharing the same canonical account -> shared === true, 1 bar!
  const mbp: RuntimeQuota = { ...listing("Codex", 1, [{ id: "use_a", windows: [limit("weekly", 0.58, 600)] }]), sourceId: srcMbp };
  const [twoHosts] = quotaGroups([
    reported("mbp", "MacBook Pro", [mbp]),
    reported("mini-a", "Mac mini", [w1]),
    reported("mini-b", "Mac mini (legacy)", [w2]),
  ], ["Codex"]);
  expect(twoHosts!.accounts).toBe(1);
  expect(twoHosts!.shared).toBe(true);
  expect(twoHosts!.machines).toEqual(["MacBook Pro", "Mac mini"]);
  expect(twoHosts!.windows[0]!.bars).toHaveLength(1);
});
