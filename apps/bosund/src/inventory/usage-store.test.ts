import { readUsageSummary, shiftUsageDay, USAGE_HOUR_MS } from "@bosun/identity";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountId, claudeAccountKey, codexAccountKey } from "./accounts.ts";
import { type UsageSources, UsageStore } from "./usage-store.ts";
import { summarizeUsage, usageForDiscovery } from "./usage-summary.ts";

// Fixtures are synthetic: they copy the shape of real Claude Code / Codex session logs (keys, nesting,
// duplicated content-block lines, running Codex totals) with made-up ids, paths and text.
const FIXTURES = join(import.meta.dir, "fixtures");

let root: string;
let sources: UsageSources;
let claudeDir: string;
let codexDir: string;

test("verified Claude usage account evidence applies only to the observed message in its native session and run", async () => {
  const session = "fixture-native-session";
  const account = accountId("claude", claudeAccountKey("fixture-subscription"));
  const start = Date.parse("2026-11-25T09:00:00Z");
  const events = [
    { message: "prior", session, timestamp: start - 1_000 },
    { message: "current", session, timestamp: start + 1_000 },
    { message: "other", session, timestamp: start + 2_000 },
    { message: "alternative", session: "different-session", timestamp: start + 3_000 },
  ];
  const managed = join(root, "managed");
  mkdirSync(managed);
  const file = join(managed, "session.jsonl");
  writeFileSync(file, events.map(event => JSON.stringify({
    type: "assistant", sessionId: event.session, timestamp: new Date(event.timestamp).toISOString(),
    message: { id: event.message, model: "claude-sonnet-4-6", usage: { input_tokens: 10, output_tokens: 1 } },
  })).join("\n") + "\n");
  const store = new UsageStore(":memory:", { timeZone: "UTC" });
  try {
    await store.scan({ claudeProjects: [managed] });
    for (const message of ["prior", "current", "alternative"]) {
      store.noteClaudeUsageAccount({ session, message, account, startedAt: start });
    }
    expect(store.rows().map(row => [row.account, row.requests])).toEqual([[account, 1], ["unknown", 3]]);
    expect(store.hourlyRows().find(row => row.account === account)?.thread).toBe(session);
  } finally {
    store.close();
  }
});

const CLAUDE_ACCOUNT = accountId("claude", claudeAccountKey("00000000-0000-4000-8000-000000000001"));
const CODEX_ACCOUNT = accountId("codex", codexAccountKey("user-fixture", "acct-fixture"));
const CLAUDE_FILE = () => join(claudeDir, "-work-fixture-project", "sess-fixture-1.jsonl");
const CODEX_FILE = () => join(codexDir, "2026", "11", "21", "rollout-2026-11-21T09-00-00-fixture.jsonl");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosun-usage-"));
  cpSync(FIXTURES, join(root, "logs"), { recursive: true });
  claudeDir = join(root, "logs", "claude", "projects");
  codexDir = join(root, "logs", "codex", "sessions");
  sources = { claudeProjects: [claudeDir], codexSessions: [codexDir, join(root, "logs", "codex", "archived_sessions")] };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function open(options: { timeZone?: string; chunkBytes?: number } = {}): UsageStore {
  return new UsageStore(join(root, "usage.db"), { timeZone: "UTC", ...options });
}

test("usage scans count observed fast prices once and recover them in upgraded day and hour rows", async () => {
  const dir = join(root, "observed-speed");
  mkdirSync(dir);
  const time = "2026-11-25T09:04:00Z";
  const claude = (id: string, model: string, speed?: string) => ({
    type: "assistant", sessionId: "observed", timestamp: time,
    message: { id, model, usage: { input_tokens: 1000, output_tokens: 100, speed } },
  });
  const logs = [
    claude("fast", "claude-opus-5-5"),
    claude("fast", "claude-opus-5-5", "fast"),
    claude("standard", "claude-opus-4-6", "standard"),
    claude("missing", "claude-sonnet-5-5"),
    claude("unpriced", "claude-haiku-5-5", "fast"),
  ];
  writeFileSync(join(dir, "session.jsonl"), logs.map(event => JSON.stringify(event)).join("\n") + "\n");
  const rollout = readFileSync(CODEX_FILE(), "utf8").trim().split("\n").slice(0, 6).map(line => JSON.parse(line));
  rollout[1].payload.service_tier = "priority";
  rollout[5].payload.usage.serviceTier = "priority";
  writeFileSync(CODEX_FILE(), rollout.map(event => JSON.stringify(event)).join("\n") + "\n");
  const usageSources = { claudeProjects: [dir], codexSessions: [codexDir] };
  const expected = (rows: ReturnType<UsageStore["rows"]> | ReturnType<UsageStore["hourlyRows"]>) => {
    const models = new Map(rows.map(row => [row.model, row]));
    expect(models.get("claude-opus-5-5")).toMatchObject({ requests: 1, costUsd: 0.012, fastExtraUsd: 0.006 });
    expect(models.get("claude-opus-4-6")?.fastExtraUsd).toBe(0);
    expect(models.get("claude-sonnet-5-5")?.fastExtraUsd).toBeUndefined();
    expect(models.get("claude-haiku-5-5")?.unpricedRequests).toBe(1);
    expect(models.get("claude-haiku-5-5")?.fastExtraUsd).toBeUndefined();
    expect(models.get("gpt-6.1-sol")).toMatchObject({ requests: 1, costUsd: 0.00272, fastExtraUsd: 0.00136 });
  };
  const verify = async () => {
    const store = open();
    try {
      await store.scan(usageSources);
      expected(store.rows());
      expected(store.hourlyRows());
    } finally { store.close(); }
  };
  await verify();
  const db = new Database(join(root, "usage.db"));
  try {
    db.run("ALTER TABLE usage_request DROP COLUMN fast_extra_usd");
    db.run("ALTER TABLE usage_request DROP COLUMN speed_observed");
    db.run("UPDATE usage_request SET cost_usd = 0");
    db.run("UPDATE meta SET value = '3' WHERE key = 'schema'");
  } finally { db.close(); }
  await verify();
  // A second, contradictory mirror marks speed unknown without changing usage or model provenance.
  appendFileSync(CODEX_FILE(), JSON.stringify({
    ...rollout[5],
    payload: { ...rollout[5].payload, usage: { ...rollout[5].payload.usage, serviceTier: "default" } },
  }) + "\n");
  const conflicted = open();
  try {
    await conflicted.scan(usageSources);
    expect(conflicted.rows().find(row => row.runtime === "codex")).toMatchObject({ requests: 1, costUsd: 0.00136 });
    expect(conflicted.rows().find(row => row.runtime === "codex")?.fastExtraUsd).toBeUndefined();
    expect(conflicted.rows({ publicModels: true }).find(row => row.model === "claude-opus-5-5")?.requests).toBe(1);
  } finally { conflicted.close(); }
});

function totals(store: UsageStore) {
  const rows = store.rows();
  const sum = (key: "input" | "cacheRead" | "cacheWrite" | "output" | "reasoning" | "requests" | "costUsd") =>
    rows.reduce((n, r) => n + r[key], 0);
  return {
    input: sum("input"), cacheRead: sum("cacheRead"), cacheWrite: sum("cacheWrite"), output: sum("output"),
    reasoning: sum("reasoning"), requests: sum("requests"), costUsd: sum("costUsd"),
  };
}

