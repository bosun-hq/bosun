// The account page's actions as the app's hosts build them (EnrollmentDesktop.tsx, ui/mobile/account/MobileVerified.tsx): the real
// `accountDetails` over a signed-list stand-in, through `accountActions` and `settingsAccount`, the same chain both hosts run. The
// 移除设备 menu item and dialog are drawn only while `removeDevice` is present (ui/settings/AccountPage.tsx), and no host passed it, so
// every test that handed the page its own `removeDevice` passed while the real app never offered a removal. apps/client is ignored by
// `bun test`; the page itself is driven by apps/client/Settings.test.tsx.
import { describe, expect, test } from "bun:test";
import { accountDetails } from "../../apps/client/src/enrollment/account";
import type { RemovalTarget } from "../../apps/client/src/enrollment/device-removal";
import type { ClientIdentity } from "../../apps/client/src/identity";
import { accountActions, settingsAccount } from "../../apps/client/src/ui/settings/account-model";

const ACCOUNT = "acc_" + "a".repeat(26);
const MINE = "dev_" + "b".repeat(26);
const OTHER = "dev_" + "c".repeat(26);

function fixture(removal: (target: RemovalTarget) => Promise<{ revokedSeq: number; rotation: "pending" | "complete" }>) {
  const identity = {
    account: ACCOUNT, deviceId: MINE,
    roster: () => [
      { device: MINE, role: "client", addedAt: 1_700_000_000_000, current: true },
      { device: OTHER, role: "machine", addedAt: 1_700_000_000_000, current: false },
    ],
    onChange: () => () => {},
    securityCode: () => undefined,
    checkRecoveryCode: () => false,
  } as unknown as ClientIdentity;
  const storage = { getSetting: async () => null, setSetting: async () => {} };
  return accountDetails({ identity, relay: "wss://relay.example.test/ws", storage, removeDevice: removal, signOut: async () => {} });
}

describe("the account actions both hosts build", () => {
  test("the page is offered a signed removal, and a press signs it for this account and the chosen device", async () => {
    const targets: RemovalTarget[] = [];
    const details = await fixture(async target => { targets.push(target); return { revokedSeq: 7, rotation: "pending" }; });
    const signOut = async () => {};
    const account = settingsAccount({ profile: details.profile(), roster: details.roster(), os: "macos", actions: accountActions(details, signOut) });
    expect(account.removeDevice).toBeFunction();
    expect(account.signOut).toBe(signOut);
    for (const name of ["testRecovery", "rename", "securityCode"] as const) expect(account[name]).toBeFunction();
    const machine = account.devices!.find(device => device.id === OTHER)!;
    await account.removeDevice!(machine);
    expect(targets).toEqual([{ account: ACCOUNT, device: OTHER }]);
  });

  test("a refused or interrupted removal is an outcome the page shows, never a rejection and never success", async () => {
    const details = await fixture(async () => { throw Object.assign(new Error("list_behind"), { code: "list_behind" }); });
    const account = settingsAccount({ profile: details.profile(), roster: details.roster(), os: "macos", actions: accountActions(details, async () => {}) });
    const outcome = await account.removeDevice!(account.devices![1]!);
    expect(outcome.kind).toBe("uncertain");
  });

  test("both hosts build their settings through hostAccount, which builds the actions through accountActions, so neither can drop removeDevice by composing its own", async () => {
    const text = (path: string) => Bun.file(new URL(`../../${path}`, import.meta.url)).text();
    for (const path of ["apps/client/EnrollmentDesktop.tsx", "apps/client/src/ui/mobile/account/MobileVerified.tsx"]) {
      const host = await text(path);
      expect(host).toContain("hostAccount(details");
      // The removal state lives in the host, above the account page, so leaving the page does not drop its warning.
      expect(host).toContain("removalTracker()");
      expect(host).toMatch(/hostAccount\(details, \{[^}]*\bremovals\b/);
      expect(host).not.toMatch(/testRecovery:\s*details\.testRecovery/);
      expect(host).not.toContain("accountActions(");
    }
    const composition = await text("apps/client/src/ui/settings/account-host.ts");
    expect(composition).toContain("...accountActions(details, host.signOut)");
    expect(composition).toMatch(/removals: host\.removals/);
  });
});
