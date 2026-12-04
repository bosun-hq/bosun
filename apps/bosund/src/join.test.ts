import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalBytes, ed25519Verify, sha256 } from "@bosun/crypto";
import {
  accountKey, addEntry, buildGrant, committedAccountKey, createDevice, createQrCode, createWordCode, DeviceList, deviceSigner, joinRequest, keyActiveEntry, revokeEntry, type DiscoveryEnvelope,
  type GrantEnvelope, Keyring, localProjectAddProof, localTerminalProof, openDiscovery, type PairLink, parsePairShortCode, parsePairWords, prepareFirstDevice, runPairJoiner, runPairSponsor,
} from "@bosun/identity";
import { b64u, fromB64u } from "@bosun/protocol";
import { main } from "./cli.ts";
import { bosunPaths } from "./config.ts";
import { SqliteEventLog } from "./eventlog.ts";
import { loadMachineKey, MachineIdentity, pairedRelay, pinnedAccount } from "./identity.ts";
import { machineJoiner, publishPairedMachine } from "./join.ts";
import { connectLocalPairing, localPairDirectory, requireLocalPeer, startLocalPairing } from "./local-pair.ts";
import { NativeHistoryConsent } from "./native-history/local-consent.ts";
import { terminalDirectory } from "./terminal/cwd.ts";
import { readTerminalAccess } from "./terminal/policy.ts";
import { spawnLocalPty } from "./terminal/process.ts";
import { readPairDeviceList, WebSocketRendezvous } from "./pair-relay.ts";
import { DaemonStore } from "./store.ts";
import { until } from "./testing/e2e.ts";

function accountFixture() {
  const first = prepareFirstDevice();
  const account = first.keys.account;
  const list = DeviceList.verify([first.genesis], { account });
  const { entry, material, grants: initialGrants } = accountKey({ list, author: first.device, at: Date.now() });
  const key = committedAccountKey(account, material);
  list.append(entry);
  list.append(keyActiveEntry(list, deviceSigner(first.device), material.key, Date.now()));
  const stored = DeviceList.verify(list.entries, { account });
  const grants: GrantEnvelope[] = [];
  const invitations = new Set<string>();
  return {
    account, list, stored, grants, initialGrants, key, device: first.device,
    sponsor: {
      list, device: first.device, keys: () => [key],
      fetchList: async () => stored.entries,
      append: async (added: unknown) => { stored.append(added); },
      grant: async (envelope: GrantEnvelope) => { grants.push(envelope); },
      claimInvitation: (id: string) => {
        if (invitations.has(id)) return false;
        invitations.add(id);
        return true;
      },
      confirm: () => true,
    },
  };
}

interface SocketState {
  side?: "pair" | "device"; rv?: string; device?: string; nonce?: string; at?: number;
  authenticated?: boolean; requests?: string[];
}