test("compressed Codex rollouts deduplicate a live copy and independent token counters across compaction", async () => {
  const dir = join(root, "compressed");
  mkdirSync(dir);
  const line = (type: string, payload: object, n: number) =>
    JSON.stringify({ type, timestamp: new Date(Date.UTC(2026, 10, 25, 9, 0, n)).toISOString(), payload });
  const usage = (n: number) => ({ input_tokens: n * 1000, cached_input_tokens: n * 100, output_tokens: n * 10 });
  const lines = [line("session_meta", { id: "zstd-session" }, 0), ...[1, 2].flatMap(n => [
    line("token_usage_record", { thread_id: "zstd-session", usage: usage(1), thread_token_usage: usage(99 + n) }, n),
    line("event_msg", { type: "token_count", info: { total_token_usage: usage(n), last_token_usage: usage(1) } }, n),
  ])].join("\n") + "\n";
  writeFileSync(join(dir, "rollout.jsonl.zst"), Bun.zstdCompressSync(Buffer.from(lines)));
  const store = open();
  const src = { codexSessions: [dir] };
  try {
    await store.scan(src);
    expect(totals(store)).toMatchObject({ requests: 2, input: 1800, cacheRead: 200, output: 20 });
    expect(await store.scan(src)).toMatchObject({ bytesRead: 0, events: 0 });
    writeFileSync(join(dir, "copy.jsonl"), lines);
    writeFileSync(join(dir, "corrupt.jsonl.zst"), "invalid frame");
    await store.scan(src);
    expect(totals(store)).toMatchObject({ requests: 2, input: 1800, cacheRead: 200, output: 20 });
  } finally { store.close(); }
});

test("native history counts each request once, without publishing unknown labels or manufacturing quota accounts", async () => {
  const dir = join(root, "native");
  mkdirSync(dir);
  const agy = new Database(join(dir, "conversation.db"));
  agy.run("CREATE TABLE steps(metadata BLOB)");
  // timestamp 60, usage (10 input + 5 cached, 2 output), request 'A', repeated in two steps.
  const step = Uint8Array.of(10, 2, 8, 60, 74, 9, 16, 10, 24, 2, 40, 5, 58, 1, 65);
  agy.run("INSERT INTO steps VALUES (?), (?), (?)", [step, step, step.slice(0, -1)]);
  agy.close();
  const opencodeDb = join(root, "opencode.db");
  const oc = new Database(opencodeDb);
  const tokens = { input: 10, output: 3, reasoning: 2, cache: { read: 12, write: 3 } };
  for (const table of ["session_message", "message"]) {
    oc.run("CREATE TABLE " + table + "(id TEXT, time_created INTEGER, type TEXT, data TEXT)");
    oc.run("INSERT INTO " + table + " VALUES ('m', 60000, 'assistant', ?)",
      [JSON.stringify({ role: "assistant", tokens, model: { id: "deepseek-v4.1-flash-free" }, modelID: "private-deployment", cost: 0 })]);
  }
  oc.close();
  const turn = { turnNumber: 1, endedAt: new Date(60000).toISOString(), inputTokens: 20, cachedReadTokens: 5,
    outputTokens: 4, primaryModelId: "private-deployment", modelCalls: 2 };
  writeFileSync(join(dir, "usage.json"), JSON.stringify({ sessionId: "S", inputTokens: 20, turns: [turn, turn] }));
  const store = open();
  try {
    for (let n = 0; n < 2; n++) {
      await store.scan({ agyConversations: [dir], opencodeDb, grokSessions: dir });
      const rows = store.rows();
      expect(rows).toMatchObject([
        { runtime: "agy", requests: 1, input: 10, cacheRead: 5, output: 2 },
        { runtime: "grok", requests: 2, input: 15, cacheRead: 5, output: 4, model: "unknown" },
        { runtime: "opencode", requests: 1, input: 10, cacheRead: 12, cacheWrite: 3, output: 5, reasoning: 2, unpricedRequests: 0 },
      ]);
      expect(store.hourlyRows({ sinceHour: 0, untilHour: 0 })).toHaveLength(3);
      expect(store.hourlyRows({ sinceHour: USAGE_HOUR_MS })).toHaveLength(0);
      expect(store.rows({ publicModels: true }).map(r => r.model)).toEqual(["deepseek-v4.1-flash-free"]);
      const at = 60000, through = "1970-01-01", from = shiftUsageDay(through, -13);
      const summary = summarizeUsage({ at, from, through, rows }, [], [], at, new Uint8Array(32));
      expect(JSON.stringify(summary)).not.toContain("private-deployment");
      const wire = usageForDiscovery(summary);
      expect(wire.history?.days).toEqual([]);
      const parsed = readUsageSummary(wire, at);
      expect(parsed).toEqual(summary);
      expect(parsed?.accounts).toEqual([]);
      expect(parsed?.history?.days.map(r => r.input + r.output).sort((a, b) => a - b)).toEqual([17, 24, 30]);
    }
  } finally { store.close(); }
});

test("parses the synthetic Claude and Codex logs into per-day, runtime, model, project and account rows", async () => {
  const store = open();
  const stats = await store.scan(sources);
  expect(stats).toMatchObject({ files: 4, newFiles: 4, truncated: 0, replaced: 0 });
  // Claude: A (twice in session 1, once more in the resumed session 2), B, C, D, E; synthetic skipped.
  // Codex: three deltas (the repeated total and the null-info event add nothing).
  expect(stats.events).toBe(5 + 3);
  expect(stats.duplicates).toBe(2);

  const rows = store.rows();
  const pick = (runtime: string, model: string, day: string) =>
    rows.find((r) => r.runtime === runtime && r.model === model && r.day === day);

  expect(pick("claude", "claude-opus-5-5", "2026-11-20")).toMatchObject({
    project: "/work/fixture-project", account: CLAUDE_ACCOUNT,
    input: 11, cacheRead: 2000, cacheWrite: 1000, output: 110, reasoning: 20, requests: 2,
  });
  // msg A: 10*4 + 2000*0.2 + 1000*4*2 (1h write) + 100*20 = 10440; msg C (fast, 2x): (1*4 + 10*20)*2 = 408
  expect(pick("claude", "claude-opus-5-5", "2026-11-20")?.costUsd).toBeCloseTo((10_440 + 408) / 1e6, 12);
  expect(pick("claude", "claude-sonnet-5-5", "2026-11-20")).toMatchObject({ input: 5, cacheRead: 3000, output: 50, requests: 1 });
  // The subagent file has no session-owner line; its account comes from the parent session.
  expect(pick("claude", "claude-haiku-5-5", "2026-11-20")).toMatchObject({ account: CLAUDE_ACCOUNT, input: 100, output: 10 });
  expect(pick("claude", "claude-opus-5-5", "2026-11-21")).toMatchObject({ input: 20, output: 5, requests: 1 });

  const sol = pick("codex", "gpt-6.1-sol", "2026-11-21");
  expect(sol).toMatchObject({ project: "/work/codex-fixture", account: CODEX_ACCOUNT, input: 300_400, cacheRead: 600, output: 150, requests: 2 });
  // 1st request (base tier): 400*2 + 600*0.1 + 50*10 = 1360; 2nd (300K prompt, long tier): 300000*4 + 100*15 = 1201500
  expect(sol?.costUsd).toBeCloseTo((1_360 + 1_201_500) / 1e6, 12);
  const astra = pick("codex", "gpt-6.2-astra", "2026-11-21");
  expect(astra).toMatchObject({ input: 200, cacheRead: 800, output: 100, reasoning: 50, requests: 1 });
  expect(astra?.costUsd).toBeCloseTo((200 * 8 + 800 * 0.4 + 100 * 40) / 1e6, 12);

  const hour = Date.parse("2026-11-21T00:00:00Z");
  expect(store.hourlyRows({ sinceHour: hour, untilHour: hour })).toEqual([
    expect.objectContaining({ model: "gpt-6.1-sol", hour, thread: "thread-fixture", requests: 2, output: 150 }),
    expect.objectContaining({ model: "gpt-6.2-astra", hour, thread: "thread-fixture", requests: 1, output: 100 }),
  ]);

  // Codex log rate limits are surfaced for the rate-limit book.
  expect(stats.rateLimits).toEqual([
    expect.objectContaining({ account: CODEX_ACCOUNT, native: "codex:primary", utilization: 0.26, windowMinutes: 10080, resetAt: 1_795_436_416_000 }),
  ]);
  store.close();
});

