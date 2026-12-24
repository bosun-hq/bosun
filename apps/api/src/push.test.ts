import { afterEach, expect, test } from "bun:test";
import { ed25519Sign, x25519PublicKey } from "@bosun/crypto";
import {
  accountKey, addEntry, createAccount, createDevice, deviceSigner, DeviceList, genesisEntry, joinRequest,
  activityRowContext, activityRowSigningBytes, signActivityKey, revokeEntry, PUSH_KEY_LEASE_MS,
  MAX_PUSH_TARGETS, type DeviceIdentity, type PushDelivery,
} from "@bosun/identity";
import { b64u, fromB64u } from "@bosun/protocol";
import { InProcessActorHost } from "./actor.ts";
import { packRows, RelayPush, type PushDeliveryResult, type PushService } from "./push.ts";
import { Store } from "./store.ts";

const stores: Store[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
const activityKey = b64u(x25519PublicKey(new Uint8Array(32).fill(17)));

async function fixture(
  deliver: (delivery: PushDelivery) => Promise<PushDeliveryResult>,
  fcm = false,
  web = false,
  apns = true,
) {
  const { keys } = createAccount();
  const phone = createDevice("client");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(phone, keys.account), 1));
  list.append(accountKey({ list, author: phone, at: 2 }).entry);
  const add = (role: "machine" | "client") => {
    const device = createDevice(role);
    list.append(addEntry(list, deviceSigner(phone), joinRequest(device, keys.account), list.entries.length + 1));
    return device;
  };
  const machine = add("machine");
  const actor = new InProcessActorHost();
  const store = new Store(":memory:");
  stores.push(store);
  const clock = { now: 100_000 };
  const state = { enabled: true, list };
  const inFlight = new Set<Promise<void>>();
  const service: PushService = {
    capabilities: { apns, fcm, web },
    deliver,
  };
  const push = new RelayPush(store, service, () => clock.now, (account, fn) => actor.run(account, () => fn(state)), work => {
    inFlight.add(work);
  });
  await push.ready;
  const send = (device: DeviceIdentity, message: Record<string, unknown>) =>
    actor.run(keys.account, () => push.handle(device.device, state, message));
  const register = (device: DeviceIdentity, notification: string | null, token?: string, key = activityKey, update: string | null = null) =>
    send(device, { v: 0, t: "push_register", notification,
      activity: token ? { token, ...signActivityKey(keys.account, device, key, clock.now) } : null, update });
  const registerFcm = (device: DeviceIdentity, token: string | null, notices: boolean, progress: boolean, at = clock.now) =>
    send(device, { v: 0, t: "push_register_fcm", token, notices,
      activity: progress ? signActivityKey(keys.account, device, activityKey, at) : null });
  const registerWeb = (device: DeviceIdentity, subscription: { endpoint: string; p256dh: string; auth: string } | null) =>
    send(device, { v: 0, t: "push_register_web", subscription });
  const row = (active = true, key = activityKey) => {
    const body = new Uint8Array(80).fill(clock.now % 251);
    const context = activityRowContext(keys.account, phone.device, key);
    const sig = ed25519Sign(machine.sign.seed, activityRowSigningBytes(context, body));
    return send(machine, { v: 0, t: "push_activity", to: phone.device, key, active, alert: false,
      at: clock.now, sealed: b64u(Buffer.concat([body, sig])) });
  };
  const notify = (n: number) =>
    send(machine, { v: 0, t: "push_notify", kind: "wake", id: b64u(new Uint8Array(32).fill(n)) });
  const settle = async () => {
    while (inFlight.size) {
      const batch = [...inFlight];
      inFlight.clear();
      await Promise.all(batch);
    }
  };
  const sweep = async (advance: number) => {
    clock.now += advance;
    await actor.run(keys.account, () => push.sweep(state));
    await settle();
  };
  const revoke = (device: DeviceIdentity) => actor.run(keys.account, async () => {
    list.append(revokeEntry(list, deviceSigner(phone), device.device, clock.now));
    await push.revoke(keys.account, device.device);
  });
  return { add, phone, machine, clock, state, push, row, register, registerFcm, registerWeb, notify, settle, sweep, revoke, send };
}

