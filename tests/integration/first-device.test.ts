import { expect, test } from "bun:test";
import {
  accountSigner, addEntry, createDevice, DeviceList, joinRequest, openGrant, restoreAccount, type AccountKeys, type DeviceEntry,
} from "@bosun/identity";
import { b64u, relayAuthResponse } from "@bosun/protocol";
import { ClientIdentity, type IdentitySettings } from "../../apps/client/src/identity";
import { firstDevice, type EnrollmentJournal, type ProvisioningSocket } from "../../apps/client/src/enrollment/first-device";
import type { VerifiedEnrollment } from "../../apps/client/src/enrollment/adapter";
import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay";
import { testAccountAuth } from "../../apps/account/src/access-fixture";
import { startRelay } from "../../apps/account/src/server";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture";

async function appendFromRecovery(endpoint: string, root: AccountKeys, entry: DeviceEntry) {
  const ws = new WebSocket(endpoint);
  try {
    await new Promise<void>((resolve, reject) => {
      const send = (message: object) => ws.send(JSON.stringify(message));
      ws.onopen = () => send({ v: 0, t: "hello", account: root.account, device: root.account, mode: "recovery" });
      ws.onclose = ws.onerror = () => reject(new Error("Recovery socket closed before append"));
      ws.onmessage = event => {
        try {
          const message = JSON.parse(String(event.data));
          switch (message.t) {
            case "challenge":
              send(relayAuthResponse(message, endpoint, root.account, root.account, root.root.seed, "recovery"));
              break;
            case "welcome":
              send(entry);
              break;
            case "dev_appended":
              expect(message).toMatchObject({ account: root.account, seq: entry.seq });
              resolve();
              break;
            case "rejected":
              reject(new Error("Relay rejected the fixture recovery add"));
          }
        } catch (error) { reject(error); }
      };
    });
  } finally {
    ws.close();
  }
}

