// What the account page is told when a signed device removal runs, over the real DeviceRemoval and a signed device list (the fixture of
// client-device-removal.test.ts): a finished removal is `done`, a stop before anything was signed is `refused` with its reason, and a lost
// reply is `uncertain`, never success. Both account pages (desktop and phone) show these outcomes (ui/settings/removal-model.ts).
import { expect, test } from "bun:test";
import {
  accountKey, addEntry, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, keyActiveEntry,
  revokeEntry, type DeviceEntry, type GrantEnvelope, verifyGrant,
} from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { DeviceRemoval, type DeviceRemovalOptions } from "../../apps/client/src/enrollment/device-removal";
import { EnrollmentFailure } from "../../apps/client/src/enrollment/adapter";
import { behindText, lostText, refusalText, removalFailureLine, removalOutcome, stillListedText } from "../../apps/client/src/enrollment/removal-outcome";
import { REMOVING, removalLines, removalStateOf } from "../../apps/client/src/ui/settings/removal-model";

function fixture() {
  const { keys } = createAccount();
  const client = createDevice("client");
  const peer = createDevice("client");
  const survivor = createDevice("client");
  const machine = createDevice("machine");
  const account = keys.account;
  const list = new DeviceList(account);
  const signer = deviceSigner(client);
  list.append(genesisEntry(keys, joinRequest(client, account), 1));
  for (const device of [peer, machine]) list.append(addEntry(list, signer, joinRequest(device, account), 2));
  const first = accountKey({ list, author: client, at: 3 });
  list.append(first.entry);
  list.append(keyActiveEntry(list, signer, "k1", 4));
  first.material.secret.fill(0);
  const local = DeviceList.verify(list.entries, { account });
  const storage = new Map<string, string>();
  const grants = new Map<string, GrantEnvelope>();
  let beforeAppend = (_entry: DeviceEntry) => {};
  let afterAppend = (_entry: DeviceEntry) => {};
  const options: DeviceRemovalOptions = {
    account, device: client, now: () => 100,
    trustedList: () => local,
    observe: async entry => { local.appendFromRelay(entry); },
    cutoff: async (_writer, sign) => sign([]),
    vault: {
      async get(slot) { return storage.get(slot) ?? null; },
      async set(slot, value) { storage.set(slot, value); },
      async delete(slot) { storage.delete(slot); },
    },
    async connect() {
      return {
        close() {},
        async devices() { return { entries: [...list.entries], head: list.checkpoint() }; },
        async append(entry) {
          expect(storage.size).toBe(1);
          beforeAppend(entry);
          list.append(entry, { checkKeyActivation(key) {
            for (const to of [account, ...list.active().map(device => device.device)]) {
              expect([...grants.values()].some(grant => grant.to === to && grant.key === key)).toBe(true);
            }
          } });
          afterAppend(entry);
        },
        async grant(grant) {
          verifyGrant(list, grant, { activeSealer: true });
          expect(grant.to === account || list.isActive(grant.to)).toBe(true);
          grants.set(`${grant.key}/${grant.to}/${grant.author}`, grant);
        },
        async grants() { return [...grants.values()].filter(grant => grant.to === client.device); },
      };
    },
  };
  return {
    account, client, peer, survivor, machine, list, local, options, grants, storage,
    beforeAppend: (callback: typeof beforeAppend) => { beforeAppend = callback; },
    onAppend: (callback: typeof afterAppend) => { afterAppend = callback; },
  };
}

const run = async (f: ReturnType<typeof fixture>, device: string) => {
  const removal = new DeviceRemoval(f.options);
  try { return await removalOutcome(() => removal.remove({ account: f.account, device }), { device: f.client.device, active: !f.local.get(f.client.device)?.revokedSeq }); }
  finally { await removal.close(); }
};

test("a verified removal is done, and the signed list is what lists the device removed", async () => {
  const f = fixture();
  expect(await run(f, f.peer.device)).toEqual({ kind: "done", rotation: "complete" });
  expect(f.local.isActive(f.peer.device)).toBe(false);
  // Done keeps the row 正在移除… until the roster says so: the state is pending, never 已移除 by itself.
  expect(removalStateOf({ kind: "done", rotation: "complete" })).toEqual({ state: "pending" });
});

test("a forked device list is refused with what to do, and asking again returns the same answer", async () => {
  const f = fixture();
  f.local.requireOpen = () => { throw new ProtocolError("fork", "sensitive operations are paused: a device list fork was detected"); };
  const outcome = await run(f, f.peer.device);
  expect(outcome).toEqual({ kind: "refused", reason: "fork", text: refusalText.fork, retry: false });
  expect(refusalText.fork).toContain("恢复码");
  expect(refusalText.fork).not.toMatch(/没有移除|未移除/);
  expect(await run(f, f.peer.device)).toEqual(outcome);
  expect(f.list.isActive(f.peer.device)).toBe(true);
  expect(removalStateOf(outcome)).toEqual({ state: "failed", text: `移除未完成：${refusalText.fork}`, retry: false });
});

