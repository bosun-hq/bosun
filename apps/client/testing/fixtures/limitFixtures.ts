// Seed data for usage limits and the usage pages (#53, #116): the fake account snapshot, 30 days of
// token and cost history, and three threads that show the limit states of Desktop-Usage-Limit.
// Everything is made up; account names are local labels, never logins.
import type { SeedSummary } from "../../src/data/fixtures";
import type { AccountSnapshot, AttemptPause, ThreadLimit, UsageDay } from "../../src/data/limits";
import type { Runtime, ThreadSummary, TimelineItem } from "../../src/data/types";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The fake clock starts here: Wednesday 2026-11-25 16:40, local time (the board's afternoon). */
export function limitClockStart(): number {
  return new Date(2026, 10, 25, 16, 40).getTime();
}

/** Times of the scenario, relative to the clock's start. */
export function limitTimes(start: number) {
  const day = (offset: number, h: number, m = 0) => {
    const d = new Date(start);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset, h, m).getTime();
  };
  return {
    today18: day(0, 18),
    today19: day(0, 19, 10),
    today20: day(0, 20),
    friday18: day(2, 18),
    thursday08: day(1, 8),
    monday09: day(5, 9),
    at: (h: number, m = 0) => day(0, h, m),
  };
}

export function seedAccounts(start: number): AccountSnapshot[] {
  const t = limitTimes(start);
  const accounts: AccountSnapshot[] = [
    {
      account: "cl-1",
      runtime: "Claude Code",
      label: "账号 1",
      plan: "Max",
      machines: ["mac-mini"],
      billing: "window",
      windows: [
        { window: "five_hour", lengthMin: 300, used: 0.36, resetAt: t.today19, recovered: 0.04 },
        { window: "weekly", lengthMin: 10080, used: 0.93, resetAt: t.monday09, recovered: 0.47 },
      ],
      limited: null,
    },
    {
      account: "cl-2",
      runtime: "Claude Code",
      label: "账号 2",
      plan: "Pro",
      machines: ["mac-mini"],
      billing: "window",
      windows: [
        { window: "five_hour", lengthMin: 300, used: 1, resetAt: t.today18, recovered: 0.62 },
        { window: "weekly", lengthMin: 10080, used: 0.58, resetAt: t.friday18, recovered: 0.4 },
      ],
      limited: { window: "five_hour", resetAt: t.today18 },
    },
    {
      account: "cl-3",
      runtime: "Claude Code",
      label: "账号 3",
      plan: "Max",
      machines: ["dev-vm"],
      billing: "window",
      windows: [
        { window: "five_hour", lengthMin: 300, used: 0.12, resetAt: null },
        { window: "weekly", lengthMin: 10080, used: 1, resetAt: t.friday18, recovered: 0.51 },
      ],
      limited: { window: "weekly", resetAt: t.friday18 },
    },
    {
      account: "cx-1",
      runtime: "Codex",
      label: "账号 1",
      plan: "Pro",
      machines: ["dev-vm", "mbp"],
      billing: "window",
      windows: [
        { window: "primary", lengthMin: 300, used: 0.2, resetAt: t.today19 },
        { window: "secondary", lengthMin: 10080, used: 0.36, resetAt: t.thursday08, recovered: 0.3 },
      ],
      limited: null,
    },
    { account: "dsh-1", runtime: "DSH", label: "账号 1", machines: ["dev-vm"], billing: "metered", windows: [], limited: null, spentToday: "¥3.20" },
  ];
  // The readings were taken five minutes before the clock starts: fresh, so the strip draws no age.
  return accounts.map((a) => ({ ...a, windows: a.windows.map((w) => ({ ...w, observedAt: start - 5 * MIN })) }));
}

/** The account a thread runs on: the demo threads name theirs, the others use their machine's
 * first account of their runtime. */
