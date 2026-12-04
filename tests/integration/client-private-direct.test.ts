import { describe, expect, test } from "bun:test";
import { DirectQueueBudget } from "@bosun/identity";
import { b64u, directId } from "@bosun/protocol";
import { PrivateDirectRoutes, type OpenPrivateSocket, type PrivateSocket } from "../../apps/client/src/net/private-direct";

const account = `acc_${"a".repeat(26)}`;
const device = `dev_${"b".repeat(26)}`;
const machine = `dev_${"c".repeat(26)}`;
const endpoint = { origin: "wss://192.168.1.20:9000", spkiSha256: b64u(new Uint8Array(32)) };
const marker = "synthetic secret text";
const token = () => `eyJhbGciOiJFZDI1NTE5In0.${b64u(new TextEncoder().encode(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 120 })))}.opaque`;
const tick = () => new Promise(resolve => setTimeout(resolve, 2));

function frame() {
  const id = directId();
  return { id, text: JSON.stringify({ v: 0, t: "device_direct", cmd: { v: 0, t: "cmd", to: machine, from: device, id, ct: "opaque", sig: "opaque" } }) };
}

function mockSocket(challengeOrigin = endpoint.origin) {
  type Read = Awaited<ReturnType<PrivateSocket["next"]>>;
  const inbox: Read[] = [];
  const messages: Record<string, unknown>[] = [];
  let wait: ((message: Read) => void) | undefined;
  const emit = (event: Read) => {
    const pending = wait;
    wait = undefined;
    if (pending) pending(event);
    else inbox.push(event);
  };
  const reply = (message: Record<string, unknown>) => emit({ t: "text", text: JSON.stringify(message) });
  const socket: PrivateSocket = {
    send(text) {
      expect(text).not.toContain(marker);
      const message = JSON.parse(text);
      messages.push(message);
      switch (message.t) {
        case "hello":
          reply({ v: 0, t: "challenge", machine, origin: challengeOrigin, at: Date.now(), nonce: b64u(new Uint8Array(32)) });
          break;
        case "auth": reply({ v: 0, t: "welcome" }); break;
        case "direct_flow": reply({ v: 0, t: "direct_flow_ready", version: 1 }); break;
        case "device_direct": reply({ v: 0, t: "forwarded", id: message.cmd.id }); break;
      }
      return true;
    },
    next() { return new Promise(resolve => { if (inbox.length) resolve(inbox.shift()!); else wait = resolve; }); },
    close() { emit({ t: "close" }); },
  };
  return { socket, messages };
}

function connection(openSocket: OpenPrivateSocket, debug?: { ios?: boolean }) {
  const relay: string[] = [], changed: string[] = [], refused: string[] = [];
  let active = true;
  const routes = new PrivateDirectRoutes({
    account, device, sign: () => "proof", ready: () => active, hasInventory: () => active, openSocket,
    initiallyUnconfirmedPermission: debug?.ios ?? false, budget: new DirectQueueBudget(), requestToken: () => true,
    sendRelay: text => { relay.push(text); return true; }, routeChanged: device => changed.push(device),
    onUnavailable: id => refused.push(id), onFrame: () => true,
  });
  routes.inventory(machine, 1, [endpoint]);
  routes.receiveToken(token());
  return { relay, routes, changed, refused, revoke: () => { active = false; routes.revalidate(); } };
}

describe("private device transport", () => {
  test("prefers the authenticated pinned route and fences it on loss", async () => {
    const privatePath = mockSocket();
    const session = connection(async () => ({ state: "connected", socket: privatePath.socket }));
    const first = frame();
    const next = frame();
    try {
      expect(session.routes.send(machine, first.id, first.text)).toBe(true);
      await tick();
      expect(session.relay).toEqual([]);
      expect(privatePath.messages.map(message => message.t)).toEqual(["hello", "auth", "direct_flow", "device_direct"]);
      expect(session.routes.usesRelay(machine)).toBe(false);
      privatePath.socket.close();
      await tick();
      expect(session.changed).toEqual([machine]);
      expect(session.routes.send(machine, next.id, next.text)).toBe(true);
      expect(session.relay).toEqual([next.text]);
      session.revoke();
      expect(session.routes.send(machine, first.id, first.text)).toBe(false);
    } finally { session.routes.stop(); }
  });

  test("falls back without credentials on a mismatched pin and waits for a newer offer", async () => {
    let dials = 0;
    const session = connection(async () => { dials++; return { state: "pin_mismatch" }; });
    const first = frame();
    const next = frame();
    try {
      expect(session.routes.send(machine, first.id, first.text)).toBe(true);
      await tick();
      expect(session.relay).toEqual([first.text]);
      session.routes.send(machine, next.id, next.text);
      expect(dials).toBe(1);
      expect(session.relay).toEqual([first.text, next.text]);
      session.routes.inventory(machine, 2, [endpoint]);
      session.routes.send(machine, next.id, next.text);
      expect(dials).toBe(2);
    } finally { session.routes.stop(); }
  });

  test("uses the relay immediately while iOS local-network permission is unresolved", async () => {
    let resolve!: (state: { state: "permission_waiting" }) => void;
    const session = connection(() => new Promise(done => { resolve = done; }), { ios: true });
    const first = frame();
    try {
      expect(session.routes.send(machine, first.id, first.text)).toBe(true);
      expect(session.relay).toEqual([first.text]);
      resolve({ state: "permission_waiting" });
      await tick();
      expect(session.relay).toEqual([first.text]);
    } finally { session.routes.stop(); }
  });

  test("does not send credentials when the listener claims another origin", async () => {
    const privatePath = mockSocket("wss://192.168.1.21:9000");
    const session = connection(async () => ({ state: "connected", socket: privatePath.socket }));
    const first = frame();
    try {
      expect(session.routes.send(machine, first.id, first.text)).toBe(true);
      await tick();
      expect(privatePath.messages.map(message => message.t)).toEqual(["hello"]);
      expect(session.relay).toEqual([first.text]);
    } finally { session.routes.stop(); }
  });
});
