import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeBind, type BindInput } from "../bind.ts";
import { openDshAdapter } from "./adapter.ts";
import type { AdapterConfig, DeltaFrame, RecordBody } from "../types.ts";

async function withPeer(run: (context: {
  start(text: string): ReturnType<Awaited<ReturnType<typeof openDshAdapter>>["startRun"]>;
  adapter: Awaited<ReturnType<typeof openDshAdapter>>;
  records: RecordBody[];
  frames: DeltaFrame[];
}) => Promise<void>, resume?: string, previousPending?: readonly RecordBody[], env?: Record<string, string>, taskMcp?: AdapterConfig["taskMcp"], developmentPorts = false) {
  const cwd = await mkdtemp(join(tmpdir(), "bosun-dsh-test-"));
  try {
    const binary = join(cwd, "fake-dsh.ts");
    const fixture = join(import.meta.dir, "fixture.ts");
    await writeFile(binary, `#!${process.execPath}\nObject.assign(globalThis, { expectedDshHome: ${JSON.stringify(env?.HOME)}, expectedTaskMcp: ${JSON.stringify(taskMcp?.http)} });\nawait import(${JSON.stringify(fixture)});\n`);
    await chmod(binary, 0o700);
    const records: RecordBody[] = [];
    const frames: DeltaFrame[] = [];
    const adapter = await openDshAdapter({
      thread: "thread", cwd, developmentPorts, runtimeGen: "generation", binary, ...(resume ? { resume } : {}),
      ...(previousPending ? { previousPending } : {}),
      env: { DSH_TELEMETRY_DISABLED: "0", ...env },
      ...(taskMcp && { taskMcp }),
      sink: { record: record => records.push(record), frame: frame => frames.push(frame) },
    });
    try {
      await run({ adapter, records, frames, start: text => adapter.startRun({
        run: "run", trigger: "user", delivery: "new", message: { item: "user", text, origin: "user", from: "device" },
      }) });
    } finally {
      await adapter.close();
    }
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for ACP record");
}

test("resumes with session/resume and emits each output block as one segment", () => withPeer(async ({ adapter, start, records, frames }) => {
  expect(adapter.nativeThreadId).toBe("native-session");
  const run = await start("stream");
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).status).toBe("completed");
  const messages = records.filter(record => record.kind === "assistant_message");
  expect(messages.map(record => record.data.text)).toEqual(["first\nline", "second"]);
  const thought = records.find(record => record.kind === "reasoning")!;
  expect(frames).toEqual([
    { kind: "delta", item: thought.item, part: "reasoning", idx: 0, text: "Thinking" },
    ...messages.map((record, index): DeltaFrame => ({
      kind: "delta", item: record.item, part: "text", idx: 0, text: ["first\nline", "second"][index]!,
    })),
  ]);
}, "native-session"));

test("records the latest valid context usage once and resets it between runs", () => withPeer(async ({ start, records }) => {
  for (const text of ["usage", "stream"]) {
    const run = await start(text);
    if (!run.ok) throw new Error(run.code);
    expect((await run.done).status).toBe("completed");
  }
  const usage = records.filter(record => record.kind === "usage");
  expect(usage).toHaveLength(1);
  expect(usage[0]?.data).toEqual({ model: null, context: { used: 30, size: 1000 } });
}));

test("sends DSH task guidance once after new or resumed ACP MCP negotiation", async () => {
  const taskMcp = { call: async () => ({ content: [] }), http: {
    url: "http://127.0.0.1:1/mcp", headers: { Authorization: "fixture" },
  } };
  for (const resume of [undefined, "native-session"]) {
    for (const capability of ["supported", "unsupported"]) {
      await withPeer(async ({ start, records }) => {
        for (const text of ["stream", "next"]) {
          const run = await start(text);
          if (!run.ok) throw new Error(run.code);
          expect((await run.done).status).toBe("completed");
        }
        expect(records.filter(record => record.kind === "user_message").map(record => record.data.text))
          .toEqual(["stream", "next"]);
        expect(JSON.stringify(records)).not.toContain("Bosun orchestration v1");
      }, resume, undefined, { BOSUN_DSH_TEST_MCP: capability }, taskMcp);
    }
  }
});

test("invalidates a displayed approval when the live tool input changes", () => withPeer(async ({ adapter, start, records }) => {
  const run = await start("approval");
  if (!run.ok) throw new Error(run.code);
  const waiting = () => records.filter(record => record.kind === "approval_request" && record.status === "waiting");
  await until(() => waiting().length === 2);
  const [before, after] = waiting();
  const approve = (record: RecordBody, overrides: Partial<Parameters<typeof adapter.resolveApproval>[0]> = {}) => adapter.resolveApproval({
    request: String(record.data.request), bind: String(record.data.bind), by: "dev", decision: "approve_once", scope: "once", ...overrides,
  });
  expect(await approve(before!)).toEqual({ ok: false, code: "unknown_request" });
  expect(await approve(after!, { bind: "tampered" })).toEqual({ ok: false, code: "bind_mismatch" });
  const oldBind = computeBind({ ...(after!.data as unknown as BindInput), runtimeGen: "old" });
  expect(await approve(after!, { bind: oldBind })).toEqual({ ok: false, code: "bind_mismatch" });
  expect(await approve(after!, { decision: "approve_session" })).toEqual({ ok: false, code: "choice_not_offered" });
  expect(await approve(after!, { scope: "session" })).toEqual({ ok: false, code: "scope_not_offered" });
  expect(await approve(after!)).toEqual({ ok: true });
  expect((await run.done).status).toBe("completed");
}));