export function threadAccount(t: Pick<ThreadSummary, "id" | "location">, accounts: AccountSnapshot[]): string | null {
  const named: Record<string, string> = { "t-lim-sign": "cl-2", "t-lim-multi": "cx-1", "t-lim-relay": "cl-3" };
  if (named[t.id]) return named[t.id]!;
  return accounts.find((a) => a.runtime === t.location.runtime && a.machines.includes(t.location.machineId))?.account ?? null;
}

export function seedThreadLimits(start: number): Record<string, ThreadLimit> {
  const t = limitTimes(start);
  return {
    "t-lim-sign": { account: "cl-2", window: "five_hour", resetAt: t.today18, autoResume: false, resumeAt: null, attempts: 0, run: "run-sign-3", since: t.at(16, 19) },
    // Auto-continue was set for 16:00; the probe found the weekly window still out and moved it (A4).
    "t-lim-relay": {
      account: "cl-3",
      window: "weekly",
      resetAt: t.friday18,
      autoResume: true,
      resumeAt: t.friday18 + 41_000,
      attempts: 1,
      run: "run-relay-2",
      since: t.at(15, 2),
    },
  };
}

export function seedAttempts(start: number): Record<string, AttemptPause> {
  const t = limitTimes(start);
  const paused = (attempt: string, thread: string, account: string, window: AttemptPause["window"], resetAt: number, autoResume = false): AttemptPause => ({
    attempt,
    thread,
    state: "paused",
    reason: "usage_limit",
    window,
    account,
    resetAt,
    autoResume,
    resumeAt: autoResume ? resetAt + 23_000 : null,
    attempts: 0,
    since: t.at(16, 19),
  });
  return {
    "lim-st1": paused("lim-st1", "t-lim-sign", "cl-2", "five_hour", t.today18),
    "m-st4": paused("m-st4", "t-lim-multi", "cl-2", "five_hour", t.today18),
    "m-st5": paused("m-st5", "t-lim-multi", "cl-2", "five_hour", t.today18),
    "m-st6": paused("m-st6", "t-lim-multi", "cl-2", "five_hour", t.today18, true),
    "m-st7": paused("m-st7", "t-lim-multi", "cl-2", "five_hour", t.today18),
    "m-st8": paused("m-st8", "t-lim-multi", "cl-3", "weekly", t.friday18),
  };
}

export function limitThreadSeeds(now: number): SeedSummary[] {
  return [
    {
      id: "t-lim-sign",
      title: "修复支付签名",
      location: { machineId: "mac-mini", runtime: "Claude Code", project: "pay-gateway", path: "~/work/pay-gateway", model: "Opus", branch: "fix-sign", mode: "需审批" },
      updatedAt: now - 21 * MIN,
      badge: null,
      messageCount: 6,
    },
    {
      id: "t-lim-multi",
      title: "Bosun 多机协作",
      location: { machineId: "dev-vm", runtime: "Codex", project: "bosun", path: "~/src/bosun", model: "GPT-5", branch: "main", mode: "需审批" },
      updatedAt: now - 30 * MIN,
      badge: "running",
      messageCount: 10,
    },
    {
      id: "t-lim-relay",
      title: "重构 relay 分页",
      location: { machineId: "dev-vm", runtime: "Claude Code", project: "relay", path: "~/src/relay", model: "Opus", branch: "cursor-paging", mode: "需审批" },
      updatedAt: now - 2 * HOUR,
      badge: null,
      messageCount: 4,
    },
  ];
}

const sub = (id: string, machine: string, machineId: string, runtime: string, path: string, title: string, state: "running" | "paused", body: string, elapsed?: string) =>
  ({ kind: "subtask", id, target: `${machine} · ${runtime} · ${path}`, machineId, title, state, body, ...(elapsed ? { elapsed } : {}) }) as const;

