import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTerminalMessage, Keyring, openDiscovery, openTerminalMessage } from "@bosun/identity";
import { fromB64u, TERMINAL_FRAME_MS, terminalEnvelopeId, terminalHandle, type TerminalBinding } from "@bosun/protocol";
import { bosunPaths } from "../config.ts";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import { FileProjectRegistry, projectsPath } from "../projects/index.ts";
import { makeRepo } from "../projects/testkit.ts";
import { fixture, until } from "../testing/e2e.ts";
import { readLocalTerminalPolicy } from "./policy.ts";
import { ThreadTerminals, type TerminalPolicySnapshot } from "./service.ts";

const encoder = new TextEncoder();
const inventory: DiscoveryInventory = {
  refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "terminal-fixture",
};

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "closing a terminal frees the client slot for immediate reopen while still enforcing live client cap",
  async () => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-reopen-")));
    const paths = bosunPaths(f.dir);
    try {
      const projectPath = join(home, "repo");
      await makeRepo(projectPath, null);
      const projects = new FileProjectRegistry(projectsPath(paths), { env: { ...process.env, HOME: home, BOSUN_HOME: f.dir } });
      expect(await projects.add(projectPath, { id: "prj_reopen" })).toMatchObject({ ok: true });
      const daemon = await f.bosund({
        projects,
        discovery: { name: "Reopen fixture", inventory },
        terminalAccess: () => readLocalTerminalPolicy(join(f.dir, "terminal-policy.json")),
      });
      try {
        const thread = await f.createThread("fake", { project: "prj_reopen" });
        const { account, client, machine } = f;
        const keys = new Keyring(account);
        keys.add(f.accountMaterial);
        client.ws!.send(JSON.stringify({ v: 0, t: "discs", account }));
        const instance = () => client.inbox.filter(row => row.t === "disc" && row.author === machine.device)
          .flatMap(row => openDiscovery(row, { list: client.list, accountKeys: keys }).inventory.terminalInstance ?? []).at(-1);
        await until(() => !!instance(), 5_000, "terminal capability");

        const messages = () => client.inbox.filter(row => row.t === "device_direct")
          .map(row => openTerminalMessage(row, client.list, client.keys, Date.now()).body);

        const openNew = async () => {
          const binding: TerminalBinding = {
            thread, machine: machine.device, project: "prj_reopen", epoch: 0,
            terminal: terminalHandle(), instance: instance()!,
          };
          const id = terminalEnvelopeId();
          client.ws!.send(buildTerminalMessage(client.list, client.keys, machine.device, {
            ...binding, op: "terminal_open", cols: 80, rows: 24, expiresAt: Date.now() + TERMINAL_FRAME_MS - 100,
          }, id));
          const reply = () => messages().find(body => body.op === "terminal_output" && "replyTo" in body && body.replyTo === id);
          await until(() => !!reply(), 5_000, "terminal open reply");
          return { binding, reply: reply()! };
        };

        const closeTerm = (binding: TerminalBinding, attachment: string) => {
          client.ws!.send(buildTerminalMessage(client.list, client.keys, machine.device, {
            ...binding, op: "terminal_close", attachment, seq: 0, expiresAt: Date.now() + TERMINAL_FRAME_MS - 100,
          }, terminalEnvelopeId()));
        };

        // Open 2 live terminals (MAX_CLIENT_ENTRIES = 2).
        const first = await openNew();
        const second = await openNew();
        expect("attachment" in first.reply).toBe(true);
        expect("attachment" in second.reply).toBe(true);

        // A 3rd while both are live MUST still be rejected with busy.
        const thirdLive = await openNew();
        expect(thirdLive.reply).toMatchObject({ error: "busy" });

        // Explicitly close both terminals and IMMEDIATELY open a replacement (0ms wait — previously rejected with busy for 60s!).
        if (!("attachment" in first.reply) || !("attachment" in second.reply)) throw new Error("Expected attachments");
        closeTerm(first.binding, first.reply.attachment);
        closeTerm(second.binding, second.reply.attachment);

        const reopened = await openNew();
        expect("attachment" in reopened.reply).toBe(true);
        if (!("attachment" in reopened.reply)) throw new Error("Expected immediate reopen attachment");
        const att = reopened.reply.attachment;

        // Verify the reopened terminal actually executes commands.
        client.ws!.send(buildTerminalMessage(client.list, client.keys, machine.device, {
          ...reopened.binding, op: "terminal_input", attachment: att, seq: 0,
          data: Buffer.from(encoder.encode("echo REOPEN_OK\n")).toString("base64url"),
          expiresAt: Date.now() + TERMINAL_FRAME_MS - 100,
        }, terminalEnvelopeId()));
        await until(() => Buffer.concat(messages().flatMap(body =>
          body.op === "terminal_output" && "offset" in body && body.attachment === att ? [fromB64u(body.data)] : [],
        )).toString().includes("REOPEN_OK"), 5_000, "reopened terminal output");
      } finally {
        await daemon.bosund.stop();
        daemon.store.close();
      }
    } finally {
      await f.cleanup();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("ensureCreateCapacity waits for another owner's closing slot under global-cap contention and bounds retained eviction by wallDeadline without cascading", async () => {
  const now = 1_796_074_800_000;
  const policy: TerminalPolicySnapshot = {
    effective: "account",
    localOverride: null,
    machineFence: 1,
    vetoes: new Map(),
    vetoFences: new Map(),
  };
  const makeService = (discardImpl: (terminal: string) => Promise<{ kind: "stale" }>) => {
    const svc = new ThreadTerminals({
      home: "/tmp",
      identity: {
        account: "acct_test",
        machine: { device: "dev_machine" },
        list: {
          frozen: false,
          get: (id: string) => ({ device: id, role: "client", revokedSeq: undefined }),
          isActive: () => true,
        },
      } as never,
      now: () => now,
      access: () => policy,
      hasRegisteredProjects: () => true,
      resolve: () => null,
      send: () => true,
      cancel: () => {},
      inventoryChanged: () => {},
      audit: () => {},
    });
    const priv = svc as unknown as {
      entries: Map<string, Record<string, unknown>>;
      reaping: Map<string, Record<string, unknown>>;
      supervisorReady: boolean;
      supervisor: { send: () => void; discard: (terminal: string) => Promise<{ kind: "stale" }>; stop: () => Promise<void> };
      notifySlotChange: () => void;
      ensureCreateCapacity: (client: string, body: { project: string; expiresAt: number }, p: TerminalPolicySnapshot) => Promise<string>;
    };
    priv.supervisorReady = true;
    priv.supervisor = { send: () => {}, discard: discardImpl, stop: async () => {} };
    return { svc, priv };
  };

  // Case 1: Global-cap contention (8 sessions across 4 clients). Client 1 is closing one session; Client 5 (0 sessions)
  // must wait for Client 1's closing slot to free instead of failing immediately with "busy".
  {
    const { priv } = makeService(async () => ({ kind: "stale" }));
    for (let c = 1; c <= 4; c++) {
      for (let k = 1; k <= 2; k++) {
        const term = `trm_c${c}_${k}`;
        priv.entries.set(term, {
          binding: { thread: "thr_1", machine: "dev_machine", project: "prj_1", epoch: 0, terminal: term, instance: "inst_1" },
          owner: `client_${c}`,
          directory: { path: "/tmp" },
          machineFence: 1,
          vetoFence: 0,
          created: now,
          lastInput: now,
          opening: false,
          closing: c === 1 && k === 1,
          routeGeneration: 0,
        });
      }
    }
    setTimeout(() => {
      priv.entries.delete("trm_c1_1");
      priv.notifySlotChange();
    }, 60);
    const outcome = await priv.ensureCreateCapacity("client_5", { project: "prj_1", expiresAt: now + 30_000 }, policy);
    expect(outcome).toBe("ok");
  }

  // Case 2: Slow/hanging discard during evictRetained must be bounded by wallDeadline and NEVER cascade-evict a 2nd innocent retained session.
  {
    const discarded: string[] = [];
    const hang = Promise.withResolvers<{ kind: "stale" }>();
    const { priv } = makeService(async (terminal) => {
      discarded.push(terminal);
      return hang.promise;
    });
    for (const [idx, retainUntil] of [[1, now + 1_000], [2, now + 50_000]] as const) {
      const term = `trm_ret_${idx}`;
      priv.entries.set(term, {
        binding: { thread: "thr_1", machine: "dev_machine", project: "prj_1", epoch: 0, terminal: term, instance: "inst_1" },
        owner: "client_1",
        directory: { path: "/tmp" },
        machineFence: 1,
        vetoFence: 0,
        created: now - 10_000,
        lastInput: now - 10_000,
        retainUntil,
        opening: false,
        closing: idx === 1,
        routeGeneration: 0,
      });
    }
    const started = Date.now();
    const outcome = await priv.ensureCreateCapacity("client_1", { project: "prj_1", expiresAt: now + 30_000 }, policy);
    const elapsed = Date.now() - started;
    expect(outcome).toBe("busy");
    // Must stay bounded by CLOSE_REOPEN_WAIT_MS (1500ms) + modest timer slack, and only evict 1 victim (never cascading to trm_ret_2).
    expect(elapsed).toBeLessThan(2_200);
    expect(discarded).toEqual(["trm_ret_1"]);
    expect(priv.entries.has("trm_ret_2")).toBe(true);
    hang.resolve({ kind: "stale" });
  }
});
