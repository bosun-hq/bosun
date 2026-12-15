import { expect, test } from "bun:test";
import { filterMachineForUsage, isRuntimeUsageAllowedOnMachine, resolveUsageConsent } from "../../apps/client/src/data/usage-consent";
import type { Machine } from "../../apps/client/src/data/types";

const retired = {
  id: "old", online: false,
  machineSettings: { usageConsent: { decided: true, revision: 1, allowedRuntimes: ["codex"] } },
  usage: { accounts: [{ runtime: "codex" }], history: { days: [{ runtime: "codex" }] } },
} as unknown as Machine;

test("a retired device never restores a locally revoked runtime or reveals history during startup", () => {
  for (const pref of [ { decided: true, allowedRuntimes: [] }, { decided: true, allowedRuntimes: ["claude"] } ] as const) {
    const resolved = resolveUsageConsent([retired], { ...pref, allowedRuntimes: [...pref.allowedRuntimes] });
    expect(resolved.allowedRuntimes).toEqual([...pref.allowedRuntimes]);
    expect(filterMachineForUsage(retired, resolved).usage).toBeUndefined();
  }
  expect(filterMachineForUsage(retired, { decided: false, allowedRuntimes: [] }).usage).toBeUndefined();
});

test("both local and machine choices apply, including a newer pending denial", () => {
  const resolved = resolveUsageConsent([retired], { decided: true, allowedRuntimes: ["claude", "codex"] });
  expect(isRuntimeUsageAllowedOnMachine(retired, "claude", resolved)).toBe(false);
  expect(filterMachineForUsage(retired, resolved).usage?.accounts.length).toBe(1);
  const pending = new Map([[retired.id, { allowedRuntimes: [], minRevision: 2 }]]);
  expect(filterMachineForUsage(retired, resolved, pending).usage).toBeUndefined();
});