/** Timelines of the demo threads; null for every other thread. */
export function limitTimeline(threadId: string, start: number): TimelineItem[] | null {
  const t = limitTimes(start);
  switch (threadId) {
    case "t-lim-sign":
      return [
        { kind: "user", id: "lim-u1", md: "回调签名对不上，查一下 `sign.py`，先补一个复现用例再修。", meta: "来自这台 Mac · 15:48" },
        { kind: "assistant", id: "lim-a1", md: "先看 `sign.py` 和最近三次提交。", streaming: false },
        { kind: "run_failure", id: "lim-f1", at: t.at(15, 52), text: "模型服务返回 500", retried: true },
        {
          kind: "assistant",
          id: "lim-a2",
          md: "签名不一致的原因是 `sign.py` 在拼接前没有对 query 排序。我先补一个复现用例，然后……",
          streaming: false,
        },
        {
          kind: "limit_notice",
          id: "lim-n1",
          run: "run-sign-3",
          at: t.at(16, 19),
          machineId: "mac-mini",
          failure: { class: "usage_limit", window: "five_hour", account: "cl-2", resetAt: t.today18, raw: "You've hit your limit · resets 6pm" },
        },
        {
          ...sub("lim-st1", "Mac mini", "mac-mini", "Claude", "~/work/pay-gateway", "补 canonical_query 的边界用例", "paused", "", "运行 6:12"),
        },
      ];
    case "t-lim-multi":
      return [
        { kind: "user", id: "m-u1", md: "把 Client C 拆成子任务并行做：用量页、用量上限的界面、测试和截图。", meta: "来自 iPhone · 已加密送达 dev-vm · 15:40" },
        { kind: "assistant", id: "m-a1", md: "拆成 8 个子任务，分到三台机器的四个账号上。Mac mini 上的 Claude 账号 2 已经用满，相关的 4 个子任务在 16:19 暂停了。", streaming: false },
        sub("m-st1", "dev-vm", "dev-vm", "Codex", "~/src/bosun", "Usage page: limits tab", "running", "最近一步：bun test apps/client", "运行 12:40"),
        sub("m-st2", "dev-vm", "dev-vm", "Codex", "~/src/bosun", "Fake account snapshot", "running", "最近一步：写 limitFixtures.ts", "运行 9:02"),
        sub("m-st3", "dev-vm", "dev-vm", "DSH", "~/src/bosun", "Price table for DeepSeek", "running", "最近一步：对照官网价目表", "运行 3:15"),
        sub("m-st4", "Mac mini", "mac-mini", "Claude", "~/src/bosun", "bosund wiring for end-to-end", "paused", ""),
        sub("m-st5", "Mac mini", "mac-mini", "Claude", "~/src/bosun", "Review and verify PR #105 SQLite", "paused", ""),
        sub("m-st6", "Mac mini", "mac-mini", "Claude", "~/src/bosun", "T3 import and Pierre tokens", "paused", ""),
        sub("m-st7", "Mac mini", "mac-mini", "Claude", "~/src/bosun", "Client B: media and charts", "paused", ""),
        sub("m-st8", "dev-vm", "dev-vm", "Claude", "~/src/bosun", "Usage page: cost table", "paused", "", "运行 4:48"),
      ];
    case "t-lim-relay":
      return [
        { kind: "user", id: "r-u1", md: "relay 的分页改成游标，旧的 `?page=` 标成 deprecated。", meta: "来自这台 Mac · 14:20" },
        { kind: "assistant", id: "r-a1", md: "游标分页的接口改好了，`?page=` 先保留并在响应头里加 `Deprecation`。接下来补测试……", streaming: false },
        {
          kind: "limit_notice",
          id: "r-n1",
          run: "run-relay-2",
          at: t.at(15, 2),
          machineId: "dev-vm",
          failure: { class: "usage_limit", window: "five_hour", account: "cl-3", resetAt: t.at(16), raw: "You've hit your limit · resets 4pm" },
        },
        {
          kind: "limit_notice",
          id: "r-n2",
          run: "run-relay-2",
          at: t.at(16) + 41_000,
          machineId: "dev-vm",
          variant: "postponed",
          failure: { class: "usage_limit", window: "weekly", account: "cl-3", resetAt: t.friday18 },
        },
      ];
    default:
      return null;
  }
}

