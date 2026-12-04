import { expect, test } from "bun:test";
import { ed25519Sign, ed25519Verify, issueRelayAccessToken, relayTransportAuthDigest } from "@bosun/crypto";
import { b64u, fromB64u } from "@bosun/protocol";
import { createAccount, createDevice } from "./account.ts";
import { directRelayOffer, LiveRelayConnection } from "./live-relay.ts";

const issuer = "https://account.example.test";
const origin = "wss://relay.example.test";
const welcome = { relayTransport: true, relayOrigin: origin, minRelayTransportVersion: 1 };

class TestSocket {
  readonly sent: Record<string, unknown>[] = [];
  readyState: number = WebSocket.CONNECTING;
  bufferedAmount = 0;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  open() { this.readyState = WebSocket.OPEN; this.onopen?.(); }
  receive(data: object) { this.onmessage?.({ data: JSON.stringify(data) }); }
  close(code = 1000) { this.readyState = WebSocket.CLOSED; this.onclose?.({ code }); }
}

test("split direct routing pins the relay origin and retains the explicit legacy mode", () => {
  expect(directRelayOffer({}, issuer, origin)).toEqual({ kind: "legacy" });
  expect(directRelayOffer(welcome, issuer, origin)).toEqual({ kind: "split", origin });
  expect(directRelayOffer(welcome, issuer, "wss://different.example.test")).toEqual(
    { kind: "unavailable", code: "relay_origin_mismatch" },
  );
  expect(directRelayOffer({ ...welcome, minRelayTransportVersion: 2 }, issuer, origin)).toEqual(
    { kind: "unavailable", code: "relay_upgrade_required" },
  );
});

test("separately authenticates, renews, routes direct frames, and stops after replacement", () => {
  const { keys: { account } } = createAccount();
  const device = createDevice("machine");
  const peer = createDevice("client").device;
  const keys = new Uint8Array(32).fill(1);
  const iat = Math.floor(Date.now() / 1000);
  const token = (exp: number) => issueRelayAccessToken({
    iss: issuer, aud: origin, account, device: device.device, role: device.role, pub: b64u(device.sign.publicKey), iat, exp,
  }, "test", keys);
  let ready = false;
  let requests = 0;
  const socket = new TestSocket();
  const states: boolean[] = [];
  const peers: Array<[string, boolean]> = [];
  const received: unknown[] = [];
  const link = new LiveRelayConnection({
    origin, account, device: device.device,
    sign: digest => b64u(ed25519Sign(device.sign.seed, digest)),
    ready: () => ready,
    requestToken: () => { requests++; return true; },
    onState: () => states.push(link.connected),
    onPeer: (id, online) => peers.push([id, online]),
    onMessage: message => received.push(message),
    openSocket: url => {
      expect(url).toBe(origin + "/ws");
      return socket as unknown as WebSocket;
    },
  });
  try {
    link.start();
    expect(requests).toBe(0);
    ready = true;
    link.start();
    expect(requests).toBe(1);
    const first = token(iat + 100);
    link.receiveToken({ token: first });
    socket.open();
    expect(socket.sent[0]).toEqual({ v: 0, t: "hello", mode: "device", account, device: device.device });
    const challenge = { v: 0, t: "challenge", nonce: b64u(new Uint8Array(32).fill(3)), relay: origin, at: Date.now() };
    socket.receive(challenge);
    const auth = socket.sent[1]!;
    expect(auth.t).toBe("auth");
    expect(auth.token === first).toBe(true);
    expect(ed25519Verify(device.sign.publicKey,
      relayTransportAuthDigest({ ...challenge, account, device: device.device }), fromB64u(auth.sig as string))).toBe(true);
    const frame = { v: 0, t: "device_direct", cmd: { from: peer } };
    expect(link.send(JSON.stringify(frame))).toBe(false);
    socket.receive({ v: 0, t: "welcome" });
    expect(socket.sent.at(-1)).toEqual({ v: 0, t: "direct_flow", version: 1 });
    socket.receive({ v: 0, t: "error", code: "unsupported_on_relay" });
    expect(link.connected).toBe(true);
    link.start();
    const renewed = token(iat + 120);
    link.receiveToken({ token: renewed });
    expect(socket.sent.at(-1)?.t).toBe("relay_refresh");
    expect(socket.sent.at(-1)?.token === renewed).toBe(true);
    socket.receive({ v: 0, t: "relay_refreshed", exp: iat + 120 });
    socket.receive({ v: 0, t: "direct_presence", device: peer, online: false });
    socket.receive(frame);
    expect(peers).toEqual([[peer, false]]);
    expect(received).toEqual([frame]);
    socket.close(4409);
    link.start();
    expect(states).toEqual([true, false]);
    expect(requests).toBe(2);
    expect(link.send(JSON.stringify(frame))).toBe(false);
  } finally { link.stop(); }
});
