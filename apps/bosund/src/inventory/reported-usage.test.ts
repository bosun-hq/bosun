import { readRuntimeSummaries } from "@bosun/identity";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SqliteEventLog } from "../eventlog.ts";
import { DaemonStore } from "../store.ts";
import { ITEMS_SCHEMA } from "../submissions.ts";
import { cliQuotaGroups, cliReadings, REPORTED_USAGE_MANUAL_COOLDOWN_MS, ReportedUsage } from "./reported-usage.ts";
import type { RuntimeInventory } from "./types.ts";
import { HttpUsage } from "./http-usage.ts";

test("opening a pre-quota cache twice preserves every account's readings and starts with no fabricated quota", () => {
  const db = new Database(":memory:");
  try {
    db.run(ITEMS_SCHEMA);
    db.run(`CREATE TABLE runtime_usage_cli (scope TEXT NOT NULL, runtime TEXT NOT NULL, next INTEGER NOT NULL,
      readings TEXT NOT NULL, PRIMARY KEY(scope, runtime)) STRICT`);
    const rows = ["a", "b"].map((scope, i) => ({
      scope, runtime: "claude", next: 300 + i, readings: JSON.stringify([{ count: 7 + i }]),
      quota_groups: "[]", last_manual_at: 0, last_attempt_at: 0, last_error: null,
    }));
    for (const row of rows) db.query("INSERT INTO runtime_usage_cli VALUES (?,?,?,?)")
      .run(row.scope, row.runtime, row.next, row.readings);
    for (const scope of ["a", "b"]) {
      new ReportedUsage(db, scope, 600000);
      expect(db.query("SELECT * FROM runtime_usage_cli ORDER BY scope").all()).toEqual(rows);
    }
  } finally { db.close(); }
});