test("buckets days in the configured time zone", async () => {
  const store = open({ timeZone: "Asia/Tokyo" });
  await store.scan(sources);
  // 2026-11-20T23:30Z is 2026-11-21 08:30 in Tokyo.
  expect(store.rows().find((r) => r.model === "claude-sonnet-5-5")?.day).toBe("2026-11-21");
  store.close();
});

test("one Codex scan retains the reset over a later-stamped pre-reset rollout from the same account", async () => {
  const dir = join(root, "reset-rollouts");
  mkdirSync(dir);
  const oldReset = Date.parse("2026-12-04T00:38:00+09:00") / 1000;
  const nextReset = Date.parse("2026-12-07T10:51:00+09:00") / 1000;
  const write = (file: string, user: string, timestamp: string, percent: number, reset: number) => {
    const header = { type: "session_meta", payload: { id: file, creator_user_id: user, creator_account_id: "acct-fixture" } };
    const event = { timestamp, type: "event_msg", payload: { type: "token_count", rate_limits: {
      limit_id: "codex", primary: { used_percent: percent, window_minutes: 10_080, resets_at: reset },
    } } };
    writeFileSync(join(dir, file + ".jsonl"), [header, event].map(row => JSON.stringify(row)).join("\n") + "\n");
  };
  write("a-stale", "user-fixture", "2026-11-30T10:51:37+09:00", 100, oldReset);
  write("b-reset", "user-fixture", "2026-11-30T10:51:09+09:00", 0, nextReset);
  write("c-other", "other-account", "2026-11-30T10:51:37+09:00", 100, oldReset);
  const store = open();
  try {
    const { rateLimits } = await store.scan({ codexSessions: [dir] });
    expect(rateLimits).toHaveLength(2);
    expect(rateLimits.find(row => row.account === CODEX_ACCOUNT)).toMatchObject({ utilization: 0, resetAt: nextReset * 1000 });
    expect(rateLimits.find(row => row.account !== CODEX_ACCOUNT)).toMatchObject({ utilization: 1, resetAt: oldReset * 1000 });
  } finally { store.close(); }
});

test("a rescan without changes reads nothing; appended lines are read once; partial lines wait", async () => {
  const store = open();
  await store.scan(sources);
  const before = totals(store);
  const again = await store.scan(sources);
  expect(again).toMatchObject({ bytesRead: 0, events: 0, newFiles: 0 });
  expect(totals(store)).toEqual(before);

  const line = JSON.stringify({
    type: "assistant", sessionId: "sess-fixture-1", cwd: "/work/fixture-project", timestamp: "2026-11-22T00:00:00.000Z",
    requestId: "req_fixture_F",
    message: { id: "msg_fixture_F", model: "claude-opus-5-5", usage: { input_tokens: 7, output_tokens: 3 } },
  });
  // Half a line: not consumed yet.
  appendFileSync(CLAUDE_FILE(), line.slice(0, 40));
  expect((await store.scan(sources)).events).toBe(0);
  appendFileSync(CLAUDE_FILE(), `${line.slice(40)}\n`);
  const appended = await store.scan(sources);
  expect(appended.events).toBe(1);
  expect(totals(store).input).toBe(before.input + 7);
  expect(totals(store).requests).toBe(before.requests + 1);
  store.close();

  // Offsets survive reopening the store.
  const reopened = open();
  expect((await reopened.scan(sources)).bytesRead).toBe(0);
  expect(totals(reopened).requests).toBe(before.requests + 1);
  reopened.close();
});

test("small read chunks give the same result as one big read", async () => {
  const big = new UsageStore(join(root, "big.db"), { timeZone: "UTC" });
  const small = new UsageStore(join(root, "small.db"), { timeZone: "UTC", chunkBytes: 64 });
  await big.scan(sources);
  await small.scan(sources);
  expect(small.rows()).toEqual(big.rows());
  big.close();
  small.close();
});

test("a truncated file is recounted from the start", async () => {
  const store = open();
  await store.scan(sources);
  const codexBefore = store.rows().filter((r) => r.runtime === "codex").reduce((n, r) => n + r.requests, 0);
  expect(codexBefore).toBe(3);
  // Keep only the header lines and the first two token_count events (null info, first total).
  const text = await Bun.file(CODEX_FILE()).text();
  const kept = text.split("\n").slice(0, 5).join("\n");
  truncateSync(CODEX_FILE(), 0);
  writeFileSync(CODEX_FILE(), `${kept}\n`);
  const stats = await store.scan(sources);
  expect(stats.truncated).toBe(1);
  const codex = store.rows().filter((r) => r.runtime === "codex");
  expect(codex.reduce((n, r) => n + r.requests, 0)).toBe(1);
  expect(codex[0]).toMatchObject({ model: "gpt-6.1-sol", input: 400, cacheRead: 600, output: 50 });
  store.close();
});

test("rotation: a renamed file keeps its offset and a new file at the old path is read fresh", async () => {
  const store = open();
  await store.scan(sources);
  const before = totals(store);
  // Codex archives a session by moving it; the inode is the same, so nothing is counted twice.
  const archived = join(root, "logs", "codex", "archived_sessions");
  mkdirSync(archived, { recursive: true });
  renameSync(CODEX_FILE(), join(archived, "rollout-2026-11-21T09-00-00-fixture.jsonl"));
  const moved = await store.scan(sources);
  expect(moved).toMatchObject({ newFiles: 0, events: 0 });
  expect(totals(store)).toEqual(before);

  // A new file appears at the old path: counted as new content.
  const meta = (await Bun.file(join(archived, "rollout-2026-11-21T09-00-00-fixture.jsonl")).text()).split("\n").slice(0, 2);
  const event = JSON.stringify({
    timestamp: "2026-11-23T00:00:00.000Z", type: "event_msg",
    payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 },
      last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 },
    } },
  });
  writeFileSync(CODEX_FILE(), `${meta.join("\n")}\n${event}\n`);
  const fresh = await store.scan(sources);
  expect(fresh).toMatchObject({ newFiles: 1, events: 1 });
  expect(totals(store).requests).toBe(before.requests + 1);
  store.close();
});

test("deleted transcripts keep their usage", async () => {
  const store = open();
  await store.scan(sources);
  const before = totals(store);
  rmSync(join(claudeDir, "-work-fixture-project", "sess-fixture-2.jsonl"));
  await store.scan(sources);
  expect(totals(store)).toEqual(before);
  store.close();
});

