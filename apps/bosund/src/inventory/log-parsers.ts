// Line parsers for the runtimes' local session logs. Read-only; only token counts, model ids, the
// session's working directory, thread id and account keys are taken. Message content is never read into results.
//
// Claude Code (`~/.claude/projects/<project>/<session>.jsonl`, subagents under `<session>/subagents/`):
// - `{"type":"session-owner","accountUuid":…,"sessionId":…}` names the account of a session.
// - `{"type":"assistant","message":{"id","model","usage":{…}},"requestId","cwd","sessionId","timestamp"}`
//   one line per content block, all repeating the same usage: dedupe on `message.id`
//   (also across files: resumed sessions copy earlier messages).
//   `usage.input_tokens` excludes cache reads/writes; `cache_creation` splits writes by TTL (absent for
//   gateway models, which Claude Code bills as 1-hour writes).
//
// Codex (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, `~/.codex/archived_sessions/`):
// - `session_meta.payload`: `cwd`, `creator_user_id`, `creator_account_id`, `model_provider`.
// - `turn_context.payload`: `model`, `cwd` of the turns that follow.
// - `event_msg.payload.type = "token_count"`: `info.total_token_usage` (running total; may repeat) and
//   `rate_limits` (same shape as `account/rateLimits/read`, snake_case).
// - `token_usage_record.payload.thread_token_usage` is a thread-wide running total.
//   A paired token_count can restart independently. Never subtract one counter from the other.
//   `input_tokens` includes cache reads and writes; `output_tokens` includes reasoning.
import { isUsageModelId, type UsageRuntime } from "@bosun/identity";
import type { RuntimeId } from "../runtimes.ts";
import { accountId, claudeAccountKey, codexAccountKey } from "./accounts.ts";
import { normalizeModel, priceFor } from "./pricing.ts";
import { type RateLimitObservation, codexRateLimitObservations } from "./ratelimits.ts";

export interface UsageEvent {
  runtime: RuntimeId;
  /** Cross-file dedupe key, when the runtime repeats the same request. */
  dedupKey: string | null;
  ts: number;
  model: string;
  /** Verified from the original label. Older persisted copies can lack this field. */
  publicModel?: string | null;
  /** Earlier Codex scanners may have indexed the normalized deployment label. */
  legacyModel?: string;
  project: string;
  /** Native thread id. This stays in the machine-local usage database. */
  thread: string | null;
  /** Claude SDK message id, for exact same-session account attribution. */
  requestMessage?: string;
  /** Opaque account id, `?session:<id>` (resolved later from a `session-owner` line), or "unknown". */
  account: string;
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
  reasoning: number;
  /** Legacy persisted copies can contain a positive fast observation. */
  fast?: boolean;
  speed?: "standard" | "fast";
}

export interface ParsedLine {
  usage?: UsageEvent;
  speedCorrection?: UsageEvent;
  sessionOwner?: { sessionId: string; account: string };
  codexAccount?: string;
  rateLimits?: RateLimitObservation[];
}

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const isTokenCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const int = (v: unknown): number => isTokenCount(v) ? v : 0;