test("a switched thread keeps its per-runtime counts, context compaction and day boundaries", () => {
  const db = new Database(":memory:");
  try {
    db.run(ITEMS_SCHEMA);
    const reports = new ReportedUsage(db, "test", 600000);
    const add = (item: string, runtime: string, ts: number, data: unknown) => db.query("INSERT INTO items VALUES ('thread',?,'usage','completed','run',0,0,?)")
      .run(item, JSON.stringify({native:{provider:runtime}, ts, data}));
    const localDay = (ts: number) => {
      const d = new Date(ts);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const at = new Date(2026, 11, 10, 12, 0, 0).getTime();
    const day1 = localDay(at);
    const day2 = localDay(at + 86400000);
    add("a","dsh",at,{input:32,output:2,cachedInput:5});
    add("b","dsh",at+1,{input:3,output:1,cachedInput:1});
    add("c","dsh",at+2,{context:{used:9,size:80}});
    add("d","pi",at+3,{input:7,output:9});
    add("e","pi",at+86400000,{input:15,output:4});
    expect(reports.turns().filter(row => row.thread)).toEqual([
      {runtime:"pi",thread:"thread",day:day2,at:at+86400000,input:15,output:4,cached:0},
      {runtime:"pi",thread:"thread",day:day1,at:at+3,input:7,output:9,cached:0},
      {runtime:"dsh",thread:"thread",day:day1,at:at+1,input:35,output:3,cached:6},
    ]);
    expect(reports.turns().filter(row => !row.thread)).toHaveLength(3);
    expect(reports.contexts()).toEqual([{runtime:"dsh",threadId:"thread",used:9,size:80,at:at+2}]);
    add("f","dsh",at+3,{context:{used:3,size:80}});
    db.query("INSERT INTO items VALUES ('another','a','usage','completed','run',0,0,?)")
      .run(JSON.stringify({native:{provider:"dsh"}, ts:at+4, data:{context:{used:31,size:100}}}));
    expect(reports.contexts()).toEqual([
      {runtime:"dsh",threadId:"another",used:31,size:100,at:at+4},
      {runtime:"dsh",threadId:"thread",used:3,size:80,at:at+3},
    ]);
  } finally {db.close();}
});

test("context readings round-trip scoped identities and reject malformed thread ids", () => {
  const latest = { threadId: "thread_B", used: 20, size: 80, at: 2 };
  const first = { threadId: "thread-A", used: 0, size: 80, at: 1 };
  const legacy = { used: 40, size: 80, at: 3 };
  const read = (contextUsage: unknown) => readRuntimeSummaries([{
    id: "dsh", login: "logged_in", contextUsage, contextUsages: [
      latest, first, legacy, { ...latest, threadId: "" }, { ...latest, threadId: "bad id" }, { ...first, size: 0 },
    ],
  }])![0]!;
  expect(read(latest).contextUsage).toEqual(latest);
  expect(read(latest).contextUsages).toEqual([latest, first]);
  expect(read(legacy).contextUsage).toEqual(legacy);
  expect(read({ ...latest, threadId: 1 }).contextUsage).toBeUndefined();
});

test("concurrent health refreshes and restarts share one CLI admission, pass agy launch env/timeout, and skip hidden runtimes", async () => {
  const db = new Database(":memory:");
  try {
    db.run(ITEMS_SCHEMA);
    const reports = () => new ReportedUsage(db, "machine", 600000);
    const agy: RuntimeInventory = {
      id: "agy", name: "Antigravity", path: "/bin/agy", version: "1.5.25", accounts: [],
      installed: true, login: "logged_in", health: { ok: true, checkedAt: 1, failure: null },
    };
    const hiddenOpencode: RuntimeInventory = {
      id: "opencode", name: "OpenCode", path: "/bin/opencode", version: "2.0.20", accounts: [],
      installed: true, login: "logged_in", health: { ok: true, checkedAt: 1, failure: null },
    };
    const reset = "2026-12-12T17:00:00Z";
    const payload = {
      status: "SUCCESS",
      num_turns: 0,
      usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
      command: {
        name: "usage",
        data: {
          groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.76, reset_time: reset }] }],
        },
      },
    };
    let calls = 0;
    const run = async (args: readonly string[], options?: { env?: Record<string, string | undefined>; timeoutMs?: number }) => {
      expect(args).toEqual(["/bin/agy", "usage", "--json"]);
      expect(options?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
      expect(options?.timeoutMs).toBe(30_000);
      calls++;
      return { stdout: JSON.stringify(payload), stderr: "", timedOut: false, exitCode: 0 };
    };
    const [first] = await Promise.all([
      reports().refresh([agy, hiddenOpencode], [], { PATH: "/usr/bin" }, 1000, run),
      reports().refresh([agy, hiddenOpencode], [], { PATH: "/usr/bin" }, 1001, run),
    ]);
    expect(first.has("opencode")).toBe(false);
    expect(first.get("agy")?.[0]?.value).toBe(76);
    expect(first.quotaGroups.get("agy")).toEqual([
      {
        key: "gemini",
        label: "Gemini 模型",
        windows: [{ window: "five_hour", remaining: 0.76, resetAt: Date.parse(reset), observedAt: 1000, limited: false }],
      },
    ]);
    const cached = await reports().refresh([agy, hiddenOpencode], [], {}, 2000, run);
    expect(cached.get("agy")?.[0]?.value).toBe(76);
    expect(cached.quotaGroups.get("agy")?.[0]?.key).toBe("gemini");
    await reports().refresh([agy], ["agy"], {}, 601000, run);
    expect(calls).toBe(1);
  } finally { db.close(); }
});

