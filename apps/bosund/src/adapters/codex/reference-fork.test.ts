import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { runtimeAdapterFactory } from "../factory.ts";
import { openCodexAdapter } from "./index.ts";
import { codexLaunch } from "./launch.ts";
import { AppServer } from "./rpc.ts";
import { classify, codexThreadWriterConflict } from "./records.ts";
import {
  resumeCodexReference, runCodexReferenceFork, verifyCodexReferenceSource, waitForCodexWriterRelease,
  type CodexForkAttempt, type CodexReferenceRequest,
} from "./reference-fork.ts";

const SOURCE = "019dccca-3d95-75b2-b0b1-e076fd5d81b1";
const DESTINATION = "019dccca-3d95-75b2-b0b1-e076fd5d81b2";
const WRONG = "019dccca-3d95-75b2-b0b1-e076fd5d81b3";
const MODEL = "gpt-6.2-sol";
const line = (row: unknown) => JSON.stringify(row) + "\n";
const strictRoute = (cwd: string) => ({ model: MODEL, modelProvider: "openai", cwd, approvalPolicy: "never",
  approvalsReviewer: "user", activePermissionProfile: { id: ":read-only", extends: null },
  sandbox: { type: "readOnly", networkAccess: false }, runtimeWorkspaceRoots: [cwd] });

async function fixture(binary?: string) {
  const home = await realpath(await mkdtemp("/tmp/bosun-codex-reference-test-"));
  const codex = join(home, "codex");
  const cwd = join(home, "project");
  const sessions = join(codex, "sessions");
  const locks = join(codex, "thread-writer-locks");
  await Promise.all([mkdir(cwd), mkdir(sessions, { recursive: true }), mkdir(locks, { recursive: true })]);
  await Bun.write(join(locks, ".coordination.lock"), "");
  const path = (id: string) => join(sessions, `rollout-fixture-${id}.jsonl`);
  const original = line({ ordinal: 0, type: "session_meta", payload: { id: SOURCE, cwd, history_mode: "paginated" } }) +
    line({ ordinal: 1, type: "event_msg", payload: { type: "user_message", message: "Fixture 雪" } });
  await Bun.write(path(SOURCE), original);
  const pin = { highWater: 2, prefixDigest: new Bun.CryptoHasher("sha256").update(original).digest("hex") };
  const executable = binary ?? join(home, "fake-codex");
  const options: CodexReferenceRequest = { version: "0.172.0", executable, env: { HOME: home, CODEX_HOME: codex },
    cwd, source: SOURCE, model: MODEL, pin };
  const reference = { thread_id: SOURCE, end_ordinal_exclusive: pin.highWater, end_byte_offset: Buffer.byteLength(original) };
  const child = (base: unknown = reference, suffix = "") => line({ ordinal: pin.highWater, type: "session_meta", payload: {
    id: DESTINATION, cwd, history_mode: "paginated", forked_from_id: SOURCE, history_base: base,
  } }) + suffix;
  const writeChild = (base: unknown = reference, suffix = "") => Bun.write(path(DESTINATION), child(base, suffix));
  const route = { timestamp: "2026-11-27T00:00:00.001Z", ordinal: 3, type: "event_msg", payload: {
    type: "thread_settings_applied", thread_id: DESTINATION, thread_settings: {
      model: MODEL, model_provider_id: "openai", approval_policy: "never", approvals_reviewer: "user",
      requested_approvals_reviewer: "user", cwd, runtime_workspace_roots: [cwd], disabled_plugin_ids: [],
      permission_profile: { type: "managed", file_system: { type: "restricted", entries: [{
        path: { type: "special", value: { kind: "root" } }, access: "read",
      }] }, network: "restricted" },
      active_permission_profile: { id: ":read-only" },
      collaboration_mode: { mode: "default", settings: { model: MODEL, reasoning_effort: null, developer_instructions: null } },
    },
  } };
  const expected = { state: codex, account: null };
  const prior: CodexForkAttempt = { marker: "fixture-marker", source: SOURCE, candidates: [SOURCE],
    reply: { marker: "fixture-marker", source: SOURCE, destination: DESTINATION, path: path(DESTINATION) } };
  return { home, codex, path, original, reference, writeChild, child, options, route, expected, prior,
    clean: () => rm(home, { recursive: true, force: true }) };
}

