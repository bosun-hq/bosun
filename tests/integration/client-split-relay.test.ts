import { expect, test } from "bun:test";
import { ed25519Sign, issueRelayAccessToken } from "@bosun/crypto";
import { createAccount, createDevice } from "@bosun/identity";
import { b64u, DIRECT_FLOW_READY, DIRECT_FLOW_REQUEST, relayAuthResponse, terminalEnvelopeId } from "@bosun/protocol";
import type { PrivateSocket } from "../../apps/client/src/net/private-direct";
import { RelayConnection, type RelayProjection } from "../../apps/client/src/net/relay-connection";
import { ZERO_HASH } from "../../apps/client/src/net/relay-pages";

class SocketStub {
  state: number = WebSocket.CONNECTING;
  readonly bufferedAmount = 0;
  readonly sent: Record<string, unknown>[] = [];
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  get readyState() { return this.state; }
  open() { this.state = WebSocket.OPEN; this.onopen?.(); }
  send(text: string) { this.sent.push(JSON.parse(text)); }
  receive(message: object) { this.onmessage?.({ data: JSON.stringify(message) }); }
  close(code = 1000) { this.state = WebSocket.CLOSED; this.onclose?.({ code }); }
}

const projection: RelayProjection = {
  threads: async () => [], thread: async () => { throw new Error("no fixture thread"); }, subscribe: () => () => {},
  cursor: () => ({ epoch: 0, seq: 0, headHash: ZERO_HASH }),
  verifyRecord: () => {}, applyRecord: () => ({ epoch: 0, seq: 0, headHash: ZERO_HASH }),
  applyFrame: () => {}, clearFrames: () => {},
};

const accountOrigin = "wss://account.example.test";
const relayOrigin = "wss://relay.example.test";
const challenge = (origin: string) => ({ v: 0, t: "challenge", relay: origin, at: Date.now(), nonce: b64u(new Uint8Array(32)) });

