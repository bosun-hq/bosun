import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildTerminalMessage, Keyring, localProjectAddProof, openDiscovery, openTerminalMessage, readDiscoveredProjects } from "@bosun/identity";
import { b64u, fromB64u, terminalEnvelopeId, terminalHandle, type TerminalBinding, type TerminalRequest } from "@bosun/protocol";
import { bosunPaths } from "../config.ts";
import { connectLocalPairing } from "../local-pair.ts";
import { stageNativeHistory } from "../native-history/staging.ts";
import { serveLocalProjectAdd } from "../projects/local-add.ts";
import { T3PublicationQueue } from "../t3/publication.ts";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import { FileProjectRegistry } from "../projects/index.ts";
import { makeRepo, writeSession } from "../projects/testkit.ts";
import { fixture, until } from "../testing/e2e.ts";
import { terminalDirectory } from "./cwd.ts";
import { readLocalTerminalPolicy } from "./policy.ts";

const inventory: DiscoveryInventory = {
  refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "unknown",
};

class FixtureProjectRegistry extends FileProjectRegistry {
  override suggestions(options?: Parameters<FileProjectRegistry["suggestions"]>[0]) {
    // Production discovery skips temporary directories. This fixture lives in one.
    return super.suggestions({ ...options, ignoreRoots: [] });
  }
}

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "picked paths stay private after parent aliases and duplicate aliases disappear",
  async () => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    let listener: Awaited<ReturnType<typeof serveLocalProjectAdd>> | undefined;
    let socketDirectory: string | undefined;
    try {
      const { account, client, machine } = f;
      const parent = join(f.dir, "physical-parent");
      const parentAlias = join(f.dir, "picker-parent");
      const alias = join(parent, "prior-checkout");
      const duplicateAlias = join(f.dir, "duplicate-checkout");
      const checkout = join(f.dir, "picked-checkout");
      const claude = join(f.dir, ".claude");
      mkdirSync(parent);
      mkdirSync(duplicateAlias);
      symlinkSync(parent, parentAlias);
      await makeRepo(alias, null);
      writeSession(join(claude, "projects", "fixture", "session.jsonl"), [{ cwd: alias }], Date.now());
      const env = { ...process.env, HOME: f.dir, CLAUDE_CONFIG_DIR: claude,
        CODEX_HOME: join(f.dir, "fixtures", "codex"), BOSUN_HOME: join(f.dir, "state") };
      const projects = new FixtureProjectRegistry(join(f.dir, "projects.json"), { env });
      const { bosund, store, identity } = await f.bosund({
        projects, discovery: { name: "Picker writer", homeDirectory: f.dir, inventory },
        nativeHistoryEnv: env, nativeHistoryEnabled: false,
      });
      const keys = new Keyring(account);
      keys.add(f.accountMaterial);
      client.ws!.send(JSON.stringify({ v: 0, t: "discs", account }));
      const latestInventory = () => {
        const row = client.inbox.findLast(message => message.t === "disc" && message.author === machine.device);
        return row && openDiscovery(row, { list: client.list, accountKeys: keys }).inventory;
      };
      const displayPath = "~/physical-parent/prior-checkout";
      const advertised = () => readDiscoveredProjects(latestInventory()?.discovered)
        ?.find(project => project.path === displayPath);
      await until(() => advertised() !== undefined, 5_000, "previously advertised checkout");
      const candidate = advertised()!.candidate;
      const nativeCandidates = () => bosund["inventory"]?.nativeImportCandidates();
      await until(() => bosund["inventory"]?.["acknowledgedCandidates"]?.entries.some(row => row.candidate === candidate) === true,
        5_000, "acknowledged candidate for native history");
      const remote = await client.call({ op: "project_add", candidate, path: alias });
      expect(remote).toMatchObject({ outcome: "rejected", reason: "invalid" });
      expect(projects.list()).toEqual([]);

      const settled = Date.now() - 15 * 60_000;
      const transcript = (cwd: string, sessionId: string, text: string) => ({
        type: "user", sessionId, cwd, timestamp: new Date(settled).toISOString(),
        message: { role: "user", content: text },
      });
      const writeHistory = (name: string, cwd: string, prompt: string) =>
        writeSession(join(claude, "projects", "fixture", name + ".jsonl"), [transcript(cwd, name, prompt)], settled);
      writeHistory("picked-before", alias, "Already staged picked session");
      writeHistory("duplicate-before", duplicateAlias, "Already staged duplicate session");
      const queued = await stageNativeHistory(store, {
        account, machine: machine.device, accountKey: f.accountMaterial, env, projects,
        grouping: { candidates: [{ path: alias, candidate }] }, eligible: () => true,
      });
      expect(queued).toMatchObject({ sessions: 2, records: 4 });
      const queue = new T3PublicationQueue(store.log.db);
      const staged = queue.pending().map(row => row.staged_thread).sort();
      expect(staged).toHaveLength(2);

      renameSync(alias, checkout);
      symlinkSync(checkout, alias);
      rmdirSync(duplicateAlias);
      symlinkSync(checkout, duplicateAlias);
      const acknowledgedAfterRename = await nativeCandidates();
      const pin = terminalDirectory(checkout);
      if (!pin) throw new Error("Expected a pinnable test checkout");

      const descendant = join(checkout, "nested");
      const unrelated = join(f.dir, "unrelated");
      mkdirSync(descendant);
      mkdirSync(unrelated);
      writeHistory("picked-after", descendant, "Picked session that must not be staged");
      writeHistory("unrelated-control", unrelated, "Unrelated history still publishes");

      store.log.db.run("INSERT INTO identity_state VALUES ('pair_relay', 'wss://fixture.example')");
      const dir = mkdtempSync(join(realpathSync(homedir()), ".bosun-padd-"));
      socketDirectory = dir;
      listener = await serveLocalProjectAdd(dir, bosunPaths(env.BOSUN_HOME), store.log.db, identity, projects, () => {
        unlinkSync(alias);
        bosund.projectsChanged();
      });
      const select = async (path: string) => {
        const deadline = AbortSignal.timeout(3_000);
        const link = await connectLocalPairing(dir, deadline, "project-add.sock");
        try {
          const decoder = new TextDecoder();
          const challenge = JSON.parse(decoder.decode(await link.receive(deadline)));
          const { path: _path, ...directory } = pin;
          const proof = localProjectAddProof(client.list, client.keys, challenge, { path, directory }, machine.device, Date.now());
          link.send(new TextEncoder().encode(JSON.stringify(proof)));
          return JSON.parse(decoder.decode(await link.receive(deadline)));
        } finally { link.close(); }
      };
      expect(await select(join(parentAlias, "prior-checkout"))).toEqual({
        v: 0, t: "local_project_add_result", outcome: "applied", project: "prj_picked-checkout",
      });
      const registered = projects.list();
      expect(await select(duplicateAlias)).toEqual({
        v: 0, t: "local_project_add_result", outcome: "duplicate", project: "prj_picked-checkout",
      });
      expect(projects.list()).toEqual(registered);
      unlinkSync(duplicateAlias);
      expect(projects.pickedHistoryPaths()).toContain(alias);
      expect(projects.pickedHistoryPaths()).toContain(duplicateAlias);
      bosund.setNativeHistoryConsent(true);
      await until(() => latestInventory()?.projects?.some(row => row.id === "prj_picked-checkout") === true,
        5_000, "project inventory after picked registration");
      const published = latestInventory()!;
      expect(existsSync(alias)).toBe(false);
      expect(published.projects).toContainEqual(expect.objectContaining({ id: "prj_picked-checkout", name: "picked-checkout" }));
      const body = JSON.stringify(published);
      expect(body).not.toContain(checkout);
      expect(body).not.toContain("~/picked-checkout");
      expect(body).not.toContain(alias);
      expect(body).not.toContain(displayPath);
      expect(body).not.toContain(candidate);
      expect(body).not.toContain("terminalIdentity");
      expect(body).not.toContain("birthtimeNs");
      expect(body).not.toContain("pickedHistoryRoots");
      expect(body).not.toContain(duplicateAlias);
      expect(acknowledgedAfterRename).toEqual([]);
      await until(() => store.threads().length > 0, 5_000, "unrelated native history through the writer");
      const thread = store.threads()[0]!.thread;
      await f.follow(thread);
      await client.waitFor(thread, record => record.data.text === "Unrelated history still publishes", "sealed native history control");
      await until(() => latestInventory()?.machineSettings?.nativeImportConsent === true &&
        latestInventory()?.nativeImport !== undefined, 5_000, "signed native history refresh");
      expect(store.threads()).toHaveLength(1);
      expect(queue.pending().map(row => row.staged_thread).sort()).toEqual(staged);
      expect(queue.pending().every(row => row.published_seq === 0 && row.through_seq === 2)).toBe(true);
      expect(JSON.stringify(client.bodies(thread))).not.toContain(checkout);
      expect(JSON.stringify(client.bodies(thread))).not.toContain(alias);
      expect(JSON.stringify(latestInventory())).not.toContain(checkout);
      expect(f.logs.join("\n")).not.toContain(checkout);
    } finally {
      await listener?.stop();
      if (socketDirectory) rmSync(socketDirectory, { recursive: true, force: true });
      await f.cleanup();
    }
  },
  30_000,
);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "signed discovery registration opens a terminal in the advertised checkout without a local grant",
  async () => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    try {
      const { account, client, machine } = f;
      const checkout = join(f.dir, "discovered-checkout");
      const claude = join(f.dir, "fixtures", "claude");
      const policy = join(f.dir, "terminal-policy.json");
      await makeRepo(checkout, null);
      writeSession(join(claude, "projects", "fixture", "session.jsonl"), [{ cwd: checkout }], Date.now());
      const projects = new FixtureProjectRegistry(join(f.dir, "projects.json"), {
        env: { ...process.env, HOME: f.dir, CLAUDE_CONFIG_DIR: claude,
          CODEX_HOME: join(f.dir, "fixtures", "codex"), BOSUN_HOME: join(f.dir, "state") },
      });
      expect(projects.list()).toEqual([]);
      const { store } = await f.bosund({
        projects, discovery: { name: "Candidate writer", homeDirectory: f.dir, inventory },
        terminalAccess: () => readLocalTerminalPolicy(policy),
      });

      const socket = client.ws!;
      const keys = new Keyring(account);
      keys.add(f.accountMaterial);
      socket.send(JSON.stringify({ v: 0, t: "discs", account }));
      const latestInventory = () => {
        const row = client.inbox.findLast(message => message.t === "disc" && message.author === machine.device);
        return row && openDiscovery(row, { list: client.list, accountKeys: keys }).inventory;
      };
      const advertisedCandidate = () => readDiscoveredProjects(latestInventory()?.discovered)
        ?.find(project => project.path === "~/discovered-checkout");
      await until(() => advertisedCandidate() !== undefined, 5_000, "machine-advertised Git candidate");
      const { candidate } = advertisedCandidate()!;
      // Publication and its writer acknowledgment are separate relay messages.
      await until(() => !!store.log.db.query("SELECT 1 FROM bosun_advertised_projects WHERE candidate = ?").get(candidate),
        5_000, "writer acknowledgment of the advertised candidate");

      const registered = await client.call({ op: "project_add", candidate });
      expect(registered).toMatchObject({ outcome: "accepted", disposition: "applied", project: "prj_discovered-checkout" });
      const project = "prj_discovered-checkout";
      expect(projects.get(project)).toMatchObject({ path: checkout, source: "discovered" });
      const thread = await f.createThread("fake", { project });
      await until(() => latestInventory()?.terminalInstance !== undefined &&
        latestInventory()?.projects?.some(row => row.id === project) === true, 5_000, "registered project terminal readiness");

      const binding: TerminalBinding = {
        thread, project, machine: machine.device, epoch: 0, terminal: terminalHandle(), instance: latestInventory()!.terminalInstance!,
      };
      const id = terminalEnvelopeId();
      const send = (body: TerminalRequest, envelopeId = terminalEnvelopeId()) =>
        socket.send(buildTerminalMessage(client.list, client.keys, machine.device, body, envelopeId));
      const terminalFrames = () => client.inbox.filter(row => row.t === "device_direct")
        .map(row => openTerminalMessage(row, client.list, client.keys).body);
      const openReply = () => terminalFrames().find(body =>
        body.op === "terminal_output" && "replyTo" in body && body.replyTo === id);
      send({ ...binding, op: "terminal_open", cols: 80, rows: 24, expiresAt: Date.now() + 9_000 }, id);
      await until(() => openReply() !== undefined, 5_000, "signed terminal open result");
      const opened = openReply();
      if (!opened || !("attachment" in opened)) throw new Error(`Discovered project terminal failed: ${JSON.stringify(opened)}`);
      expect(opened).toMatchObject(binding);

      send({ ...binding, op: "terminal_input", attachment: opened.attachment, seq: 0,
        // Input can arrive before the login shell prints its first prompt.
        // Give pwd its own line regardless of where that prompt lands.
        data: b64u(new TextEncoder().encode("printf '\\n'; pwd -P\n")), expiresAt: Date.now() + 9_000 });
      const output = () => Buffer.concat(terminalFrames().flatMap(body =>
        body.op === "terminal_output" && "offset" in body && body.attachment === opened.attachment ? [fromB64u(body.data)] : [])).toString();
      await until(() => output().includes(`\r\n${checkout}\r\n`), 5_000, "discovered checkout in PTY output");
      expect(existsSync(policy)).toBe(false);
      expect(existsSync(join(f.dir, "terminal-access.json"))).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);
