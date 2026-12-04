import { expect, test } from "bun:test";
import { constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open as openFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommand, buildTerminalMessage, Keyring, openDiscovery, openTerminalMessage } from "@bosun/identity";
import { b64u, fromB64u, TERMINAL_FRAME_BYTES, TERMINAL_FRAME_MS, terminalEnvelopeId, terminalHandle, type TerminalBinding, type TerminalBody, type TerminalRequest } from "@bosun/protocol";
import { bosunPaths } from "../config.ts";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import { folderProbeRoot } from "../projects/folder-probe.ts";
import { addProject, FileProjectRegistry, projectsPath } from "../projects/index.ts";
import { makeRepo } from "../projects/testkit.ts";
import { workspaceGit } from "../projects/workspace-git.ts";
import { fixture, TestClient, until } from "../testing/e2e.ts";
import { probeTerminalDirectory } from "./cwd.ts";
import { readLocalTerminalPolicy, setLocalTerminalOverride, setLocalTerminalVeto } from "./policy.ts";

const encoder = new TextEncoder();
const inventory: DiscoveryInventory = {
  refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "terminal-fixture",
};

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "two FIFO-blocked Desktop projects leave other thread, terminal, and recovery operations available",
  async () => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-folder-roots-")));
    const paths = bosunPaths(f.dir);
    const fifo = new Map<string, string>();
    const writers: FileHandle[] = [];
    let blocked = false;
    const entered = new Set<string>();
    try {
      const desktop = ["one", "two"].map(name => ({ id: "prj_" + name, path: join(home, "Desktop", name) }));
      const outside = { id: "prj_outside", path: join(home, "Projects", "outside") };
      mkdirSync(join(home, "Desktop"));
      mkdirSync(join(home, "Projects"));
      for (const project of desktop) fifo.set(project.path, join(home, project.id + ".fifo"));
      expect(Bun.spawnSync(["mkfifo", ...fifo.values()]).exitCode).toBe(0);
      const projects = new FileProjectRegistry(projectsPath(paths), {
        env: { ...process.env, HOME: home, BOSUN_HOME: f.dir },
        probeDirectory: path => {
          const pipe = blocked ? fifo.get(path) : undefined;
          return probeTerminalDirectory(path, pipe ? async (name, flags) => {
            entered.add(path);
            await (await openFile(pipe, "r")).close();
            return openFile(name, flags);
          } : undefined, folderProbeRoot(path, home, f.dir));
        },
      });
      for (const project of [...desktop, outside]) {
        await makeRepo(project.path, null);
        expect((await workspaceGit(project.path)("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
          "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Fixture")).exitCode).toBe(0);
        expect(await projects.add(project.path, { id: project.id })).toMatchObject({ ok: true });
      }
      const opts = {
        projects, discovery: { name: "Folder root fixture", inventory },
        terminalAccess: () => readLocalTerminalPolicy(join(f.dir, "terminal-policy.json")),
      };
      const first = await f.bosund(opts);
      const threads = await Promise.all([...desktop, outside].map(async project => ({
        ...project, thread: await f.createThread("fake", { project: project.id, workspace: "worktree", base: "main" }),
      })));
      await first.bosund.stop();
      first.store.close();
      blocked = true;
      const restarted = await f.bosund(opts);
      await until(() => entered.size === 1, 3_000, "Desktop FIFO open");
      expect(restarted.bosund.relayConnected).toBe(true);

      const send = (thread: string) => f.client.call({ op: "send", thread, text: "fixture", delivery: "new" });
      expect(await send(threads[2]!.thread)).toMatchObject({ outcome: "accepted" });
      const fresh = await f.createThread("fake", { project: outside.id });
      expect(await send(fresh)).toMatchObject({ outcome: "accepted" });

      const { account, client, machine } = f;
      const keys = new Keyring(account);
      keys.add(f.accountMaterial);
      client.ws!.send(JSON.stringify({ v: 0, t: "discs", account }));
      const instance = () => client.inbox.filter(row => row.t === "disc" && row.author === machine.device)
        .flatMap(row => openDiscovery(row, { list: client.list, accountKeys: keys }).inventory.terminalInstance ?? []).at(-1);
      await until(() => !!instance(), 3_000, "terminal capability");
      const open = async (project: string, thread: string) => {
        const id = terminalEnvelopeId();
        client.ws!.send(buildTerminalMessage(client.list, client.keys, machine.device, {
          op: "terminal_open", thread, machine: machine.device, project, epoch: 0, terminal: terminalHandle(),
          instance: instance()!, expiresAt: Date.now() + TERMINAL_FRAME_MS - 100, cols: 80, rows: 24,
        }, id));
        const reply = () => client.inbox.filter(row => row.t === "device_direct")
          .map(row => openTerminalMessage(row, client.list, client.keys, Date.now()).body)
          .find(body => body.op === "terminal_output" && "replyTo" in body && body.replyTo === id);
        await until(() => !!reply(), 3_000, "terminal open result");
        return reply()!;
      };
      expect(await open(outside.id, fresh)).toHaveProperty("attachment");

      const waiting = threads.slice(0, 2).find(project => !entered.has(project.path))!;
      expect(await send(waiting.thread)).toMatchObject({ outcome: "rejected", reason: "busy" });
      expect(await open(waiting.id, waiting.thread)).toMatchObject({ error: "busy" });
      expect(f.logs).toContain(`project folder check busy id=${waiting.id}`);
      expect(f.logs).not.toContain(`project needs folder access id=${waiting.id}`);
      expect(entered.size).toBe(1);
      for (const pipe of fifo.values()) writers.push(await openFile(pipe, constants.O_RDWR | constants.O_NONBLOCK));
      // The OS completes the original read on a worker. Wait for its root slot to be released.
      expect(await projects.folderAccess(join(home, "Desktop"))).toMatchObject({ status: "ready" });
      for (const project of threads.slice(0, 2)) {
        expect(await send(project.thread)).toMatchObject({ outcome: "accepted" });
      }
      expect(entered.size).toBe(2);
    } finally {
      for (const pipe of fifo.values()) {
        const writer = await openFile(pipe, constants.O_RDWR | constants.O_NONBLOCK).catch(() => undefined);
        if (writer) writers.push(writer);
      }
      await f.cleanup();
      await Promise.all(writers.map(writer => writer.close()));
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000,
);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "signed relay terminal uses the writer's project cwd, replays bytes and revokes live access",
  async () => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    const unlockFolder = Promise.withResolvers<void>();
    let blockedFolder = false;
    let blockedOpens = 0;
    const { account, client, machine } = f;
    const project = { ...f.project, path: join(f.dir, "checkout") };
    const peer = new TestClient(f.peer, () => f.relay.port!, machine, client.list, true);
    try {
      await makeRepo(project.path, null);
      const git = await workspaceGit(project.path)("-c", "user.name=Terminal fixture", "-c", "user.email=terminal@example.test",
        "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Fixture");
      expect(git.exitCode).toBe(0);
      const registryHome = bosunPaths(join(f.dir, "terminal-project-registry"));
      const registryFile = projectsPath(registryHome);
      await addProject(registryHome, project.path, project.id);
      const policy = join(f.dir, "terminal-policy.json");
      let skew = 0;
      const now = () => Date.now() + skew;
      const { bosund, store } = await f.bosund({
        now, discovery: { name: "Terminal fixture", inventory },
        projects: new FileProjectRegistry(registryFile, { probeDirectory: path =>
          probeTerminalDirectory(path, blockedFolder && path === project.path ? () => {
            blockedOpens++;
            return unlockFolder.promise.then(() => { throw Object.assign(new Error(), { code: "EACCES" }); });
          } : undefined),
        }),
        terminalAccess: () => readLocalTerminalPolicy(policy),
      });
      const thread = await f.createThread();
      const otherThread = await f.createThread("fake", { workspace: "worktree", base: "main" });
      expect(store.thread(otherThread)?.cwd).toBe(join(f.dir, "worktrees", otherThread));

      const keys = new Keyring(account);
      keys.add(f.accountMaterial);
      client.ws!.send(JSON.stringify({ v: 0, t: "discs", account }));
      const advertisements = () => client.inbox.filter(row => row.t === "disc" && row.author === machine.device)
        .map(row => openDiscovery(row, { list: client.list, accountKeys: keys }).inventory);
      await until(() => advertisements().at(-1)?.terminalInstance !== undefined, 3000, "automatic terminal capability");
      expect(advertisements().at(-1)?.terminalPolicy).toEqual({ mode: "account", revision: 0, localOverride: null });

      const send = (body: TerminalRequest, id = terminalEnvelopeId()) => {
        const text = buildTerminalMessage(client.list, client.keys, machine.device, body, id);
        client.ws!.send(text);
        return text;
      };
      const receivedAt = new Map<string, number>();
      client.ws!.addEventListener("message", ({ data }) => {
        const frame = JSON.parse(String(data));
        if (frame.t === "device_direct" && typeof frame.cmd?.id === "string") {
          receivedAt.set(frame.cmd.id, now());
        }
      });
      const verified = new Map<object, TerminalBody>();
      const messages = () => client.inbox.filter(row => row.t === "device_direct").map(row => {
        const cached = verified.get(row);
        if (cached) return cached;
        const at = receivedAt.get((row.cmd as { id: string }).id);
        if (at === undefined) throw new Error("Missing terminal frame receipt time");
        // The fixture jumps forward to expire a session. Validate earlier frames at receipt.
        const frame = openTerminalMessage(row, client.list, client.keys, at).body;
        verified.set(row, frame);
        return frame;
      });
      const open = async (binding: TerminalBinding, shape: { cols: number; rows: number } | { after: number }, sendId = terminalEnvelopeId()) => {
        const expiresAt = now() + TERMINAL_FRAME_MS - 100;
        const wire = send({ ...binding, op: "terminal_open", expiresAt, ...shape }, sendId);
        await until(() => messages().some(body => body.op === "terminal_output" && "replyTo" in body && body.replyTo === sendId),
          3000, "verified terminal open reply");
        const result = messages().find(body => body.op === "terminal_output" && "replyTo" in body && body.replyTo === sendId)!;
        if (result.op !== "terminal_output" || !("replyTo" in result)) throw new Error("Expected terminal open result");
        expect(result).toMatchObject(binding);
        return { result, wire };
      };

      const binding: TerminalBinding = {
        machine: machine.device, project: project.id, thread, epoch: 0,
        instance: advertisements().at(-1)!.terminalInstance!, terminal: terminalHandle(),
      };
      const size = { cols: 80, rows: 24 };
      setLocalTerminalVeto(policy, project.id, client.keys.device, true);
      const vetoed = await open(binding, size);
      expect(vetoed.result).toMatchObject({ error: "terminal_denied" });
      expect(f.logs.filter(line => line.startsWith("terminal open ")))
        .toEqual([expect.stringMatching(new RegExp(`^terminal open at=\\d+ device=${client.keys.device} kind=create request=${vetoed.result.replyTo} outcome=terminal_denied$`))]);
      setLocalTerminalVeto(policy, project.id, client.keys.device, false);
      client.ws!.send(vetoed.wire);
      const scratch = await f.createThread("fake", { project: null });
      expect((await open({ ...binding, thread: scratch, terminal: terminalHandle() }, size)).result)
        .toMatchObject({ error: "unknown_project" });
      expect((await open({ ...binding, instance: terminalHandle() }, size)).result).toMatchObject({ error: "stale" });
      expect((await open({ ...binding, epoch: 1 }, size)).result).toMatchObject({ error: "denied" });

      const id = terminalEnvelopeId();
      const openBody = { ...binding, op: "terminal_open", expiresAt: now() + 9000, ...size } as const;
      const forged = JSON.parse(buildTerminalMessage(client.list, client.keys, machine.device, openBody, id));
      forged.cmd.sig = b64u(new Uint8Array(64));
      client.ws!.send(JSON.stringify(forged));
      await Bun.sleep(75);
      expect(messages().some(body => "replyTo" in body && body.replyTo === id)).toBe(false);
      const { result: created, wire } = await open(binding, size, id);
      if (!("attachment" in created)) throw new Error(`Terminal creation failed: ${created.error}`);
      const first = created.attachment;
      expect(JSON.parse(wire).cmd.ct).not.toContain(project.path);

      // Both the signed duplicate and the same direct envelope on the mailbox are inert.
      client.ws!.send(wire);
      client.ws!.send(JSON.stringify(JSON.parse(wire).cmd));
      await until(() => client.inbox.some(row => row.t === "error" && row.id === id && row.code === "invalid"));

      await peer.connect();
      const machineId = terminalEnvelopeId();
      const machineOpen = buildCommand({ list: peer.list, from: peer.keys, to: machine.device, body: openBody, id: machineId });
      const machineFrame = { v: 0, t: "device_direct", cmd: machineOpen };
      peer.ws!.send(JSON.stringify(machineFrame));
      await until(() => peer.inbox.some(row => row.t === "error" && row.id === machineId && row.code === "direct_unavailable"));
      // Even if the writer receives such a frame, it can only audit the authenticated sender.
      const unexpectedRouteUse = (): never => { throw new Error("Non-client frame touched terminal routing"); };
      await bosund["terminals"]!.receive(machineFrame, {
        path: "relay", select: unexpectedRouteUse, isSelected: unexpectedRouteUse, send: unexpectedRouteUse,
      });
      expect(f.logs.some(line => line.endsWith(`device=${peer.keys.device} outcome=terminal_denied`))).toBe(true);

      const input = (attachment: string, seq: number, command: string, target = binding) =>
        send({ ...target, op: "terminal_input", attachment, seq, data: b64u(encoder.encode(command)), expiresAt: now() + 9000 });
      input(first, 0, "exit 87\n", { ...binding, thread: otherThread });
      send({ ...binding, op: "terminal_resize", attachment: first, seq: 0, cols: 103, rows: 39, expiresAt: now() + 9000 });
      input(first, 1, "pwd; stty size\n");
      const output = (attachment: string) => messages().flatMap(body =>
        body.op === "terminal_output" && "offset" in body && body.attachment === attachment
          ? [fromB64u(body.data)] : []);
      const content = (attachment: string) => Buffer.concat(output(attachment)).toString();
      await until(() => content(first).includes(`${project.path}\r\n39 103\r\n`), 3000, "cwd and applied resize in PTY output");
      expect(messages().filter(body => "replyTo" in body && body.replyTo === id)).toHaveLength(1);
      expect((await open(binding, { after: Number.MAX_SAFE_INTEGER })).result).toMatchObject({ error: "invalid_cursor" });

      const { result: replayed } = await open(binding, { after: 0 });
      if (!("attachment" in replayed)) throw new Error("Expected attached terminal");
      const second = replayed.attachment;
      expect(second).not.toBe(first);
      await until(() => content(second).includes(`${project.path}\r\n39 103\r\n`), 3000, "signed replay");
      input(first, 2, "exit 87\n");
      input(second, 1, "exit 89\n"); // sequence gap detaches without applying
      input(second, 0, "exit 88\n");
      const { result: attached } = await open(binding, { after: replayed.end });
      if (!("attachment" in attached)) throw new Error("Expected reattached terminal");
      input(attached.attachment, 0, "head -c 300000 /dev/zero | tr '\\000' Z; exit 23\n");
      input(attached.attachment, 0, "exit 87\n");
      await until(() => messages().some(body => body.op === "terminal_exit" && body.attachment === attached.attachment && body.code === 23),
        5000, "natural exit with final offset");
      const { result: retained } = await open(binding, { after: 0 });
      if (!("attachment" in retained)) throw new Error("Expected retained exit replay");
      expect(retained.start).toBeGreaterThan(0);
      expect(retained.end - retained.start).toBe(256 * 1024);
      await until(() => messages().some(body => body.op === "terminal_exit" && body.attachment === retained.attachment && body.code === 23),
        5000, "retained exit replay");
      const retainedFrames = messages().filter(body => "attachment" in body && body.attachment === retained.attachment);
      expect(retainedFrames[1]).toMatchObject({ gapFrom: 0, gapTo: retained.start });
      expect(Buffer.concat(output(retained.attachment)).length).toBe(256 * 1024);
      expect(retainedFrames.at(-1)).toMatchObject({ op: "terminal_exit", end: retained.end, code: 23, reason: "exited" });

      // Policy loss invalidates an idle PTY, including its replay buffer and attachments.
      const live = { ...binding, thread: otherThread, terminal: terminalHandle() };
      const { result: openLive } = await open(live, size);
      if (!("attachment" in openLive)) throw new Error("Expected live terminal");
      input(openLive.attachment, 0, "pwd\n", live);
      await until(() => content(openLive.attachment).includes(`${project.path}\r\n`), 3000, "second terminal output");
      const revokeAt = Date.now();
      const disabled = await client.call({
        op: "terminal_policy_set", mode: "disabled", ifRevision: 0, expiresAt: now() + 30_000,
      });
      expect(disabled).toMatchObject({ outcome: "accepted", disposition: "applied" });
      expect((await open(live, { after: 0 })).result).toMatchObject({ error: "terminal_disabled" });
      await until(() => advertisements().at(-1)?.terminalInstance === undefined &&
        advertisements().at(-1)?.terminalPolicy?.mode === "disabled", 3000, "withdrawal of terminal capability");
      expect(Date.now() - revokeAt).toBeLessThan(5000);

      setLocalTerminalOverride(policy, "account", "disabled");
      await until(() => advertisements().at(-1)?.terminalPolicy?.localOverride === "account" &&
        advertisements().at(-1)?.terminalInstance !== undefined, 3000, "local override restores capability");
      expect((await open(live, { after: 0 })).result).toMatchObject({ error: "stale" });
      expect((await open(binding, { after: 0 })).result).toMatchObject({ error: "stale" });
      const closing = { ...live, terminal: terminalHandle() };
      const { result: openClosing } = await open(closing, size);
      if (!("attachment" in openClosing)) throw new Error("Expected a new terminal before explicit close");
      const close = { ...closing, op: "terminal_close", attachment: openClosing.attachment, seq: 0, expiresAt: now() + 9000 } as const;
      const closeWire = send(close);
      client.ws!.send(closeWire);
      await until(() => messages().some(body => body.op === "terminal_exit" && body.attachment === close.attachment && body.reason === "closed"),
        5000, "explicit close and reaping");

      const detaching = { ...live, terminal: terminalHandle() };
      const { result: detachOpen } = await open(detaching, size);
      if (!("attachment" in detachOpen)) throw new Error("Expected a new terminal before detach");
      input(detachOpen.attachment, 1, "exit 87\n", detaching);
      await Bun.sleep(75);
      skew += 5 * 60_000 + 100;
      const { result: detached } = await open(detaching, { after: 0 });
      if (!("attachment" in detached)) throw new Error("Expected retained terminal after detach timeout");
      await until(() => messages().some(body => body.op === "terminal_exit" && body.attachment === detached.attachment && body.reason === "expired"),
        5000, "detach timeout exit");
      skew += 61_000;
      expect((await open(detaching, { after: 0 })).result).toMatchObject({ error: "stale" });

      // Use a fake clock to expire an old authorization without changing system clocks.
      const expired = { ...openBody, terminal: terminalHandle() };
      client.ws!.send(buildTerminalMessage(client.list, client.keys, machine.device, expired));
      await Bun.sleep(75);

      // Open verifies the persisted pin and never adopts a root whose pin disappeared.
      const pinnedRegistry = readFileSync(registryFile);
      writeFileSync(registryFile, JSON.stringify({ projects: [project] }));
      const unpinned = { ...binding, terminal: terminalHandle() };
      expect((await open(unpinned, size)).result).toMatchObject({ error: "terminal_unpinned" });
      writeFileSync(registryFile, pinnedRegistry);

      const idle = { ...binding, terminal: terminalHandle() };
      const existing = (await open(idle, size)).result;
      if (!("attachment" in existing)) throw new Error("Expected a terminal before the folder access check");
      blockedFolder = true;
      const pendingOpen = open({ ...binding, terminal: terminalHandle() }, size);
      await until(() => blockedOpens === 1, 3_000, "new terminal folder probe");
      input(existing.attachment, 0, "printf 'still-running\\n'\n", idle);
      await until(() => content(existing.attachment).includes("still-running\r\n"),
        3_000, "existing terminal output during the blocked open");
      expect((await pendingOpen).result).toMatchObject({ error: "terminal_unpinned" });
      expect(blockedOpens).toBe(1);
      blockedFolder = false;
      unlockFolder.resolve();

      // A distinct real checkout at the same registered path cannot open a fresh PTY.
      renameSync(project.path, join(f.dir, "original-checkout"));
      await makeRepo(project.path, null);
      for (const replacedThread of [thread, otherThread]) {
        const replaced = { ...binding, thread: replacedThread, terminal: terminalHandle() };
        expect((await open(replaced, size)).result).toMatchObject({ error: "terminal_unpinned" });
      }
      expect(advertisements().at(-1)?.terminalInstance).toBeDefined();
      expect(f.logs.filter(line => line.startsWith("terminal open ") && line.endsWith("outcome=created"))).toHaveLength(5);
      expect(f.logs.join("\n")).not.toContain(project.path);
      expect(f.logs.join("\n")).not.toContain("pwd; stty size");
    } finally {
      unlockFolder.resolve();
      peer.disconnect();
      await f.cleanup();
    }
  },
  20_000,
);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "signed relay carries a full-screen PTY stream, resize signal and byte-exact replay",
  async () => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    try {
      const { account, client, machine, project } = f;
      const paths = bosunPaths(join(f.dir, "terminal-registry"));
      await addProject(paths, project.path, project.id);
      const policy = join(f.dir, "terminal-policy.json");
      await f.bosund({
        discovery: { name: "Terminal fidelity fixture", inventory },
        projects: new FileProjectRegistry(projectsPath(paths)),
        terminalAccess: () => readLocalTerminalPolicy(policy),
      });
      const thread = await f.createThread();
      const keys = new Keyring(account);
      keys.add(f.accountMaterial);
      client.ws!.send(JSON.stringify({ v: 0, t: "discs", account }));
      const instance = () => {
        const row = client.inbox.findLast(row => row.t === "disc" && row.author === machine.device);
        return row && openDiscovery(row, { list: client.list, accountKeys: keys }).inventory.terminalInstance;
      };
      await until(() => instance() !== undefined, 3000, "terminal readiness");
      const binding = { thread, machine: machine.device, project: project.id, epoch: 0,
        instance: instance()!, terminal: terminalHandle() };
      const send = (body: TerminalRequest, id = terminalEnvelopeId()) => client.ws!.send(
        buildTerminalMessage(client.list, client.keys, machine.device, body, id),
      );
      const frames: TerminalBody[] = [];
      client.ws!.addEventListener("message", ({ data }) => {
        const row = JSON.parse(String(data));
        if (row.t === "device_direct") frames.push(openTerminalMessage(row, client.list, client.keys, Date.now()).body);
      });
      const open = async (shape: { cols: number; rows: number } | { after: number }) => {
        const replyTo = terminalEnvelopeId();
        send({ ...binding, op: "terminal_open", expiresAt: Date.now() + 9000, ...shape }, replyTo);
        const response = () => frames.find(body => "replyTo" in body && body.replyTo === replyTo);
        await until(() => response() !== undefined, 3000, "terminal open reply");
        const result = response()!;
        expect(result).toMatchObject(binding);
        if (!("attachment" in result && "start" in result)) throw new Error("Terminal open failed");
        return result;
      };
      const stream = (attachment: string) => frames.filter(body => "attachment" in body && body.attachment === attachment);
      const output = (attachment: string, from = 0) => {
        let cursor = from;
        const chunks = stream(attachment).flatMap(body => {
          if ("gapFrom" in body) throw new Error(`Unexpected terminal gap at ${body.gapFrom}`);
          if (!("offset" in body)) return [];
          expect(body.offset).toBe(cursor);
          const chunk = fromB64u(body.data);
          expect(chunk.length).toBeLessThanOrEqual(TERMINAL_FRAME_BYTES);
          cursor += chunk.length;
          return [chunk];
        });
        return Buffer.concat(chunks);
      };
      const input = (attachment: string, seq: number, bytes: Uint8Array) =>
        send({ ...binding, op: "terminal_input", attachment, seq, data: b64u(bytes), expiresAt: Date.now() + 9000 });

      const setup = Buffer.from("\x1b[?1049h\x1b[?25l\x1b[5 q\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?2004h" +
        "\x1b[38;5;45m\x1b[48;2;17;34;51m\x1b]8;;https://example.test\x07link\x1b]8;;\x07");
      const restore = Buffer.from("\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l");
      const wide = Buffer.from("中文");
      const mouse = Buffer.from("\x1b[<0;5;9M\x1b[<32;6;9M\x1b[<0;6;9m\x1b[<64;6;9M");
      const paste = Buffer.from("\x1b[200~" + "中文\n".repeat(2500) + "\x1b[201~");
      const inputBytes = Buffer.concat([mouse, paste, Buffer.from([0, 0xff, 0x80, 0x0d])]);
      const burst = Buffer.from(Uint8Array.from({ length: 160 * 1024 }, (_, i) => i % 256));
      const prefix = Buffer.concat([setup, wide.subarray(0, 1)]);
      writeFileSync(join(project.path, "tui-start"), prefix);
      writeFileSync(join(project.path, "tui-wide"), wide.subarray(1));
      writeFileSync(join(project.path, "tui-burst"), burst);
      writeFileSync(join(project.path, "tui-stop"), restore);
      writeFileSync(join(project.path, "tui-probe.sh"), `set -e
stty raw -echo
resized=
trap 'resized=1' WINCH
tput smcup >/dev/null
tput kmous >/dev/null
printf '\\036geometry:%s:%s:%s:' "$TERM" "$(locale charmap)" "$(tput colors)"
stty size
cat tui-start
while [ -z "$resized" ]; do sleep 0.01; done
cat tui-wide
printf 'resized:'
stty size
dd bs=1 count=${inputBytes.length} 2>/dev/null
cat tui-burst tui-stop
`);

      const { attachment } = await open({ cols: 93, rows: 27 });
      input(attachment, 0, encoder.encode("exec /bin/sh ./tui-probe.sh\n"));
      await until(() => output(attachment).includes(prefix), 3000, "initial TUI modes and partial UTF-8 output");
      const marker = Buffer.from("\x1egeometry:xterm-256color:UTF-8:256:27 93\n");
      const initial = output(attachment);
      const markerAt = initial.indexOf(marker);
      expect(markerAt).toBeGreaterThanOrEqual(0);
      expect(initial.subarray(markerAt)).toEqual(Buffer.concat([marker, prefix]));

      send({ ...binding, op: "terminal_resize", attachment, seq: 1, cols: 107, rows: 41, expiresAt: Date.now() + 9000 });
      const resized = Buffer.from("resized:41 107\n");
      await until(() => output(attachment).includes(resized), 3000, "SIGWINCH and updated PTY geometry");
      for (let offset = 0, seq = 2; offset < inputBytes.length; offset += TERMINAL_FRAME_BYTES, seq++) {
        input(attachment, seq, inputBytes.subarray(offset, offset + TERMINAL_FRAME_BYTES));
      }
      const exit = (id: string) => stream(id).find(body => body.op === "terminal_exit");
      await until(() => exit(attachment) !== undefined, 5000, "complete TUI output and natural exit");
      const live = output(attachment);
      expect(live.subarray(markerAt)).toEqual(Buffer.concat([marker, setup, wide, resized, inputBytes, burst, restore]));
      expect(exit(attachment)).toMatchObject({ end: live.length, code: 0, reason: "exited" });

      // Resume inside the UTF-8 character. Offsets belong to the byte stream.
      const after = initial.length - 1;
      const replay = await open({ after });
      expect(replay).toMatchObject({ start: 0, end: live.length });
      await until(() => exit(replay.attachment) !== undefined, 5000, "replayed TUI bytes and exit");
      expect(output(replay.attachment, after)).toEqual(live.subarray(after));
      expect(exit(replay.attachment)).toMatchObject({ end: live.length, code: 0, reason: "exited" });
    } finally {
      await f.cleanup();
    }
  },
  20_000,
);