/** The reply a thread continues with after its reset (the fixed "continue" goes first). */
export function continueReply(threadId: string): string {
  if (threadId === "t-lim-sign") return "继续。复现用例已加在 `tests/test_sign.py`，现在修 `canonical_query()`：拼接前按 key 排序，空值保留。";
  return "继续。接着刚才停下的地方往下做。";
}


// Token and cost history: 30 days, deterministic, with the model / speed / token-type breakdown the
// cost page's detail sections read (the usage rows are the sums of the detail rows).

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

const ymd = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export const USAGE_SEED_DAYS = 30;

/** Dollars per million input tokens of the price table the estimate uses; the other token types are
 * multiples of it (cache read 0.1x, cache write 1.25x, output 5x). */
const PRICE = { "Claude Code": 3, Codex: 1.25, DSH: 0.28, Antigravity: 1 } satisfies Partial<Record<Runtime, number>>;
type UsageFixtureRuntime = keyof typeof PRICE;
const TYPE_PRICE = { cacheRead: 0.1, cacheWrite: 1.25, input: 1, output: 5 } as const;
/** Share of a row's cost by token type. */
const TYPE_SHARE = { cacheRead: 0.6, cacheWrite: 0.16, input: 0.11, output: 0.13 } as const;
type TokenType = keyof typeof TYPE_SHARE;

/** Models of each runtime: share of the runtime's cost; `priced: false` has no price in the table;
 * `fast` is the share of its cost that ran in fast mode (billed at twice the standard price). */
const MODELS: Record<UsageFixtureRuntime, { model: string; weight: number; priced?: false; fast?: number }[]> = {
  "Claude Code": [
    { model: "claude-opus-5-5", weight: 0.6, fast: 0.12 },
    { model: "claude-fable-5-2", weight: 0.2 },
    { model: "claude-fable-5-1", weight: 0.12 },
    { model: "claude-sonnet-5-5", weight: 0.08 },
  ],
  Codex: [
    { model: "gpt-6-astra", weight: 0.8 },
    { model: "codex-auto-review", weight: 0.2, priced: false },
  ],
  DSH: [{ model: "deepseek-v4-pro", weight: 1 }],
  Antigravity: [],
};

const STREAMS: { machineId: string; runtime: UsageFixtureRuntime; account: string; base: number; spread: number; from: number; seed: number }[] = [
  { machineId: "mac-mini", runtime: "Claude Code", account: "cl-1", base: 16, spread: 14, from: 0, seed: 11 },
  { machineId: "mac-mini", runtime: "Claude Code", account: "cl-2", base: 5, spread: 6, from: 3, seed: 12 },
  { machineId: "dev-vm", runtime: "Claude Code", account: "cl-3", base: 7, spread: 8, from: 0, seed: 13 },
  { machineId: "dev-vm", runtime: "Codex", account: "cx-1", base: 4, spread: 6, from: 0, seed: 21 },
  { machineId: "mbp", runtime: "Codex", account: "cx-1", base: 1, spread: 3, from: 12, seed: 22 },
  { machineId: "dev-vm", runtime: "DSH", account: "dsh-1", base: 0.25, spread: 0.4, from: 20, seed: 31 },
];
const SCALE = 12;
const round2 = (n: number) => Math.round(n * 100) / 100;

type UsageDetail = {
  day: string; machineId: string; runtime: Runtime; model: string; fast: boolean; sessions: number;
  cacheReadTokens: number; cacheWriteTokens: number; inputTokens: number; outputTokens: number;
  costUsd: { cacheRead: number; cacheWrite: number; input: number; output: number } | null;
  savedUsd: number; fastExtraUsd: number;
};

