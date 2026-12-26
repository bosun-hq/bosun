import { afterEach, describe, expect, test } from "bun:test";
import { closeSessions, createAccountHarness, settle, until, type Wire } from "./live-session-account.fixture.ts";
import { createDevice } from "@bosun/identity";
import { MemoryLocalStore } from "./index.ts";

afterEach(closeSessions);

async function withThread() {
  const h = await createAccountHarness();
  h.header();
  h.append(h.text("a1", "one"));
  h.rotate();
  h.append(h.text("a2", "two"));
  return h;
}
const grantsTo = (h: Awaited<ReturnType<typeof withThread>>) =>
  h.received.flatMap(({ msg }) => msg.t === "grant" ? [String(msg.to)] : []).sort();

describe("removing a device from the account", () => {
  test("a machine loses the next account key, and its thread stays readable up to its end", async () => {
    const h = await withThread();
    const session = await h.connect(h.phone);
    await until(() => h.items(session).length === 2);
    expect(await session.removeDevice(h.machine.device)).toEqual({ kind: "done" });
    expect(h.list.get(h.machine.device)?.revokedSeq).toBeDefined();
    expect(h.list.cutoff(h.machine.device, h.thread)).toMatchObject({ epoch: 1, seq: 2 });
    expect(h.list.accountKeyPublicationSuspended).toBe(false);
    expect(grantsTo(h)).toEqual([h.phone.device, h.laptop.device, h.list.account].sort());
    await until(() => session.devices().find(d => d.device === h.machine.device)?.revokedAt !== undefined);

    const fresh = await h.connect(h.laptop);
    await until(() => h.items(fresh).length === 2);
    expect(fresh.thread(h.thread)!.summary.location.machineRemoved).toBe(true);
  });

  test("a removed machine leaves the open page at once, on the device that removed it and on another", async () => {
    const h = await withThread();
    const session = await h.connect(h.phone);
    const other = await h.connect(h.laptop);
    await until(() => h.items(session).length === 2 && h.items(other).length === 2);
    h.announce({ name: "Mac mini" });
    await until(() => session.machines().length === 1 && other.machines().length === 1);
    let told = 0;
    session.subscribe(() => { if (session.machines().length === 0) told += 1; });

    expect(await session.removeDevice(h.machine.device)).toEqual({ kind: "done" });
    expect(session.machines()).toEqual([]);
    expect(told).toBeGreaterThan(0);
    expect(session.thread(h.thread)!.summary.location.machineRemoved).toBe(true);
    await until(() => other.machines().length === 0);
    expect(other.devices().find(d => d.device === h.machine.device)?.revokedAt).toBeDefined();
  });

  test("an entry of the device list that got lost is asked for, instead of holding back the removal", async () => {
    const h = await withThread();
    const session = await h.connect(h.phone);
    await until(() => h.items(session).length === 2);
    h.announce({ name: "Mac mini" });
    await until(() => session.machines().length === 1);
    h.addDevice(createDevice("client"));
    h.broadcast(h.removeMachine());
    await until(() => session.machines().length === 0);
  });

  test("a client is removed without a cutoff", async () => {
    const h = await withThread();
    const session = await h.connect(h.phone);
    await until(() => h.items(session).length === 2);
    expect(await session.removeDevice(h.laptop.device)).toEqual({ kind: "done" });
    expect(h.list.isActive(h.laptop.device)).toBe(false);
    expect(grantsTo(h)).toEqual([h.phone.device, h.machine.device, h.list.account].sort());
  });

  test("a device that was removed, or is unknown, is refused before anything is signed", async () => {
    const h = await withThread();
    const session = await h.connect(h.phone);
    await until(() => h.items(session).length === 2);
    expect(await session.removeDevice("dev_unknown")).toMatchObject({ kind: "refused", retry: false });
    h.drop();
    expect(await session.removeDevice(h.machine.device)).toMatchObject({ kind: "refused", retry: true });
    expect(h.received.some(({ msg }) => msg.t === "dev")).toBe(false);
  });

  test("a refused append is not reported as a removal, and the next try works", async () => {
    const h = await withThread();
    const session = await h.connect(h.phone);
    await until(() => h.items(session).length === 2);
    h.refuseAppend = "rate_limited";
    expect(await session.removeDevice(h.machine.device)).toEqual({ kind: "uncertain" });
    expect(h.list.isActive(h.machine.device)).toBe(true);
    h.refuseAppend = undefined;
    expect(await session.removeDevice(h.machine.device)).toEqual({ kind: "done" });
  });

  test("a removal that lost its connection is finished after a restart", async () => {
    const h = await withThread();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => h.items(session).length === 2);
    h.refuseAppend = "rate_limited";
    await session.removeDevice(h.machine.device);
    session.close();
    h.refuseAppend = undefined;
    await h.connect(h.phone, store);
    await until(() => h.list.get(h.machine.device)?.revokedSeq !== undefined && !h.list.accountKeyPublicationSuspended);
  });

  test("a client finishes the key change that the removing device left undone", async () => {
    const h = await withThread();
    h.removeMachine();
    expect(h.list.accountKeyPublicationSuspended).toBe(true);
    await h.connect(h.phone);
    await until(() => !h.list.accountKeyPublicationSuspended);
    await settle();
    expect(h.received.filter(({ msg }: { msg: Wire }) => msg.t === "dev" && msg.op === "key")).toHaveLength(1);
  });
});