test("FCM registration shares target proofs, respects notice opt-in and sends signed terminal rows", async () => {
  const delivered: PushDelivery[] = [];
  const f = await fixture(async message => { delivered.push(message); return "accepted"; }, true);
  const other = f.add("client");
  const token = "a0";
  expect(await f.registerFcm(f.phone, token, false, true)).toMatchObject({ t: "push_registered" });
  expect(await f.registerFcm(other, token, true, false)).toMatchObject({ code: "push_token_in_use" });
  expect(await f.register(other, token)).toMatchObject({ t: "push_registered" });
  const targets = await f.send(f.machine, { v: 0, t: "push_targets" });
  expect(targets).toEqual({ v: 0, t: "push_targets_result", targets: [
    { device: f.phone.device, ...signActivityKey(f.state.list.account, f.phone, activityKey, f.clock.now) },
  ] });
  await f.notify(1);
  await f.row();
  await f.settle();
  expect(delivered.map(d => [d.provider, d.kind])).toEqual([[undefined, "wake"], ["fcm", "activity"]]);
  f.clock.now += 5_001;
  await f.row(false);
  await f.settle();
  const terminal = delivered.at(-1);
  expect(terminal).toMatchObject({ provider: "fcm", token, kind: "activity" });
  if (terminal?.kind !== "activity") throw new Error("Missing terminal snapshot");
  expect(terminal.event).toBeUndefined();
  expect(fromB64u(terminal.sealed)[1]).toBe(1);
  expect(terminal.sealed).not.toBe((delivered[1] as typeof terminal).sealed);

  const issued = f.clock.now;
  expect(await f.registerFcm(f.phone, token, true, true)).toMatchObject({ t: "push_registered" });
  expect(await f.registerFcm(f.phone, null, false, false)).toMatchObject({ t: "push_registered" });
  expect(await f.registerFcm(f.phone, token, true, true, issued)).toMatchObject({ code: "stale_push_key" });
});

test("activity packing exposes only bucket size, prioritizes alerting rows, and marks truncation", () => {
  const rows = Array.from({ length: 4 }, (_, i) => ({
    writer: `private-writer-${i}`, active: true, alert: i === 2, at: i,
    sealed: b64u(new Uint8Array(1050).fill(i + 1)),
  }));
  const payload = fromB64u(packRows(rows));
  expect(payload.length).toBe(2688);
  expect([...payload.subarray(0, 5)]).toEqual([1, 2, 4, 26, 3]);
  expect(payload.subarray(2106).every(byte => byte === 0)).toBe(true);
  expect(packRows([])).toBe(b64u(new Uint8Array(768)));
});

test("a gateway-accepted start survives refreshed rows and key leases until an inactive transition", async () => {
  const deliveries: PushDelivery[] = [];
  const f = await fixture(async delivery => { deliveries.push(delivery); return "accepted"; });
  await f.register(f.phone, null, "11");
  await f.row();
  await f.settle();
  f.clock.now += 120_001;
  await f.row();
  await f.register(f.phone, "22", "33");
  const rotated = b64u(x25519PublicKey(new Uint8Array(32).fill(23)));
  f.clock.now++;
  await f.register(f.phone, "22", "44", rotated);
  await f.sweep(1_000);
  await f.row(true, rotated);
  await f.sweep(150_000);
  expect(deliveries).toHaveLength(1);

  await f.row(false, rotated);
  f.clock.now += 1;
  await f.row(true, rotated);
  await f.settle();
  expect(deliveries.map(delivery => delivery.kind === "activity" && delivery.event)).toEqual(["start", "start"]);
});