test.each([[false], [true]])("first-device resume reuses genesis and grants with concurrent recovery=%s", async (withRecovery) => {
  const auth = testAccountAuth("open");
  const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options, pageSize: 1 });
  try {
    const signal = new AbortController().signal;
    const endpoint = `ws://127.0.0.1:${relay.port}/ws`;
    const posted: string[] = [];
    let droppedPostResponse = false;
    const network = provisioningRelay(endpoint, async (url, options) => {
      const headers = new Headers(options?.headers);
      if (headers.has("Origin")) headers.set("Origin", auth.options.origin);
      if (options?.method === "POST" && new URL(url).pathname === "/v0/accounts") {
        posted.push(String(options.body));
        const response = await fetch(url, { ...options, headers });
        if (!droppedPostResponse) {
          expect(response.status).toBe(201);
          await response.arrayBuffer();
          droppedPostResponse = true;
          throw new Error("Fixture dropped the response after relay commit");
        }
        expect(response.status).toBe(200);
        return response;
      }
      return fetch(url, { ...options, headers });
    });
    async function signIn(email = "first@example.test") {
      await network.sendCode(email, signal);
      return network.signIn(email, auth.sent.get(email)!, signal);
    }
    let journalValue: string | null = null;
    let didFailClear = false;
    const journal: EnrollmentJournal = {
      async read() { return journalValue; },
      async save(value) { journalValue = value; },
      async clear() {
        if (!didFailClear) {
          didFailClear = true;
          throw new Error("Fixture interrupted journal deletion after identity promotion");
        }
        journalValue = null;
      },
    };
    let snapshot: unknown = null;
    const acceptFrame = testFrameReplayStore();
    const localStore: IdentitySettings = {
      async getSetting() { return snapshot; },
      async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      async setSetting(_account, _key, value) { snapshot = value; },
    };
    const slots = new Map<string, string>();
    let interruptedPromotion = false;
    const secureStore = {
      async get(slot: string) { return slots.get(slot) ?? null; },
      async set(slot: string, value: string) {
        slots.set(slot, value);
        if (!interruptedPromotion) {
          interruptedPromotion = true;
          throw new Error("Fixture interrupted device-slot promotion");
        }
      },
    };
    const options = { secureStore, localStore };
    const sent: string[] = [];
    const events: string[] = [];
    let activated: DeviceList | undefined;
    let offline = false;
    const result = { kind: "verified", close() {} } as VerifiedEnrollment;
    const restart = () => firstDevice({
      relay: endpoint,
      journal,
      hasIdentity: () => ClientIdentity.hasIdentity(localStore),
      async connect(account, device, abort): Promise<ProvisioningSocket> {
        if (offline) throw new Error("Fixture relay is offline");
        const socket = await network.connect(account, device, abort);
        const dropFirst = (event: string) => {
          if (events.includes(event)) return;
          events.push(event);
          throw new Error(`Fixture lost acknowledgement for ${event}`);
        };
        return {
          ...socket,
          async append(entry) {
            await socket.append(entry);
            dropFirst(entry.op);
          },
          async grant(grant) {
            sent.push(JSON.stringify(grant));
            await socket.grant(grant);
            if (grant.to !== account) dropFirst("first grant");
          },
        };
      },
      async restore(device, checkpoint) {
        return await ClientIdentity.loadProvisioned(options, endpoint, {
          device: device.device, checkpoint,
        }) ? result : null;
      },
      async finish(device, list) {
        expect(list.activeAccountKey).toBe("k1");
        expect(list.accountKeyPublicationSuspended).toBe(false);
        const identity = await ClientIdentity.installFirstDevice(options, device, list, endpoint);
        expect(identity.deviceId).toBe(device.device);
        activated = list;
        return result;
      },
    });
    const session = await signIn();
    const abandoned = restart().prepare(session, signal);
    const abandonedGroup = abandoned.revealRecoveryCode()[abandoned.challengeGroup - 1]!;
    abandoned.close();
    await expect(abandoned.confirm(abandonedGroup, signal)).rejects.toThrow();
    expect(journalValue).toBeNull();
    expect(posted).toHaveLength(0);
    expect(slots.size).toBe(0);

    const draft = restart().prepare(session, signal);
    const groups = draft.revealRecoveryCode();
    const group = groups[draft.challengeGroup - 1]!;
    expect(draft.revealRecoveryCode()).toEqual([]);
    await expect(draft.confirm(group === "AAAA" ? "BBBB" : "AAAA", signal)).rejects.toThrow("recovery_group");
    expect(journalValue).toBeNull();
    expect(posted).toHaveLength(0);
    await expect(draft.confirm(group, signal)).rejects.toMatchObject({
      code: "network", cause: { message: "Fixture dropped the response after relay commit" },
    });
    session.close();

    const recoveryCode = groups.join("-");
    const root = restoreAccount(recoveryCode);
    const recoveringClient = withRecovery ? createDevice("client") : undefined;
    expect(journalValue).not.toContain(recoveryCode);
    expect(journalValue).not.toContain(b64u(root.root.seed));
    expect(journalValue).not.toContain(b64u(root.rbox.secretKey));
    expect(JSON.parse(journalValue!).step).toBe("confirmed");
    expect(JSON.parse(journalValue!).genesis).toBe(posted[0]!);
    const stagedCommit = JSON.parse(journalValue!).commit.commit;
    expect(slots.size).toBe(0);
    expect(snapshot).toBeNull();
    expect(await restart().resume(signal)).toBeNull();
    if (recoveringClient) {
      const list = DeviceList.verify([JSON.parse(posted[0]!)], { account: root.account });
      const entry = addEntry(list, accountSigner(root), joinRequest(recoveringClient, root.account), Date.now());
      await appendFromRecovery(endpoint, root, entry);
    }

    const unrelated = await signIn("unrelated@example.test");
    await expect(restart().resumeWith(unrelated, signal)).rejects.toThrow("different_account");
    unrelated.close();
    expect(posted).toHaveLength(1);

    const resumed = await signIn();
    expect(resumed.accountId).toBe(root.account);
    await expect(restart().resumeWith(resumed, signal)).rejects.toThrow("acknowledgement for key");
    resumed.close();
    expect(posted).toEqual([posted[0]!, posted[0]!]);
    expect(JSON.parse(journalValue!).step).toBe("bound");
    await expect(restart().resume(signal)).rejects.toThrow("acknowledgement for first grant");
    expect(JSON.parse(journalValue!).step).toBe("key_committed");
    await expect(restart().resume(signal)).rejects.toThrow("acknowledgement for key_active");
    expect(JSON.parse(journalValue!).step).toBe("granted");
    expect(sent).toHaveLength(recoveringClient ? 4 : 3);
    expect(sent[1]).toBe(sent[0]);
    expect(snapshot).toBeNull();
    await expect(restart().resume(signal)).rejects.toThrow("interrupted device-slot promotion");
    expect(slots.size).toBe(1);
    expect(snapshot).toBeNull();
    expect(journalValue).not.toBeNull();

    await expect(restart().resume(signal)).rejects.toThrow("interrupted journal deletion");
    expect(snapshot).not.toBeNull();
    expect(journalValue).not.toBeNull();
    offline = true;
    expect(await restart().resume(signal)).toMatchObject({ kind: "verified" });
    expect(events).toEqual(["key", "first grant", "key_active"]);
    expect(journalValue).toBeNull();
    expect(slots.size).toBe(2);
    for (const key of slots.values()) expect(snapshot).not.toContain(key);
    const account = root.account;
    expect(activated?.entries.map(entry => entry.op)).toEqual(recoveringClient
      ? ["add", "add", "key", "key_active"] : ["add", "key", "key_active"]);
    expect(activated?.accountKeyCommit("k1")).toBe(stagedCommit);
    expect([...relay.store.devEntries(account)].map(row => row.seq)).toEqual(recoveringClient ? [1, 2, 3, 4] : [1, 2, 3]);
    expect([...relay.store.grantsFor(account, { account })]).toHaveLength(1);
    expect([...relay.store.grantsFor(activated!.active("client")[0]!.device, { account })]).toHaveLength(1);
    if (recoveringClient) {
      const grants = [...relay.store.grantsFor(recoveringClient.device, { account })];
      expect(grants).toHaveLength(1);
      const opened = openGrant(JSON.parse(grants[0]!.envelope), { list: activated!, reader: recoveringClient });
      expect(opened.commit).toBe(stagedCommit);
      opened.secret.fill(0);
    }
    expect((await ClientIdentity.loadProvisioned(options, endpoint))?.account).toBe(account);
    await expect(ClientIdentity.loadProvisioned(options, "wss://other.example/ws")).rejects.toThrow();
  } finally {
    await relay.stop();
  }
});

test("an authenticated concurrent winner releases only the same user's unbound first-device attempt", async () => {
  let value: string | null = null;
  const signal = new AbortController().signal;
  const provision = firstDevice({
    relay: "wss://relay.example/ws",
    journal: {
      async read() { return value; },
      async save(next) { value = next; },
      async clear() { value = null; },
    },
    async hasIdentity() { return false; },
    async connect() { throw new Error("Unexpected device connection"); },
    async restore() { throw new Error("Unexpected restore"); },
    async finish() { throw new Error("Unexpected completion"); },
  });
  const session = {
    userId: "initial-user",
    accountId: null,
    async bind() { throw new Error("Fixture binding conflict"); },
  };
  const draft = provision.prepare(session, signal);
  await expect(draft.confirm(draft.revealRecoveryCode()[draft.challengeGroup - 1]!, signal)).rejects.toThrow("Fixture binding conflict");
  const original = value;
  const winner = { ...session, accountId: "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa" };
  await expect(provision.resumeWith({ ...winner, userId: "other-user" }, signal)).rejects.toThrow("different_account");
  expect(value).toBe(original);
  expect(await provision.resumeWith(winner, signal)).toBeNull();
  expect(value).toBeNull();
});
