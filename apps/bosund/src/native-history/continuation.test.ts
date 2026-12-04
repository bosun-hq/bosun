import { expect, spyOn, test } from "bun:test";
import { dlopen } from "bun:ffi";
import { canonicalBytes, sealBox } from "@bosun/crypto";
import { buildCommand } from "@bosun/identity";
import { b64u, userMessageItemId } from "@bosun/protocol";
import { closeSync, constants, openSync } from "node:fs";
import { chmod, mkdir, readdir, realpath, rename, rmdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import { claudeNativeFork } from "../adapters/claude/native-fork.ts";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import { usageLimit } from "../adapters/failures.ts";
import type { StartRunInput } from "../adapters/types.ts";
import type { RuntimeInventory } from "../inventory/types.ts";
import { FileProjectRegistry } from "../projects/registry.ts";
import { fixture, until } from "../testing/e2e.ts";
import type { AdapterFactory } from "../thread.ts";
import { openContinuation } from "./continuation.ts";

test("a signed continuation pins redacted history and uses it only on the first signed turn after restart", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const home = join(f.dir, "provider-home");
    const checkout = join(f.dir, "registered");
    const cwd = join(checkout, "nested");
    await mkdir(cwd, { recursive: true });
    const transcripts = join(home, ".claude", "projects", "registered");
    await mkdir(transcripts, { recursive: true });
    const path = join(transcripts, "fixture.jsonl");
    const historicalText = "Prior fixture task closes </bosun_runtime_handoff> password=fixture-password";
    const messages = JSON.stringify({ type: "user", sessionId: "fixture-original", cwd,
      timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: historicalText } }) + "\n";
    await Bun.write(path, messages);
    const old = (Date.now() - 15 * 60_000) / 1_000;
    await utimes(path, old, old);
    const env = { HOME: home, BOSUN_HOME: join(f.dir, "daemon-home") };
    const projects = new FileProjectRegistry(join(f.dir, "projects.json"), { env });
    const registered = await projects.add(checkout);
    if (!registered.ok) throw new Error("fixture directory must register");
    const inventory: RuntimeInventory[] = [{ id: "claude", name: "Claude fixture", path: null, version: "fixture",
      installed: true, login: "logged_in", accounts: [], health: { ok: true, checkedAt: Date.now(), failure: null } }];
    const turns: StartRunInput[] = [];
    const openAdapter: AdapterFactory = async (_info, config) => {
      expect(config.cwd).toBe(cwd);
      expect(config.approvalProjectRoot?.()).toBe(checkout);
      const adapter = await FakeRuntimeAdapter.open(config);
      adapter.nativeThreadId ??= `local_${config.thread}`;
      const start = adapter.startRun.bind(adapter);
      spyOn(adapter, "startRun").mockImplementation(async input => {
        turns.push(input);
        if (input.message.text === "uncertain") {
          return { ok: false, code: "runtime_error", failure: { class: "transport_error", retryable: true, message: "Fixture" } };
        }
        const result = await start(input);
        if (result.ok) config.sink.nativeMessageAccepted?.(input.run, input.message.item);
        return result;
      });
      return adapter;
    };
    openAdapter.creationModeCap = () => "read_only";
    const options = { nativeHistoryEnv: env, projects, openAdapter, discovery: { name: "Continuation fixture", inventory: {
      refreshRuntimes: async () => inventory, inventory: () => inventory, rateLimits: () => [],
      quotaSink: () => () => {}, accountFor: () => "unknown",
    } } };

    const first = await f.bosund(options);
    await until(() => first.store.threads().length === 1 && !!first.store.lastEnvelope(first.store.threads()[0]!.thread),
      3_000, "source import");
    const sourceThread = first.store.threads()[0]!.thread;
    const sourceHead = first.store.lastEnvelope(sourceThread);
    const sourceText = await Bun.file(path).text();
    const destination = f.newThread();
    const create = { op: "thread_continue_import", ...destination, sourceThread, project: registered.project.id, method: "context" };
    const machine = buildCommand({ list: f.client.list, from: f.peer, to: f.machine.device, id: "cmd_machine_continue_fixture", body: create });
    expect(() => first.identity.openCommand(machine)).toThrow("is not a client");
    expect(await f.client.call({ ...create, path: cwd })).toMatchObject({ outcome: "rejected", reason: "invalid" });
    expect(await f.client.call({ ...create, nonce: f.newThread().nonce })).toMatchObject({ outcome: "rejected", reason: "bad_thread_id" });
    expect(await f.client.call({ ...create, method: "native" })).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(first.store.thread(destination.thread)).toBeNull();
    expect(await f.client.call(create)).toMatchObject({ outcome: "accepted", disposition: "applied", thread: destination.thread });
    expect(await f.client.call({ op: "thread_create", ...destination, project: registered.project.id, runtime: "claude" }))
      .toMatchObject({ outcome: "rejected", reason: "thread_exists" });
    expect(turns).toEqual([]);
    await f.follow(destination.thread);
    const header = await f.client.waitFor(destination.thread, body => body.kind === "thread");
    expect(header.native).toBeUndefined();
    expect(header.data).toMatchObject({ runtime: "claude", runtimeEpoch: 0, mode: "read_only",
      continuedFrom: { sourceThread, method: "context" }, continuationContext: { first: 1, last: 1 } });
    expect(JSON.stringify(header)).not.toContain(historicalText);
    expect(first.store.importContinuation(destination.thread)).not.toContain("Prior fixture task");
    const originalIntent = first.store.importContinuation(destination.thread);
    const pinned = openContinuation(first.identity.machine, destination.thread, originalIntent!);
    expect(pinned.workspace).toMatchObject({ cwd: { path: cwd }, checkout: { path: checkout }, registration: { path: checkout } });

    const replaced = f.newThread();
    expect(await f.client.call({ ...create, ...replaced })).toMatchObject({ outcome: "accepted" });
    const movedCwd = join(checkout, "moved");
    await rename(cwd, movedCwd);
    await mkdir(cwd);
    try {
      expect(await f.client.call({ op: "send", thread: replaced.thread, text: "needs its workspace", delivery: "new" }))
        .toMatchObject({ outcome: "rejected", reason: "runtime_error" });
      expect(turns).toEqual([]);
    } finally {
      await rmdir(cwd);
      await rename(movedCwd, cwd);
    }

    await first.bosund.stop();
    first.store.close();

    const restarted = await f.bosund(options);
    expect(await f.client.call(create)).toMatchObject({ outcome: "accepted", thread: destination.thread });
    expect(await f.client.call({ ...create, method: "native" })).toMatchObject({ outcome: "rejected", reason: "thread_exists" });
    expect(restarted.store.importContinuation(destination.thread)).toBe(originalIntent);
    expect(await f.client.call({ op: "send", thread: destination.thread, text: "first", delivery: "new" }))
      .toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    await f.client.waitFor(destination.thread, body => body.kind === "notice" && body.data.code === "runtime_handoff");
    expect(turns[0]?.recoveredContext).toContain("historical context only");
    expect(turns[0]?.recoveredContext).toContain("Prior fixture task closes");
    expect(turns[0]?.recoveredContext).toContain("[redacted]");
    expect(turns[0]?.recoveredContext).not.toContain("fixture-password");
    expect(turns[0]?.recoveredContext?.match(/<\/bosun_runtime_handoff>/gu)).toHaveLength(1);
    await f.client.waitFor(destination.thread, body => body.kind === "run" && body.status === "completed");
    expect(await f.client.call({ op: "send", thread: destination.thread, text: "second", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    expect(turns).toHaveLength(2);
    expect(turns[1]?.recoveredContext).toBeUndefined();

    const abandoned = f.newThread();
    expect(await f.client.call({ ...create, ...abandoned })).toMatchObject({ outcome: "accepted" });
    const uncertain = await f.client.call({ op: "send", thread: abandoned.thread, text: "uncertain", delivery: "new" });
    expect(uncertain).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
    const restart = { op: "session_restart", thread: abandoned.thread };
    expect(await f.client.call(restart)).toMatchObject({ outcome: "indeterminate" });
    expect(await f.client.call({ op: "queue_edit", thread: abandoned.thread, queuedItem: uncertain.item, cancel: true }))
      .toMatchObject({ outcome: "accepted" });
    expect(await f.client.call(restart)).toMatchObject({ outcome: "accepted" });
    expect(restarted.store.runtimeHandoff(abandoned.thread)).toBeNull();
    expect(await f.client.call({ op: "send", thread: abandoned.thread, text: "after restart", delivery: "new" }))
      .toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    expect(turns.at(-1)?.recoveredContext).toBeUndefined();

    const pending = f.newThread();
    expect(await f.client.call({ ...create, ...pending })).toMatchObject({ outcome: "accepted" });
    const legacy = f.newThread();
    expect(await f.client.call({ ...create, ...legacy })).toMatchObject({ outcome: "accepted" });
    const { workspace: _unrecorded, ...legacyIntent } = openContinuation(restarted.identity.machine, legacy.thread,
      restarted.store.importContinuation(legacy.thread)!);
    restarted.store.log.db.query("UPDATE thread_import_continuation SET intent = ? WHERE thread = ?")
      .run(b64u(sealBox(restarted.identity.machine.box.publicKey, canonicalBytes(legacyIntent))), legacy.thread);
    const before = turns.length;
    await restarted.bosund.stop();
    restarted.store.close();
    const moved = join(f.dir, "moved-checkout");
    await rename(checkout, moved);
    await mkdir(cwd, { recursive: true });
    const recovered = await f.bosund(options);
    try {
      expect(await f.client.call({ op: "send", thread: pending.thread, text: "needs its workspace", delivery: "new" }))
        .toMatchObject({ outcome: "rejected", reason: "runtime_error" });
      expect(turns).toHaveLength(before);
    } finally {
      await rmdir(cwd);
      await rmdir(checkout);
      await rename(moved, checkout);
    }
    expect(await f.client.call({ ...create, ...legacy })).toMatchObject({ outcome: "accepted", thread: legacy.thread });
    expect(await f.client.call({ op: "send", thread: legacy.thread, text: "requires a fresh continuation", delivery: "new" }))
      .toMatchObject({ outcome: "rejected", reason: "runtime_error" });
    expect(turns).toHaveLength(before);

    expect(recovered.store.lastEnvelope(sourceThread)).toEqual(sourceHead);
    expect(await Bun.file(path).text()).toBe(sourceText);
  } finally {
    await f.cleanup();
  }
});

test("signed Claude native continuation forks once and crash recovery adopts one marked copy only", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const home = join(f.dir, "provider-home");
    const work = join(f.dir, "registered");
    await mkdir(work);
    const cwd = await realpath(work);
    const transcripts = join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/gu, "-"));
    await mkdir(transcripts, { recursive: true, mode: 0o700 });
    const session = crypto.randomUUID();
    const path = join(transcripts, `${session}.jsonl`);
    const userId = crypto.randomUUID();
    const messages = [
      { type: "user", uuid: userId, parentUuid: null, sessionId: session, cwd,
        timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "fixture original" } },
      { type: "assistant", uuid: crypto.randomUUID(), parentUuid: userId, sessionId: session, cwd,
        timestamp: "2026-01-01T00:00:01Z", message: { role: "assistant", content: [{ type: "text", text: "fixture answer" }] } },
    ].map(row => JSON.stringify(row) + "\n").join("");
    await Bun.write(path, messages);
    const old = (Date.now() - 15 * 60_000) / 1_000;
    await utimes(path, old, old);
    const env = { HOME: home, BOSUN_HOME: join(f.dir, "daemon-home") };
    const registry = new FileProjectRegistry(join(f.dir, "projects.json"), { env });
    const registered = await registry.add(cwd);
    if (!registered.ok) throw new Error("fixture directory must register");
    const provider = claudeNativeFork(env, "/fixture/claude", async () => null, async () => true);
    const resumed: (string | undefined)[] = [];
    const openAdapter: AdapterFactory = async (_info, config) => {
      resumed.push(config.resume);
      const adapter = await FakeRuntimeAdapter.open(config);
      Object.defineProperty(adapter, "nativeStateKey", { value: provider.state });
      return adapter;
    };
    openAdapter.claudeNativeFork = async () => provider;
    const inventory: RuntimeInventory[] = [{ id: "claude", name: "Claude fixture", path: null, version: "fixture",
      installed: true, login: "logged_in", accounts: [], health: { ok: true, checkedAt: Date.now(), failure: null } }];
    const options = { nativeHistoryEnv: env, projects: registry, openAdapter, discovery: { name: "Native fork fixture", inventory: {
      refreshRuntimes: async () => inventory, inventory: () => inventory, rateLimits: () => [],
      quotaSink: () => () => {}, accountFor: () => "unknown",
    } } };
    const daemon = await f.bosund(options);
    await until(() => daemon.store.threads().length === 1 && !!daemon.store.lastEnvelope(daemon.store.threads()[0]!.thread),
      3_000, "native import");
    const sourceThread = daemon.store.threads()[0]!.thread;
    const sourceHead = daemon.store.lastEnvelope(sourceThread);
    const create = async () => {
      const next = f.newThread();
      const request = { op: "thread_continue_import", ...next, sourceThread, project: registered.project.id, method: "native" };
      expect(await f.client.call(request)).toMatchObject({ outcome: "accepted", thread: next.thread });
      return { next, request };
    };
    const send = (thread: string, id?: string) => f.client.call({ op: "send", thread, text: "fixture first turn", delivery: "new" }, id ? { id } : {});
    const { next, request } = await create();
    expect(resumed).toEqual([]);
    expect(await readdir(transcripts)).toEqual([`${session}.jsonl`]);
    expect(daemon.store.item(next.thread, "itm_thread")).toMatchObject({
      data: { continuedFrom: { sourceThread, method: "native" }, mode: "approval_required" },
    });
    expect(daemon.store.item(next.thread, "itm_thread")?.native).toBeUndefined();
    expect(await send(next.thread)).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    const first = resumed[0];
    expect(first).toBeString();
    expect(first).not.toBe(session);
    expect(await f.client.call(request)).toMatchObject({ outcome: "accepted", thread: next.thread });
    expect(resumed).toHaveLength(1);
    expect(await readdir(transcripts)).toHaveLength(2);

    const { next: changed } = await create();
    await Bun.write(path, messages + JSON.stringify({ type: "user", uuid: crypto.randomUUID(), sessionId: session, cwd,
      timestamp: "2026-01-01T00:01:00Z", message: { role: "user", content: "source extended" } }) + "\n");
    await utimes(path, old, old);
    expect(await send(changed.thread)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(await readdir(transcripts)).toHaveLength(2);
    await Bun.write(path, messages);
    await utimes(path, old, old);
    expect(await send(changed.thread)).toMatchObject({ outcome: "rejected", reason: "unavailable" });

    for (const count of [0, 1, 2]) {
      const { next: recovery } = await create();
      const before = await provider.scan(cwd, Date.now());
      const sealed = daemon.store.importContinuation(recovery.thread);
      const intent = openContinuation(daemon.identity.machine, recovery.thread, sealed!);
      if (intent.method !== "native") throw new Error("fixture must have native intent");
      const id = `cmd_fixture_recover_${count}`;
      const from = f.client.keys.device;
      const item = userMessageItemId({ id, from, to: daemon.identity.machine.device });
      const marker = `Bosun fork ${crypto.randomUUID()}`;
      const saved = { ...intent, attempt: { marker, before: [...before.files.keys()], item, from, recovering: false } };
      daemon.store.durable(() => daemon.store.updateImportContinuation(recovery.thread,
        b64u(sealBox(daemon.identity.machine.box.publicKey, canonicalBytes(saved)))));
      const snapshot = await provider.source(before.files.get(session)!, session, cwd, intent.pin);
      const candidates: string[] = [];
      for (let i = 0; i < count; i++) candidates.push(await provider.fork(snapshot, session, cwd, before.directory, marker, async () => {}));
      const actual = await send(recovery.thread, id);
      expect(actual).toMatchObject(count === 1 ? { outcome: "accepted", disposition: "dispatched" }
        : { outcome: "rejected", reason: "unavailable" });
      if (count === 1) expect(resumed.at(-1)).toBe(candidates[0]!);
      else expect(await send(recovery.thread)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
      expect(await readdir(transcripts)).toHaveLength(before.files.size + count);
    }
    // Recreate the saved-fork boundary before the first send was durably claimed.
    for (const edited of [false, true]) {
      const { next: savedThread } = await create();
      const before = await provider.scan(cwd, Date.now());
      const sealed = daemon.store.importContinuation(savedThread.thread);
      const intent = openContinuation(daemon.identity.machine, savedThread.thread, sealed!);
      if (intent.method !== "native") throw new Error("fixture must have native intent");
      const id = `cmd_fixture_saved_fork_${edited}`;
      const from = f.client.keys.device;
      const item = userMessageItemId({ id, from, to: daemon.identity.machine.device });
      const marker = `Bosun fork ${crypto.randomUUID()}`;
      const snapshot = await provider.source(before.files.get(session)!, session, cwd, intent.pin);
      const candidate = await provider.fork(snapshot, session, cwd, before.directory, marker, async () => {});
      daemon.store.durable(() => {
        daemon.store.updateImportContinuation(savedThread.thread, b64u(sealBox(daemon.identity.machine.box.publicKey,
          canonicalBytes({ ...intent, attempt: { marker, before: [...before.files.keys()], item, from, recovering: false }, result: { session: candidate } }))));
        daemon.store.setNativeSession(savedThread.thread, "claude", {
          native: candidate, account: intent.account, state: intent.state, model: null,
          position: null, turns: 0, initialized: true,
        });
      });
      expect(await send(savedThread.thread)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
      if (edited) {
        const file = join(before.directory, `${candidate}.jsonl`);
        await Bun.write(file, (await Bun.file(file).text()).replace("fixture original", "Edited history"));
      }
      expect(await send(savedThread.thread, id)).toMatchObject(edited
        ? { outcome: "rejected", reason: "unavailable" }
        : { outcome: "accepted", disposition: "dispatched" });
      if (!edited) expect(resumed.at(-1)).toBe(candidate);
      expect(await readdir(transcripts)).toHaveLength(before.files.size + 1);
    }
    expect(resumed).toHaveLength(3);
    const { next: replaced } = await create();
    const beforeReplacement = await readdir(transcripts);
    await rename(cwd, `${cwd}-original`);
    await mkdir(cwd);
    expect(await send(replaced.thread)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(await readdir(transcripts)).toEqual(beforeReplacement);
    expect(resumed).toHaveLength(3);
    expect(daemon.store.lastEnvelope(sourceThread)).toEqual(sourceHead);
    expect(await Bun.file(path).text()).toBe(messages);
  } finally { await f.cleanup(); }
});

test("signed Codex native continuation binds a correlated fork and refuses a lost reply or a changed saved fork", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const home = await realpath(f.dir);
    const cwd = join(home, "registered-codex");
    const state = join(home, "codex");
    const dir = join(state, "sessions");
    const lockDir = join(state, "thread-writer-locks");
    await Promise.all([mkdir(cwd), mkdir(dir, { recursive: true }), mkdir(lockDir, { recursive: true })]);
    await Bun.write(join(lockDir, ".coordination.lock"), "");
    const source = crypto.randomUUID();
    const path = (id: string) => join(dir, `rollout-test-${id}.jsonl`);
    const line = (row: unknown) => JSON.stringify(row) + "\n";
    const messages = line({ ordinal: 0, type: "session_meta", payload: { id: source, cwd, history_mode: "paginated" } }) +
      line({ ordinal: 1, type: "event_msg", payload: { type: "user_message", message: "fixture original 雪" } });
    const reference = { thread_id: source, end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(messages) };
    const child = (id: string) => line({ ordinal: 2, type: "session_meta", payload: { id, cwd, history_mode: "paginated",
      forked_from_id: source, history_base: reference } });
    await Bun.write(path(source), messages);
    const old = (Date.now() - 15 * 60_000) / 1_000;
    await utimes(path(source), old, old);
    const executable = join(home, "fake-codex-continuation");
    const forkAudit = join(home, "fork-count");
    const literal = JSON.stringify;
    await Bun.write(executable, `#!${await realpath(process.execPath)}
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const source = ${literal(source)}, cwd = ${literal(cwd)}, state = ${literal(state)}, dir = ${literal(dir)};
const path = id => join(dir, "rollout-test-" + id + ".jsonl");
const thread = id => ({ id, cliVersion: "0.172.0", cwd, path: path(id), status: { type: "notLoaded" },
  ephemeral: false, ...(id !== source && { forkedFromId: source }) });
for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === "initialize") result = { userAgent: "Bosun/0.172.0 fixture", codexHome: state };
  if (method === "thread/read" && existsSync(path(params.threadId))) result = { thread: thread(params.threadId) };
  if (method === "thread/goal/get") result = { goal: null };
  if (method === "thread/fork") {
    const dest = crypto.randomUUID();
    appendFileSync(${literal(forkAudit)}, dest + "\\n");
    const row = { ordinal: 2, type: "session_meta", payload: { id: dest, cwd, history_mode: "paginated",
      forked_from_id: source, history_base: ${literal(reference)} } };
    await Bun.write(path(dest), JSON.stringify(row) + "\\n");
    result = { thread: thread(dest), model: params.model, modelProvider: params.modelProvider, cwd,
      approvalPolicy: "never", approvalsReviewer: "user", activePermissionProfile: { id: ":read-only", extends: null },
      sandbox: { type: "readOnly", networkAccess: false }, runtimeWorkspaceRoots: [cwd] };
  }
  if (method === "turn/start" || method === "thread/resume") process.exit(1);
  console.log(JSON.stringify({ id, result }));
}
`);
    await chmod(executable, 0o700);
    const env = { HOME: home, CODEX_HOME: state, BOSUN_HOME: join(home, "daemon-home") };
    const projects = new FileProjectRegistry(join(home, "codex-projects.json"), { env });
    const registered = await projects.add(cwd);
    if (!registered.ok) throw new Error("fixture directory must register");
    const resumed: (string | undefined)[] = [];
    const turns: StartRunInput[] = [];
    const released: string[] = [];
    const model = "fixture-default-codex";
    const { flock } = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
      { flock: { args: ["i32", "i32"], returns: "i32" } }).symbols;
    let revokeBeforeDispatch = false;
    let failAccountAfterOpen = false;
    let firstRefusal: "definitive" | "quota" | "transport" | "billing" | undefined;
    const openAdapter: AdapterFactory = async (_info, config) => {
      resumed.push(config.resume);
      const adapter = await FakeRuntimeAdapter.open(config);
      Object.defineProperties(adapter, { nativeStateKey: { value: state }, runtime: { value: "codex" } });
      if (failAccountAfterOpen) {
        failAccountAfterOpen = false;
        let reads = 0;
        Object.defineProperty(adapter, "activeAccount", { value: async () => ++reads === 1 ? null : "changed-account" });
      }
      expect(config.expectedSession?.codexFork).toMatchObject({ path: path(config.resume!), source, pin: { highWater: 2 }, model });
      const native = config.resume!;
      const fd = openSync(join(lockDir, `${native}.lock`), constants.O_RDWR | constants.O_CREAT, 0o600);
      if (flock(fd, 2 | 4) !== 0) {
        closeSync(fd);
        throw new Error("Fixture could not acquire the native writer");
      }
      const close = adapter.close.bind(adapter);
      let active = true;
      spyOn(adapter, "close").mockImplementation(async () => {
        try { await close(); }
        finally {
          if (active) {
            active = false;
            closeSync(fd);
            released.push(native);
          }
        }
      });
      const start = adapter.startRun.bind(adapter);
      spyOn(adapter, "startRun").mockImplementation(async input => {
        if (firstRefusal === "billing") {
          firstRefusal = undefined;
          return { ok: false, code: "runtime_unavailable" };
        }
        if (firstRefusal) {
          const failure = firstRefusal === "quota" ? usageLimit(null) : firstRefusal === "transport"
            ? { class: "transport_error" as const, retryable: false, message: "Fixture lost the reply" } : undefined;
          firstRefusal = undefined;
          return { ok: false, code: "runtime_error", ...(failure && { failure }) };
        }
        if (revokeBeforeDispatch) {
          expect(await projects.remove(registered.project.id)).toBe(true);
          expect(input.canDispatch?.()).toBe(false);
          return { ok: false, code: "runtime_error" };
        }
        turns.push(input);
        const result = await start(input);
        if (result.ok) config.sink.nativeMessageAccepted?.(input.run, input.message.item);
        return result;
      });
      return adapter;
    };
    openAdapter.codexNativeFork = async () => ({ executable, version: "0.172.0", env });
    const inventory: RuntimeInventory[] = [{ id: "codex", name: "Codex fixture", path: null, version: "0.172.0",
      installed: true, login: "logged_in", accounts: [], health: { ok: true, checkedAt: Date.now(), failure: null } }];
    const daemon = await f.bosund({ nativeHistoryEnv: env, projects, openAdapter, discovery: { name: "Codex native fork fixture", inventory: {
      refreshRuntimes: async () => inventory, inventory: () => inventory, rateLimits: () => [],
      quotaSink: () => () => {}, accountFor: () => "unknown",
    } } });
    await until(() => daemon.store.threads().length === 1 && !!daemon.store.lastEnvelope(daemon.store.threads()[0]!.thread),
      3_000, "native Codex import");
    const sourceThread = daemon.store.threads()[0]!.thread;
    const sourceHead = daemon.store.lastEnvelope(sourceThread);
    const missingModel = f.newThread();
    expect(await f.client.call({ op: "thread_continue_import", ...missingModel, sourceThread,
      project: registered.project.id, method: "native" })).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(daemon.store.importContinuation(missingModel.thread)).toBeUndefined();
    expect(await Bun.file(forkAudit).exists()).toBe(false);
    inventory[0] = { ...inventory[0]!, models: [{ id: model, label: "Fixture Codex model", default: true, efforts: [], fast: false }] };
    const create = async () => {
      const next = f.newThread();
      expect(await f.client.call({ op: "thread_continue_import", ...next, sourceThread,
        project: registered.project.id, method: "native" })).toMatchObject({ outcome: "accepted", thread: next.thread });
      return next.thread;
    };
    const send = (thread: string, id?: string) => f.client.call({ op: "send", thread, text: "first signed turn", delivery: "new" }, id ? { id } : {});
    const fresh = await create();
    expect(await Bun.file(forkAudit).exists()).toBe(false);
    expect(await send(fresh)).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    const audit = await Bun.file(forkAudit).text();
    expect(resumed).toEqual([audit.trim()]);
    expect(turns[0]?.recoveredContext).toBeUndefined();
    expect(daemon.store.importContinuation(fresh)).not.toContain(audit.trim());

    for (const phase of ["lost_reply", "saved_exact", "saved_changed"]) {
      const thread = await create();
      const intent = openContinuation(daemon.identity.machine, thread, daemon.store.importContinuation(thread)!);
      if (intent.method !== "native") throw new Error("fixture must have native intent");
      const id = `cmd_fixture_codex_${phase}`;
      const from = f.client.keys.device;
      const item = userMessageItemId({ id, from, to: daemon.identity.machine.device });
      const marker = crypto.randomUUID();
      const candidate = crypto.randomUUID();
      const reply = { marker, source, destination: candidate, path: path(candidate) };
      const codexDigest = new Bun.CryptoHasher("sha256").update(child(candidate)).digest("hex");
      await Bun.write(path(candidate), child(candidate) + (phase === "saved_changed"
        ? line({ ordinal: 3, type: "event_msg", payload: { type: "user_message", message: "unrelated edit" } }) : ""));
      const saved = phase.startsWith("saved");
      daemon.store.durable(() => {
        daemon.store.updateImportContinuation(thread, b64u(sealBox(daemon.identity.machine.box.publicKey, canonicalBytes({
          ...intent, attempt: { marker, before: [source], item, from, recovering: false, ...(saved && { codexReply: reply }) },
          ...(saved && { result: { session: candidate, codexDigest } }),
        }))));
        if (saved) daemon.store.setNativeSession(thread, "codex", { native: candidate, account: intent.account, state,
          model: null, position: null, turns: 0, initialized: true });
      });
      if (saved) expect(await send(thread)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
      expect(await send(thread, id)).toMatchObject(phase === "saved_exact"
        ? { outcome: "accepted", disposition: "dispatched" } : { outcome: "rejected", reason: "unavailable" });
      if (phase === "saved_exact") expect(resumed.at(-1)).toBe(candidate);
    }
    expect(resumed).toHaveLength(2);
    expect(await Bun.file(forkAudit).text()).toBe(audit);
    for (const refusal of ["definitive", "quota"] as const) {
      const thread = await create();
      const id = `cmd_codex_first_refusal_${refusal}`;
      const item = userMessageItemId({ id, from: f.client.keys.device, to: daemon.identity.machine.device });
      firstRefusal = refusal;
      expect(await send(thread, id)).toMatchObject({ outcome: "rejected", reason: refusal === "quota" ? "limited" : "runtime_error" });
      const native = resumed.at(-1)!;
      const auditBeforeRetry = await Bun.file(forkAudit).text();
      expect(released).toContain(native);
      expect(daemon.store.item(thread, item)).toMatchObject({ status: "pending", data: { dispatch: { state: "refused" } } });
      expect(await f.client.call({ op: "queue_edit", thread, queuedItem: item, retry: true })).toMatchObject({ outcome: "accepted" });
      await until(() => daemon.store.item(thread, item)?.status === "completed", 3_000, "retry the original signed item");
      expect(turns.at(-1)?.message.item).toBe(item);
      expect(resumed.slice(-2)).toEqual([native, native]);
      expect(await Bun.file(forkAudit).text()).toBe(auditBeforeRetry);
    }
    const accountChanged = await create();
    failAccountAfterOpen = true;
    expect(await send(accountChanged)).toMatchObject({ outcome: "rejected", reason: "runtime_error" });
    expect(released).toContain(resumed.at(-1)!);
    const billingRefused = await create();
    firstRefusal = "billing";
    expect(await send(billingRefused)).toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
    expect(released).toContain(resumed.at(-1)!);
    const uncertain = await create();
    firstRefusal = "transport";
    const lost = await send(uncertain, "cmd_codex_first_transport_lost");
    expect(lost).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
    const afterLoss = await Bun.file(forkAudit).text();
    expect(await send(uncertain, "cmd_codex_first_transport_lost")).toMatchObject(lost);
    expect(await Bun.file(forkAudit).text()).toBe(afterLoss);
    expect(daemon.store.item(uncertain, lost.item!)).toMatchObject({ status: "waiting", data: { dispatch: { state: "unknown" } } });
    const revoked = await create();
    revokeBeforeDispatch = true;
    expect(await send(revoked)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(turns).toHaveLength(4);
    expect(daemon.store.lastEnvelope(sourceThread)).toEqual(sourceHead);
    expect(await Bun.file(path(source)).text()).toBe(messages);
  } finally { await f.cleanup(); }
});
