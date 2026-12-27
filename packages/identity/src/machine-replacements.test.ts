import { expect, test } from "bun:test";
import { DeviceList, deviceSigner, joinRequest, addEntry, keyActiveEntry, Keyring, revokeEntry } from "./index.ts";
import { account, ACCOUNT_KEY, ACTIVE, AT, device, fixtureEntries, mac, mini, phone, vm } from "./fixture.ts";
import { sealAccountSetting } from "./account-settings.ts";
import {
  MACHINE_REPLACEMENTS_FIELD, MachineReplacements, MAX_REPLACEMENTS, mergeReplacements, openMachineReplacements, readReplacements,
  REPLACEMENT_SKEW_MS, sealMachineReplacements, type MachineReplacement,
} from "./machine-replacements.ts";

function setup(keys = true) {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const accountKeys = new Keyring(list.account);
  if (keys) accountKeys.add(ACCOUNT_KEY);
  list.append(keyActiveEntry(list, deviceSigner(phone), "k1", AT + ACTIVE));
  return { list, accountKeys };
}
const map = (entries: Record<string, MachineReplacement>) => new Map(Object.entries(entries));
const old = vm.device;
const replaced = (at: number, more: Partial<MachineReplacement> = {}): MachineReplacement => ({ by: mini.device, at, ...more });

test("a decision is encrypted, and every other client reads it", () => {
  const ctx = setup();
  const row = sealMachineReplacements(ctx, phone, map({ [old]: replaced(AT) }), 1, AT);
  expect(row.slot).toBe("slt_3dfnwdct34rpwjyebq6n5iy2i2");
  expect(JSON.stringify(row)).not.toContain(mini.device);
  const known = new MachineReplacements(ctx);
  expect(known.receive(row)).toBe(true);
  expect(known.receive(row)).toBe(false);
  expect(known.merged(AT)).toEqual(map({ [old]: replaced(AT) }));
  // An older revision does not undo a newer one.
  expect(known.receive(sealMachineReplacements(ctx, phone, map({ [old]: { by: null, at: AT + 1 } }), 2, AT + 1))).toBe(true);
  expect(known.receive(row)).toBe(false);
  expect(known.merged(AT).get(old)).toEqual({ by: null, at: AT + 1 });
});

test("the newest decision counts on every client, in whatever order the rows arrive", () => {
  const ctx = setup();
  const rows = [
    sealMachineReplacements(ctx, phone, map({ [old]: replaced(AT + 5, { sure: true }) }), 1, AT),
    sealMachineReplacements(ctx, mac, map({ [old]: { by: null, at: AT + 9, not: [mini.device] } }), 1, AT),
  ];
  for (const order of [rows, [...rows].reverse()]) {
    const known = new MachineReplacements(ctx);
    for (const row of order) known.receive(row);
    expect(known.merged(AT + 9).get(old)).toEqual({ by: null, at: AT + 9, not: [mini.device] });
  }
  const [a, b] = [map({ [old]: replaced(AT) }), map({ [old]: replaced(AT, { sure: true }) })];
  expect(mergeReplacements([a, b], AT)).toEqual(mergeReplacements([b, a], AT));
});

test("a clock far ahead does not decide", () => {
  const maps = [map({ [old]: replaced(AT) }), map({ [old]: { by: null, at: AT + REPLACEMENT_SKEW_MS + 1 } })];
  expect(mergeReplacements(maps, AT).get(old)).toEqual(replaced(AT));
  expect(mergeReplacements(maps, AT + 1).get(old)?.by).toBeNull();
});

