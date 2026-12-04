import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs"; // Bun has no temporary-directory API.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalize, ed25519Verify } from "@bosun/crypto";
import {
  accountKey, addEntry, buildRecoveryRotationSupport, buildRecoveryRotationSupportRequest, createAccount, createDevice, createRecoveryReplacement,
  DeviceList, deviceSigner, entryHash, genesisEntry, joinRequest, keyActiveEntry, recoveryAuthV1Digest,
  verifyRecoveryRotationSupport, verifyRecoveryRotationSupportRequest, type DeviceEntry, type RecoveryRotationSupportRequest,
} from "@bosun/identity";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";
import { testAccountAuth } from "../../apps/account/src/access-fixture";
import { initializeRecoveryCheckpointLedger } from "../../apps/account/src/recovery-checkpoints";
import { startRelay } from "../../apps/account/src/server";
import { eraseMaterials, recoverJoinedDevice } from "../../apps/client/src/enrollment/joined-device";
import { provisioningRelay, recoveryRotationReceipt, type EnrollmentSocket, type RecoveryRotationSession } from "../../apps/client/src/enrollment/provisioning-relay";
import { bindRecoveryAuthorization, recoveryRotation } from "../../apps/client/src/enrollment/recovery-rotation";

const signal = new AbortController().signal;
const origin = "wss://account.example.test";
const at = 1_800_000_000_000;

function fixture() {
  const original = createAccount();
  const { account } = original.keys;
  const device = createDevice("client");
  const genesis = genesisEntry(original.keys, joinRequest(device, account), at);
  const remote = DeviceList.verify([genesis], { account });
  let journal: string | null = null;
  let commits = 0;
  const authorization: RecoveryRotationSession = {
    account, signedInAt: at, supported: true,
    async commit() { throw new Error("fixture transport did not receive commit behavior"); },
  };
  const newPort = () => recoveryRotation({
    account, device, relay: origin + "/ws", now: () => at,
    trustedList: () => DeviceList.verify([genesis], { account }),
    journal: {
      async read() { return journal; },
      async save(durable) { journal = durable; },
      async clear() { journal = null; },
    },
    async connect(): Promise<EnrollmentSocket> {
      return {
        close() {},
        async devices() { return { entries: remote.entries, head: remote.checkpoint() }; },
        async grants() { return []; },
        async append() { throw new Error("wrong commit path"); },
        async grant() { throw new Error("unexpected grant"); },
        async collectRecoverySupport(list) {
          const request = buildRecoveryRotationSupportRequest(list, device, { expiresAt: at + 30_000 });
          return [buildRecoveryRotationSupport(list, device, request)];
        },
      };
    },
  });
  return {
    account, original, authorization, remote, newPort,
    journal: () => journal,
    commits: () => commits,
    append(entry: DeviceEntry) {
      commits++;
      remote.append(entry);
      return { head: { seq: entry.seq, hash: b64u(entryHash(entry)) }, duplicate: false };
    },
  };
}

test("recovery preparation requires the full replacement and reconciles a lost receipt without writing either code", async () => {
  const f = fixture();
  const port = f.newPort();
  try {
    const preparation = await port.prepare(f.original.recoveryCode, {
      ...f.authorization,
      async commit(entry) {
        f.append(entry);
        throw new ProtocolError("network", "fixture lost the response");
      },
    }, signal);
    const replacement = preparation.code;
    expect(replacement.startsWith("B1-")).toBeTrue();
    expect(f.journal()).toBeNull();
    await expect(preparation.confirm(f.original.recoveryCode, signal)).rejects.toHaveProperty("code", "bad_recovery_code");
    expect(f.commits()).toBe(0);
    expect(await preparation.confirm(replacement, signal)).toBe("committed");
    expect(preparation.code).toBe("");
    expect(f.commits()).toBe(1);
    expect(f.remote.recoveryGeneration).toBe(1);
    expect(f.journal()).toBeNull();
  } finally { port.close(); }
});

