import { expect, test } from "bun:test";
import { type CodexFileContext, parseClaudeLine, parseCodexLine } from "./log-parsers.ts";

const assistant = (usage: object, extra: object = {}) =>
  JSON.stringify({
    type: "assistant", sessionId: "s", cwd: "/p", timestamp: "2026-11-25T00:00:00Z", requestId: "r",
    message: { id: "m", model: "magpie-1.anthropic.claude-opus-5-5[1m]", content: [{ type: "text", text: "secret fixture" }], usage },
    ...extra,
  });

test("Claude: cache writes without a TTL split count as 1-hour writes; content is never returned", () => {
  const parsed = parseClaudeLine(assistant({ input_tokens: 1, cache_creation_input_tokens: 500, output_tokens: 2 }), { account: null });
  expect(parsed.usage).toMatchObject({ model: "claude-opus-5-5", cacheWrite5m: 0, cacheWrite1h: 500, account: "?session:s" });
  expect(JSON.stringify(parsed)).not.toContain("secret fixture");
  const split = parseClaudeLine(
    assistant({ cache_creation_input_tokens: 500, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 300 } }),
    { account: null },
  );
  expect(split.usage).toMatchObject({ cacheWrite5m: 200, cacheWrite1h: 300 });
});

test("Claude: lines without usage, bad JSON and synthetic messages are ignored", () => {
  expect(parseClaudeLine('{"type":"user","message":{"content":"usage"}}', { account: null })).toEqual({});
  expect(parseClaudeLine('{"usage": oops', { account: null })).toEqual({});
  const synthetic = assistant({ input_tokens: 0 }).replace("magpie-1.anthropic.claude-opus-5-5[1m]", "<synthetic>");
  expect(parseClaudeLine(synthetic, { account: null })).toEqual({});
});

test("Claude: recognized public model families (including unpriced models) leave the local usage store", () => {
  const usage = { input_tokens: 10, output_tokens: 2 };
  for (const [model, publicModel] of [
    ["claude-sonnet-4-6", "claude-sonnet-4-6"],
    ["anthropic/claude-sonnet-4-6-20260217", "claude-sonnet-4-6"],
    ["claude-sonnet-4-6-3141", "claude-sonnet-4-6-3141"],
    ["claude-opus-4-1", "claude-opus-4-1"],
    ["claude-private-4-6", null],
    ["tenant.anthropic.claude-sonnet-4-6", null],
  ]) {
    const line = assistant(usage, { message: { id: "m", model, usage } });
    expect(parseClaudeLine(line, { account: null }).usage).toMatchObject({ input: 10, output: 2, publicModel });
  }
});

const codexTokens = (input_tokens: number) => ({ input_tokens, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 });
const count = (total: number, last?: number) =>
  JSON.stringify({
    timestamp: "2026-11-25T00:00:00Z", type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: codexTokens(total),
        ...(last !== undefined && { last_token_usage: codexTokens(last) }),
      },
    },
  });

test("Codex: a first or restarted running total falls back to the last request's usage", () => {
  const ctx: CodexFileContext = { account: null, model: "gpt-6.1-sol", cwd: "/p", total: null };
  expect(parseCodexLine(count(100, 40), ctx).usage?.input).toBe(40);
  expect(parseCodexLine(count(150, 50), ctx).usage?.input).toBe(50);
  // New process on the same rollout: total drops to 30.
  expect(parseCodexLine(count(30, 30), ctx).usage?.input).toBe(30);
  expect(ctx.total?.input).toBe(30);
});

test("Codex: a cumulative sample without a previous baseline or last request establishes a baseline only", () => {
  const ctx: CodexFileContext = { account: null, model: "gpt-6.1-sol", cwd: "/p", total: null };
  expect(parseCodexLine(count(100), ctx).usage).toBeUndefined();
  expect(parseCodexLine(count(110), ctx).usage?.input).toBe(10);
  expect(parseCodexLine(count(30), ctx).usage).toBeUndefined();
  expect(parseCodexLine(count(50), ctx).usage?.input).toBe(20);
});

