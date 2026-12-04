// A scripted stand-in for the SDK `query()` so adapter tests run without a model or the Claude CLI.
// A script reads the streaming input, emits SDK messages, calls `canUseTool` like the CLI would, and
// decides how the run ends. On interruption, the CLI can yield an `error_during_execution` result
// before the iterator throws. The stand-in behaves the same way by default.
import type { Options, PermissionMode, PermissionResult, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { QueryFn, QueryHandle } from "./adapter.ts";

type Entry = { msg: SDKMessage } | { end: true } | { error: unknown };

export class FakeQuery implements QueryHandle {
  readonly options: Options;
  readonly inputs: SDKUserMessage[] = [];
  readonly permissionModes: PermissionMode[] = [];
  interrupts = 0;
  closed = false;
  /** Called by `setPermissionMode()`; replace to script refusal or returned mode override. */
  onSetPermissionMode: (mode: PermissionMode) => Promise<{ mode?: PermissionMode } | undefined> | { mode?: PermissionMode } | undefined =
    (mode) => ({ mode });
  /** Called by `interrupt()`; replace to script other behaviour (e.g. a runtime that never stops). */
  onInterrupt: () => void | Promise<void> = () => {
    setTimeout(() => {
      this.emit(sdk.result({ subtype: "error_during_execution", isError: true }));
      setTimeout(() => this.fail(new Error("Claude Code process aborted by user")), 1);
    }, 1);
  };

  private readonly entries: Entry[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  private readonly input: AsyncIterator<SDKUserMessage>;
  private readonly aborts = new Map<string, AbortController>();

  constructor(params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) {
    this.options = params.options;
    this.input = params.prompt[Symbol.asyncIterator]();
  }

  /** Next user message from the adapter, or null once it closed the input. */
  async nextInput(): Promise<SDKUserMessage | null> {
    const next = await this.input.next();
    if (next.done) return null;
    this.inputs.push(next.value);
    return next.value;
  }

  emit(...messages: SDKMessage[]): void {
    if (this.ended) return;
    for (const msg of messages) this.entries.push({ msg });
    this.wake?.();
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.entries.push({ end: true });
    this.wake?.();
  }

  fail(error: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.entries.push({ error });
    this.wake?.();
  }

  /** Ask for a tool permission the way the CLI does. */
  canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    ids: { toolUseID: string; requestId?: string; description?: string; agentID?: string },
  ): Promise<PermissionResult | null> {
    const cb = this.options.canUseTool;
    if (!cb) throw new Error("no canUseTool");
    const abort = new AbortController();
    this.aborts.set(ids.toolUseID, abort);
    return cb(toolName, input, {
      signal: abort.signal,
      toolUseID: ids.toolUseID,
      requestId: ids.requestId ?? `req_${ids.toolUseID}`,
      ...(ids.description ? { description: ids.description } : {}),
      ...(ids.agentID ? { agentID: ids.agentID } : {}),
      suggestions: [],
    });
  }

  abortTool(toolUseID: string): void {
    this.aborts.get(toolUseID)?.abort();
  }

  async interrupt(): Promise<void> {
    this.interrupts++;
    await this.onInterrupt();
  }

  async setPermissionMode(mode: PermissionMode): Promise<{ mode?: PermissionMode } | undefined> {
    this.permissionModes.push(mode);
    return await this.onSetPermissionMode(mode);
  }

  close(): void {
    this.closed = true;
    this.end();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage, void> {
    while (true) {
      const entry = this.entries.shift();
      if (!entry) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        this.wake = undefined;
        continue;
      }
      if ("msg" in entry) yield entry.msg;
      else if ("end" in entry) return;
      else throw entry.error;
    }
  }
}

/** A `QueryFn` that runs `script` for every `query()` call. The run ends when the script returns. */
export function fakeQueryFn(script: (q: FakeQuery, call: number) => Promise<void>): { fn: QueryFn; calls: FakeQuery[] } {
  const calls: FakeQuery[] = [];
  const fn: QueryFn = (params) => {
    const q = new FakeQuery(params);
    const n = calls.push(q);
    script(q, n - 1).then(
      () => q.end(),
      (error: unknown) => q.fail(error),
    );
    return q;
  };
  return { fn, calls };
}

const msg = (m: Record<string, unknown>): SDKMessage => m as unknown as SDKMessage;
let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

/** Builders for the SDK messages the adapter consumes (shapes from SDK 0.3.332 and the BOS-003 log). */
export const sdk = {
  init: (session: string, model = "claude-haiku-5-5") =>
    msg({ type: "system", subtype: "init", session_id: session, model, uuid: uuid(), cwd: "/", tools: [], mcp_servers: [] }),
  messageStart: (id: string, session = "sess_1") =>
    msg({ type: "stream_event", parent_tool_use_id: null, session_id: session, uuid: uuid(), event: { type: "message_start", message: { id } } }),
  blockStart: (index: number, type: "text" | "thinking" | "tool_use", session = "sess_1") =>
    msg({
      type: "stream_event",
      parent_tool_use_id: null,
      session_id: session,
      uuid: uuid(),
      event: { type: "content_block_start", index, content_block: { type, text: "", thinking: "" } },
    }),
  blockStop: (index: number, session = "sess_1") =>
    msg({ type: "stream_event", parent_tool_use_id: null, session_id: session, uuid: uuid(), event: { type: "content_block_stop", index } }),
  textDelta: (index: number, text: string, session = "sess_1") =>
    msg({
      type: "stream_event",
      parent_tool_use_id: null,
      session_id: session,
      uuid: uuid(),
      event: { type: "content_block_delta", index, delta: { type: "text_delta", text } },
    }),
  thinkingDelta: (index: number, thinking: string, session = "sess_1") =>
    msg({
      type: "stream_event",
      parent_tool_use_id: null,
      session_id: session,
      uuid: uuid(),
      event: { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } },
    }),
  signatureDelta: (index: number) =>
    msg({
      type: "stream_event", parent_tool_use_id: null, session_id: "sess_1", uuid: uuid(),
      event: { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "opaque-fixture-signature" } },
    }),
  assistant: (
    id: string,
    content: Record<string, unknown>[],
    opts: { parent?: string; error?: string; session?: string; model?: string } = {},
  ) =>
    msg({
      type: "assistant",
      parent_tool_use_id: opts.parent ?? null,
      session_id: opts.session ?? "sess_1",
      uuid: uuid(),
      message: { id, role: "assistant", content, ...(opts.model && { model: opts.model }) },
      ...(opts.error ? { error: opts.error } : {}),
    }),
  text: (text: string) => ({ type: "text", text }),
  thinking: (thinking: string) => ({ type: "thinking", thinking, signature: "sig" }),
  toolUse: (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input }),
  toolResult: (toolUseId: string, content: unknown, opts: { isError?: boolean; structured?: unknown; parent?: string } = {}) =>
    msg({
      type: "user",
      parent_tool_use_id: opts.parent ?? null,
      session_id: "sess_1",
      uuid: uuid(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: opts.isError ?? false }] },
      ...(opts.structured !== undefined ? { tool_use_result: opts.structured } : {}),
    }),
  result: (
    opts: {
      subtype?: string;
      isError?: boolean;
      uuids?: string[];
      usage?: Record<string, number>;
      text?: string;
      errors?: string[];
      session?: string;
    } = {},
  ) =>
    msg({
      type: "result",
      subtype: opts.subtype ?? "success",
      is_error: opts.isError ?? false,
      session_id: opts.session ?? "sess_1",
      uuid: uuid(),
      duration_ms: 100,
      duration_api_ms: 90,
      num_turns: 1,
      stop_reason: null,
      total_cost_usd: 0.001,
      usage: opts.usage ?? { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 },
      modelUsage: {},
      permission_denials: [],
      ...(opts.subtype && opts.subtype !== "success" ? { errors: opts.errors ?? [] } : { result: opts.text ?? "" }),
      ...(opts.uuids ? { user_message_uuid: opts.uuids.at(-1), user_message_uuids: opts.uuids } : {}),
    }),
  rateLimit: (status: "allowed" | "allowed_warning" | "rejected", resetsAt?: number, rateLimitType = "five_hour") =>
    msg({
      type: "rate_limit_event",
      session_id: "sess_1",
      uuid: uuid(),
      rate_limit_info: { status, rateLimitType, utilization: 0.5, ...(resetsAt ? { resetsAt } : {}) },
    }),
  system: (subtype: string, fields: Record<string, unknown>) =>
    msg({ type: "system", subtype, session_id: "sess_1", uuid: uuid(), ...fields }),
};