test("transient CLI errors and usage_turned never wipe cached good readings or quotaGroups", async () => {
  const db = new Database(":memory:");
  try {
    db.run(ITEMS_SCHEMA);
    const reports = new ReportedUsage(db, "machine", 600000);
    const agy: RuntimeInventory = {
      id: "agy", name: "Antigravity", path: "/bin/agy", version: "1.5.25", accounts: [],
      installed: true, login: "logged_in", health: { ok: true, checkedAt: 1, failure: null },
    };
    const reset = "2026-12-12T17:00:00Z";
    const goodPayload = {
      status: "SUCCESS",
      num_turns: 0,
      usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
      command: {
        name: "usage",
        data: {
          groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.8, reset_time: reset }] }],
        },
      },
    };
    let mode: "ok" | "exit" | "timeout" | "turned" = "ok";
    const run = async () => {
      if (mode === "exit") return { stdout: "", stderr: "boom", timedOut: false, exitCode: 1 };
      if (mode === "timeout") return { stdout: "", stderr: "", timedOut: true, exitCode: null };
      if (mode === "turned") {
        return {
          stdout: JSON.stringify({ ...goodPayload, num_turns: 1, usage: { ...goodPayload.usage, total_tokens: 50 } }),
          stderr: "", timedOut: false, exitCode: 0,
        };
      }
      return { stdout: JSON.stringify(goodPayload), stderr: "", timedOut: false, exitCode: 0 };
    };
    const first = await reports.refresh([agy], [], {}, 1_000, run);
    expect(first.refreshed).toBe(true);
    expect(first.quotaGroups.get("agy")?.[0]?.windows[0]?.remaining).toBe(0.8);

    mode = "exit";
    const onExit = await reports.refresh([agy], [], {}, 700_000, run);
    expect(onExit.refreshed).toBe(false);
    expect(onExit.get("agy")?.[0]?.value).toBe(80);
    expect(onExit.quotaGroups.get("agy")?.[0]?.windows[0]?.remaining).toBe(0.8);
    expect(reports.state("agy")).toMatchObject({ lastAttemptAt: 700_000, lastError: "exit_1" });

    mode = "timeout";
    const onTimeout = await reports.refresh([agy], [], {}, 1_400_000, run);
    expect(onTimeout.refreshed).toBe(false);
    expect(onTimeout.quotaGroups.get("agy")?.[0]?.windows[0]?.remaining).toBe(0.8);
    expect(reports.state("agy")).toMatchObject({ lastAttemptAt: 1_400_000, lastError: "timeout" });

    mode = "turned";
    const onTurned = await reports.refresh([agy], [], {}, 2_100_000, run);
    expect(onTurned.refreshed).toBe(false);
    expect(onTurned.quotaGroups.get("agy")?.[0]?.windows[0]?.remaining).toBe(0.8);
    expect(reports.state("agy")).toMatchObject({ lastAttemptAt: 2_100_000, lastError: "usage_turned" });
  } finally { db.close(); }
});

test("manual refresh enforces 180s cooldown gate and refreshes after cooldown expires", async () => {
  const db = new Database(":memory:");
  try {
    db.run(ITEMS_SCHEMA);
    const reports = new ReportedUsage(db, "machine", 600_000);
    const agy: RuntimeInventory = {
      id: "agy", name: "Antigravity", path: "/bin/agy", version: "1.5.25", accounts: [],
      installed: true, login: "logged_in", health: { ok: true, checkedAt: 1, failure: null },
    };
    const reset = "2026-12-12T17:00:00Z";
    let fraction = 0.9;
    let calls = 0;
    const run = async () => {
      calls++;
      return {
        stdout: JSON.stringify({
          status: "SUCCESS",
          num_turns: 0,
          usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
          command: {
            name: "usage",
            data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: fraction, reset_time: reset }] }] },
          },
        }),
        stderr: "", timedOut: false, exitCode: 0,
      };
    };

    // Background run at t=1_000.
    await reports.refresh([agy], [], {}, 1_000, run);
    expect(calls).toBe(1);

    // Manual refresh at t=5_000 bypasses background interval.
    fraction = 0.7;
    const m1 = await reports.refresh([agy], [], {}, 5_000, run, { manual: true });
    expect(m1.refreshed).toBe(true);
    expect(m1.attempted).toBe(true);
    expect(m1.cooldown).toBe(false);
    expect(m1.quotaGroups.get("agy")?.[0]?.windows[0]?.remaining).toBe(0.7);
    expect(calls).toBe(2);

    // Second manual refresh within 180s hits cooldown and keeps cached value.
    fraction = 0.5;
    const m2 = await reports.refresh([agy], [], {}, 5_000 + REPORTED_USAGE_MANUAL_COOLDOWN_MS - 1, run, { manual: true });
    expect(m2.refreshed).toBe(false);
    expect(m2.attempted).toBe(false);
    expect(m2.cooldown).toBe(true);
    expect(m2.nextRetryAt).toBe(5_000 + REPORTED_USAGE_MANUAL_COOLDOWN_MS);
    expect(m2.quotaGroups.get("agy")?.[0]?.windows[0]?.remaining).toBe(0.7);
    expect(calls).toBe(2);

    // At exactly 180s later, manual refresh is allowed again.
    const m3 = await reports.refresh([agy], [], {}, 5_000 + REPORTED_USAGE_MANUAL_COOLDOWN_MS, run, { manual: true });
    expect(m3.refreshed).toBe(true);
    expect(m3.cooldown).toBe(false);
    expect(m3.quotaGroups.get("agy")?.[0]?.windows[0]?.remaining).toBe(0.5);
    expect(calls).toBe(3);
  } finally { db.close(); }
});