test("Codex: a standalone usage record contributes the native request's counts before the baseline is known", () => {
  const ctx: CodexFileContext = { account: null, model: "gpt-6.1-sol", cwd: "/p", total: null };
  const event = JSON.stringify({
    type: "token_usage_record", timestamp: "2026-11-25T00:00:00Z", payload: {
      thread_id: "t", usage: codexTokens(20), thread_token_usage: codexTokens(100),
    },
  });
  expect(parseCodexLine(event, ctx).usage).toMatchObject({ input: 20, thread: "t" });
  expect(parseCodexLine(count(100, 20), ctx).usage).toBeUndefined();
});

test("Codex: OpenAI attribution requires a recognized canonical model and honors provider overrides", () => {
  const rawModel = "openai/gpt-6.2-sol-2026-11-25";
  const ctx: CodexFileContext = { account: null, model: null, cwd: "/p", total: null };
  parseCodexLine(JSON.stringify({ type: "session_meta", payload: { model_provider: "openai" } }), ctx);
  const turn = (model: string, model_provider?: string) => parseCodexLine(JSON.stringify({
    type: "turn_context", payload: { model, ...(model_provider !== undefined && { model_provider }) },
  }), ctx);

  turn(rawModel);
  expect(parseCodexLine(count(10, 10), ctx).usage).toMatchObject({
    model: "gpt-6.2-sol", publicModel: "gpt-6.2-sol", input: 10,
  });
  // Unpriced public OpenAI models still appear in modelBreakdown.
  turn("gpt-5.4");
  expect(parseCodexLine(count(15, 5), ctx).usage).toMatchObject({
    model: "gpt-5.4", publicModel: "gpt-5.4", input: 5,
  });
  turn("private-internal-model");
  expect(parseCodexLine(count(20, 5), ctx).usage).toMatchObject({ input: 5, publicModel: null });
  turn("gpt-6.2-sol", "custom");
  expect(parseCodexLine(count(30, 10), ctx).usage).toMatchObject({ input: 10, publicModel: null });
  const unverified: CodexFileContext = { account: null, model: "gpt-6.2-sol", cwd: "/p", total: null };
  expect(parseCodexLine(count(10, 10), unverified).usage).toMatchObject({ input: 10, publicModel: null });
});

test("Codex: account-linked custom rollouts allow only exact public IDs, never normalized gateway aliases", () => {
  const header = { id: "thread", model_provider: "custom", creator_user_id: "user", creator_account_id: "account" };
  const start = (extra: object = {}) => {
    const ctx: CodexFileContext = { account: null, model: null, cwd: null, total: null };
    parseCodexLine(JSON.stringify({ type: "session_meta", payload: { ...header, ...extra } }), ctx);
    return ctx;
  };
  const record = (model: string, extra: object = {}) => JSON.stringify({
    type: "token_usage_record", timestamp: "2026-12-12T09:00:00Z",
    payload: { thread_id: "thread", model, usage: codexTokens(10), thread_token_usage: codexTokens(10), ...extra },
  });
  const model = "gpt-6.3-astra";
  expect(parseCodexLine(record(model), start()).usage?.publicModel).toBe(model);
  expect(parseCodexLine(record("codex-auto-review"), start()).usage?.publicModel).toBe("codex-auto-review");
  for (const alias of ["private/" + model, "openai/" + model, model + "-2026-12-11", model + "[1m]",
    "gpt-6.3.3141-astra", "claude-sonnet-4-6", "private-auto-review", "ft:" + model, "constructor"]) {
    expect(parseCodexLine(record(alias), start()).usage?.publicModel).toBeNull();
  }
  for (const extra of [{ creator_user_id: null }, { creator_account_id: null }, { model_provider: "gateway" },
    { model_provider: null }, { id: null }]) {
    expect(parseCodexLine(record(model), start(extra)).usage?.publicModel).toBeNull();
  }
  expect(parseCodexLine(record(model, { model_provider: "private" }), start()).usage?.publicModel).toBeNull();
  const ctx = start();
  parseCodexLine(JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-sol" } }), ctx);
  expect(parseCodexLine(count(10, 10), ctx).usage?.publicModel).toBe("gpt-6.2-sol");
  parseCodexLine(JSON.stringify({ type: "turn_context", payload: { model, model_provider: "private" } }), ctx);
  expect(parseCodexLine(count(20, 10), ctx).usage?.publicModel).toBeNull();
});