function parseJson(line: string): Json | undefined {
  try {
    return obj(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function timestamp(v: unknown): number | null {
  const t = typeof v === "string" ? Date.parse(v) : v;
  return typeof t === "number" && Number.isSafeInteger(t) && t > 0 && t <= 8.64e15 ? t : null;
}

function publicModelId(runtime: UsageRuntime, raw: string | null | undefined): string | null {
  if (!raw) return null;
  const label = raw.trim().toLowerCase().replace(/\[1m\]$/, "");
  // Pricing also accepts private gateways. Only strip known wrappers and deployment versions here.
  const bedrock = /^(?:(?:us|eu|apac|global)\.)?anthropic\.(.+)$/.exec(label);
  const unwrapped = runtime === "codex" ? label.replace(/^openai\//, "")
    : bedrock ? bedrock[1]!.replace(/-v\d+:\d+$/, "") : label.replace(/^anthropic\//, "");
  const suffix = (runtime === "claude" ? /-(20[2-9]\d)(\d{2})(\d{2})$/
    : /-(20[2-9]\d)-(\d{2})-(\d{2})$/).exec(unwrapped);
  let model = unwrapped;
  if (suffix) {
    const iso = `${suffix[1]}-${suffix[2]}-${suffix[3]}`;
    const day = new Date(iso + "T00:00:00.000Z");
    if (!Number.isFinite(day.getTime()) || !day.toISOString().startsWith(iso + "T")) return null;
    model = unwrapped.slice(0, suffix.index);
  }
  // The wire pattern checks shape only. A numeric release segment can still be a private alias.
  return isUsageModelId(runtime, model) && priceFor(model) ? model : null;
}

// ---------------------------------------------------------------- Claude

/** Per-file state carried across incremental reads. */
export interface ClaudeFileContext {
  account: string | null;
  sessionId?: string;
}

/** Cheap substring filter so unrelated lines are never JSON-parsed. */
export function claudeLineMayMatter(line: string): boolean {
  return line.includes('"usage"') || line.includes('"session-owner"');
}

export function parseClaudeLine(line: string, ctx: ClaudeFileContext): ParsedLine {
  if (!claudeLineMayMatter(line)) return {};
  const d = parseJson(line);
  if (!d) return {};
  if (d.type === "session-owner") {
    const uuid = str(d.accountUuid);
    const sessionId = str(d.sessionId);
    if (!uuid) return {};
    ctx.account = accountId("claude", claudeAccountKey(uuid));
    if (sessionId) ctx.sessionId = sessionId;
    return sessionId ? { sessionOwner: { sessionId, account: ctx.account } } : {};
  }
  if (d.type !== "assistant") return {};
  const message = obj(d.message);
  const usage = obj(message?.usage);
  if (!message || !usage || ![
    usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens, usage.output_tokens,
  ].some(isTokenCount)) return {};
  const rawModel = str(message.model);
  if (rawModel === "<synthetic>") return {};
  const publicModel = publicModelId("claude", rawModel);
  const ts = timestamp(d.timestamp);
  if (ts === null) return {};
  const messageId = str(message.id);
  const cacheWrite = int(usage.cache_creation_input_tokens);
  const split = obj(usage.cache_creation);
  // Without a TTL split (gateway models) Claude Code bills cache writes as 1-hour writes; do the same so
  // the estimate matches the runtime's own cost view.
  const write1h = split ? Math.min(cacheWrite, int(split.ephemeral_1h_input_tokens)) : cacheWrite;
  const sessionId = str(d.sessionId) ?? ctx.sessionId;
  const directAccount = !ctx.sessionId || ctx.sessionId === sessionId ? ctx.account : null;
  return {
    usage: {
      runtime: "claude",
      dedupKey: messageId ? `claude:${messageId}:` : null,
      ts,
      model: publicModel ?? normalizeModel(rawModel),
      publicModel,
      project: str(d.cwd) ?? "unknown",
      thread: sessionId ?? null,
      ...(messageId && { requestMessage: messageId }),
      account: directAccount ?? (sessionId ? `?session:${sessionId}` : "unknown"),
      input: int(usage.input_tokens),
      cacheRead: int(usage.cache_read_input_tokens),
      cacheWrite5m: cacheWrite - write1h,
      cacheWrite1h: write1h,
      output: int(usage.output_tokens),
      reasoning: int(obj(usage.output_tokens_details)?.thinking_tokens),
      ...(usage.speed === "fast" || usage.speed === "standard" ? { speed: usage.speed } : {}),
    },
  };
}

// ---------------------------------------------------------------- Codex

export interface CodexTotals {
  input: number;
  cached: number;
  cacheWrite?: number;
  output: number;
  reasoning: number;
}

export interface CodexFileContext {
  account: string | null;
  model: string | null;
  cwd: string | null;
  total: CodexTotals | null;
  record?: boolean;
  otherTotal?: CodexTotals;
  unpaired?: CodexTotals;
  thread?: string;
  metaRead?: boolean;
  modelProviderIsOpenAI?: boolean;
  accountLinkedCustomProvider?: boolean;
  turn?: string;
  pendingSpeed?: { turn: string; last: CodexTotals; event: UsageEvent };
}

export function codexLineMayMatter(line: string): boolean {
  return line.includes('"token_count"') || line.includes('"token_usage_record"') ||
    line.includes('"session_meta"') || line.includes('"turn_context"') || line.includes('"model_reroute"');
}

function codexTotals(raw: unknown): CodexTotals | null {
  const u = obj(raw);
  if (!u || !isTokenCount(u.input_tokens) || !isTokenCount(u.output_tokens)) return null;
  return {
    input: int(u.input_tokens),
    cached: int(u.cached_input_tokens),
    ...(isTokenCount(u.cache_write_input_tokens) && { cacheWrite: u.cache_write_input_tokens }),
    output: int(u.output_tokens),
    reasoning: int(u.reasoning_output_tokens),
  };
}

function sameCodexCounts(a: CodexTotals, b: CodexTotals): boolean {
  return a.input === b.input && a.cached === b.cached && a.output === b.output &&
    a.reasoning === b.reasoning && (a.cacheWrite ?? 0) === (b.cacheWrite ?? 0);
}

export function parseCodexLine(line: string, ctx: CodexFileContext): ParsedLine {
  if (!codexLineMayMatter(line)) return {};
  const d = parseJson(line);
  const payload = obj(d?.payload);
  if (!d || !payload) return {};
  if (d.type === "session_meta") {
    // The first header identifies the current rollout. Forks can copy another thread's header.
    if (ctx.metaRead) return {};
    ctx.metaRead = true;
    ctx.modelProviderIsOpenAI = payload.model_provider === "openai";
    ctx.cwd = str(payload.cwd) ?? ctx.cwd;
    const thread = str(payload.id) ?? str(payload.thread_id) ?? str(payload.session_id);
    if (thread) ctx.thread = thread;
    const user = str(payload.creator_user_id);
    const workspace = str(payload.creator_account_id);
    ctx.account = user && workspace ? accountId("codex", codexAccountKey(user, workspace)) : null;
    ctx.accountLinkedCustomProvider = payload.model_provider === "custom" && !!ctx.account && !!thread;
    return ctx.account ? { codexAccount: ctx.account } : {};
  }
  if (d.type === "turn_context") {
    if (Object.hasOwn(payload, "model_provider")) {
      ctx.modelProviderIsOpenAI = payload.model_provider === "openai";
      ctx.accountLinkedCustomProvider = false;
    }
    ctx.model = str(payload.model) ?? ctx.model;
    ctx.cwd = str(payload.cwd) ?? ctx.cwd;
    const turn = str(payload.turn_id);
    if (turn !== ctx.turn) delete ctx.pendingSpeed;
    if (turn) ctx.turn = turn;
    else delete ctx.turn;
    return {};
  }
  if (d.type === "event_msg" && payload.type === "model_reroute") {
    ctx.model = str(payload.to_model) ?? ctx.model;
    return {};
  }
  const usageRecord = d.type === "token_usage_record";
  if (!usageRecord && (d.type !== "event_msg" || payload.type !== "token_count")) return {};
  const recordThread = usageRecord ? str(payload.thread_id) : undefined;
  if (recordThread && ctx.thread && recordThread !== ctx.thread) return {};
  const thread = ctx.thread ?? recordThread;
  if (thread) ctx.thread = thread;
  const ts = timestamp(d.timestamp);
  if (ts === null) return {};
  const result: ParsedLine = {};
  if (ctx.account && payload.rate_limits) {
    result.rateLimits = codexRateLimitObservations(ctx.account, payload.rate_limits, ts, "session_log");
  }
  const info = obj(payload.info);
  // Only request-level usage observations qualify. turn_context describes requested settings.
  const reported = new Set([payload, info, obj(usageRecord ? payload.usage : info?.last_token_usage)]
    .flatMap(row => [str(row?.serviceTier), str(row?.service_tier)])
    .filter(tier => tier !== undefined).map(tier => tier === "priority" ? "fast" : tier === "default" ? "standard" : tier));
  const speed = reported.size === 1 && reported.has("fast") ? "fast"
    : reported.size === 1 && reported.has("standard") ? "standard" : undefined;
  const total = codexTotals(usageRecord ? payload.thread_token_usage : info?.total_token_usage);
  const last = codexTotals(usageRecord ? payload.usage : info?.last_token_usage);
  if (!total) return result;
  const previous = ctx.total;
  const switching = previous && ctx.record !== undefined && ctx.record !== usageRecord;
  // Two consecutive representations can describe the very same request even
  // when their totals have diverged (e.g. after compaction). Pair only once.
  const twin = switching && last && ctx.unpaired && sameCodexCounts(last, ctx.unpaired);
  const prev = switching ? ctx.otherTotal : previous;
  let delta: CodexTotals | null;
  if (switching && (twin || sameCodexCounts(previous, total))) {
    delta = null;
  } else if (switching && (!prev || !sameCodexCounts(prev, previous))) {
    // The other stream may already have covered some of this counter's jump.
    delta = prev && sameCodexCounts(prev, total) ? null : last;
  } else if (prev && total.input >= prev.input && total.cached >= prev.cached && total.output >= prev.output && total.reasoning >= prev.reasoning) {
    delta = {
      input: total.input - prev.input,
      cached: total.cached - prev.cached,
      cacheWrite: total.cacheWrite !== undefined && prev.cacheWrite !== undefined
        ? Math.max(0, total.cacheWrite - prev.cacheWrite) : last?.cacheWrite ?? 0,
      output: total.output - prev.output,
      reasoning: total.reasoning - prev.reasoning,
    };
  } else {
    // A first or restarted running total may already include earlier requests.
    delta = last;
  }
  if (switching) ctx.otherTotal = previous;
  ctx.record = usageRecord;
  ctx.total = total;
  if (delta && last && delta.input + delta.output > 0) ctx.unpaired = last;
  else delete ctx.unpaired;
  const rawModel = str(payload.model) ?? ctx.model;
  const override = Object.hasOwn(payload, "model_provider");
  const isOpenAI = override ? payload.model_provider === "openai" : ctx.modelProviderIsOpenAI;
  // Some account-linked Codex rollouts use the literal provider "custom". Only an exact
  // public catalog ID may leave these files. Never strip a gateway prefix or deployment suffix.
  const publicModel = isOpenAI ? publicModelId("codex", rawModel)
    : !override && ctx.accountLinkedCustomProvider && isUsageModelId("codex", rawModel) && priceFor(rawModel)
      ? rawModel : null;
  const legacyModel = normalizeModel(rawModel);
  const model = publicModel ?? legacyModel;
  const turn = str(payload.turn_id) ?? ctx.turn;
  const pending = ctx.pendingSpeed;
  if (!delta || delta.input + delta.output === 0) {
    // The rich record can follow its token_count twin after that count is already stored.
    // The turn, model, served provider, running totals and last request must all agree.
    if (usageRecord && pending && previous && last && speed && str(payload.turn_id) === pending.turn &&
        thread === pending.event.thread && model === pending.event.model && publicModel === pending.event.publicModel &&
        sameCodexCounts(previous, total) && sameCodexCounts(last, pending.last)) {
      result.speedCorrection = { ...pending.event, speed };
    }
    return result;
  }
  delete ctx.pendingSpeed;
  // A cumulative jump may include several requests. Its latest request's tier applies only to a matching delta.
  const sameRequest = last !== null && sameCodexCounts(last, delta);
  const observedSpeed = sameRequest ? speed : undefined;
  const cached = Math.min(delta.cached, delta.input);
  const cacheWrite = Math.min(delta.cacheWrite ?? 0, delta.input - cached);
  result.usage = {
    runtime: "codex",
    // A moved rollout retains its inode; an archive copied to another volume does not.
    dedupKey: thread ? `codex:${JSON.stringify([thread, ts, total.input, total.cached, total.output, total.reasoning])}` : null,
    ts,
    model,
    publicModel,
    ...(publicModel && publicModel !== legacyModel && { legacyModel }),
    project: ctx.cwd ?? "unknown",
    thread: thread ?? null,
    account: ctx.account ?? "unknown",
    input: delta.input - cached - cacheWrite,
    cacheRead: cached,
    cacheWrite5m: cacheWrite,
    cacheWrite1h: 0,
    output: delta.output,
    reasoning: delta.reasoning,
    ...(observedSpeed && { speed: observedSpeed }),
  };
  if (!usageRecord && sameRequest && turn && result.usage.dedupKey) {
    ctx.pendingSpeed = { turn, last, event: result.usage };
  }
  return result;
}