async function fakeServer(f: Awaited<ReturnType<typeof fixture>>, recordTurn = false) {
  const markerFile = join(f.home, "persisted-marker");
  const pathOverride = join(f.home, "provider-path");
  const goalFile = join(f.home, "pending-native-goal");
  const turnFile = join(f.home, "turn-request");
  const literal = JSON.stringify;
  await Bun.write(f.options.executable, `#!${await realpath(process.execPath)}
import { existsSync, readFileSync } from "node:fs";
let loaded;
for await (const line of console) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result = {};
  if (request.method === "initialize") result = { userAgent: "Bosun/0.172.0 fixture", codexHome: ${literal(f.codex)} };
  if (request.method === "thread/goal/get") result = { goal: existsSync(${literal(goalFile)}) ? { status: "paused" } : null };
  if (request.method === "thread/read") {
    const source = request.params.threadId === ${literal(SOURCE)};
    const path = source ? ${literal(f.path(SOURCE))} : ${literal(f.path(DESTINATION))};
    const override = existsSync(${literal(pathOverride)}) ? JSON.parse(readFileSync(${literal(pathOverride)}, "utf8")) : {};
    if (existsSync(path)) result.thread = { id: request.params.threadId, cliVersion: "0.172.0",
      path: (source ? override.source : override.destination) ?? path, cwd: ${literal(f.options.cwd)},
      status: { type: loaded === request.params.threadId ? "idle" : "notLoaded" },
      ...(source ? {} : { forkedFromId: ${literal(SOURCE)} }) };
  }
  if (request.method === "thread/fork") {
    const p = request.params;
    if (!existsSync(${literal(markerFile)}) || p.threadId !== ${literal(SOURCE)} || p.ephemeral !== false ||
        p.deferGoalContinuation !== true || p.attachToSource !== false || p.model !== ${literal(MODEL)} ||
        p.modelProvider !== "openai" || p.approvalPolicy !== "never" || p.permissions !== ":read-only" ||
        p.approvalsReviewer !== "user") process.exit(1);
    await Bun.write(${literal(f.path(DESTINATION))}, ${literal(f.child(f.reference, line(f.route)))});
    result = { thread: { id: ${literal(DESTINATION)}, forkedFromId: ${literal(SOURCE)}, cwd: ${literal(f.options.cwd)},
      path: ${literal(f.path(DESTINATION))}, cliVersion: "0.172.0", ephemeral: false }, ...${literal(strictRoute(f.options.cwd))} };
  }
  if (request.method === "thread/resume") {
    loaded = request.params.threadId;
    const p = request.params;
    if (${literal(recordTurn)} && (p.model !== ${literal(MODEL)} || p.permissions !== ":read-only" ||
        p.approvalPolicy !== "never" || p.config?.["features.goals"] !== false || p.sandbox !== undefined)) process.exit(1);
    result = { ...${literal(strictRoute(f.options.cwd))}, thread: { id: loaded, path: ${literal(f.path(DESTINATION))},
      forkedFromId: ${literal(SOURCE)}, cwd: ${literal(f.options.cwd)}, cliVersion: "0.172.0" } };
  }
  if (request.method === "turn/start") {
    if (!${literal(recordTurn)}) process.exit(1);
    await Bun.write(${literal(turnFile)}, JSON.stringify(request.params));
    console.log(JSON.stringify({ id: request.id, error: { code: -32602, message: "Fixture stops before model work" } }));
    continue;
  }
  console.log(JSON.stringify({ id: request.id, result }));
}
`);
  await chmod(f.options.executable, 0o700);
  return { markerFile, pathOverride, goalFile, turnFile };
}

