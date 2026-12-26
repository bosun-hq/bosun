import { expect, test } from "bun:test";
import {
  accountKey, addEntry, buildDiscovery, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest,
} from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { MemoryDeviceKeyStore, MemoryLocalStore, saveDeviceKeys, WebLiveSession } from "./index.ts";

test("a machine that already uses the account's next key shows once that key arrives", async () => {
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const genesis = genesisEntry(keys, joinRequest(client, keys.account), Date.now());
  const list = DeviceList.verify([genesis], { account: keys.account });
  const join = addEntry(list, deviceSigner(client), joinRequest(machine, keys.account), Date.now());
  list.append(join);
  const first = accountKey({ list, author: client, at: Date.now() });
  list.append(first.entry);
  const second = accountKey({ list, author: client, at: Date.now() });
  const grantOf = (key: typeof first) => key.grants.find(grant => grant.to === client.device)!;
  const report = buildDiscovery({
    account: keys.account, author: machine, seq: 1, accountKey: second.material, inventory: { name: "Studio", at: Date.now() },
  });

  let answered = false;
  const socket = {
    readyState: WebSocket.OPEN as number,
    onopen: null as (() => void) | null,
    onmessage: null as ((e: { data: string }) => void) | null,
    push(...messages: object[]) {
      for (const message of messages) this.onmessage?.({ data: JSON.stringify(message) });
    },
    send(raw: string) {
      const { t } = JSON.parse(raw) as { t: string };
      if (t === "hello") this.push({ v: 0, t: "challenge", nonce: b64u(new Uint8Array(32)), relay: "ws://127.0.0.1:49998", at: Date.now() });
      else if (t === "auth") this.push({ v: 0, t: "welcome", threadDelete: false, online: [client.device, machine.device] });
      else if (t === "devs") this.push(genesis, join, first.entry, { v: 0, t: "devs_end", more: false });
      else if (t === "grants") this.push(grantOf(first), { v: 0, t: "grants_end", more: false });
      else if (t === "discs") {
        this.push(report, { v: 0, t: "discs_end", more: false });
        answered = true;
      }
    },
    close() {
      this.readyState = WebSocket.CLOSED;
    },
  };
  const keyStore = new MemoryDeviceKeyStore();
  await saveDeviceKeys(keyStore, client);
  const session = new WebLiveSession({
    relayUrl: "ws://127.0.0.1:49998/ws", accountId: keys.account, keyStore, localStore: new MemoryLocalStore(), allowInsecureLoopback: true,
    openSocket: () => {
      queueMicrotask(() => socket.onopen?.());
      return socket as unknown as WebSocket;
    },
  });
  const until = async (done: () => boolean) => {
    for (let n = 0; n < 200 && !done(); n++) await Bun.sleep(10);
    expect(done()).toBe(true);
  };
  try {
    void session.start();
    await until(() => answered);
    await Bun.sleep(50);
    expect(session.machines().some(m => m.name === "Studio")).toBe(false);
    socket.push(second.entry, grantOf(second));
    await until(() => session.machines().some(m => m.name === "Studio"));
  } finally {
    session.close();
  }
});