test("a copied Codex archive deduplicates by thread and token event, even with a new inode", async () => {
  const store = open();
  await store.scan(sources);
  const before = totals(store);
  const archived = join(root, "logs", "codex", "archived_sessions");
  mkdirSync(archived, { recursive: true });
  cpSync(CODEX_FILE(), join(archived, "rollout-copied.jsonl"));
  expect(await store.scan(sources)).toMatchObject({ newFiles: 1, events: 0, duplicates: 3 });
  expect(totals(store)).toEqual(before);
  truncateSync(CODEX_FILE(), 0);
  expect(await store.scan(sources)).toMatchObject({ truncated: 1 });
  expect(totals(store)).toEqual(before);
  store.close();
});

test("standalone Codex usage records load when the rollout has no token_count events", async () => {
  const file = CODEX_FILE();
  const lines = readFileSync(file, "utf8").split("\n");
  lines.splice(1, 0, JSON.stringify({
    type: "session_meta", payload: { id: "parent-thread", cwd: "/fixture/parent", creator_user_id: "parent", creator_account_id: "parent" },
  }));
  writeFileSync(file, lines.filter(line => !line.includes('"type":"token_count"')).join("\n"));
  const store = open();
  await store.scan(sources);
  expect(store.hourlyRows().filter(row => row.runtime === "codex")).toEqual([
    expect.objectContaining({
      thread: "thread-fixture", project: "/work/codex-fixture",
      input: 400, cacheRead: 600, output: 50, requests: 1, account: CODEX_ACCOUNT,
    }),
  ]);
  store.close();
});

test("upgrade backfills readable hours while keeping removed logs' daily totals", async () => {
  const present = join(claudeDir, "-work-fixture-project", "usage-upgrade-present.jsonl");
  const removed = join(claudeDir, "-work-fixture-project", "usage-upgrade-removed.jsonl");
  const line = (sessionId: string, timestamp: string) => JSON.stringify({
    type: "assistant", sessionId, timestamp, message: {
      id: sessionId, usage: { input_tokens: 12, output_tokens: 3 }, model: "unknown-model",
    },
  }) + "\n";
  writeFileSync(present, line("upgrade-present", "2026-11-21T00:17:00Z"));
  writeFileSync(removed, line("upgrade-removed", "2026-11-20T23:55:00Z"));
  let store = open();
  await store.scan(sources);
  const daily = store.rows();
  store.close();

  // Recreate the daily-only schema for these two files, including their original dedupe claims.
  const db = new Database(join(root, "usage.db"));
  db.query(`
    INSERT INTO contrib (file_id, day, model, project, account, tier, fast, input, cache_read,
      cache_write_5m, cache_write_1h, output, reasoning, requests)
    SELECT file_id, day, model, project, account, 'base', 0, input, cache_read,
      cache_write_5m, cache_write_1h, output, reasoning, 1
    FROM usage_request WHERE file_id IN (SELECT id FROM files WHERE path IN (?, ?))
  `).run(present, removed);
  db.run("DELETE FROM usage_request WHERE file_id IN (SELECT id FROM files WHERE path IN (?, ?))", [present, removed]);
  db.run("DELETE FROM usage_detail_file WHERE file_id IN (SELECT id FROM files WHERE path IN (?, ?))", [present, removed]);
  db.run("UPDATE meta SET value = '1' WHERE key = 'schema'");
  db.close();
  rmSync(removed);

  store = open();
  expect(store.rows()).toEqual(daily);
  expect(store.hasLegacyDailyRows("2026-11-21", "2026-11-21")).toBe(true);
  await store.scan(sources);
  expect(store.rows()).toEqual(daily);
  expect(store.hasLegacyDailyRows("2026-11-21", "2026-11-21")).toBe(false);
  expect(store.hasLegacyDailyRows("2026-11-20", "2026-11-20")).toBe(true);
  expect(store.hourlyRows().filter(row => row.model === "unknown-model")).toEqual([
    expect.objectContaining({ hour: Date.parse("2026-11-21T00:00:00Z"), thread: "upgrade-present", requests: 1, unpricedRequests: 1 }),
  ]);
  expect(await store.scan(sources)).toMatchObject({ bytesRead: 0, events: 0 });
  expect(store.rows()).toEqual(daily);
  store.close();
});

test("missing log roots are not an error", async () => {
  const store = open();
  const stats = await store.scan({ claudeProjects: [join(root, "nope")], codexSessions: [join(root, "nope2")] });
  expect(stats).toMatchObject({ files: 0, events: 0 });
  expect(store.rows()).toEqual([]);
  store.close();
});


test("archive and replacement before the same scan count the old rollout once", async () => {
  let store = open();
  await store.scan(sources);
  const before = totals(store);
  const archived = join(root, "logs", "codex", "archived_sessions");
  const oldPath = CODEX_FILE();
  const newPath = join(archived, "archived-original.jsonl");
  const meta = (await Bun.file(oldPath).text()).split("\n").slice(0, 2);
  mkdirSync(archived, { recursive: true });
  renameSync(oldPath, newPath);
  const event = JSON.stringify({
    timestamp: "2026-11-23T00:00:00Z", type: "event_msg",
    payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 3, output_tokens: 1 },
      last_token_usage: { input_tokens: 3, output_tokens: 1 },
    } },
  });
  writeFileSync(oldPath, `${meta.join("\n")}\n${event}\n`);
  expect(await store.scan(sources)).toMatchObject({ newFiles: 1, events: 1 });
  expect(totals(store).requests).toBe(before.requests + 1);
  store.close();
  store = open();
  expect(await store.scan(sources)).toMatchObject({ newFiles: 0, events: 0, bytesRead: 0 });
  expect(totals(store).requests).toBe(before.requests + 1);
  store.close();
});

for (const legacy of [false, true]) {
  test(`a resumed Claude copy retains its request after the original is truncated (legacy=${legacy})`, async () => {
    let store = open();
    await store.scan(sources);
    const resumed = join(claudeDir, "-work-fixture-project", "sess-fixture-2.jsonl");
    const opener = (await Bun.file(CLAUDE_FILE()).text()).split("\n").find((line) => line.includes('"type":"session-owner"'));
    expect(opener).toBeDefined();
    store.close();
    if (legacy) {
      const db = new Database(join(root, "usage.db"));
      db.exec("DROP TABLE claude_copies; DELETE FROM meta WHERE key = 'claudeCopies'");
      db.close();
    }
    truncateSync(CLAUDE_FILE(), 0);
    writeFileSync(CLAUDE_FILE(), `${opener}\n`);
    store = open();
    expect(await store.scan(sources)).toMatchObject({ truncated: 1 });
    const shared = store.rows().find((r) => r.runtime === "claude" && r.model === "claude-opus-5-5" && r.day === "2026-11-20");
    expect(shared).toMatchObject({ requests: 1, input: 10, output: 100 });
    truncateSync(resumed, 0);
    await store.scan(sources);
    expect(store.rows().some((r) => r.runtime === "claude" && r.model === "claude-opus-5-5" && r.day === "2026-11-20")).toBe(false);
    store.close();
  });
}

