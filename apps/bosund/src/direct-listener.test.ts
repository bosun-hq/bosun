import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws-node";
import { ed25519PublicKey, ed25519Sign, issueRelayAccessToken, machineDirectAuthDigest, relayTransportAuthDigest } from "@bosun/crypto";
import { addEntry, buildPortMessage, createAccount, createDevice, deviceSigner, DirectQueueBudget, genesisEntry, joinRequest,
  newThread, openPortMessage } from "@bosun/identity";
import { b64u, directId } from "@bosun/protocol";
import { DirectCertificates } from "./direct-certificate.ts";
import { privateListenerState, relayVerificationKeys, startPrivateListener } from "./direct-listener.ts";
import { isTailscaleIpv4, privateAddress } from "./direct-network.ts";
import { MachineIdentity } from "./identity.ts";
import { until } from "./testing/e2e.ts";

test("private address parsing rejects public, wildcard, mapped, and scoped wire addresses", () => {
  for (const address of ["0.0.0.0", "::", "8.8.8.8", "::1", "127.0.0.1", "172.32.0.1", "100.128.0.1",
    "::ffff:192.168.0.1", "fe80::1%en0", "224.0.0.1", "ff02::1"]) expect(privateAddress(address)).toBeUndefined();
  for (const address of ["10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.0.1", "100.64.0.1",
    "100.127.255.255", "fe80::1", "febf::1", "fc00::1", "fd00::1"]) expect(privateAddress(address)).toBe(address);
  expect(isTailscaleIpv4("100.64.0.1")).toBe(true);
  expect(isTailscaleIpv4("fc00::1")).toBe(false);
});

test("relay keys reply is closed, bounded, and rejects duplicate keys", () => {
  const entry = { kid: "key.1", pub: b64u(new Uint8Array(32)) };
  expect(relayVerificationKeys({ v: 0, t: "relay_keys", keys: [entry] })?.size).toBe(1);
  expect(relayVerificationKeys({ v: 0, t: "relay_keys", keys: [entry, entry] })).toBeUndefined();
  expect(relayVerificationKeys({ v: 0, t: "relay_keys", keys: [{ ...entry, pub: `${entry.pub}=` }] })).toBeUndefined();
  expect(relayVerificationKeys({ v: 0, t: "relay_keys", keys: [entry], other: true })).toBeUndefined();
});

