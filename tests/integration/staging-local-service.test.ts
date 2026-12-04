import { expect, test } from "bun:test";
import { stagingLocalService } from "../../apps/client/src/enrollment/staging-local-service";

const device = `dev_${"a".repeat(26)}`;

test("the port exposes a terminal service failure for explicit repair", async () => {
  const service = stagingLocalService({
    account: `acc_${"a".repeat(26)}`, signal: new AbortController().signal, authorize() {},
    async online() { return false; },
    async run() { return JSON.stringify({ state: "broken" }); },
    pairing: { async prepareMachine() { throw new Error("unexpected pairing"); } },
  });
  expect(await service.status()).toEqual({ state: "broken" });
});

test.each([true, false])("local install approves only the installed machine identity (%s)", async matches => {
  let approved = false;
  let closed = false;
  const statuses: string[] = [];
  const service = stagingLocalService({
    account: `acc_${"a".repeat(26)}`, signal: new AbortController().signal, authorize() {},
    async online() { return true; },
    async run(request) {
      const { action } = JSON.parse(request);
      expect(action).toBe(approved ? "status" : "install");
      return JSON.stringify({ state: "ready", device, paired: approved });
    },
    pairing: { async prepareMachine(pairing) {
      expect(pairing).toEqual({ transport: "local" });
      return {
        role: "machine", device: matches ? device : `dev_${"b".repeat(26)}`, name: "fixture", platform: "macos", transport: "local",
        async confirm() { approved = true; }, close() { closed = true; },
      };
    } },
  });
  service.subscribe(event => statuses.push(event.state));
  expect(await service.install({ pairingConsent: service.authorizePairing() })).toEqual(matches ? { state: "ready", device, paired: true } : { state: "error", code: "pairing_failed" });
  expect(approved).toBe(matches);
  expect(closed).toBe(true);
  expect(statuses).toEqual(["checking_bundle", "installing", "pairing", matches ? "ready" : "error"]);
});

test("startup and retries cannot append without a fresh account-scoped pairing action", async () => {
  let appends = 0;
  const host = (account: string) => stagingLocalService({
    account, signal: new AbortController().signal, authorize() {},
    async online() { return true; },
    async run() { return JSON.stringify({ state: "ready", device, paired: false }); },
    pairing: { async prepareMachine() {
      return { role: "machine", device, name: "fixture", platform: "macos", transport: "local",
        async confirm() { appends++; throw new Error("lost reply"); }, close() {} };
    } },
  });
  const service = host(`acc_${"a".repeat(26)}`);
  const other = host(`acc_${"b".repeat(26)}`);
  await service.update();
  await service.install();
  expect(appends).toBe(0);
  const pairingConsent = service.authorizePairing();
  await other.install({ pairingConsent });
  expect(appends).toBe(0);
  await service.install({ pairingConsent });
  await service.install({ pairingConsent });
  await service.install();
  expect(appends).toBe(1);
});

test("retains activation pending until verified presence and reflects disconnection", async () => {
  let online = false;
  let changed = () => {};
  const service = stagingLocalService({
    account: `acc_${"a".repeat(26)}`, signal: new AbortController().signal, authorize() {},
    async online() { return online; },
    watchPresence(listener: () => void) { changed = listener; return () => {}; },
    async run() { return JSON.stringify({ state: "ready", device, paired: true }); },
    pairing: { async prepareMachine() { throw new Error("unexpected pairing"); } },
  });
  expect(await service.status()).toEqual({ state: "activation_pending", device });
  online = true;
  changed();
  await Bun.sleep(0);
  expect(service.snapshot()).toEqual({ state: "ready", device, paired: true });
  online = false;
  changed();
  await Bun.sleep(0);
  expect(service.snapshot()).toEqual({ state: "activation_pending", device });
});