test("split client waits for the account mailbox and uses only the live socket for direct frames", async () => {
  const { keys: { account } } = createAccount();
  const identity = createDevice("client");
  const peer = createDevice("machine").device;
  const unknown = createDevice("machine").device;
  const accountSocket = new SocketStub();
  const direct = new SocketStub();
  const seen: string[] = [];
  const fenced: string[] = [];
  const drain = Promise.withResolvers<void>();
  const connection = new RelayConnection({
    url: accountOrigin, liveRelayUrl: relayOrigin, projection,
    identity: {
      account, deviceId: identity.device, checkpoint: () => null, pause: () => {}, syncDeviceList: async () => {},
      applyDeviceEntry: async () => {},
      signRelayChallenge: (message, endpoint) => relayAuthResponse(message, endpoint, account, identity.device, identity.sign.seed),
      signLiveRelayChallenge: digest => b64u(ed25519Sign(identity.sign.seed, digest)),
    },
    isDirectPeer: device => device === peer,
    onDirectChange: machine => { if (machine) fenced.push(machine); },
    onMessage: async message => {
      if (message.t === "mailbox_end") await drain.promise;
      seen.push(message.t);
    },
    openSocket(url) {
      if (url === accountOrigin + "/ws") return accountSocket as unknown as WebSocket;
      expect(url).toBe(relayOrigin + "/ws");
      return direct as unknown as WebSocket;
    },
  });
  try {
    connection.start();
    accountSocket.open();
    expect(accountSocket.sent[0]?.relayTransportVersion).toBe(1);
    accountSocket.receive(challenge(accountOrigin));
    accountSocket.receive({ v: 0, t: "welcome", device: identity.device, online: [],
      relayTransport: true, relayOrigin, minRelayTransportVersion: 1 });
    accountSocket.receive({ v: 0, t: "mailbox_end", count: 0 });
    await Bun.sleep(0);
    expect(accountSocket.sent.some(message => message.t === "relay_token_request")).toBe(false);
    expect(connection.send({ v: 0, t: "device_direct", cmd: {} })).toBe(false);
    drain.resolve();
    await Bun.sleep(0);
    expect(accountSocket.sent.at(-1)?.t).toBe("relay_token_request");

    const iat = Math.floor(Date.now() / 1000);
    const token = issueRelayAccessToken({ iss: "https://account.example.test", aud: relayOrigin, account,
      device: identity.device, role: "client", pub: b64u(identity.sign.publicKey), iat, exp: iat + 120 },
    "test", new Uint8Array(32).fill(1));
    accountSocket.receive({ v: 0, t: "relay_token", token });
    await Bun.sleep(0);
    direct.open();
    direct.receive(challenge(relayOrigin));
    direct.receive({ v: 0, t: "welcome" });
    expect(direct.sent.at(-1)).toEqual(DIRECT_FLOW_REQUEST);
    direct.receive(DIRECT_FLOW_READY);

    const frame = (from: string) => ({ v: 0 as const, t: "device_direct", cmd: { from, to: from === identity.device ? peer : identity.device, id: "test-frame" } });
    expect(connection.send(frame(identity.device))).toBe(true);
    expect(direct.sent.at(-1)).toEqual(frame(identity.device));
    direct.receive({ v: 0, t: "forwarded", id: "test-frame" });
    expect(accountSocket.sent.some(message => message.t === "device_direct")).toBe(false);
    accountSocket.receive(frame(peer));
    direct.receive(frame(unknown));
    direct.receive(frame(peer));
    await Bun.sleep(0);
    expect(seen.filter(type => type === "device_direct")).toHaveLength(1);
    direct.receive({ v: 0, t: "direct_presence", device: peer, online: false });
    expect(connection.directAvailable(peer)).toBe(false);
    expect(fenced).toEqual([peer]);
    accountSocket.close();
    expect(direct.readyState).toBe(WebSocket.CLOSED);
  } finally {
    drain.resolve();
    connection.stop();
  }
});

test("split client keeps inbound device_direct frames during temporary identity_busy (no dropped middle frame / replay_gap) and still rejects revoked peers", async () => {
  const { keys: { account } } = createAccount();
  const identity = createDevice("client");
  const peer = createDevice("machine").device;
  const accountSocket = new SocketStub();
  const direct = new SocketStub();
  const receivedIds: string[] = [];
  let busy = false;
  let synchronized = true;
  const connection = new RelayConnection({
    url: accountOrigin, liveRelayUrl: relayOrigin, projection,
    identity: {
      account, deviceId: identity.device, checkpoint: () => null, pause: () => {}, syncDeviceList: async () => {},
      applyDeviceEntry: async () => {},
      signRelayChallenge: (message, endpoint) => relayAuthResponse(message, endpoint, account, identity.device, identity.sign.seed),
      signLiveRelayChallenge: digest => b64u(ed25519Sign(identity.sign.seed, digest)),
    },
    // Mirrors ClientIdentity.isLiveRelayPeer: default requires ready (!busy), "inbound" allows synchronized busy work.
    isDirectPeer: (device, mode) => {
      if (device !== peer) return false;
      if (mode === true) return true;
      if (mode === "inbound") return synchronized;
      return synchronized && !busy;
    },
    onMessage: message => {
      if (message.t === "device_direct" && message.cmd && typeof message.cmd === "object" && "id" in message.cmd) {
        receivedIds.push(String((message.cmd as { id: string }).id));
      }
    },
    openSocket(url) {
      return (url === accountOrigin + "/ws" ? accountSocket : direct) as unknown as WebSocket;
    },
  });
  try {
    connection.start();
    accountSocket.open();
    accountSocket.receive(challenge(accountOrigin));
    accountSocket.receive({ v: 0, t: "welcome", device: identity.device, online: [],
      relayTransport: true, relayOrigin, minRelayTransportVersion: 1 });
    accountSocket.receive({ v: 0, t: "mailbox_end", count: 0 });
    await Bun.sleep(0);
    const iat = Math.floor(Date.now() / 1000);
    const token = issueRelayAccessToken({ iss: "https://account.example.test", aud: relayOrigin, account,
      device: identity.device, role: "client", pub: b64u(identity.sign.publicKey), iat, exp: iat + 120 },
    "test", new Uint8Array(32).fill(1));
    accountSocket.receive({ v: 0, t: "relay_token", token });
    await Bun.sleep(0);
    direct.open();
    direct.receive(challenge(relayOrigin));
    direct.receive({ v: 0, t: "welcome" });
    direct.receive(DIRECT_FLOW_READY);

    const frame = (id: string) => ({ v: 0 as const, t: "device_direct", cmd: { from: peer, to: identity.device, id } });
    direct.receive(frame("f1"));
    // Simulate identity.pending > 0 (e.g. persisting discovery or opening f1) when f2 arrives on the live socket.
    busy = true;
    direct.receive(frame("f2"));
    await Bun.sleep(0);
    busy = false;
    direct.receive(frame("f3"));
    await Bun.sleep(0);
    // Previously f2 was dropped at relay-connection.ts:793 while busy, causing f3 to hit replay_gap.
    expect(receivedIds).toEqual(["f1", "f2", "f3"]);

    // Unsynchronized / revoked peers are still rejected even on the inbound path.
    synchronized = false;
    direct.receive(frame("f4-rejected"));
    await Bun.sleep(0);
    expect(receivedIds).toEqual(["f1", "f2", "f3"]);
  } finally {
    connection.stop();
  }
});