test("restart preserves the public-only pending entry until both codes and explicit resume agree", async () => {
  const f = fixture();
  const first = f.newPort();
  const prepared = await first.prepare(f.original.recoveryCode, {
    ...f.authorization,
    async commit() { throw new ProtocolError("network", "fixture never reached the account service"); },
  }, signal);
  const replacement = prepared.code;
  await expect(prepared.confirm(replacement, signal)).rejects.toHaveProperty("code", "network");
  const durable = f.journal()!;
  expect(durable.includes(replacement) || durable.includes(f.original.recoveryCode)).toBeFalse();
  expect(JSON.parse(durable).entry.op).toBe("recovery_rotate");
  first.close();

  const restarted = f.newPort();
  try {
    expect(await restarted.pending(signal)).toBe("pending");
    expect(f.commits()).toBe(0);
    await expect(restarted.resume({ replacementCode: replacement }, signal)).rejects.toHaveProperty("code", "bad_recovery_code");
    expect(f.journal() === durable).toBeTrue();
    const result = await restarted.resume({
      currentCode: f.original.recoveryCode,
      replacementCode: replacement,
      authorization: {
        ...f.authorization,
        async commit(entry) {
          expect(canonicalize(entry) === canonicalize(JSON.parse(durable).entry)).toBeTrue();
          return f.append(entry);
        },
      },
    }, signal);
    expect(result).toBe("committed");
    expect(f.commits()).toBe(1);
    expect(f.journal()).toBeNull();
  } finally { restarted.close(); }
});

test("B1 recovery refuses an unversioned challenge and never sends a legacy proof", async () => {
  const { keys: legacy } = createAccount();
  const { keys } = createRecoveryReplacement(legacy.account);
  const sent: Record<string, unknown>[] = [];
  const socket = {
    readyState: 1,
    onmessage: (_event: { data: string }) => {},
    close() {},
    send(text: string) {
      sent.push(JSON.parse(text));
      queueMicrotask(() => socket.onmessage({
        data: JSON.stringify({ v: 0, t: "challenge", relay: origin, at, nonce: b64u(new Uint8Array(32)) }),
      }));
    },
  };
  const relay = provisioningRelay(origin + "/ws", fetch, () => socket as unknown as WebSocket);
  try {
    await expect(relay.connect(keys.account, keys, signal)).rejects.toHaveProperty("code", "recovery_upgrade_required");
    expect(sent.map(({ t, recoveryRotationV1 }) => [t, recoveryRotationV1])).toEqual([["hello", true]]);
  } finally {
    for (const account of [legacy, keys]) {
      account.root.seed.fill(0);
      account.rbox.secretKey.fill(0);
    }
  }
});

test("B1 recovery echoes and signs the declared generation in its separate challenge domain", async () => {
  const { keys: legacy } = createAccount();
  const { keys } = createRecoveryReplacement(legacy.account);
  const nonce = b64u(new Uint8Array(32));
  const sent: Record<string, unknown>[] = [];
  const socket = {
    readyState: 1,
    onmessage: (_event: { data: string }) => {},
    close() {},
    send(text: string) {
      const raw = JSON.parse(text);
      sent.push(raw);
      const answer = raw.t === "hello" ? { t: "challenge", relay: origin, at, nonce, generation: 2 }
        : { t: "welcome", device: keys.account };
      queueMicrotask(() => socket.onmessage({ data: JSON.stringify({ v: 0, ...answer }) }));
    },
  };
  const relay = provisioningRelay(origin + "/ws", fetch, () => socket as unknown as WebSocket);
  try {
    const enrolled = await relay.connect(keys.account, keys, signal);
    expect(enrolled.recoveryGeneration).toBe(2);
    expect(sent[1]).toMatchObject({ t: "auth", generation: 2 });
    const digest = recoveryAuthV1Digest({ relay: origin, account: keys.account, at, nonce, generation: 2 });
    expect(ed25519Verify(keys.root.publicKey, digest, fromB64u(String(sent[1]?.sig)))).toBeTrue();
    enrolled.close();
  } finally {
    for (const account of [legacy, keys]) {
      account.root.seed.fill(0);
      account.rbox.secretKey.fill(0);
    }
  }
});