test("a second removal while one is pending says removal_pending, and asking again after the first finishes succeeds", async () => {
  const f = fixture();
  f.onAppend(entry => { if (entry.op === "revoke") throw new Error("Lost revoke response"); });
  // The first one's reply is lost: it may have taken effect, and its journal holds the target.
  expect(await run(f, f.peer.device)).toEqual({ kind: "uncertain", text: lostText });
  f.onAppend(() => {});
  const second = await run(f, f.machine.device);
  expect(second).toEqual({ kind: "refused", reason: "removal_pending", text: refusalText.removal_pending, retry: true });
  expect(f.list.isActive(f.machine.device)).toBe(true);
  // Retrying the uncertain one resumes the same removal from the journal and finishes it.
  expect(await run(f, f.peer.device)).toEqual({ kind: "done", rotation: "complete" });
  expect(f.local.isActive(f.peer.device)).toBe(false);
});

test("a machine whose written history cannot be cut off is refused, with nothing signed", async () => {
  const f = fixture();
  f.options.cutoff = async (_writer, sign) => sign([{ thread: "unavailable", epoch: 1, seq: 1, hash: "", keys: [] }]);
  expect(await run(f, f.machine.device)).toEqual({ kind: "refused", reason: "cutoff_unrepresentable", text: refusalText.cutoff_unrepresentable, retry: true });
  expect(f.list.isActive(f.machine.device)).toBe(true);
});

test("a lost reply and a list that is behind are uncertain, and never success", async () => {
  const f = fixture();
  f.onAppend(entry => { if (entry.op === "revoke") throw new Error("Lost revoke response"); });
  const lost = await run(f, f.peer.device);
  expect(lost).toEqual({ kind: "uncertain", text: lostText });
  expect(removalFailureLine(lost as never)).toBe(`移除未确认：${lostText}`);
  expect(await removalOutcome(async () => { throw new ProtocolError("list_behind", "behind"); })).toEqual({ kind: "uncertain", text: behindText });
  // Nothing promises an automatic retry: the first refresh can fail before any journal exists.
  expect(behindText).not.toContain("自动");
  expect(await removalOutcome(async () => { throw new TypeError("network"); })).toEqual({ kind: "uncertain", text: lostText });
  expect(stillListedText).toContain("设备列表");
});

test("the signing device's own standing is never read as a missing target, and a missing target is", async () => {
  const f = fixture();
  // This device was revoked or is not a client: requireActive(self, "client") names it, in any of its three codes.
  for (const code of ["revoked_device", "not_client", "unknown_device"]) {
    const outcome = await removalOutcome(async () => { throw new ProtocolError(code, `${f.client.device} is a problem`); }, { device: f.client.device, active: true });
    expect(outcome).toEqual({ kind: "refused", reason: "this_device", text: refusalText.this_device, retry: false });
  }
  expect(await removalOutcome(async () => { throw new ProtocolError("revoked_device", "x"); }, { device: f.client.device, active: true })).toMatchObject({ reason: "this_device" });
  // The target missing from the list is its own answer.
  expect(await removalOutcome(async () => { throw new ProtocolError("unknown_device", `${f.peer.device} is not in the device list`); }, { device: f.client.device, active: true }))
    .toEqual({ kind: "refused", reason: "not_target", text: refusalText.not_target, retry: false });
  expect(refusalText.this_device).not.toContain("没有这个设备");
  // The real path: this device revoked in its own trusted list.
  f.list.append(revokeEntry(f.list, deviceSigner(f.peer), f.client.device, 50, []));
  f.local.appendFromRelay(f.list.entries[f.list.entries.length - 1]!);
  expect(await run(f, f.machine.device)).toMatchObject({ kind: "refused", reason: "this_device" });
});

test("a closed enrollment is a refusal that does not blame the relay", async () => {
  const outcome = await removalOutcome(async () => { throw new EnrollmentFailure("unavailable"); });
  expect(outcome).toMatchObject({ kind: "refused", reason: "unavailable", retry: true });
  expect(refusalText.unavailable).not.toContain("中继");
  expect(await removalOutcome(async () => { throw new ProtocolError("wrong_account", "x"); })).toMatchObject({ reason: "wrong_account", retry: false });
});

test("the confirmation's lines are the board's: the thread line with a count as is, without one the shortest honest variant, none for a client", () => {
  expect(removalLines({ name: "demo-linux", kind: "machine" as const, writtenThreads: 6 })).toEqual([
    "demo-linux 将立即断开，之后的新内容它无法解密", "它已经下载的旧内容不会被重新加密", "它写入的 6 个线程将变为只读", "相关会话密钥会自动轮换",
  ]);
  expect(removalLines({ name: "demo-linux", kind: "machine" as const })).toContain("它写入的线程将变为只读");
  const client = removalLines({ name: "iPhone", kind: "client" as const });
  expect(client.join("\n")).not.toContain("写入");
  expect(client).toEqual(["iPhone 将立即断开，之后的新内容它无法解密", "它已经下载的旧内容不会被重新加密", "相关会话密钥会自动轮换"]);
  expect(REMOVING).toBe("正在移除…");
});