test("private WSS verifies machine-bound proof and forwards sealed frames only for an enrolled client", async () => {
  const home = mkdtempSync(join(tmpdir(), "bosun-direct-test-"));
  const db = new Database(":memory:");
  const certificates = new DirectCertificates(home);
  const state = privateListenerState();
  let listener: Awaited<ReturnType<typeof startPrivateListener>> | undefined;
  const sockets: WebSocket[] = [];
  try {
    const certificate = await certificates.stage();
    certificates.promote();
    expect(certificates.read()?.pin).toBe(certificate.pin);
    const client = createDevice("client");
    const machine = createDevice("machine");
    const { keys } = createAccount();
    const identity = new MachineIdentity(machine, keys.account, db);
    identity.extendList([genesisEntry(keys, joinRequest(client, keys.account), 1)]);
    identity.extendList([addEntry(identity.list, deviceSigner(client), joinRequest(machine, keys.account), 2)]);
    const issuer = "https://account.example.test";
    const audience = "wss://relay.example.test";
    const seed = new Uint8Array(32).fill(12);
    const signingKeys = new Map([["test", ed25519PublicKey(seed)]]);
    const now = Date.now;
    const iat = Math.floor(now() / 1000);
    const token = issueRelayAccessToken({ iss: issuer, aud: audience, account: keys.account, device: client.device,
      role: "client", pub: b64u(client.sign.publicKey), iat, exp: iat + 90 }, "test", seed);
    const received: string[] = [];
    const { thread } = newThread(keys.account, machine.device);
    listener = await startPrivateListener({ address: { address: "127.0.0.1", host: "127.0.0.1", name: "loopback", index: 0 },
      fixtureAddress: value => value === "127.0.0.1", certificate, state, identity, budget: new DirectQueueBudget(),
      ready: () => ({ issuer, audience, keys: signingKeys }), now, onClose: () => {}, onFailure: () => {},
      onFrame: async (message, route) => {
        const opened = openPortMessage(message, identity.list, machine);
        received.push(opened.body.thread);
        expect(JSON.stringify(message)).not.toContain(thread);
        route.send(buildPortMessage(identity.list, machine, client.device, { op: "port_reply", thread,
          replyTo: opened.id, listeners: [] }, directId()));
      },
    });
    const unauthenticated = createConnection({ host: "127.0.0.1", port: Number(new URL(listener.origin).port) });
    try {
      await new Promise<void>((resolve, reject) => { unauthenticated.once("connect", resolve); unauthenticated.once("error", reject); });
      await until(() => state.admissions.size === 1, 1000, "TCP socket reserved before TLS");
    } finally { unauthenticated.destroy(); }
    await until(() => state.admissions.size === 0, 1000, "TCP reservation released at close");
    // npm ws uses the Node convention (undefined accepts); Bun's similarly
    // named native option expects a boolean in its declarations.
    const checkServerIdentity = () => undefined as unknown as boolean;
    const oldTls = new WebSocket(`${listener.origin}/ws`, { ca: certificate.cert, checkServerIdentity,
      minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
    sockets.push(oldTls);
    await new Promise<void>((resolve, reject) => {
      oldTls.once("open", () => reject(new Error("TLS downgrade was accepted")));
      oldTls.once("error", () => resolve());
    });
    const connect = async (cert = certificate.cert) => {
      const inbox: Record<string, unknown>[] = [];
      const ws = new WebSocket(`${listener!.origin}/ws`, { ca: cert, checkServerIdentity,
        minVersion: "TLSv1.3", maxVersion: "TLSv1.3" });
      sockets.push(ws);
      ws.on("message", data => inbox.push(JSON.parse(data.toString())));
      await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
      ws.send(JSON.stringify({ v: 0, t: "hello", mode: "device", account: keys.account, device: client.device, machine: machine.device }));
      await until(() => inbox.some(message => message.t === "challenge"));
      return { ws, inbox, challenge: inbox[0]! };
    };

    const wrong = await connect();
    const invalid = relayTransportAuthDigest({ relay: wrong.challenge.origin as string, account: keys.account,
      device: client.device, nonce: wrong.challenge.nonce as string, at: wrong.challenge.at as number });
    const closed = new Promise<number>(resolve => wrong.ws.once("close", resolve));
    wrong.ws.send(JSON.stringify({ v: 0, t: "auth", token, sig: b64u(ed25519Sign(client.sign.seed, invalid)) }));
    expect(await closed).toBe(4401);

    const { ws, inbox, challenge } = await connect();
    const direct = machineDirectAuthDigest({ origin: challenge.origin as string, machine: machine.device, account: keys.account,
      device: client.device, nonce: challenge.nonce as string, at: challenge.at as number });
    ws.send(JSON.stringify({ v: 0, t: "auth", token, sig: b64u(ed25519Sign(client.sign.seed, direct)) }));
    await until(() => inbox.some(message => message.t === "welcome"));
    ws.send(JSON.stringify({ v: 0, t: "direct_flow", version: 1 }));
    await until(() => inbox.some(message => message.t === "direct_flow_ready"));
    const id = directId();
    ws.send(buildPortMessage(identity.list, client, machine.device, { op: "ports_list", thread }, id));
    await until(() => inbox.some(message => message.t === "device_direct"));
    expect(inbox).toContainEqual({ v: 0, t: "forwarded", id });
    expect(received).toEqual([thread]);
    const reply = inbox.find(message => message.t === "device_direct")!;
    expect(JSON.stringify(reply)).not.toContain(thread);
    expect(openPortMessage(reply, identity.list, client).body).toMatchObject({ op: "port_reply", replyTo: id });
    ws.send(JSON.stringify({ v: 0, t: "forwarded", id: (reply.cmd as { id: string }).id }));
    const next = await certificates.stage();
    expect(next.pin).not.toBe(certificate.pin);
    expect(certificates.read()?.pin).toBe(certificate.pin);
    certificates.promote();
    listener.rotate(next);
    expect(certificates.read()?.pin).toBe(next.pin);
    await connect(next.cert);
  } finally {
    for (const socket of sockets) socket.terminate();
    listener?.close();
    db.close();
    const tls = join(home, "direct-tls");
    for (const filename of ["tls.pem", "tls-next.pem"]) {
      try { unlinkSync(join(tls, filename)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    rmdirSync(tls);
    rmdirSync(home);
  }
});