for (const force of [false, true]) {
  test(`writes interrupt notice before the terminal run (force=${force})`, () => withPeer(async ({ adapter, start, records }) => {
    const run = await start("cancel");
    if (!run.ok) throw new Error(run.code);
    expect(await adapter.interrupt({ run: "run", force })).toEqual({ ok: true });
    expect((await run.done).status).toBe("interrupted");
    expect(records.at(-2)?.data.code).toBe("interrupt_requested");
    expect(records.at(-1)?.status).toBe("interrupted");
  }));
}

test("refuses all unverified elicitation formats, including nested password schemas", () => withPeer(async ({ start, records }) => {
  for (const text of ["question", "secret"]) {
    const run = await start(text);
    if (!run.ok) throw new Error(run.code);
    expect((await run.done).status).toBe("completed");
    expect(records.at(-2)?.data.code).toBe("native_secret_unsupported");
  }
  expect(records.some(record => record.kind === "question")).toBe(false);
}));

test("commits text before approval and cancels the native request before the turn can stop", () => withPeer(async ({ adapter, start, records }) => {
  const run = await start("cancel approval");
  if (!run.ok) throw new Error(run.code);
  await until(() => records.some(record => record.kind === "approval_request"));
  expect(records.slice(-3).map(record => [record.kind, record.status])).toEqual([
    ["assistant_message", "completed"], ["reasoning", "completed"], ["approval_request", "waiting"],
  ]);
  expect(records.at(-1)?.data.choices).toEqual(["approve_once", "cancel"]);
  expect(records.find(record => record.kind === "run")?.data.steerSemantics).toBeUndefined();
  expect(await adapter.interrupt({ run: "run" })).toEqual({ ok: true });
  expect((await run.done).status).toBe("interrupted");
  expect(records.at(-2)).toMatchObject({ kind: "approval_request", status: "cancelled", data: { reason: "interrupted" } });
}));

test("closes waiting records from the previous generation on open", () => withPeer(async ({ records }) => {
  expect(records).toMatchObject([
    { item: "old-approval", status: "cancelled", data: { reason: "runtime_restarted" } },
    { item: "old-question", status: "cancelled", data: { reason: "runtime_restarted" } },
  ]);
}, undefined, [
  { item: "old-approval", kind: "approval_request", run: "old", ts: 0, status: "waiting", data: { runtimeGen: "old" } },
  { item: "old-question", kind: "question", run: "old", ts: 0, status: "waiting", data: { runtimeGen: "old" } },
]));

test("fails explicitly if the advertised resume endpoint rejects the session", async () => {
  await expect(withPeer(async () => {}, "missing")).rejects.toThrow("Native session not found");
});

test("ends the run and closes the adapter on peer exit", () => withPeer(async ({ start }) => {
  const run = await start("exit");
  if (!run.ok) throw new Error(run.code);
  expect((await run.done).failure?.class).toBe("transport_error");
  expect(await start("stream")).toEqual({ ok: false, code: "closed" });
}));

test("maps provider 429 with the response's Retry-After and an unknown quota window", async () => {
  await withPeer(async ({ start, records }) => {
    const before = Date.now();
    const result = await start("429");
    if (!result.ok) throw new Error(result.code);
    const outcome = await result.done;
    expect(outcome).toMatchObject({ status: "failed", failure: {
      class: "usage_limit", window: { kind: "unknown" },
    } });
    const failure = outcome.failure!;
    if (failure.class !== "usage_limit") throw new Error(failure.class);
    expect(failure.resetAt !== null && failure.resetAt >= before + 60_000 && failure.resetAt <= Date.now() + 60_000).toBe(true);
    expect(records.find(r => r.kind === "run" && r.status === "failed")?.data.failure).toEqual(failure);
  });
});

test("launches the configured DSH store without injecting provider keys or rewriting settings", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-dsh-home-"));
  try {
    const dshHome = join(home, ".dsh");
    await mkdir(dshHome);
    const config = join(dshHome, "settings.yaml");
    const settings = "fixture: true\n";
    await writeFile(config, settings);
    await withPeer(async ({ adapter }) => {
      expect(adapter.nativeThreadId).toBe("native-session");
    }, undefined, undefined, {
      HOME: home, DSH_HOME: dshHome,
      CUSTOM_GATEWAY_TOKEN: "fixture", DEEPSEEK_BASE_URL: "fixture", DEEPSEEK_SEARCH_BASE_URL: "fixture",
      DEEPSEEK_API_KEY: "fixture", DSH_AUTH_TOKEN: "fixture", OPENAI_API_KEY: "fixture",
      ANTHROPIC_API_KEY: "fixture", CLAUDE_CODE_SESSION_ID: "fixture", CODEX_THREAD_ID: "fixture",
      BOSUN_RELAY_TOKEN: "fixture", NODE_OPTIONS: "--no-warnings",
    });
    expect(await Bun.file(config).text()).toBe(settings);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.skipIf(!["darwin", "linux"].includes(process.platform))("DSH registers only an opted-in live peer", async () => {
  await withPeer(async ({ adapter }) => {
    expect(adapter.portLaunch).toBeUndefined();
  });
  await withPeer(async ({ adapter }) => {
    expect(adapter.portLaunch).toMatchObject({ generation: "generation", start: expect.any(String) });
    await adapter.close();
    expect(adapter.portLaunch).toBeUndefined();
  }, undefined, undefined, undefined, undefined, true);
});