test("reopening in another time zone preserves both stored and future day buckets", async () => {
  let store = open();
  await store.scan(sources);
  const rows = store.rows();
  expect(rows.some((r) => r.runtime === "claude" && r.day === "2026-11-20")).toBe(true);
  store.close();
  store = open({ timeZone: "Asia/Tokyo" });
  expect(store.snapshot()).toMatchObject({ timeZone: "UTC", rows });
  const event = JSON.stringify({
    type: "assistant", timestamp: "2026-11-24T23:30:00Z", requestId: "request-new",
    message: { id: "message-new", model: "claude-opus-5-5", usage: { input_tokens: 1 } },
  });
  appendFileSync(CLAUDE_FILE(), `${event}\n`);
  await store.scan(sources);
  expect(store.rows().find((r) => r.day === "2026-11-24")).toMatchObject({ requests: 1, input: 1 });
  store.close();
});


test("legacy workspace-less Codex rows keep totals without becoming accounts or quota", async () => {
  const knownLog = CODEX_FILE();
  const directory = join(knownLog, "..");
  const incompleteLog = join(directory, "missing-workspace.jsonl");
  const retiredLog = join(directory, "retired-missing-workspace.jsonl");
  const [first, ...lines] = readFileSync(knownLog, "utf8").split("\n");
  const meta = JSON.parse(first!);
  delete meta.payload.creator_account_id;
  const incomplete = [JSON.stringify(meta), ...lines].join("\n");
  writeFileSync(incompleteLog, incomplete.replaceAll("thread-fixture", "incomplete-thread"));
  writeFileSync(retiredLog, incomplete.replaceAll("thread-fixture", "retired-thread"));
  const legacy = accountId("codex", "user:user-fixture:");

  let store = open({ chunkBytes: 64 });
  const scanned = await store.scan(sources);
  expect(scanned.rateLimits.map(row => row.account)).toEqual([CODEX_ACCOUNT]);
  expect(store.rows().filter(row => row.runtime === "codex").map(row => row.account).sort()).toEqual(
    [CODEX_ACCOUNT, CODEX_ACCOUNT, "unknown", "unknown"].sort(),
  );
  const original = totals(store);
  store.close();

  // Emulate an older scanner's persisted contexts and aggregates, including a removed log.
  const db = new Database(join(root, "usage.db"));
  db.run("DROP TABLE codex_accounts");
  db.run("UPDATE usage_request SET account = ? WHERE file_id IN (SELECT id FROM files WHERE path IN (?, ?))",
    [legacy, incompleteLog, retiredLog]);
  db.run("UPDATE files SET ctx = json_set(ctx, '$.account', ?) WHERE path IN (?, ?)", [legacy, incompleteLog, retiredLog]);
  db.close();
  rmSync(retiredLog);
  store = open({ chunkBytes: 64 });
  expect(store.hasCodexAccount(legacy)).toBe(false);
  expect(store.rows().filter(row => row.runtime === "codex").every(row => row.account === "unknown")).toBe(true);

  const repair = await store.scan(sources);
  expect(repair).toMatchObject({ bytesRead: 0, events: 0 });
  expect(store.hasCodexAccount(CODEX_ACCOUNT)).toBe(true);
  expect(store.hasCodexAccount(legacy)).toBe(false);
  const rows = store.rows().filter(row => row.runtime === "codex");
  expect(rows.map(row => row.account).sort()).toEqual([CODEX_ACCOUNT, CODEX_ACCOUNT, "unknown", "unknown"].sort());
  expect(rows.filter(row => row.account === "unknown").reduce((sum, row) => sum + row.requests, 0)).toBe(6);
  expect(totals(store)).toEqual(original);
  store.close();
});


test("a scanned Claude message stays deduplicated when its request id changes", async () => {
  let store = open();
  await store.scan(sources);
  const previous = totals(store);
  store.close();

  // The pre-upgrade store used a compound message/request key.
  const db = new Database(join(root, "usage.db"));
  db.run("UPDATE seen SET key = ? WHERE key = ?", ["claude:msg_fixture_A:req_fixture_A", "claude:msg_fixture_A:"]);
  db.close();
  const assistant = readFileSync(CLAUDE_FILE(), "utf8").split("\n").find(line => line.includes('"msg_fixture_A"'))!;
  const copied = JSON.parse(assistant);
  delete copied.requestId;
  appendFileSync(CLAUDE_FILE(), JSON.stringify(copied) + "\n");
  store = open();
  expect(await store.scan(sources)).toMatchObject({ duplicates: 1, events: 0 });
  expect(totals(store)).toEqual(previous);
  store.close();
});

test("upgrades recent Codex rollouts to split cache writes without changing total input or counting archives twice", async () => {
  const line = (type: string, payload: object, second: number) => JSON.stringify({
    timestamp: `2026-11-23T10:00:0${second}Z`, type, payload,
  });
  const first = { input_tokens: 100, cached_input_tokens: 30, cache_write_input_tokens: 20,
    output_tokens: 10, reasoning_output_tokens: 2 };
  const second = { input_tokens: 140, cached_input_tokens: 40, cache_write_input_tokens: 24,
    output_tokens: 15, reasoning_output_tokens: 3 };
  const prefix = [
    line("session_meta", { id: "cache-fixture" }, 0),
    line("turn_context", { model: "fixture-requested" }, 1),
    line("event_msg", { type: "model_reroute", to_model: "fixture-served" }, 2),
    line("event_msg", { type: "token_count", info: { total_token_usage: first, last_token_usage: first } }, 3),
    line("token_usage_record", { thread_id: "cache-fixture", usage: first, thread_token_usage: first }, 4),
    line("event_msg", { type: "token_count", info: { total_token_usage: second, last_token_usage: first } }, 5),
  ].join("\n") + "\n";
  const file = join(codexDir, "rollout-cache-fixture.jsonl");
  writeFileSync(file, prefix);
  let store = open({ chunkBytes: 128 });
  await store.scan(sources);
  store.close();
  const db = new Database(join(root, "usage.db"));
  db.run("DELETE FROM codex_normalized_file");
  db.run(`UPDATE usage_request SET model = 'fixture-requested',
    input = input + cache_write_5m, cache_write_5m = 0 WHERE thread = 'cache-fixture'`);
  db.close();

  const archived = join(root, "logs", "codex", "archived_sessions");
  mkdirSync(archived, { recursive: true });
  cpSync(file, join(archived, "rollout-cache-archive.jsonl"));
  store = open({ chunkBytes: 128 });
  await store.scan(sources);
  const day = "2026-11-23";
  const row = { model: "fixture-served", runtime: "codex", input: 76, cacheRead: 40,
    cacheWrite: 24, output: 15, reasoning: 3, requests: 2 };
  expect(store.rows({ sinceDay: day, untilDay: day })).toEqual([expect.objectContaining(row)]);
  expect(store.hourlyRows({ sinceHour: Date.parse(day + "T10:00:00Z") })).toEqual([expect.objectContaining(row)]);
  expect(await store.scan(sources)).toMatchObject({ bytesRead: 0, events: 0 });
  store.close();
});

/** Turn the scanner's synthetic seed into a detailed database from before model attribution. */
function removeModelEvidence(db: Database): void {
  if (db.query("SELECT 1 FROM pragma_table_info('usage_request') WHERE name = 'public_model'").get()) {
    db.exec("ALTER TABLE usage_request DROP COLUMN public_model");
    db.exec("ALTER TABLE usage_request DROP COLUMN request_key");
    db.exec("DROP TABLE usage_model_file");
  }
  db.run("UPDATE meta SET value = '2' WHERE key = 'schema'");
}