test("HTTP usage rejects remote HTTP and redirects and keeps its previous measurement after a bad response", async () => {
  let calls=0, redirect=false;
  const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){calls++;return redirect?Response.redirect("https://example.invalid/"):Response.json({balance:17});}});
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  try {
    const source=new HttpUsage(store,"machine",600000);
    const config={runtime:"all",url:server.url.href,fields:{balance:"balance"},header:"",key:""};
    await expect(source.add("bad",{...config,url:"http://example.invalid"})).rejects.toThrow();
    await source.add("good",config);
    await Promise.all([source.refresh(1000,[]),source.refresh(1002,[])]);
    expect(source.reports()[0]?.values).toEqual({balance:17});
    expect(calls).toBe(1);
    redirect=true;
    await source.refresh(601000,[]);
    expect(source.reports()[0]).toMatchObject({error:"HTTP 302",at:1000,values:{balance:17}});
    expect(calls).toBe(2);
  } finally {server.stop(true);store.close();}
});

test("Antigravity CLI windows preserve the reported group, percentage and reset", () => {
  const reset = "2026-12-12T17:00:00Z";
  const data = { groups: [{ name: "Standard", buckets: [{ window: "weekly", remaining_fraction: 0.76, reset_time: reset }] }] };
  expect(cliReadings("agy", { command: { data } }, 1000)).toEqual([
    { label: "Standard · weekly 剩余", value: 76, unit: "%", at: 1000, resetAt: Date.parse(reset) },
  ]);
  expect(cliQuotaGroups("agy", { command: { data } }, 1000)).toEqual([
    {
      key: "standard",
      label: "Standard",
      windows: [{ window: "weekly", remaining: 0.76, resetAt: Date.parse(reset), observedAt: 1000, limited: false }],
    },
  ]);
});

test("manual refresh and removal affect only the selected source in the current scope", async () => {
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  const calls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    calls.push(new URL(request.url).pathname);
    return Response.json({ balance: calls.length });
  } });
  try {
    const first = new HttpUsage(store, "first", 600000);
    const second = new HttpUsage(store, "second", 600000);
    const config = { runtime: "codex", fields: { balance: "balance" }, header: "", key: "" };
    for (const source of [first, second]) {
      for (const id of ["a", "b"]) await source.add(id, { ...config, url: new URL(id, server.url).href });
    }
    expect(() => first.requestRefresh("a", ["codex"])).toThrow();
    await first.refresh(100, []);
    calls.length = 0;
    first.requestRefresh("b", []);
    await first.refresh(101, [], "b");
    expect(calls).toEqual(["/b"]);
    first.remove("a", () => {});
    expect(first.reports().map(r => r.id)).toEqual(["b"]);
    expect(second.reports().map(r => r.id)).toEqual(["a", "b"]);
    expect(() => first.requestRefresh("a", [])).toThrow();
  } finally {
    server.stop(true);
    store.close();
  }
});