test("recovers only the positively matched exact paginated fork", async () => {
  const f = await fixture();
  try {
    const { pathOverride } = await fakeServer(f);
    const { prior } = f;
    const saved: CodexForkAttempt[] = [];
    const recover = (attempt: CodexForkAttempt) => runCodexReferenceFork(f.options, f.expected, attempt, row => saved.push(row), () => true);
    await f.writeChild();
    expect(await verifyCodexReferenceSource(f.options)).toEqual(f.expected);
    expect(await recover(prior)).toMatchObject({ session: DESTINATION });
    expect(saved).toEqual([]);

    for (const base of [null, { ...f.reference, thread_id: WRONG }, { ...f.reference, end_ordinal_exclusive: 1 },
      { ...f.reference, end_byte_offset: f.original.length }, { ...f.reference, extra: true }]) {
      await f.writeChild(base);
      expect(await recover(prior)).toBeUndefined();
      expect(saved.at(-1)?.unavailable).toBe(true);
    }

    await f.writeChild(f.reference, line({ ordinal: 3, type: "event_msg", payload: { type: "thread_settings_applied" } }));
    expect(await recover(prior)).toBeUndefined();
    const terminal = saved.at(-1)!;
    expect(terminal.unavailable).toBe(true);
    await f.writeChild();
    expect(await recover(terminal)).toBeUndefined();
    expect(await recover({ marker: "fixture-marker", source: SOURCE, candidates: [SOURCE] })).toBeUndefined();
    expect(await recover({ ...prior, reply: { ...prior.reply!, marker: "unrelated-attempt" } })).toBeUndefined();

    await f.writeChild(f.reference, line(f.route));
    expect(await recover(prior)).toMatchObject({ session: DESTINATION });
    for (const route of [{ ...f.route, ordinal: 2 }, { ...f.route, timestamp: "2026-02-30T00:00:00Z" },
      { ...f.route, payload: { ...f.route.payload, thread_id: WRONG } },
      ...["model_provider_id", "approval_policy", "requested_approvals_reviewer", "permission_profile", "collaboration_mode"].map(key =>
        ({ ...f.route, payload: { ...f.route.payload, thread_settings: { ...f.route.payload.thread_settings, [key]: {} } } })),
      { ...f.route, payload: { ...f.route.payload, thread_settings: { ...f.route.payload.thread_settings, unknown: true } } }]) {
      await f.writeChild(f.reference, line(route));
      expect(await recover(prior)).toBeUndefined();
    }
    await f.writeChild(f.reference, line(f.route).repeat(2));
    expect(await recover(prior)).toBeUndefined();
    await f.writeChild();
    for (const override of [{ source: f.path(WRONG) }, { destination: f.path(WRONG) }]) {
      await Bun.write(pathOverride, JSON.stringify(override));
      expect(await recover(prior)).toBeUndefined();
    }
    await rm(pathOverride);
    const archive = join(f.codex, "archived_sessions");
    await mkdir(archive);
    const duplicate = join(archive, `rollout-older-${SOURCE}.jsonl`);
    await Bun.write(duplicate, f.original);
    await utimes(duplicate, 0, 0);
    expect(await recover(prior)).toBeUndefined();
    await rm(duplicate);
    await Bun.write(f.path(WRONG), f.child());
    expect(await recover(prior)).toBeUndefined();
    await rm(f.path(WRONG));

    await Bun.write(f.path(SOURCE), f.original + line({ ordinal: 2, type: "event_msg", payload: { type: "agent_message" } }));
    expect(await recover(prior)).toBeUndefined();
    expect(saved.at(-1)?.unavailable).toBe(true);
  } finally { await f.clean(); }
});