test("PrivateDirectRoutes keeps LAN socket alive and delivers inbound frames during identity_busy while still closing on unsynchronized/revoked peers", async () => {
  const { keys: { account } } = createAccount();
  const identity = createDevice("client");
  const peer = createDevice("machine").device;
  const accountSocket = new SocketStub();
  const direct = new SocketStub();
  const lanOrigin = "wss://192.168.1.42:7443";
  const receivedIds: string[] = [];
  let busy = false;
  let synchronized = true;
  let lanClosed = false;
  const lanSent: Record<string, unknown>[] = [];
  const incomingQueue: Array<{ t: "text"; text: string } | { t: "close" }> = [];
  let nextWaiter: ((event: { t: "text"; text: string } | { t: "close" }) => void) | undefined;
  const pushLan = (event: { t: "text"; text: string } | { t: "close" }) => {
    if (nextWaiter) {
      const wake = nextWaiter;
      nextWaiter = undefined;
      wake(event);
    } else {
      incomingQueue.push(event);
    }
  };
  const lanSocket: PrivateSocket = {
    send(raw) {
      if (lanClosed) return false;
      const msg = JSON.parse(raw) as Record<string, unknown>;
      lanSent.push(msg);
      if (msg.t === "hello") {
        pushLan({ t: "text", text: JSON.stringify({ v: 0, t: "challenge", machine: peer, origin: lanOrigin, at: Date.now(), nonce: b64u(new Uint8Array(32).fill(5)) }) });
      } else if (msg.t === "auth") {
        pushLan({ t: "text", text: JSON.stringify({ v: 0, t: "welcome" }) });
      } else if (msg.t === "direct_flow") {
        pushLan({ t: "text", text: JSON.stringify(DIRECT_FLOW_READY) });
      }
      return true;
    },
    next() {
      if (incomingQueue.length) return Promise.resolve(incomingQueue.shift()!);
      return new Promise(resolve => { nextWaiter = resolve; });
    },
    close() {
      if (lanClosed) return;
      lanClosed = true;
      pushLan({ t: "close" });
    },
  };

  const connection = new RelayConnection({
    url: accountOrigin, liveRelayUrl: relayOrigin, projection,
    identity: {
      account, deviceId: identity.device, checkpoint: () => null, pause: () => {}, syncDeviceList: async () => {},
      applyDeviceEntry: async () => {},
      signRelayChallenge: (message, endpoint) => relayAuthResponse(message, endpoint, account, identity.device, identity.sign.seed),
      signLiveRelayChallenge: digest => {
        if (busy) throw new Error("identity_busy");
        return b64u(ed25519Sign(identity.sign.seed, digest));
      },
    },
    isDirectPeer: (device, mode) => {
      if (device !== peer) return false;
      if (mode === true) return true;
      if (mode === "inbound") return synchronized;
      return synchronized && !busy;
    },
    hasPrivateInventory: device => device === peer,
    openPrivateSocket: async () => ({ state: "connected", socket: lanSocket }),
    onMessage: message => {
      if (message.t === "device_direct" && message.cmd && typeof message.cmd === "object" && "id" in message.cmd) {
        receivedIds.push(String((message.cmd as { id: string }).id));
      }
    },
    openSocket(url) {
      return (url === accountOrigin + "/ws" ? accountSocket : direct) as unknown as WebSocket;
    },
  });
  try {
    connection.start();
    accountSocket.open();
    accountSocket.receive(challenge(accountOrigin));
    accountSocket.receive({ v: 0, t: "welcome", device: identity.device, online: [],
      relayTransport: true, relayOrigin, minRelayTransportVersion: 1 });
    accountSocket.receive({ v: 0, t: "mailbox_end", count: 0 });
    await Bun.sleep(0);
    const iat = Math.floor(Date.now() / 1000);
    const token = issueRelayAccessToken({ iss: "https://account.example.test", aud: relayOrigin, account,
      device: identity.device, role: "client", pub: b64u(identity.sign.publicKey), iat, exp: iat + 120 },
    "test", new Uint8Array(32).fill(1));
    accountSocket.receive({ v: 0, t: "relay_token", token });
    connection.privateInventory(peer, 1, [{ origin: lanOrigin, spkiSha256: b64u(new Uint8Array(32).fill(3)) }]);

    // Trigger LAN probe with an outbound direct frame.
    const outbound = { v: 0 as const, t: "device_direct", cmd: { from: identity.device, to: peer, id: terminalEnvelopeId() } };
    expect(connection.send(outbound)).toBe(true);
    await Bun.sleep(20);
    expect(lanClosed).toBe(false);
    expect(lanSent.some(m => m.t === "device_direct")).toBe(true);

    const id1 = terminalEnvelopeId();
    const id2 = terminalEnvelopeId();
    const id3 = terminalEnvelopeId();
    const id4 = terminalEnvelopeId();
    const inbound = (id: string) => ({ t: "text" as const, text: JSON.stringify({ v: 0, t: "device_direct", cmd: { from: peer, to: identity.device, id } }) });
    pushLan(inbound(id1));
    await Bun.sleep(10);
    expect(receivedIds).toEqual([id1]);

    // Simulate identity.pending > 0 (identity_busy): LAN socket must stay open and deliver id2!
    busy = true;
    connection.revalidatePrivateRoutes();
    expect(lanClosed).toBe(false);
    pushLan(inbound(id2));
    await Bun.sleep(10);
    expect(lanClosed).toBe(false);
    expect(receivedIds).toEqual([id1, id2]);

    busy = false;
    pushLan(inbound(id3));
    await Bun.sleep(10);
    expect(receivedIds).toEqual([id1, id2, id3]);

    // Revoked / unsynchronized peer MUST tear down the LAN socket and reject subsequent frames.
    synchronized = false;
    connection.revalidatePrivateRoutes();
    expect(lanClosed).toBe(true);
    pushLan(inbound(id4));
    await Bun.sleep(10);
    expect(receivedIds).toEqual([id1, id2, id3]);
  } finally {
    connection.stop();
  }
});