test("an acknowledged end permits a new start when another run arrived while it was in flight", async () => {
  const events: string[] = [];
  const endAcknowledged = Promise.withResolvers<"accepted">();
  const f = await fixture(async delivery => {
    if (delivery.kind !== "activity" || delivery.provider) throw new Error("Unexpected delivery");
    events.push(delivery.event);
    return delivery.event === "end" ? endAcknowledged.promise : "accepted";
  });
  await f.register(f.phone, null, "11");
  await f.row();
  await f.settle();
  f.clock.now += 6_000;
  await f.register(f.phone, null, "11", activityKey, "22");
  await f.settle();

  f.clock.now += 6_000;
  await f.row(false);
  f.clock.now++;
  await f.row(true);
  expect(events).toEqual(["start", "update", "end"]);
  endAcknowledged.resolve("accepted");
  await f.settle();
  await f.sweep(6_000);
  expect(events).toEqual(["start", "update", "end", "start"]);
});

test("ambiguous starts wait for an update token; definite rate limits use Retry-After", async () => {
  const deliveries: PushDelivery[] = [];
  const f = await fixture(async delivery => {
    deliveries.push(delivery);
    return deliveries.length === 1 ? { retryAfterMs: 30_000 } : "retry";
  });
  await f.register(f.phone, null, "11");
  await f.row();
  await f.settle();
  await f.sweep(29_999);
  expect(deliveries).toHaveLength(1);
  await f.sweep(1);
  await f.sweep(119_999);
  expect(deliveries).toHaveLength(2);
  await f.sweep(1);
  f.clock.now += 100_000;
  await f.row();
  await f.sweep(150_000);
  expect(deliveries).toHaveLength(3);
});

test("wake retries are bounded per recipient and independent of the durable event dedupe", async () => {
  const deliveries: string[] = [];
  const f = await fixture(async delivery => {
    const token = delivery.provider === "web" ? delivery.endpoint : delivery.token;
    deliveries.push(token);
    return token === "22" ? "accepted" : { retryAfterMs: 30_000 };
  });
  await f.register(f.phone, "11");
  await f.register(f.add("client"), "22");
  await f.notify(1);
  await f.settle();
  await f.notify(1);
  await f.sweep(29_999);
  expect(deliveries.filter(token => token === "11")).toHaveLength(1);
  await f.sweep(1);
  await f.sweep(30_000);
  await f.sweep(30_000);
  expect(deliveries.filter(token => token === "11")).toHaveLength(3);
  expect(deliveries.filter(token => token === "22")).toHaveLength(1);
});

test("the next attempt checks both devices, account status and token rotation", async () => {
  for (const change of ["writer", "recipient", "account", "token"] as const) {
    const deliveries: string[] = [];
    const f = await fixture(async delivery => {
      deliveries.push(delivery.provider === "web" ? delivery.endpoint : delivery.token);
      return "retry";
    });
    const recipient = f.add("client");
    await f.register(recipient, "11");
    await f.notify(1);
    await f.settle();
    if (change === "writer") await f.revoke(f.machine);
    if (change === "recipient") await f.revoke(recipient);
    if (change === "account") f.state.enabled = false;
    if (change === "token") {
      await f.register(recipient, "22");
      await f.register(recipient, "11");
    }
    await f.sweep(10_000);
    expect(deliveries).toEqual(["11"]);
  }
});

test("a late invalid-token response cannot clear a token rotated away and back", async () => {
  for (const kind of ["wake", "activity"] as const) {
    const failure = Promise.withResolvers<"invalid_token">();
    const deliveries: string[] = [];
    const f = await fixture(async delivery => {
      deliveries.push(delivery.provider === "web" ? delivery.endpoint : delivery.token);
      return deliveries.length === 1 ? failure.promise : "accepted";
    });
    const register = (token: string) => kind === "wake" ? f.register(f.phone, token) : f.register(f.phone, null, token);
    await register("11");
    if (kind === "wake") await f.notify(1);
    else await f.row();

    f.clock.now++;
    await register("22");
    f.clock.now++;
    await register("11");
    failure.resolve("invalid_token");
    await f.settle();

    if (kind === "wake") await f.notify(2);
    await f.sweep(5_000);
    expect(deliveries).toEqual(["11", "11"]);
  }
});