function seedUsageDetail(start: number): UsageDetail[] {
  const out: UsageDetail[] = [];
  for (const s of STREAMS) {
    const r = rng(s.seed);
    for (let i = s.from; i < USAGE_SEED_DAYS; i++) {
      const at = start - (USAGE_SEED_DAYS - 1 - i) * DAY;
      const weekend = new Date(at).getDay() % 6 === 0;
      const cost = round2((s.base + r() * s.spread) * SCALE * (weekend ? 0.35 : 1));
      for (const m of MODELS[s.runtime]) {
        for (const fast of m.fast ? [false, true] : [false]) {
          const part = cost * m.weight * (m.fast ? (fast ? m.fast : 1 - m.fast) : 1);
          // Fast mode bills twice the standard price: the same tokens cost twice as much.
          const standard = fast ? part / 2 : part;
          const tokens = (type: TokenType) => Math.round(((standard * TYPE_SHARE[type]) / (PRICE[s.runtime] * TYPE_PRICE[type])) * 1e6);
          const money = (type: TokenType) => round2(part * TYPE_SHARE[type]);
          const cacheRead = tokens("cacheRead");
          out.push({
            day: ymd(at),
            machineId: s.machineId,
            runtime: s.runtime,
            model: m.model,
            fast,
            sessions: Math.max(1, Math.round(part / 40)),
            cacheReadTokens: cacheRead,
            cacheWriteTokens: tokens("cacheWrite"),
            inputTokens: tokens("input"),
            outputTokens: tokens("output"),
            costUsd: m.priced === false ? null : { cacheRead: money("cacheRead"), cacheWrite: money("cacheWrite"), input: money("input"), output: money("output") },
            savedUsd: m.priced === false ? 0 : round2((cacheRead / 1e6) * PRICE[s.runtime] * (1 - TYPE_PRICE.cacheRead)),
            fastExtraUsd: fast ? round2(part / 2) : 0,
          });
        }
      }
    }
  }
  return out;
}

/** The per-day usage rows: the sums of the detail rows per machine and runtime. */
export function seedUsage(start: number): UsageDay[] {
  const account = (machineId: string, runtime: Runtime) => STREAMS.find((s) => s.machineId === machineId && s.runtime === runtime)?.account ?? null;
  const rows = new Map<string, UsageDay>();
  for (const d of seedUsageDetail(start)) {
    const key = `${d.day}|${d.machineId}|${d.runtime}`;
    const row = rows.get(key) ?? { day: d.day, machineId: d.machineId, runtime: d.runtime, account: account(d.machineId, d.runtime), costUsd: 0, inputTokens: 0, outputTokens: 0, requests: 0, unpriced: 0 };
    row.inputTokens += d.cacheReadTokens + d.cacheWriteTokens + d.inputTokens;
    row.outputTokens += d.outputTokens;
    row.requests += d.sessions;
    if (!d.costUsd) row.unpriced += d.sessions;
    row.costUsd = round2(row.costUsd + (d.costUsd ? d.costUsd.cacheRead + d.costUsd.cacheWrite + d.costUsd.input + d.costUsd.output : 0));
    rows.set(key, row);
  }
  return [...rows.values()];
}

/** Hourly usage for the demo's 24 小时 range: today's work of each stream spread over a working-day
 * curve, for the 24 local hours up to `start`. */
type UsageHour = Omit<UsageDay, "day"> & { at: number };

export function seedUsageHours(start: number): UsageHour[] {
  const hourMs = 3_600_000;
  const end = Math.floor(start / hourMs) * hourMs;
  const out: UsageHour[] = [];
  for (const s of STREAMS) {
    const r = rng(s.seed + 100);
    for (let k = 23; k >= 0; k--) {
      const at = end - k * hourMs;
      const hour = new Date(at).getHours();
      const curve = hour >= 9 && hour <= 22 ? 0.6 + r() * 1.4 : hour >= 7 ? 0.2 + r() * 0.3 : r() < 0.25 ? r() * 0.3 : 0;
      const cost = round2((s.base + s.spread / 2) * SCALE / 12 * curve);
      if (cost <= 0) continue;
      const input = Math.round((cost / (PRICE[s.runtime] * 1.6)) * 1e6);
      out.push({ at, machineId: s.machineId, runtime: s.runtime, account: s.account, costUsd: cost, inputTokens: input, outputTokens: Math.round(input * 0.04), requests: 1, unpriced: 0 });
    }
  }
  return out;
}