test("the requesting client verifies every device's signed support and sends its own response on the same socket", async () => {
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const list = DeviceList.verify([genesisEntry(keys, joinRequest(client, keys.account), at)], { account: keys.account });
  list.append(addEntry(list, deviceSigner(client), joinRequest(machine, keys.account), at));
  let challenge: RecoveryRotationSupportRequest | undefined;
  let acknowledged = false;
  const socket = {
    readyState: 1,
    onmessage: (_event: { data: string }) => {},
    close() {},
    send(text: string) {
      const raw = JSON.parse(text);
      const receive = (message: Record<string, unknown>) =>
        queueMicrotask(() => socket.onmessage({ data: JSON.stringify({ v: 0, ...message }) }));
      if (raw.t === "hello") receive({ t: "challenge", relay: origin, at, nonce: b64u(new Uint8Array(32)) });
      else if (raw.t === "auth") receive({ t: "welcome", device: client.device });
      else if (raw.t === "recovery_rotation_support_request") {
        challenge = verifyRecoveryRotationSupportRequest(list, raw, at);
        const support = buildRecoveryRotationSupport(list, machine, challenge);
        receive({ t: "recovery_rotation_support_response", support });
        receive(raw);
      } else if (raw.t === "recovery_rotation_support_response" && challenge) {
        const verified = verifyRecoveryRotationSupport(list, raw.support, challenge, at);
        acknowledged = verified.device === client.device;
        receive(raw);
      }
    },
  };
  const relay = provisioningRelay(origin + "/ws", fetch, () => socket as unknown as WebSocket);
  const enrolled = await relay.connect(keys.account, client, signal);
  try {
    const replies = await enrolled.collectRecoverySupport!(list, () => at);
    expect(replies.map(reply => reply.device)).toEqual([client.device, machine.device].sort());
    expect(acknowledged).toBeTrue();
  } finally { enrolled.close(); }
});

test("a signed client rotates through the account service and a new device recovers the retained escrow with B1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-client-rotation-"));
  const checkpointPath = join(dir, "independent-checkpoint");
  initializeRecoveryCheckpointLedger(checkpointPath);
  const auth = testAccountAuth("open");
  const server = startRelay({
    dbPath: join(dir, "account.sqlite"), hostname: "127.0.0.1",
    accountAuth: auth.options, recoveryCheckpointPath: checkpointPath,
  });
  const endpoint = `ws://127.0.0.1:${server.port}/ws`;
  const network = provisioningRelay(endpoint, (url, options) => {
    const headers = new Headers(options?.headers);
    if (headers.has("Origin")) headers.set("Origin", auth.options.origin);
    return fetch(url, { ...options, headers });
  });
  const original = createAccount();
  const account = original.keys.account;
  const client = createDevice("client");
  const recovered = createDevice("client");
  const abort = AbortSignal.timeout(8_000);
  const email = "rotation@example.test";
  let journal: string | null = null;
  try {
    await server.ready;
    await network.sendCode(email, abort);
    const enrollment = await network.signIn(email, auth.sent.get(email)!, abort);
    const genesis = genesisEntry(original.keys, joinRequest(client, account), Date.now());
    await enrollment.bind(JSON.stringify(genesis), account, abort);
    enrollment.close();
    const list = DeviceList.verify([genesis], { account });
    const socket = await network.connect(account, client, abort);
    const initial = accountKey({ list, author: client, at: Date.now() });
    try {
      await socket.append(initial.entry);
      list.append(initial.entry);
      for (const grant of initial.grants) await socket.grant(grant);
      const activate = keyActiveEntry(list, deviceSigner(client), initial.entry.key, Date.now());
      await socket.append(activate);
      list.append(activate);
    } finally {
      initial.material.secret.fill(0);
      socket.close();
    }
    const rotation = recoveryRotation({
      account, device: client, relay: endpoint,
      trustedList: () => list,
      connect: signal => network.connect(account, client, signal),
      reauthenticate: {
        begin: (email, signal) => network.sendCode(email, signal),
        finish: (email, otp, signal) => bindRecoveryAuthorization(account, network.signIn(email, otp, signal)),
      },
      journal: {
        async read() { return journal; },
        async save(value) { journal = value; },
        async clear() { journal = null; },
      },
    });
    let replacement: string;
    try {
      await rotation.beginAuthorization(email, abort);
      const authorization = await rotation.finishAuthorization(email, auth.sent.get(email)!, abort);
      const prepared = await rotation.prepare(original.recoveryCode, authorization, abort);
      replacement = prepared.code;
      expect(await prepared.confirm(replacement, abort)).toBe("committed");
      await expect(network.connect(account, original.keys, abort)).rejects.toHaveProperty("code", "recovery_upgrade_required");
    } finally {
      rotation.close();
    }
    const result = await recoverJoinedDevice(network, account, recovered, replacement, abort);
    try {
      expect(result.list.recoveryGeneration).toBe(1);
      expect(result.list.isActive(recovered.device)).toBeTrue();
      expect(result.materials.find(material => material.key === "k1")?.scope).toBe(account);
    } finally { eraseMaterials(result.materials); }
  } finally {
    original.keys.root.seed.fill(0);
    original.keys.rbox.secretKey.fill(0);
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);

test("recoveryRotationReceipt allow-lists the permanent aborted code", async () => {
  await expect(recoveryRotationReceipt(Response.json({ code: "aborted" }, { status: 409 })))
    .rejects.toHaveProperty("code", "aborted");
});