test("legacy detailed Claude request IDs share one canonical message even without logs and retain a fallback", async () => {
  const projects = join(root, "legacy-claude");
  mkdirSync(projects);
  const first = join(projects, "first.jsonl");
  const second = join(projects, "second.jsonl");
  const logs = { claudeProjects: [projects] };
  for (const [path, id, thread, timestamp, input_tokens] of [
    [first, "shared", "original", "2026-11-21T06:00:00Z", 10],
    [second, "seed-copy", "resumed", "2026-11-22T15:00:00Z", 20],
  ] as const) {
    writeFileSync(path, JSON.stringify({
      type: "assistant", sessionId: thread, timestamp, requestId: `req-${thread}`,
      message: { id, model: "claude-sonnet-4-6", usage: { input_tokens, output_tokens: 2 } },
    }) + "\n");
  }
  let store = open();
  await store.scan(logs);
  store.close();

  const db = new Database(join(root, "usage.db"));
  db.run("UPDATE usage_request SET request_message = 'shared' WHERE request_message = 'seed-copy'");
  db.run("UPDATE seen SET key = 'claude:shared:req-z' WHERE key = 'claude:shared:'");
  db.run("UPDATE seen SET key = 'claude:shared:req-a' WHERE key = 'claude:seed-copy:'");
  removeModelEvidence(db);
  db.close();

  // Simulate the old logs vanishing before migration. Saving the first inode lets us later
  // exercise truncation, which is distinct from the retention rule for a missing file.
  const parked = join(root, "first-parked");
  renameSync(first, parked);
  rmSync(second);

  store = open();
  await store.scan(logs);
  expect(store.rows()).toEqual([expect.objectContaining({ day: "2026-11-21", input: 10, output: 2, requests: 1 })]);
  expect(store.rows({ sinceDay: "2026-11-22" })).toEqual([]);
  expect(store.hourlyRows()).toEqual([expect.objectContaining({ thread: "original", input: 10, requests: 1 })]);
  renameSync(parked, first);
  truncateSync(first, 0);

  expect(await store.scan(logs)).toMatchObject({ truncated: 1, events: 0 });
  expect(store.rows()).toEqual([expect.objectContaining({ day: "2026-11-22", input: 20, output: 2, requests: 1 })]);
  expect(store.hourlyRows()).toEqual([expect.objectContaining({ thread: "resumed", input: 20, requests: 1 })]);
  store.close();
});

test.each([false, true])("a copied Codex archive repairs exact stale requests when its original is missing (indexed=%s)", async (indexed) => {
  const sessions = join(root, "legacy-codex");
  const archives = join(root, "codex-archive");
  mkdirSync(sessions);
  mkdirSync(archives);
  const original = join(sessions, "original.jsonl");
  const archive = join(archives, "copy.jsonl");
  const logs = { codexSessions: [sessions, archives] };
  const start = Date.parse("2026-11-25T08:00:00Z");
  const token = (at: number, total: number, last: number) => {
    const usage = (input_tokens: number) => ({
      input_tokens, output_tokens: input_tokens / 10, cached_input_tokens: input_tokens / 5,
      cache_write_input_tokens: input_tokens / 10, reasoning_output_tokens: 0,
    });
    return JSON.stringify({ type: "event_msg", timestamp: new Date(at).toISOString(), payload: {
      type: "token_count", info: { total_token_usage: usage(total), last_token_usage: { ...usage(last), serviceTier: "priority" } },
    } });
  };
  const header = [
    JSON.stringify({ type: "session_meta", payload: { id: "copy-fixture", model_provider: "openai" } }),
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.1-sol" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "model_reroute", to_model: "gpt-6.2-sol" } }),
  ];
  const common = [...header, token(start, 100, 100)].join("\n") + "\n";
  const ownerOnly = start + USAGE_HOUR_MS;
  const archiveOnly = ownerOnly + USAGE_HOUR_MS;
  writeFileSync(original, common + token(ownerOnly, 200, 100) + "\n");
  // The copy shares only the first observation. Each file also has its own distinct claim.
  const archiveText = common + token(archiveOnly, 300, 200) + "\n";
  if (indexed) writeFileSync(archive, archiveText);
  let store = open({ chunkBytes: 128 });
  await store.scan(logs);
  store.close();

  const db = new Database(join(root, "usage.db"));
  db.run("DELETE FROM codex_normalized_file WHERE file_id = (SELECT id FROM files WHERE path = ?)", [original]);
  db.run(`UPDATE usage_request SET model = 'gpt-6.1-sol',
    input = input + cache_write_5m, cache_write_5m = 0, speed_observed = NULL, fast_extra_usd = NULL
    WHERE file_id = (SELECT id FROM files WHERE path = ?)`, [original]);
  removeModelEvidence(db);
  db.close();

  const parked = join(root, "original-parked");
  renameSync(original, parked);
  if (!indexed) writeFileSync(archive, archiveText);
  store = open({ chunkBytes: 128 });
  expect(await store.scan(logs)).toMatchObject({ events: indexed ? 0 : 1, duplicates: indexed ? 0 : 1 });
  const fixed = { model: "gpt-6.2-sol", input: 70, output: 10, cacheRead: 20, cacheWrite: 10, requests: 1 };
  const stale = { model: "gpt-6.1-sol", input: 80, output: 10, cacheRead: 20, cacheWrite: 0, requests: 1 };
  expect(store.hourlyRows()).toEqual([
    expect.objectContaining({ hour: start, ...fixed }),
    expect.objectContaining({ hour: ownerOnly, ...stale }),
    expect.objectContaining({ hour: archiveOnly, ...fixed, input: 140, output: 20, cacheRead: 40, cacheWrite: 20 }),
  ]);
  expect(store.hourlyRows().find(row => row.hour === start)!.fastExtraUsd).toBeCloseTo(0.000267, 10);
  expect(await store.scan(logs)).toMatchObject({ bytesRead: 0, events: 0 });
  store.close();

  // Force the archive to replay its own observations with the original still absent.
  const replay = new Database(join(root, "usage.db"));
  replay.run("DELETE FROM codex_normalized_file WHERE file_id = (SELECT id FROM files WHERE path = ?)", [archive]);
  replay.close();
  store = open();
  await store.scan(logs);
  expect(store.hourlyRows().map(row => [row.hour, row.model, row.requests])).toEqual([
    [start, fixed.model, 1], [ownerOnly, stale.model, 1], [archiveOnly, fixed.model, 1],
  ]);
  renameSync(parked, original);
  await store.scan(logs);
  expect(store.hourlyRows().map(row => [row.hour, row.model, row.requests])).toEqual([
    [start, fixed.model, 1], [ownerOnly, fixed.model, 1], [archiveOnly, fixed.model, 1],
  ]);
  expect(totals(store)).toMatchObject({ input: 280, cacheRead: 80, cacheWrite: 40, output: 40, requests: 3 });
  store.close();
});

