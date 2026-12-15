import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addEntry, buildTerminalMessage, createAccount, createDevice, DeviceList, deviceSigner,
  genesisEntry, joinRequest, newThread, openTerminalMessage,
} from "@bosun/identity";
import { TERMINAL_FRAME_MS, terminalEnvelopeId, terminalHandle } from "@bosun/protocol";
import { terminalDirectory } from "./cwd.ts";
import { TERMINAL_SUPERVISOR_IDLE_MS, ThreadTerminals, type TerminalPolicySnapshot } from "./service.ts";
import type { IdentityProvider } from "../identity.ts";

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "ThreadTerminals lazily starts supervisor on first open, shuts it down after idle timeout, and transparently respawns",
  async () => {
    expect(TERMINAL_SUPERVISOR_IDLE_MS).toBe(5 * 60_000);
    const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-term-lazy-")));
    const workdir = realpathSync(mkdtempSync(join(tmpdir(), "bosun-term-cwd-")));
    const dir = terminalDirectory(workdir);
    if (!dir) throw new Error("expected pinnable workdir");
    const { keys: accountKeys } = createAccount();
    const account = accountKeys.account;
    const client = createDevice("client");
    const machine = createDevice("machine");
    const list = new DeviceList(account);
    const at = Date.now();
    list.append(genesisEntry(accountKeys, joinRequest(client, account), at));
    list.append(addEntry(list, deviceSigner(client), joinRequest(machine, account), at + 1));

    const identity = { account, machine, list, persist() {} } as unknown as IdentityProvider;
    const policy: TerminalPolicySnapshot = {
      effective: "account",
      localOverride: null,
      machineFence: 1,
      vetoes: new Map(),
      vetoFences: new Map(),
    };

    const replies: Array<ReturnType<typeof openTerminalMessage>["body"]> = [];
    const svc = new ThreadTerminals({
      home,
      identity,
      now: Date.now,
      access: () => policy,
      hasRegisteredProjects: () => true,
      resolve: () => dir,
      send: text => {
        replies.push(openTerminalMessage(JSON.parse(text), list, client, Date.now()).body);
        return true;
      },
      cancel: () => {},
      inventoryChanged: () => {},
      audit: () => {},
      idleShutdownMs: 120,
    });

    try {
      // 1. Start advertises capability WITHOUT spawning a supervisor subprocess.
      svc.start();
      expect(svc.terminalInstance).toBeDefined();
      expect(svc.supervisorRunning).toBe(false);

      // 2. Stopping a service that never started a supervisor is a clean no-op.
      const idleOnly = new ThreadTerminals({
        home: join(home, "unused"),
        identity,
        now: Date.now,
        access: () => policy,
        hasRegisteredProjects: () => true,
        resolve: () => dir,
        send: () => true,
        cancel: () => {},
        inventoryChanged: () => {},
        audit: () => {},
      });
      idleOnly.start();
      expect(idleOnly.supervisorRunning).toBe(false);
      await idleOnly.stop();
      expect(idleOnly.supervisorRunning).toBe(false);

      // 3. First authorized open lazily spawns supervisor and creates a terminal.
      const instance = svc.terminalInstance!;
      const thread = newThread(account, machine.device).thread;
      const openTerminal = async () => {
        const binding = {
          thread,
          machine: machine.device,
          project: "prj_lazy",
          epoch: 0,
          terminal: terminalHandle(),
          instance,
        };
        const reqId = terminalEnvelopeId();
        const frame = JSON.parse(buildTerminalMessage(list, client, machine.device, {
          ...binding, op: "terminal_open", cols: 80, rows: 24, expiresAt: Date.now() + TERMINAL_FRAME_MS - 100,
        }, reqId));
        await svc.receive(frame);
        const reply = replies.find(body => body.op === "terminal_output" && "replyTo" in body && body.replyTo === reqId);
        if (!reply || !("attachment" in reply)) throw new Error(`expected terminal open reply, got ${JSON.stringify(reply)}`);
        return { binding, attachment: reply.attachment };
      };

      const first = await openTerminal();
      expect(svc.supervisorRunning).toBe(true);

      // 4. Close the terminal and drop it; after idleShutdownMs with zero active terminals, supervisor exits cleanly.
      svc.closeForRouteLoss(client.device);
      const deadline = Date.now() + 5_000;
      while (svc.supervisorRunning && Date.now() < deadline) await Bun.sleep(30);
      expect(svc.supervisorRunning).toBe(false);
      // Capability stays advertised while enabled so clients can seamlessly open a fresh terminal.
      expect(svc.terminalInstance).toBe(instance);

      // 5. Next open transparently respawns the supervisor.
      const second = await openTerminal();
      expect(second.attachment).toBeTruthy();
      expect(svc.supervisorRunning).toBe(true);
    } finally {
      await svc.stop();
      rmSync(home, { recursive: true, force: true });
      rmSync(workdir, { recursive: true, force: true });
    }
  },
  15_000,
);
