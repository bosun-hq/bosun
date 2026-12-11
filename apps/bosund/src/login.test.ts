import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountKey, committedAccountKey, createPairShortCode, DeviceList, deviceSigner,
  keyActiveEntry, prepareFirstDevice, runPairSponsor, WebSocketRendezvous,
  type GrantEnvelope,
} from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { main } from "./cli.ts";
import { bosunPaths } from "./config.ts";
import { SqliteEventLog } from "./eventlog.ts";
import { pairedRelay } from "./identity.ts";

function setupFixture() {
  const first = prepareFirstDevice();
  const account = first.keys.account;
  const list = DeviceList.verify([first.genesis], { account });
  const { entry, material } = accountKey({ list, author: first.device, at: Date.now() });
  const key = committedAccountKey(account, material);
  list.append(entry);
  list.append(keyActiveEntry(list, deviceSigner(first.device), material.key, Date.now()));
  const stored = DeviceList.verify(list.entries, { account });
  const grants: GrantEnvelope[] = [];
  const invitations = new Set<string>();
  return {
    account, list, stored, grants, key, device: first.device,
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

interface SockState { side?: "pair" | "device"; rv?: string; device?: string; }

function startMockRelay(fixture: ReturnType<typeof setupFixture>) {
  const rooms = new Map<string, { first: Bun.ServerWebSocket<SockState>; openerProto: number; next?: Bun.ServerWebSocket<SockState> }>();
  const announced: Array<{ rv: string; device: string; role: string; expiresAt: number }> = [];
  const server = Bun.serve<SockState, never>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, s) {
      const url = new URL(req.url);
      if (url.pathname === "/ws" && s.upgrade(req, { data: {} })) return undefined;
      if (req.method === "POST" && url.pathname === "/v0/machine-sign-in/email/start") {
        return Response.json({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/v0/machine-sign-in/email/verify") {
        const body = await req.json() as { otp?: string };
        if (body.otp !== "654321") return Response.json({ error: "invalid_code" }, { status: 401 });
        return Response.json({ session: "a".repeat(43), account: fixture.account, expiresAt: Date.now() + 300_000 });
      }
      if (req.method === "POST" && url.pathname === "/v0/join-announcements") {
        const body = await req.json() as { rv: string; device: string; role: string; expiresAt: number };
        announced.push(body);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw));
        const send = (body: object, to = ws) => { to.send(JSON.stringify({ v: 0, ...body })); };
        if (msg.t === "hello" && msg.mode === "pair") { ws.data.side = "pair"; return; }
        if (msg.t === "hello" && msg.mode === "device") {
          ws.data.side = "device";
          ws.data.device = msg.device;
          send({ t: "challenge", nonce: b64u(new Uint8Array(32)), relay: `ws://127.0.0.1:${server.port}`, at: Date.now() });
          return;
        }
        if (ws.data.side === "device") {
          if (msg.t === "auth") { send({ t: "welcome", device: ws.data.device, online: [] }); return; }
          if (msg.t === "devs") {
            const entries = fixture.stored.entries.slice(msg.after ?? 0);
            for (const entry of entries) send(entry);
            const ckpt = fixture.stored.checkpoint();
            send({ t: "devs_end", account: fixture.account, after: msg.after ?? 0, count: entries.length, next: fixture.stored.entries.length, more: false, head: { seq: ckpt.seq, hash: ckpt.hash } });
            return;
          }
          if (msg.t === "grants") {
            const mine = fixture.grants.filter(g => g.to === ws.data.device);
            for (const g of mine) send(g);
            send({ t: "grants_end", to: ws.data.device, scope: msg.scope, count: mine.length, next: mine.length, more: false });
            return;
          }
          if (msg.t === "disc") {
            send({ t: "disc_stored", account: msg.account, author: msg.author, seq: msg.seq });
            return;
          }
          return;
        }
        const { rv } = msg;
        if (msg.t === "pair_open") {
          rooms.set(rv, { first: ws, openerProto: msg.proto === 1 ? 1 : 0 });
          ws.data.rv = rv;
          send({ t: "pair_opened", rv, expiresAt: Date.now() + 300_000 });
        } else if (msg.t === "pair_join") {
          const room = rooms.get(rv);
          if (!room || room.next) { send({ t: "rejected", rv, code: "rv_busy" }); return; }
          room.next = ws;
          ws.data.rv = rv;
          const proto = Math.min(room.openerProto, msg.proto === 1 ? 1 : 0);
          const peer = proto === 1 ? { t: "pair_peer", rv, proto: 1 } : { t: "pair_peer", rv };
          send(peer, room.first);
          send(peer, ws);
        } else if (msg.t === "pair_msg") {
          const room = rooms.get(rv);
          if (!room?.next) return;
          const other = room.first === ws ? room.next : room.first;
          other.send(String(raw));
        } else if (msg.t === "pair_close") {
          rooms.delete(rv);
        }
      },
    },
  });
  return {
    relayUrl: `ws://127.0.0.1:${server.port}/ws`,
    announced,
    stop: () => server.stop(true),
  };
}