test("each client copies what it knows, so that removing the one that decided loses nothing", () => {
  const ctx = setup();
  const known = new MachineReplacements(ctx);
  known.receive(sealMachineReplacements(ctx, phone, map({ [old]: replaced(AT) }), 1, AT));
  const next = known.next(mac.device, known.merged(AT))!;
  expect(next).toEqual({ key: "k1", rev: 1, entries: map({ [old]: replaced(AT) }) });
  const copy = sealMachineReplacements(ctx, mac, next.entries, next.rev, AT);
  known.receive(copy);
  expect(known.next(mac.device, known.merged(AT))).toBeNull();

  ctx.list.append(revokeEntry(ctx.list, deviceSigner(mac), phone.device, AT + 20));
  const later = new MachineReplacements(ctx);
  expect(later.receive(sealMachineReplacements(setup(), phone, map({ [old]: { by: null, at: AT + 9 } }), 9, AT))).toBe(false);
  later.receive(copy);
  expect(later.merged(AT)).toEqual(map({ [old]: replaced(AT) }));
  // The removed client no longer counts for one that read it before, either.
  expect(known.merged(AT)).toEqual(map({ [old]: replaced(AT) }));
});

test("a row waits for its account key, and what was kept counts meanwhile", () => {
  const ctx = setup(false);
  const known = new MachineReplacements(ctx, map({ [old]: replaced(AT) }));
  expect(known.receive(sealMachineReplacements(setup(), phone, map({ [old]: { by: null, at: AT + 1 } }), 1, AT))).toBe(false);
  expect(known.merged(AT).get(old)?.by).toBe(mini.device);
  expect(known.next(mac.device, known.merged(AT))).toBeNull();
  ctx.accountKeys.add(ACCOUNT_KEY);
  expect(known.retryWaiting()).toBe(true);
  expect(known.merged(AT).get(old)?.by).toBeNull();
});

test("only machines of the account are copied, newest first and up to the bound", () => {
  const ctx = setup();
  const known = new MachineReplacements(ctx);
  expect(known.next(mac.device, map({ dev_unknown: replaced(AT), [phone.device]: replaced(AT) }))).toBeNull();
  const machines = Array.from({ length: MAX_REPLACEMENTS + 3 }, (_, i) => device("machine", 10 + i));
  for (const [i, one] of machines.entries()) ctx.list.append(addEntry(ctx.list, deviceSigner(phone), joinRequest(one, account.account), AT + 10 + i));
  const { entries } = known.next(mac.device, map(Object.fromEntries(machines.map((one, i) => [one.device, replaced(AT + i)]))))!;
  expect(entries.size).toBe(MAX_REPLACEMENTS);
  expect(entries.has(machines[2]!.device)).toBe(false);
  expect(entries.has(machines[3]!.device)).toBe(true);
  // The largest row still fits the bound of a setting.
  const not = Array.from({ length: 4 }, () => mini.device);
  const full = map(Object.fromEntries([...entries.keys()].map(id => [id, replaced(AT, { sure: true, not })])));
  expect(openMachineReplacements(ctx, sealMachineReplacements(ctx, mac, full, 1, AT)).entries).toEqual(full);
});

test("entries that make no sense are passed over, and forged rows are refused", () => {
  expect([...readReplacements({
    [old]: { ...replaced(AT), later: "x" }, dev_self: { by: "dev_self", at: 1 }, name: { by: null, at: 1 },
    dev_a: { by: "mini", at: 1 }, dev_b: { by: null, at: -1 }, dev_c: { by: null, at: 1, not: ["x"] }, dev_d: null, dev_e: { at: 1 },
  })]).toEqual([[old, replaced(AT)]]);
  expect(readReplacements([1]).size).toBe(0);

  const ctx = setup();
  const seal = (value: unknown, dev = phone.device, field: string = MACHINE_REPLACEMENTS_FIELD) =>
    sealAccountSetting(ctx, phone, { field, value, hlc: { wall: AT, n: 0, dev } }, "k1", ACCOUNT_KEY.secret, 1);
  expect(new MachineReplacements(ctx).receive(seal({ entries: {} }))).toBe(true);
  for (const bad of [
    seal(null), seal({ entries: [] }), seal({ entries: {} }, mac.device), seal({ entries: {} }, phone.device, "settings.device.profile"),
    { ...seal({ entries: {} }), author: mac.device },
  ]) expect(new MachineReplacements(ctx).receive(bad)).toBe(false);
  expect(() => sealMachineReplacements(ctx, mini, new Map(), 1, AT)).toThrow();
});