function startRelay(fixture: ReturnType<typeof accountFixture>, fault?: "invalid_entry" | "invalid_head", onGrants?: () => void) {
  const rooms = new Map<string, { first: Bun.ServerWebSocket<SocketState>; next?: Bun.ServerWebSocket<SocketState> }>();
  const discoveries: DiscoveryEnvelope[] = [];
  const requests: string[][] = [];
  let authentications = 0;
  let devicePageRequests = 0;
  const server = Bun.serve<SocketState, never>({
    hostname: "127.0.0.1", port: 0,
    fetch: (req, s) => s.upgrade(req, { data: {} }) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      message(ws, raw): void {
        const message = JSON.parse(String(raw));
        const send = (body: object, to = ws) => { to.send(JSON.stringify({ v: 0, ...body })); };
        const fail = () => ws.close(4000, "unexpected pairing message");
        if (message.t === "hello" && message.mode === "pair") {
          ws.data.side = "pair";
          return;
        }
        if (ws.data.side === "pair") {
          const { rv } = message;
          const room = rooms.get(rv);
          if (message.t === "pair_open") {
            if (room) return send({ t: "rejected", rv, code: "rv_busy" });
            ws.data.rv = rv;
            rooms.set(rv, { first: ws });
            return send({ t: "pair_opened", rv, expiresAt: Date.now() + 300_000 });
          }
          if (message.t === "pair_join") {
            if (!room || room.next) return send({ t: "rejected", rv, code: "rv_busy" });
            room.next = ws;
            ws.data.rv = rv;
            send({ t: "pair_peer", rv }, room.first);
            return send({ t: "pair_peer", rv });
          }
          if (!room || ws.data.rv !== rv) return fail();
          const peer = room.first === ws ? room.next : room.first;
          if (message.t === "pair_msg" && peer) { peer.send(String(raw)); return; }
          if (message.t === "pair_close") {
            peer?.close();
            return ws.close();
          }
          return fail();
        }
        const relay = `ws://127.0.0.1:${server.port}`;
        if (message.t === "hello" && message.account === fixture.account && fixture.stored.isActive(message.device)) {
          ws.data.side = "device";
          ws.data.requests = [];
          requests.push(ws.data.requests);
          ws.data.device = message.device;
          ws.data.nonce = b64u(crypto.getRandomValues(new Uint8Array(32)));
          ws.data.at = Date.now();
          return send({ t: "challenge", nonce: ws.data.nonce, relay, at: ws.data.at });
        }
        const device = ws.data.device;
        if (ws.data.side !== "device" || !device) return fail();
        if (message.t === "auth" && !ws.data.authenticated) {
          const digest = sha256(canonicalBytes({
            v: 0, t: "relay_auth", relay, account: fixture.account, device, mode: "device", nonce: ws.data.nonce, at: ws.data.at,
          }));
          if (!ed25519Verify(fixture.stored.requireActive(device).sign, digest, fromB64u(message.sig))) {
            return ws.close(4401, "invalid signature");
          }
          ws.data.authenticated = true;
          authentications++;
          send({ t: "welcome", device });
          send({ t: "cmd", id: "unverified-bootstrap-command", from: fixture.device.device });
          return send({ t: "mailbox_end", count: 0 });
        }
        if (!ws.data.authenticated) return fail();
        ws.data.requests?.push(message.t);
        if (message.t === "devs" && message.account === fixture.account) {
          devicePageRequests++;
          if (fault === "invalid_entry") {
            // The relay promises infinite progress with untrusted, malformed entries.
            send({ t: "dev", account: fixture.account, seq: message.after + 1, extra: "x".repeat(1024) });
            return send({ t: "devs_end", account: fixture.account, count: 1, after: message.after, next: message.after + 1, more: true });
          }
          // One entry per page exercises checkpoint verification across continuations.
          const records = fixture.stored.entriesAfter(message.after);
          if (records.length) send(records[0]!);
          const count = Math.min(1, records.length);
          const head = fixture.stored.checkpoint();
          if (fault === "invalid_head") head.seq++;
          return send({ t: "devs_end", account: fixture.account, count, after: message.after, next: message.after + count, more: records.length > count, head });
        }
        if (message.t === "grants" && message.to === device && message.scope === fixture.account) {
          onGrants?.();
          const grants = [...fixture.initialGrants, ...fixture.grants].filter((grant) => grant.to === device);
          for (const grant of grants) send(grant);
          return send({ t: "grants_end", to: device, scope: fixture.account, count: grants.length, more: false });
        }
        if (message.t === "accts" && message.account === fixture.account) {
          return send({ t: "accts_end", account: fixture.account, count: 0, next: message.after ?? "", more: false });
        }
        if (message.t === "discs" && message.account === fixture.account) {
          const records = discoveries.filter(record => record.author > (message.after ?? ""));
          for (const record of records) send(record);
          return send({ t: "discs_end", account: fixture.account, count: records.length,
            next: records.at(-1)?.author ?? message.after ?? "", more: false });
        }
        if (message.t === "disc") {
          if (message.key !== fixture.stored.accountKeyForPublication()) return fail();
          discoveries.push(message);
          return send({ t: "disc_stored", account: message.account, author: device, seq: message.seq });
        }
        return fail();
      },
    },
  });
  return { server, relay: `ws://127.0.0.1:${server.port}`, discoveries, requests,
    authentications: () => authentications, devicePageRequests: () => devicePageRequests };
}