test("persists a fresh fork attempt and its correlated reply before returning a destination", async () => {
  const f = await fixture();
  try {
    const { markerFile } = await fakeServer(f);
    for (let i = 0; i < 53; i++) {
      const id = crypto.randomUUID();
      await Bun.write(f.path(id), line({ type: "session_meta", payload: { id, cwd: "/other-project" } }) + "unread body");
    }
    const saved: CodexForkAttempt[] = [];
    const result = await runCodexReferenceFork(f.options, f.expected, undefined, attempt => {
      if (!attempt.reply) writeFileSync(markerFile, attempt.marker);
      saved.push(attempt);
    }, () => true);
    expect(result).toMatchObject({ session: DESTINATION });
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ source: SOURCE, candidates: [SOURCE] });
    expect(saved[1]?.reply).toEqual({ marker: saved[0]!.marker, source: SOURCE, destination: DESTINATION, path: f.path(DESTINATION) });
    expect(await Bun.file(f.path(SOURCE)).text()).toBe(f.original);
    for (let i = 0; i < 48; i++) {
      const id = crypto.randomUUID();
      await Bun.write(f.path(id), line({ type: "session_meta", payload: { id, cwd: f.options.cwd } }));
    }
    saved.length = 0;
    expect(await runCodexReferenceFork(f.options, f.expected, undefined, attempt => saved.push(attempt), () => true)).toBeUndefined();
    expect(saved).toEqual([]);
  } finally { await f.clean(); }
});

test("an imported resume refuses changed history, newly present goal, or missing provider ownership", async () => {
  const f = await fixture();
  try {
    const { goalFile } = await fakeServer(f);
    await f.writeChild();
    const result = await runCodexReferenceFork(f.options, f.expected, f.prior, () => {}, () => true);
    const binding = { ...f.options, path: f.path(DESTINATION), digest: result!.digest };
    for (const change of ["none", "history", "goal", "not-loaded"]) {
      await f.writeChild();
      await rm(goalFile, { force: true });
      const { argv, cwd, env } = codexLaunch(f.options);
      const rpc = new AppServer(argv, cwd, env, () => {}, () => {});
      try {
        await rpc.initialize();
        const resume = resumeCodexReference(f.options, f.expected.state, binding, DESTINATION, rpc, async () => {
          if (change === "history") await f.writeChild(f.reference,
            line({ ordinal: 3, type: "event_msg", payload: { type: "user_message", message: "Another native message" } }));
          if (change === "goal") await Bun.write(goalFile, "");
          return change !== "not-loaded" ? rpc.request("thread/resume", { threadId: DESTINATION }) : strictRoute(cwd);
        });
        if (change === "none") await resume;
        else await expect(resume).rejects.toThrow("Native import proof is unavailable");
      } finally { await rpc.close(); }
    }
    expect(await Bun.file(f.path(SOURCE)).text()).toBe(f.original);
  } finally { await f.clean(); }
});

test("the normal adapter keeps import resume read-only and applies the effective mode to signed turn requests", async () => {
  const f = await fixture();
  try {
    const { turnFile } = await fakeServer(f, true);
    await f.writeChild();
    const proof = await runCodexReferenceFork(f.options, f.expected, f.prior, () => {}, () => true);
    const { cwd, executable, pin } = f.options;
    for (const modeCap of ["approval_required", "read_only"] as const) {
      await rm(turnFile, { force: true });
      const factory = runtimeAdapterFactory({
        modeCap, codex: { executable, env: f.options.env! },
        discover: async () => [{ id: "codex", name: "Fixture", installed: true, path: executable,
          version: "0.172.0", error: null, login: { state: "unknown", method: null, detail: "fixture" } }],
      });
      const thread = "thr_codex_route";
      const adapter = await factory({ thread, runtime: "codex", project: "prj_fixture", cwd, mode: "approval_required",
        model: MODEL, nativeThread: DESTINATION, createdAt: Date.now() }, {
        thread, cwd, model: MODEL, resume: DESTINATION, runtimeGen: "gen_codex_route",
        expectedSession: { ...f.expected, codexFork: { source: SOURCE, path: f.path(DESTINATION), pin, model: MODEL, digest: proof!.digest } },
        sink: { record() {}, frame() {} },
      });
      try {
        expect(adapter.route?.mode).toBe(modeCap);
        const start = { run: "run_route", trigger: "user", delivery: "new",
          message: { item: "itm_route", origin: "user", from: "device_fixture", text: "fixture" } } as const;
        expect(await adapter.startRun({ ...start, canDispatch: () => false })).toMatchObject({ ok: false });
        expect(await Bun.file(turnFile).exists()).toBe(false);
        expect(await adapter.startRun({ ...start, canDispatch: () => true })).toMatchObject({ ok: false });
        expect(await Bun.file(turnFile).json()).toMatchObject({ cwd, model: MODEL, threadId: DESTINATION,
          approvalPolicy: modeCap === "read_only" ? "never" : "untrusted", approvalsReviewer: "user",
          sandboxPolicy: { type: "readOnly", networkAccess: false } });
      } finally { await adapter.close(); }
    }
  } finally { await f.clean(); }
});