test("an expired activity-only registration cannot renew into a full account", async () => {
  const f = await fixture(async () => "accepted");
  expect(await f.register(f.phone, null, "ff")).toMatchObject({ t: "push_registered" });
  f.clock.now += PUSH_KEY_LEASE_MS;
  for (let i = 0; i < MAX_PUSH_TARGETS; i++) {
    const token = i.toString(16).padStart(2, "0");
    expect(await f.register(f.add("client"), token)).toMatchObject({ t: "push_registered" });
  }
  expect(await f.register(f.phone, null, "ff")).toMatchObject({ code: "push_limit" });
  expect(await f.register(f.phone, "fe")).toMatchObject({ code: "push_limit" });
});

test("web push registration enforces gating, roles, ownership, SSRF validation, wake delivery, and invalid_token cleanup", async () => {
  const endpoint = "https://updates.push.services.mozilla.com/wpush/v2/sub-alpha";
  const p256dh = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
  const auth = "BTBZMqHH6r4Tts7J_aSIgg";

  // Disabled by default -> unknown_type
  const disabled = await fixture(async () => "accepted", false, false);
  expect(await disabled.registerWeb(disabled.phone, { endpoint, p256dh, auth })).toMatchObject({ code: "unknown_type" });

  // Enabled -> client-only, strict validation, endpoint ownership, wake + account push delivery, invalid_token eviction
  const delivered: PushDelivery[] = [];
  let gatewayOutcome: "accepted" | "invalid_token" = "accepted";
  const f = await fixture(async delivery => {
    delivered.push(delivery);
    return gatewayOutcome;
  }, false, true);
  const other = f.add("client");

  // Machine cannot register
  expect(await f.registerWeb(f.machine, { endpoint, p256dh, auth })).toMatchObject({ code: "not_client" });

  // Invalid shapes & SSRF endpoints rejected
  expect(await f.send(f.phone, { v: 0, t: "push_register_web", subscription: { endpoint, p256dh, auth, extra: 1 } })).toMatchObject({ code: "invalid" });
  expect(await f.registerWeb(f.phone, { endpoint: "https://127.0.0.1/push", p256dh, auth })).toMatchObject({ code: "invalid" });
  expect(await f.registerWeb(f.phone, { endpoint: "http://updates.push.services.mozilla.com/push", p256dh, auth })).toMatchObject({ code: "invalid" });
  expect(await f.registerWeb(f.phone, { endpoint, p256dh: "bad", auth })).toMatchObject({ code: "invalid" });
  expect(await f.registerWeb(f.phone, { endpoint, p256dh, auth: "short" })).toMatchObject({ code: "invalid" });

  // Valid register & ownership enforcement
  expect(await f.registerWeb(f.phone, { endpoint, p256dh, auth })).toMatchObject({ t: "push_registered", changed: false });
  expect(await f.registerWeb(other, { endpoint, p256dh, auth })).toMatchObject({ code: "push_token_in_use" });
  expect(await f.push.hasNotificationTargets(f.state.list.account, f.state.list)).toBe(true);

  // Machine push_notify + account notifyAccountClients both deliver with provider: "web"
  await f.notify(1);
  await f.push.notifyAccountClients(f.state.list.account, f.state.list, "device_join", other.device);
  await f.settle();
  expect(delivered).toEqual([
    { provider: "web", endpoint, p256dh, auth, kind: "wake" },
    { provider: "web", endpoint, p256dh, auth, kind: "device_join" },
  ]);

  // 410 / invalid_token clears subscription and releases endpoint ownership
  gatewayOutcome = "invalid_token";
  await f.notify(2);
  await f.settle();
  expect(await f.push.hasNotificationTargets(f.state.list.account, f.state.list)).toBe(false);
  expect(await f.registerWeb(other, { endpoint, p256dh, auth })).toMatchObject({ t: "push_registered" });

  // Unregister with subscription: null clears target and releases endpoint
  expect(await f.registerWeb(other, null)).toMatchObject({ t: "push_registered" });
  expect(await f.push.hasNotificationTargets(f.state.list.account, f.state.list)).toBe(false);
  expect(await f.registerWeb(f.phone, { endpoint, p256dh, auth })).toMatchObject({ t: "push_registered" });
});