test.each(["rename", "copy", "indexed copy", "unkeyed legacy", "unowned legacy key", "changed copy then original"] as const)(
  "the Codex owner overrides provisional archive model evidence on return (%s)",
  async (restore) => {
    const sessions = join(root, "owner");
    const archives = join(root, "archive");
    mkdirSync(sessions);
    mkdirSync(archives);
    const owner = join(sessions, "rollout.jsonl");
    const parked = join(root, "parked-rollout");
    const logs = { codexSessions: [sessions, archives] };
    const usage = { input_tokens: 100, output_tokens: 10, cached_input_tokens: 20, reasoning_output_tokens: 0 };
    const log = (model: string, cwd = "/fixture") => [
      { type: "session_meta", payload: { id: "archived-fixture", model_provider: "openai", cwd } },
      { type: "ignored", payload: "x".repeat(4096) },
      { type: "turn_context", payload: { model } },
      { type: "token_usage_record", timestamp: "2026-11-25T08:00:00Z", payload: {
        thread_id: "archived-fixture", usage, thread_token_usage: usage,
      } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n";
    writeFileSync(owner, log("tenant/gpt-6.2-sol"));
    let store = open();
    await store.scan(logs);
    store.close();

    const db = new Database(join(root, "usage.db"));
    removeModelEvidence(db);
    db.close();
    renameSync(owner, parked);
    writeFileSync(join(archives, "copy.jsonl"), log("gpt-6.2-sol"));

    store = open();
    await store.scan(logs);
    expect(store.rows({ publicModels: true })).toMatchObject([{ model: "gpt-6.2-sol", requests: 1 }]);
    const baseTotals = totals(store);
    const publicHour = store.hourlyRows({ publicModels: true });
    const wrongPath = join(sessions, "different-rollout.jsonl");
    cpSync(parked, wrongPath);
    expect(await store.scan(logs)).toMatchObject({ duplicates: 1, events: 0 });
    expect(store.hourlyRows({ publicModels: true })).toEqual(publicHour);
    rmSync(wrongPath);
    writeFileSync(owner, log("tenant/gpt-6.2-sol", "/changed"));
    expect(await store.scan(logs)).toMatchObject({ duplicates: 1, events: 0 });
    expect(store.hourlyRows({ publicModels: true })).toEqual(publicHour);
    rmSync(owner);

    if (restore === "changed copy then original") {
      writeFileSync(owner, log("openai/gpt-6.1-sol"));
      expect(await store.scan(logs)).toMatchObject({ events: 0 });
      expect(store.hourlyRows({ publicModels: true })).toMatchObject([{ model: "gpt-6.1-sol" }]);
      rmSync(owner);
    }
    if (restore === "rename" || restore === "changed copy then original") renameSync(parked, owner);
    else cpSync(parked, owner);
    const legacyClaim = restore === "unkeyed legacy" || restore === "unowned legacy key";
    if (restore === "indexed copy" || legacyClaim) {
      store.close();
      const legacy = new Database(join(root, "usage.db"));
      if (restore === "indexed copy") {
        // Older scanners may already have processed the restored inode as a duplicate.
        const { dev, ino } = statSync(owner);
        legacy.run(`INSERT INTO files (runtime, path, dev, ino, offset, head, head_len, ctx)
          SELECT runtime, path, ?, ?, offset, head, head_len, ctx FROM files WHERE path = ? ORDER BY id LIMIT 1`,
          [dev, ino, owner]);
        legacy.run("INSERT INTO usage_model_file VALUES (last_insert_rowid())");
        legacy.run("INSERT INTO usage_detail_file SELECT MAX(id) FROM files");
        legacy.run("INSERT INTO codex_normalized_file SELECT MAX(id), 1 FROM files");
      } else if (restore === "unkeyed legacy") {
        legacy.run("UPDATE usage_request SET request_key = NULL");
      } else {
        legacy.run("UPDATE seen SET file_id = (SELECT id FROM files WHERE path = ?)", [join(archives, "copy.jsonl")]);
      }
      legacy.close();
      store = open();
    }
    expect(await store.scan(logs)).toMatchObject({ events: 0 });
    if (legacyClaim) {
      expect(store.hourlyRows({ publicModels: true })).toEqual(publicHour);
      // The original inode can still replay and establish the legacy request's identity.
      rmSync(owner);
      renameSync(parked, owner);
      expect(await store.scan(logs)).toMatchObject({ events: 0 });
    }
    expect(store.rows({ publicModels: true })).toEqual([]);
    expect(store.hourlyRows({ publicModels: true })).toEqual([]);
    expect(totals(store)).toEqual(baseTotals);
    expect(await store.scan(logs)).toMatchObject({ bytesRead: 0, events: 0 });
    store.close();
  },
);

test("Codex model backfill prices legacy dated rows and persists provider context for appended requests", async () => {
  const sessions = join(root, "dated-codex");
  mkdirSync(sessions);
  const path = join(sessions, "rollout.jsonl");
  const sources = { codexSessions: [sessions] };
  const model = "gpt-6.2-sol";
  const legacy = `${model}-2026-11-25`;
  const event = (time: string, input: number, output: number) => JSON.stringify({
    type: "token_usage_record", timestamp: `2026-11-25T${time}Z`, payload: {
      thread_id: "dated-fixture", usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 20 },
      thread_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: input / 5 },
    },
  });
  writeFileSync(path, [
    JSON.stringify({ type: "session_meta", payload: { id: "dated-fixture", model_provider: "openai" } }),
    JSON.stringify({ type: "turn_context", payload: { model: `openai/${legacy}` } }),
    event("08:00:00", 100, 10),
  ].join("\n") + "\n");
  let store = open();
  await store.scan(sources);
  store.close();

  const db = new Database(join(root, "usage.db"));
  db.run("UPDATE usage_request SET model = ?, cost_usd = NULL", [legacy]);
  db.run("UPDATE files SET ctx = json_remove(ctx, '$.modelProviderIsOpenAI')");
  removeModelEvidence(db);
  db.close();

  store = open();
  expect(store.rows()).toMatchObject([{ model: legacy, requests: 1, unpricedRequests: 1 }]);
  await store.scan(sources);
  expect(store.rows({ publicModels: true })).toMatchObject([{ model, input: 80, cacheRead: 20, requests: 1 }]);
  expect(store.rows()).toMatchObject([{ model, requests: 1, unpricedRequests: 0 }]);
  store.close();

  appendFileSync(path, event("09:00:00", 200, 20) + "\n");
  store = open();
  await store.scan(sources);
  expect(store.rows({ publicModels: true })).toMatchObject([{ model, input: 160, cacheRead: 40, requests: 2 }]);
  expect(store.hourlyRows({ publicModels: true })).toMatchObject([{ model, requests: 1 }, { model, requests: 1 }]);
  expect(store.rows()).toMatchObject([{ model, requests: 2, unpricedRequests: 0 }]);
  store.close();
});