const realBinary = process.env.BOSUN_CODEX_FORK_TEST_BINARY;
test.skipIf(!realBinary)("installed Codex preserves exact completed synthetic history in a persistent no-turn fork", async () => {
  const f = await fixture(realBinary);
  try {
    const launch = codexLaunch(f.options);
    const events: string[] = [];
    const server = () => new AppServer(launch.argv, launch.cwd, launch.env, event => events.push(event.method), () => {});
    const stamp = new Date().toISOString();
    const turn = crypto.randomUUID();
    const { cwd } = f.options;
    const rows = [
      ["session_meta", { id: SOURCE, timestamp: stamp, cwd, originator: "codex_cli", cli_version: "0.172.0",
        source: "cli", model_provider: "openai", history_mode: "paginated" }],
      ["event_msg", { type: "task_started", turn_id: turn, collaboration_mode_kind: "default" }],
      ["response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Fixture 雪" }] }],
      ["event_msg", { type: "user_message", message: "Fixture 雪", images: [], local_images: [], text_elements: [] }],
      ["event_msg", { type: "item_completed", thread_id: SOURCE, turn_id: turn,
        item: { type: "UserMessage", id: "fixture-user", content: [{ type: "text", text: "Fixture 雪", text_elements: [] }] } }],
      ["response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic reply" }] }],
      ["event_msg", { type: "agent_message", message: "Synthetic reply" }],
      ["event_msg", { type: "item_completed", thread_id: SOURCE, turn_id: turn,
        item: { type: "AgentMessage", id: "fixture-assistant", content: [{ type: "Text", text: "Synthetic reply" }] } }],
      ["event_msg", { type: "task_complete", turn_id: turn, last_agent_message: "Synthetic reply" }],
    ].map(([type, payload], ordinal) => line({ timestamp: stamp, type, payload, ordinal })).join("");
    await rm(f.path(SOURCE));
    const day = join(f.codex, "sessions", ...stamp.slice(0, 10).split("-"));
    await mkdir(day, { recursive: true });
    const sourceFile = join(day, `rollout-${stamp.slice(0, 19).replace(/:/gu, "-")}-${SOURCE}.jsonl`);
    await Bun.write(sourceFile, rows);
    f.options.pin = { highWater: 9, prefixDigest: new Bun.CryptoHasher("sha256").update(rows).digest("hex") };
    const expected = await verifyCodexReferenceSource(f.options);
    expect(expected).toEqual(f.expected);
    const saved: CodexForkAttempt[] = [];
    const result = await runCodexReferenceFork(f.options, expected!, undefined, row => saved.push(row), () => true);
    const destination = result!.session;
    expect(destination).toBeString();
    expect(saved).toHaveLength(2);
    expect(saved.at(-1)?.reply?.destination).toBe(destination!);
    expect(await runCodexReferenceFork(f.options, expected!, saved.at(-1), () => {}, () => true)).toEqual(result!);
    const rpc = server();
    try {
      await rpc.initialize();
      const source = await rpc.request("thread/turns/list", { threadId: SOURCE, limit: 20, itemsView: "full" });
      const copied = await rpc.request("thread/turns/list", { threadId: destination, limit: 20, itemsView: "full" });
      expect(source).toMatchObject({ data: [{ id: turn, status: "completed", itemsView: "full",
        items: [{ type: "userMessage" }, { type: "agentMessage", text: "Synthetic reply" }] }], nextCursor: null });
      expect(copied.data).toEqual(source.data);
      expect(copied.nextCursor).toBeNull();
      const path = saved.at(-1)!.reply!.path;
      await resumeCodexReference(f.options, expected!.state, { ...f.options, path, digest: result!.digest }, destination, rpc, async () => {
        const resumed = await rpc.request("thread/resume", { threadId: destination, path, cwd, model: MODEL,
          excludeTurns: true, modelProvider: "openai", permissions: ":read-only", approvalPolicy: "never", approvalsReviewer: "user",
          config: { "features.goals": false } });
        expect(resumed.thread).toMatchObject({ id: destination, path, cwd, cliVersion: "0.172.0", forkedFromId: SOURCE });
        const other = server();
        try {
          await other.initialize();
          const conflict = await other.request("thread/resume", { threadId: destination, path, cwd, excludeTurns: true })
            .catch(error => classify(error));
          expect(conflict).toMatchObject({ native: { reason: codexThreadWriterConflict } });
        } finally { await other.close(); }
        return resumed;
      });
      expect(new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex")).toBe(result!.digest);
      // Keep this shared production transport open across release and a second
      // proof, as when another Bosun thread still uses the same CODEX_HOME.
      await rpc.request("thread/unsubscribe", { threadId: destination });
      await waitForCodexWriterRelease(expected!.state, destination);
      await resumeCodexReference(f.options, expected!.state, { ...f.options, path, digest: result!.digest }, destination, rpc,
        () => rpc.request("thread/resume", { threadId: destination, path, cwd, model: MODEL,
          excludeTurns: true, modelProvider: "openai", permissions: ":read-only", approvalPolicy: "never", approvalsReviewer: "user",
          config: { "features.goals": false } }));
      // This uses the same provider settings-override builder as turn/start and
      // exercises the effective approval route without requesting a model turn.
      await rpc.request("thread/settings/update", { threadId: destination, model: MODEL, cwd,
        sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalPolicy: "untrusted", approvalsReviewer: "user" });
      const after = (await Bun.file(path).text()).trimEnd().split("\n").map(line => JSON.parse(line));
      expect(after.at(-1)).toMatchObject({ ordinal: 11, type: "event_msg", payload: { type: "thread_settings_applied",
        thread_id: destination, thread_settings: { cwd, model: MODEL, approval_policy: "untrusted", approvals_reviewer: "user",
          permission_profile: { type: "managed", network: "restricted", file_system: {
            type: "restricted", entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }],
          } } } } });
    } finally { await rpc.close(); }
    expect(events).not.toContain("turn/started");
    expect(await Bun.file(sourceFile).text()).toBe(rows);

    const adapter = await openCodexAdapter({
      thread: "fixture-bosun-thread", runtimeGen: "fixture-generation", cwd, executable: f.options.executable,
      ...(f.options.env && { env: f.options.env }), resume: destination, model: MODEL,
      sink: { record() {}, frame() {} },
    });
    const other = server();
    try {
      await other.initialize();
      const resume = () => other.request("thread/resume", { threadId: destination, cwd, excludeTurns: true });
      await expect(resume().catch(classify)).resolves.toMatchObject({ native: { reason: codexThreadWriterConflict } });
      const releasing = performance.now();
      await adapter.releaseIdleWriter?.();
      await waitForCodexWriterRelease(expected!.state, destination);
      const released = performance.now();
      expect(await resume()).toMatchObject({ thread: { id: destination } });
      console.info(`Codex idle writer released in ${(released - releasing).toFixed(1)} ms, external resume in ${(performance.now() - released).toFixed(1)} ms`);
    } finally {
      await other.close();
      await adapter.close();
    }
  } finally { await f.clean(); }
}, 15_000);