test("account discovery stays paused if the signing client self-revokes during grant retrieval", async () => {
  const f = accountFixture();
  const machine = createDevice("machine");
  const entry = addEntry(f.list, deviceSigner(f.device), joinRequest(machine, f.account), Date.now());
  f.list.append(entry);
  f.stored.append(entry);
  f.grants.push(buildGrant(f.key, { id: machine.device, box: machine.box.publicKey }, f.device, f.list));
  const relay = startRelay(f, undefined, () => {
    const revoke = revokeEntry(f.list, deviceSigner(f.device), f.device.device, Date.now());
    f.list.append(revoke);
  });
  const home = mkdtempSync("/tmp/bosun-pair-revocation-");
  const log = new SqliteEventLog(join(home, "state.db"));
  try {
    const result = { account: f.account, ckpt: f.list.checkpoint(), list: f.list, relay: relay.relay };
    await publishPairedMachine(log, result, machine, "fixture", AbortSignal.timeout(3000));
    expect(f.list.accountKeyPublicationSuspended).toBe(true);
    expect(relay.discoveries).toEqual([]);
    expect(relay.authentications()).toBe(1);
    await publishPairedMachine(log, result, machine, "fixture", AbortSignal.timeout(3000));
    expect(relay.authentications()).toBe(1);
  } finally {
    log.close();
    relay.server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

for (const wordsOnly of [true, false]) {
  test(`bosun join ${wordsOnly ? "--words" : "with QR and a short code"} persists before publishing encrypted discovery`, async () => {
    const home = mkdtempSync("/tmp/bosun-pair-");
    const f = accountFixture();
    const relay = startRelay(f);
    const printed = Promise.withResolvers<string>();
    const output: string[] = [];
    const errors: string[] = [];
    try {
      const result = main(wordsOnly ? ["join", "--words"] : ["join"], {
        out: (text) => {
          output.push(text);
          const words = /^Pairing (?:words|code): (.+)$/m.exec(text)?.[1];
          if (words) printed.resolve(words);
        },
        err: (text) => errors.push(text),
        env: { BOSUN_HOME: home, BOSUN_RELAY_URL: relay.relay },
        platform: "linux",
        run: () => { throw new Error("unexpected subprocess"); },
      });
      const code = (wordsOnly ? parsePairWords : parsePairShortCode)(await printed.promise, relay.relay);
      const signal = AbortSignal.timeout(3000);
      const link = await new WebSocketRendezvous(relay.relay).join(b64u(code.rv), signal);
      const checkpoint = await runPairSponsor({ ...f.sponsor, link, signal, mode: { kind: "code", code } });
      expect(await result).toBe(0);
      expect(errors).toEqual([]);
      expect(output.join("").includes("▀")).toBe(!wordsOnly);
      expect(output.join("")).toContain(`Paired with ${f.account}`);
      expect(relay.authentications()).toBe(2);
      expect(relay.discoveries).toHaveLength(1);
      const ring = new Keyring(f.account);
      ring.add(f.key);
      expect(openDiscovery(relay.discoveries[0], { list: f.stored, accountKeys: ring }).inventory.name).toBeString();
      const paths = bosunPaths(home);
      const reopened = new SqliteEventLog(paths.stateDb);
      try {
        expect(pinnedAccount(reopened.db)).toBe(f.account);
        expect(pairedRelay(reopened.db)).toBe(relay.relay);
        const machine = await loadMachineKey(paths);
        expect(new MachineIdentity(machine, f.account, reopened.db).list.checkpoint()).toEqual(checkpoint);
      } finally { reopened.close(); }
      const rerunOutput: string[] = [];
      const rerunErrors: string[] = [];
      expect(await main(["join", "--if-needed", "--relay", "invalid-relay"], {
        env: { BOSUN_HOME: home }, platform: "linux",
        out: text => rerunOutput.push(text), err: text => rerunErrors.push(text),
        run: () => { throw new Error("unexpected subprocess"); },
      })).toBe(0);
      expect(rerunOutput.join("")).toContain("already paired");
      expect(rerunErrors).toEqual([]);
      expect(relay.authentications()).toBe(2);
    } finally {
      relay.server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test.each([
  ["argv", true], ["argv", false], ["stdin", true], ["file", true],
] as const)("a sponsor invitation from %s needs separate local account confirmation (%s)", async (source, approved) => {
  const home = mkdtempSync(join(tmpdir(), "bosun-sponsor-invite-"));
  const fixture = accountFixture();
  const relay = startRelay(fixture);
  const signal = AbortSignal.timeout(3000);
  const rv = crypto.getRandomValues(new Uint8Array(16));
  const locator = b64u(rv);
  const link = await new WebSocketRendezvous(relay.relay).open(locator, signal);
  try {
    const file = join(home, "invitation");
    if (source === "file") writeFileSync(file, `${locator}\r\n`, { mode: 0o600 });
    const args = source === "file" ? ["--invite-file", file] : source === "stdin" ? ["--invite-stdin"] : ["--invite", locator];
    let cliSas: string | undefined;
    let sponsorSas: string | undefined;
    let offered = false;
    let requested = false;
    let output = "";
    let errors = "";
    const cli = main(["join", ...args, "--relay", relay.relay], {
      env: { BOSUN_HOME: home },
      platform: "linux",
      out(line) { output += line; }, err(line) { errors += line; },
      async readInviteStdin() {
        expect(source).toBe("stdin");
        return locator;
      },
      run() { throw new Error("unexpected subprocess"); },
      async confirm(prompt) {
        const digits = /^Does (\d{6}) match/.exec(prompt)?.[1];
        if (digits) { cliSas = digits; return true; }
        expect(prompt).toContain(fixture.account);
        expect(prompt).toContain(new URL(relay.relay).origin);
        offered = true;
        return approved;
      },
    });
    const sponsoring = runPairSponsor({
      ...fixture.sponsor, link, signal, mode: { kind: "sponsor_invite", relay: relay.relay, rv },
      compareSas(digits) { sponsorSas = digits; return true; },
      confirm() { requested = true; return true; },
    });
    if (approved) await sponsoring;
    else await expect(sponsoring).rejects.toMatchObject({ code: "declined" });
    expect(await cli).toBe(approved ? 0 : 1);
    expect(cliSas).toBeString();
    expect(cliSas).toBe(sponsorSas);
    expect(offered).toBe(true);
    expect(requested).toBe(approved);
    expect(relay.discoveries).toHaveLength(approved ? 1 : 0);
    expect(output + errors).not.toContain(locator);
    expect(errors.includes("--invite exposes the locator")).toBe(source === "argv");
    if (approved) {
      expect(await main(["join", "--invite-file", join(home, "absent"), "--if-needed"], {
        env: { BOSUN_HOME: home }, platform: "linux", out() {}, err() {},
        run() { throw new Error("unexpected subprocess"); },
      })).toBe(0);
    }
  } finally {
    link.close();
    relay.server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("a redirected invitation leaves both confirmations on the controlling terminal", async () => {
  const home = mkdtempSync(join(tmpdir(), "bosun-invite-terminal-"));
  const fixture = accountFixture();
  const relay = startRelay(fixture);
  const signal = AbortSignal.timeout(5000);
  const rv = crypto.getRandomValues(new Uint8Array(16));
  const locator = b64u(rv);
  const link = await new WebSocketRendezvous(relay.relay).open(locator, signal);
  const file = join(home, "invite");
  writeFileSync(file, locator + "\n", { mode: 0o600 });
  let output = "";
  let sponsorSas: string | undefined;
  const decoder = new TextDecoder();
  const pty = spawnLocalPty([
    "/bin/sh", "-c", 'exec "$BUN" "$CLI" join --invite-stdin --relay "$RELAY" < "$INVITE"',
  ], realpathSync(home), {
    BUN: process.execPath, CLI: join(import.meta.dir, "cli.ts"), RELAY: relay.relay, INVITE: file,
    BOSUN_HOME: home, PATH: "/usr/bin:/bin", TERM: "xterm-256color",
  }, { cols: 80, rows: 24, onData(bytes) { output += decoder.decode(bytes, { stream: true }); return true; } });
  const sponsor = runPairSponsor({
    ...fixture.sponsor, link, signal, mode: { kind: "sponsor_invite", relay: relay.relay, rv },
    compareSas(digits) { sponsorSas = digits; return true; },
  });
  void sponsor.catch(() => {});
  try {
    await until(() => sponsorSas !== undefined && /Does \d{6} match/.test(output), 3000, "comparison prompt");
    expect(/Does (\d{6}) match/.exec(output)?.[1]).toBe(sponsorSas);
    expect(pty.write(Buffer.from("y\n"))).toBe(true);
    await until(() => output.includes(`Join account ${fixture.account}`), 3000, "account prompt");
    expect(pty.write(Buffer.from("y\n"))).toBe(true);
    await sponsor;
    expect(await pty.exited).toEqual({ code: 0, signal: null });
    expect(output).not.toContain(locator);
    expect(relay.discoveries).toHaveLength(1);
  } finally {
    await pty.close();
    link.close();
    relay.server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("an interrupted pairing cannot reuse its QR or words after reopening the machine database", async () => {
  const home = mkdtempSync(join(tmpdir(), "bosun-pair-claims-"));
  const path = join(home, "state.db");
  const device = createDevice("machine");
  const relay = "wss://relay.example";
  const disconnected = new Error("disconnected after sending a share");
  try {
    for (const code of [createQrCode(relay), createWordCode(relay).code]) {
      let sent = 0;
      const makeLink = (): PairLink => ({
        send: () => { sent++; },
        receive: async () => { throw disconnected; },
        close() {},
      });
      const attempt = async () => {
        const log = new SqliteEventLog(path);
        try {
          return await runPairJoiner({
            ...machineJoiner(log, device, "machine", process.platform), mode: { kind: "code", code }, link: makeLink(),
          });
        } finally {
          log.close();
        }
      };
      await expect(attempt()).rejects.toBe(disconnected);
      expect(sent).toBe(1);
      await expect(attempt()).rejects.toMatchObject({ code: "rv_busy" });
      expect(sent).toBe(1);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("pair bootstrap rejects an invalid list entry before following the next page", async () => {
  const f = accountFixture();
  const relay = startRelay(f, "invalid_entry");
  try {
    await expect(readPairDeviceList(relay.relay, f.account, f.device, f.list.checkpoint(), AbortSignal.timeout(3000)))
      .rejects.toMatchObject({ code: "invalid" });
    expect(relay.devicePageRequests()).toBe(1);
  } finally { relay.server.stop(true); }
});

test("pair bootstrap uses the signed device socket only for device-list pages", async () => {
  const f = accountFixture();
  const relay = startRelay(f);
  try {
    const entries = await readPairDeviceList(relay.relay, f.account, f.device, f.list.checkpoint(), AbortSignal.timeout(3000));
    expect(entries).toEqual(f.stored.entries);
    expect(relay.authentications()).toBe(1);
    expect(relay.requests).toEqual([["devs", "devs", "devs"]]);
    expect(relay.discoveries).toHaveLength(0);
  } finally { relay.server.stop(true); }
});

test("pair bootstrap refuses a terminal page with a different reported head", async () => {
  const f = accountFixture();
  const relay = startRelay(f, "invalid_head");
  try {
    await expect(readPairDeviceList(relay.relay, f.account, f.device, f.list.checkpoint(), AbortSignal.timeout(3000)))
      .rejects.toMatchObject({ code: "invalid" });
  } finally { relay.server.stop(true); }
});

test("a client can sponsor a machine through the daemon's owner-only Unix socket", async () => {
  const home = mkdtempSync(join(homedir(), ".bosun-pair-"));
  const runtimeEnv = { HOME: home, XDG_RUNTIME_DIR: home };
  const dir = localPairDirectory(runtimeEnv, true);
  const f = accountFixture();
  const rejoined = createDevice("client");
  const addRejoined = addEntry(f.list, deviceSigner(f.device), joinRequest(rejoined, f.account), Date.now());
  f.list.append(addRejoined);
  f.stored.append(addRejoined);
  const relay = startRelay(f);
  const paths = bosunPaths(home);
  const child = Bun.spawn({
    cmd: [process.execPath, join(import.meta.dir, "cli.ts"), "daemon"],
    env: { ...runtimeEnv, BOSUN_HOME: home, PATH: "/usr/bin:/bin" },
    stdin: "ignore", stdout: "ignore", stderr: "ignore",
  });
  const socketPath = join(dir, "pair.sock");
  const consentPath = join(dir, "native-history.sock");
  const projectPath = join(dir, "project-add.sock");
  const picked = mkdtempSync(join(tmpdir(), "bosun-pick-"));
  let link: PairLink | undefined;
  let busySocket: ReturnType<typeof createConnection> | undefined;
  try {
    await until(() => {
      const socket = statSync(socketPath, { throwIfNoEntry: false });
      return !!socket?.isSocket() && (socket.mode & 0o777) === 0o600;
    }, 3000, "local pairing socket");
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(socketPath).uid).toBe(process.getuid!());
    expect(existsSync(consentPath)).toBe(false);
    expect(existsSync(projectPath)).toBe(false);
    const signal = AbortSignal.timeout(3000);
    link = await connectLocalPairing(dir, signal);
    const busy = createConnection({ path: socketPath, allowHalfOpen: true });
    busySocket = busy;
    const response = Promise.withResolvers<string>();
    let text = "";
    busy.setEncoding("utf8");
    busy.on("connect", () => {
      requireLocalPeer(busy);
      expect(() => requireLocalPeer(busy, process.getuid!() + 1)).toThrow("same kernel peer UID");
    });
    busy.on("data", (chunk: string) => { text += chunk; });
    busy.on("end", () => response.resolve(text));
    busy.on("error", response.reject);
    expect(JSON.parse(await response.promise)).toEqual({ t: "pair_abort", reason: "rv_busy" });
    // Keep the client's write half open. Daemon activation awaits closing the
    // listener, which must complete even while this rejected client stays open.
    const ckpt = await runPairSponsor({
      ...f.sponsor, mode: { kind: "local", relay: relay.relay }, signal, link,
    });
    const machine = await loadMachineKey(paths);
    const device = machine.device;
    const discovery = () => relay.discoveries.find(record => record.author === device);
    await until(() => discovery() !== undefined, 5000, "daemon discovery on the signed session");
    // Bootstrap and daemon both authenticate. A reconnect can add attempts.
    expect(relay.authentications()).toBeGreaterThanOrEqual(2);
    const ring = new Keyring(f.account);
    ring.add(f.key);
    expect(openDiscovery(discovery(), { list: f.stored, accountKeys: ring }).envelope.author).toBe(device);
    const log = new SqliteEventLog(paths.stateDb);
    try {
      expect(new MachineIdentity(machine, f.account, log.db).list.checkpoint()).toEqual(ckpt);
    } finally { log.close(); }

    // The paired listener uses the same private path and requires an active client's proof.
    await until(() => {
      const socket = statSync(socketPath, { throwIfNoEntry: false });
      return !!socket && (socket.mode & 0o777) === 0o600;
    }, 3000, "paired local terminal access socket");
    const project = "prj_demo-project";
    const demo = join(home, "demo-project");
    mkdirSync(demo);
    const policy = join(home, "terminal-access.json");
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    await until(() => {
      const socket = statSync(consentPath, { throwIfNoEntry: false });
      return !!socket && socket.uid === process.getuid!() && (socket.mode & 0o777) === 0o600;
    }, 3000, "owner-only native history consent socket");
    const consentRequest = async (body: object) => {
      const timeout = AbortSignal.timeout(3000);
      const local = await connectLocalPairing(dir, timeout, "native-history.sock");
      try {
        local.send(encoder.encode(JSON.stringify({ v: 0, ...body })));
        return JSON.parse(decoder.decode(await local.receive(timeout)));
      } finally { local.close(); }
    };
    await until(() => {
      const socket = statSync(projectPath, { throwIfNoEntry: false });
      return !!socket?.isSocket() && socket.uid === process.getuid!() && (socket.mode & 0o777) === 0o600;
    }, 3_000, "owner-only paired project registration socket");
    const registrationDeadline = AbortSignal.timeout(3_000);
    const registration = await connectLocalPairing(dir, registrationDeadline, "project-add.sock");
    try {
      const challenge: unknown = JSON.parse(decoder.decode(await registration.receive(registrationDeadline)));
      const { path: _, ...directory } = terminalDirectory(realpathSync(picked))!;
      const proof = localProjectAddProof(f.list, f.device, challenge, { path: picked, directory }, device, Date.now());
      registration.send(encoder.encode(JSON.stringify(proof)));
      expect(JSON.parse(decoder.decode(await registration.receive(registrationDeadline)))).toMatchObject({
        v: 0, t: "local_project_add_result", outcome: "applied",
      });
    } finally { registration.close(); }
    const consentStatus = { v: 0, t: "native_history_status", account: f.account, device, enabled: false };
    const consentSet = { t: "native_history_set", account: f.account, device, enabled: true };
    expect(await consentRequest({ t: "native_history_get" })).toEqual(consentStatus);
    expect(await consentRequest({ ...consentSet, device: f.device.device }))
      .toEqual({ v: 0, t: "native_history_error", reason: "invalid" });
    expect(await consentRequest({ ...consentSet, path: home }))
      .toEqual({ v: 0, t: "native_history_error", reason: "invalid" });
    expect(await consentRequest(consentSet)).toEqual({ ...consentStatus, enabled: true });
    let output = "";
    const cli = (args: string[]) => main(args, {
      env: { ...runtimeEnv, BOSUN_HOME: home }, platform: process.platform,
      out: text => { output += text; }, err: text => { throw new Error(text); },
      run: async () => { throw new Error("unexpected CLI subprocess"); },
    });
    const request = async <T>(build: (challenge: unknown) => T) => {
      const timeout = AbortSignal.timeout(3000);
      const paired = await connectLocalPairing(dir, timeout);
      try {
        const proof = build(JSON.parse(decoder.decode(await paired.receive(timeout))));
        paired.send(encoder.encode(JSON.stringify(proof)));
        expect(JSON.parse(decoder.decode(await paired.receive(timeout)))).toEqual({ v: 0, t: "terminal_access_ready" });
        return proof;
      } finally { paired.close(); }
    };
    expect(await consentRequest({ ...consentSet, enabled: false })).toEqual(consentStatus);
    // A consent reply must arrive after the lock is free for the next CLI operation.
    expect(await cli(["project", "add", "--id", project, "--", demo])).toBe(0);
    const persisted = new DaemonStore(new SqliteEventLog(paths.stateDb));
    try {
      expect(new NativeHistoryConsent(persisted, { account: f.account, device }, true).enabled).toBe(false);
    } finally { persisted.close(); }
    const proof = await request(challenge => localTerminalProof(f.list, f.device, challenge, { action: "identify" }, undefined, Date.now()).proof);
    expect(readTerminalAccess(policy).size).toBe(0);
    await expect(request(() => proof)).rejects.toThrow();
    expect(readTerminalAccess(policy).size).toBe(0);
    expect(await cli(["terminal", "allow", project, "--this-client"])).toBe(0);
    expect(statSync(policy).mode & 0o777).toBe(0o600);
    output = "";
    expect(await cli(["terminal", "list", "--json"])).toBe(0);
    expect(JSON.parse(output)).toEqual([{ project, device: f.device.device }]);
    expect(await cli(["terminal", "deny", project, "--device", f.device.device])).toBe(0);
    expect(readTerminalAccess(policy).size).toBe(0);
    await request(challenge => localTerminalProof(f.list, f.device, challenge, { action: "allow", project }, undefined, Date.now()).proof);
    expect(readTerminalAccess(policy).get(project)).toEqual(new Set([f.device.device]));

    // Sign-out releases this device's local shortcut, even while membership remains active.
    await request(challenge => localTerminalProof(f.list, f.device, challenge, { action: "forget" }, undefined, Date.now()).proof);
    await expect(cli(["terminal", "allow", project, "--this-client"])).rejects.toThrow("使用 --device ID");
    expect(readTerminalAccess(policy).get(project)).toEqual(new Set([f.device.device]));
    expect(await cli(["terminal", "deny", project, "--device", f.device.device])).toBe(0);

    // If sign-out could not reach the daemon, identify must disable the stale shortcut.
    await request(challenge => localTerminalProof(f.list, f.device, challenge, { action: "identify" }, undefined, Date.now()).proof);
    await request(challenge => localTerminalProof(f.list, rejoined, challenge, { action: "identify" }, undefined, Date.now()).proof);
    await expect(cli(["terminal", "allow", project, "--this-client"])).rejects.toThrow("使用 --device ID");
    expect(readTerminalAccess(policy).size).toBe(0);
    await request(challenge => localTerminalProof(f.list, rejoined, challenge, { action: "allow", project }, undefined, Date.now()).proof);
    expect(readTerminalAccess(policy).get(project)).toEqual(new Set([rejoined.device]));
    expect(await cli(["terminal", "deny", project, "--this-client"])).toBe(0);
    expect(readTerminalAccess(policy).size).toBe(0);

    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
  } finally {
    link?.close();
    busySocket?.destroy();
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    relay.server.stop(true);
    rmSync(picked, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}, 15_000);

for (const scenario of ["replaced", "wrong_role"] as const) {
  test(`local sponsor rejects a ${scenario} socket request before append`, async () => {
    const home = mkdtempSync(join(homedir(), ".bosun-pair-"));
    const dir = localPairDirectory({ HOME: home, XDG_RUNTIME_DIR: home }, true);
    const path = join(dir, "pair.sock");
    const f = accountFixture();
    const checkpoint = f.stored.checkpoint();
    const listener = await startLocalPairing(dir, {
      joiner: {
        device: createDevice(scenario === "wrong_role" ? "client" : "machine"), name: "local", platform: process.platform,
        fetchList: async () => { throw new Error("must not bootstrap"); },
        persist: () => { throw new Error("must not persist"); },
      },
      isPaired: () => false, onError() {},
    });
    const signal = AbortSignal.timeout(3000);
    try {
      if (scenario === "replaced") {
        chmodSync(home, 0o770);
        await expect(connectLocalPairing(dir, signal)).rejects.toMatchObject({ code: "local_peer" });
        chmodSync(home, 0o700);
      }
      const link = await connectLocalPairing(dir, signal);
      await expect(runPairSponsor({
        ...f.sponsor, mode: { kind: "local", relay: "wss://relay.example" }, signal, link,
        confirm: () => {
          if (scenario === "wrong_role") throw new Error("must not ask for confirmation");
          // A same-UID replacement cannot reuse the old connection's approval.
          renameSync(path, path + ".old");
          symlinkSync(path + ".old", path);
          return true;
        },
      })).rejects.toMatchObject({ code: scenario === "replaced" ? "local_peer" : "invalid" });
      expect(f.stored.checkpoint()).toEqual(checkpoint);
      expect(f.grants).toHaveLength(0);
    } finally {
      await listener.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
}