describe("bosun login", () => {
  test("bosun login --code reads pairing code from stdin (never argv) and pairs with zero terminal prompts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bosun-login-code-"));
    const fixture = setupFixture();
    const relay = startMockRelay(fixture);
    try {
      const { text, code } = createPairShortCode(relay.relayUrl);
      const rendezvous = new WebSocketRendezvous(relay.relayUrl);
      const sponsorLink = await rendezvous.open(b64u(code.rv), AbortSignal.timeout(5_000), { proto: 1 });
      let out = "";
      let confirmedMachine = "";

      const [codeExit] = await Promise.all([
        main(["login", "--code", "--name", "prod-vm", "--relay", relay.relayUrl], {
          out: (t) => { out += t; },
          err: () => {},
          env: { BOSUN_HOME: dir },
          run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
          platform: "linux",
          readInviteStdin: async () => text,
          confirm: async () => { throw new Error("code flow must not prompt terminal"); },
        }),
        (async () => {
          await runPairSponsor({
            ...fixture.sponsor,
            link: sponsorLink,
            mode: { kind: "code", code },
            confirm: (req) => { confirmedMachine = req.name; return true; },
          });
        })(),
      ]);

      expect(codeExit).toBe(0);
      expect(confirmedMachine).toBe("prod-vm");
      expect(out).toContain(fixture.account);
      const log = new SqliteEventLog(bosunPaths(dir).stateDb);
      try {
        expect(pairedRelay(log.db)).toBe(relay.relayUrl);
      } finally {
        log.close();
      }
    } finally {
      relay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bosun login --headless uses email OTP + pairV1 single-screen sponsor approval + single terminal confirmation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bosun-login-headless-"));
    const fixture = setupFixture();
    const relay = startMockRelay(fixture);
    try {
      let out = "";
      const prompts = ["dev@example.test", "654321"];
      let confirmPrompt = "";
      let sasDisplayed = "";

      const cliTask = main(["login", "--headless", "--name", "ssh-box", "--relay", relay.relayUrl], {
        out: (t) => { out += t; },
        err: () => {},
        env: { BOSUN_HOME: dir },
        run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
        platform: "linux",
        readLine: async () => prompts.shift() ?? "",
        confirm: async (prompt) => { confirmPrompt = prompt; return true; },
      });

      // Wait for announcement to arrive at relay
      const deadline = Date.now() + 5_000;
      while (relay.announced.length === 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(relay.announced).toHaveLength(1);
      const notice = relay.announced[0]!;

      const rendezvous = new WebSocketRendezvous(relay.relayUrl);
      const sponsorLink = await rendezvous.join(notice.rv, AbortSignal.timeout(5_000), { proto: 1 });
      const rvBytes = Uint8Array.from(Buffer.from(notice.rv, "base64url"));
      await runPairSponsor({
        ...fixture.sponsor,
        link: sponsorLink,
        mode: {
          kind: "sas", relay: relay.relayUrl, rv: rvBytes, account: fixture.account,
          joiner: notice.device, expiresAt: notice.expiresAt, role: "machine",
        },
        accountHint: "d***@example.test",
        confirmPreview: (preview) => {
          sasDisplayed = preview.sas;
          expect(preview.name).toBe("ssh-box");
          expect(preview.role).toBe("machine");
          expect(preview.choices).toHaveLength(3);
          return true;
        },
        confirm: () => { throw new Error("pairV1 must not show a second confirm dialog"); },
      });

      expect(await cliTask).toBe(0);
      expect(out).toContain(`${sasDisplayed.slice(0, 3)} ${sasDisplayed.slice(3)}`);
      expect(confirmPrompt).toContain("d***@example.test");
      expect(confirmPrompt).toContain("ssh-box");
    } finally {
      relay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