test("upgrade restores Codex model and cache buckets from original labels without recounting requests", async () => {
  const dir = join(root, "custom-codex");
  mkdirSync(dir);
  const logs = { codexSessions: [dir] };
  const model = "gpt-6.3-astra";
  const day = "2026-12-12";
  const hour = Date.parse(day + "T09:00:00Z");
  const file = join(dir, "rollout.jsonl");
  const tokens = (n: number) => ({ input_tokens: 1000 * n, cached_input_tokens: 600 * n, output_tokens: 50 * n });
  const record = (n: number, extra: object = {}) => JSON.stringify({
    type: "token_usage_record", timestamp: new Date(hour + n * 1000).toISOString(),
    payload: { thread_id: "thread", usage: tokens(1), thread_token_usage: tokens(n), ...extra },
  });
  writeFileSync(file, [
    JSON.stringify({ type: "session_meta", payload: { id: "thread", model_provider: "custom",
      creator_user_id: "user", creator_account_id: "account" } }),
    JSON.stringify({ type: "turn_context", payload: { model } }),
    record(1), record(2, { model, service_tier: "priority" }), record(3, { model: "tenant/" + model }),
    record(4, { model: "gpt-6.2-sol" }),
  ].join("\n") + "\n");
  let store = open();
  await store.scan(logs);
  store.close();
  const db = new Database(join(root, "usage.db"));
  db.run("UPDATE usage_request SET public_model = '', cost_usd = NULL, fast_extra_usd = NULL");
  db.run("UPDATE usage_request SET cost_usd = 0.25 WHERE model = 'gpt-6.2-sol'");
  db.run("UPDATE files SET ctx = json_remove(ctx, '$.accountLinkedCustomProvider')");
  db.run("DELETE FROM meta WHERE key = 'codexModelCatalog'");
  db.close();

  store = open();
  expect(store.rows({ publicModels: true })).toEqual([]);
  expect(await store.scan(logs)).toMatchObject({ events: 0, bytesRead: 0 });
  const expected = [
    { model: "gpt-6.2-sol", requests: 1, costUsd: 0.25 },
    { model, requests: 2, input: 800, cacheRead: 1200, output: 100, unpricedRequests: 0 },
  ];
  expect(store.rows({ publicModels: true })).toMatchObject(expected);
  expect(store.hourlyRows({ publicModels: true })).toMatchObject(expected);
  const restored = store.rows({ publicModels: true })[1]!;
  expect(restored.costUsd).toBeCloseTo(0.00544 * 3, 10);
  expect(restored.fastExtraUsd).toBeCloseTo(0.00544, 10);
  expect(store.rows().reduce((n, row) => n + row.requests, 0)).toBe(4);
  const at = hour + 60_000;
  const summary = summarizeUsage({
    at, through: day, from: shiftUsageDay(day, -13), rows: store.rows(),
    extended: { from: shiftUsageDay(day, -89), hourFrom: hour - 23 * USAGE_HOUR_MS, hourThrough: hour, rows: store.hourlyRows() },
    publicModels: { days: store.rows({ publicModels: true }), hours: store.hourlyRows({ publicModels: true }) },
  }, [], [], at, new Uint8Array(32));
  const breakdown = readUsageSummary(summary, at)?.modelBreakdown;
  expect(breakdown?.hours).toMatchObject([
    { hour, model, input: 2000, cacheRead: 1200, output: 100 },
    { hour, model: "gpt-6.2-sol", input: 1000, cacheRead: 600, output: 50 },
  ]);
  expect(breakdown?.days.map(row => row.model)).toEqual([model, "gpt-6.2-sol"]);
  store.close();

  appendFileSync(file, record(5) + "\n");
  store = open();
  expect(await store.scan(logs)).toMatchObject({ events: 1 });
  expect(store.hourlyRows({ publicModels: true })[1]).toMatchObject({ model, requests: 3, cacheRead: 1800 });
  expect(await store.scan(logs)).toMatchObject({ events: 0, bytesRead: 0 });
  expect(store.rows().reduce((n, row) => n + row.requests, 0)).toBe(5);
  store.close();
});

test("sealed model buckets require public provenance while legacy totals and pricing survive", async () => {
  const projects = join(root, "provenance-claude");
  const sessions = join(root, "provenance-codex");
  mkdirSync(projects);
  mkdirSync(sessions);
  const readable = join(projects, "readable.jsonl");
  const removed = join(projects, "removed.jsonl");
  const logs = { claudeProjects: [projects], codexSessions: [sessions] };
  const day = "2026-11-25";
  const at = Date.parse(`${day}T10:00:00Z`);
  const ts = Date.parse(`${day}T09:15:00Z`);
  const claude = (id: string, model: string, input_tokens: number) => JSON.stringify({
    type: "assistant", sessionId: "claude-fixture", timestamp: new Date(ts).toISOString(),
    message: { id, model, usage: { input_tokens, output_tokens: 2 } },
  }) + "\n";
  writeFileSync(readable,
    claude("recognized", "us.anthropic.Claude-Sonnet-4-6-20251125-v1:0[1m]", 10) +
    claude("private", "tenant.claude-sonnet-4-6", 20) +
    claude("fine-tune", "ft:tenant/claude-sonnet-4-6", 30) +
    claude("private-deployment", "claude-sonnet-4-6-v42", 50) +
    claude("bad-date", "claude-sonnet-4-6-20260230", 60));
  writeFileSync(removed, claude("unrecoverable", "claude-sonnet-4-6", 40));
  const codex = (thread: string, model: string, input_tokens: number) => {
    const usage = { input_tokens, output_tokens: 3, cached_input_tokens: 2, reasoning_output_tokens: 0 };
    writeFileSync(join(sessions, `${thread}.jsonl`), [
      JSON.stringify({ type: "session_meta", payload: { id: thread, model_provider: "openai" } }),
      JSON.stringify({ type: "turn_context", payload: { model } }),
      JSON.stringify({ type: "token_usage_record", timestamp: new Date(ts).toISOString(), payload: {
        thread_id: thread, usage, thread_token_usage: usage,
      } }),
    ].join("\n") + "\n");
  };
  codex("public", "OpenAI/GPT-6.2-SOL-2026-11-25", 11);
  codex("private", "tenant/private/gpt-6.2-sol", 21);
  codex("fine-tune", "ft:gpt-6.2-sol:tenant", 31);
  codex("private-number", "gpt-6.2-sol-12345678", 41);
  codex("bad-date", "gpt-6.2-sol-9999-99-99", 51);
  codex("invalid-calendar-date", "gpt-6.2-sol-2026-02-30", 61);

  const report = (store: UsageStore) => summarizeUsage({
    at, from: shiftUsageDay(day, -13), through: day, rows: store.rows(),
    extended: { from: shiftUsageDay(day, -89), hourFrom: at - 23 * USAGE_HOUR_MS, hourThrough: at, rows: store.hourlyRows() },
    publicModels: { days: store.rows({ publicModels: true }), hours: store.hourlyRows({ publicModels: true }) },
  }, [], [], at, new Uint8Array(32).fill(1));

  let store = open();
  await store.scan(logs);
  const expected = [
    { runtime: "codex", model: "gpt-6.2-sol", input: 11, output: 3, cacheRead: 2, cacheWrite: 0, account: null },
    { runtime: "claude", model: "claude-sonnet-4-6", input: 10, output: 2, cacheRead: 0, cacheWrite: 0, account: null },
  ] as const;
  expect(report(store).modelBreakdown?.days).toEqual([
    { day, ...expected[1], input: 50, output: 4 }, { day, ...expected[0] },
  ]);
  expect(store.rows()).toContainEqual(expect.objectContaining({
    runtime: "claude", model: "claude-sonnet-4-6", input: 210, output: 12, unpricedRequests: 0,
  }));
  store.close();

  const db = new Database(join(root, "usage.db"));
  db.run("UPDATE usage_request SET cost_usd = 0.25, pricing_version = 'old-test-price' WHERE request_message = 'recognized'");
  removeModelEvidence(db);
  db.close();
  rmSync(removed);

  store = open();
  const legacy = report(store);
  expect(legacy.modelBreakdown).toBeUndefined();
  await store.scan(logs);
  const updated = report(store);
  expect(updated.history).toEqual(legacy.history);
  expect(updated.extended).toEqual(legacy.extended);
  expect(updated.modelBreakdown).toEqual({
    days: expected.map(row => ({ day, ...row })),
    hours: expected.map(row => ({ hour: at - USAGE_HOUR_MS, ...row })),
  });
  expect(readUsageSummary(updated, at)).toEqual(updated);
  expect(await store.scan(logs)).toMatchObject({ bytesRead: 0, events: 0 });
  store.close();
});
