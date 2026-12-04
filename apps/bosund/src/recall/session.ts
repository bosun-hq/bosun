import { MAX_ENVELOPE_BYTES, type CommandEnvelope, type RecordBody } from "@bosun/protocol";
import { defaultNewId } from "../adapters/types.ts";
import { CommandError } from "../commands.ts";
import { toolResult } from "../secrets/tools.ts";
import {
  parseRecall, recallDenial, recallQueryBinding, recallScope, RECALL_TTL,
  type BroaderScope, type RecallGrant, type RecallReason, type RecallRequest, type RecallScope, type RecallTool,
} from "./tools.ts";

export interface RecallSessionBinding {
  thread: string;
  session: string;
  runtimeGen: string;
  runtimeEpoch: number;
}
export interface RecallCallBinding extends RecallSessionBinding {
  run: string;
}
export interface RecallPosition {
  thread: string;
  offset: number;
}
export interface RecallPage {
  items: object[];
  next?: RecallPosition;
}
export interface RecallAccess {
  allowed(scope: RecallScope, binding: RecallSessionBinding, tool?: RecallTool): boolean;
  activeClient(device: string): boolean;
  revision(): string;
  page(request: RecallRequest, after: RecallPosition | undefined, signal: AbortSignal): Promise<RecallPage | null>;
}

interface Grant {
  body: RecallGrant;
  binding: RecallSessionBinding;
  authorization: CommandEnvelope;
}

export const sameRecallSession = (left: RecallSessionBinding, right: RecallSessionBinding) =>
  left.thread === right.thread && left.session === right.session &&
  left.runtimeGen === right.runtimeGen && left.runtimeEpoch === right.runtimeEpoch;

const MAX_CURSORS = 128;
const MAX_CALLS = 4;
const CURSOR_TTL = 5 * 60_000;

/** This broker has only one caller and emits closed audit records before releasing any answer. */
export class RecallSession {
  private readonly grants = new Map<BroaderScope, Grant>();
  private readonly cursors = new Map<string, { binding: RecallSessionBinding; query: string; position: RecallPosition; expiresAt: number }>();
  private inFlight = 0;
  private readonly retired = new AbortController();

  constructor(
    private readonly access: RecallAccess,
    private readonly live: () => RecallSessionBinding | undefined,
    private readonly audit: (body: RecordBody) => void,
    private readonly now: () => number,
  ) {}

  retire(): void {
    this.retired.abort();
    this.grants.clear();
    this.cursors.clear();
  }

  sessionBinding(): RecallSessionBinding | undefined {
    if (!this.retired.signal.aborted) return this.live();
  }

  /** The command boundary has already verified the sealed body, client role and checkpoint. */
  grant(body: RecallGrant, authorization: CommandEnvelope, commit: () => void): void {
    const now = this.now();
    if (body.expiresAt <= now) throw new CommandError("expired");
    if (body.expiresAt - now > RECALL_TTL) throw new CommandError("invalid");
    const binding = this.sessionBinding();
    if (!binding) throw new CommandError("runtime_unavailable");
    if (body.thread !== binding.thread) throw new CommandError("not_target");
    if (body.runtimeEpoch !== binding.runtimeEpoch) throw new CommandError("stale_runtime");
    if (!this.access.allowed(body.scope, binding) || !this.access.activeClient(authorization.from)) throw new CommandError("denied");
    commit();
    this.grants.set(body.scope, { body, binding, authorization });
  }

  private denied(scope: RecallScope, binding: RecallSessionBinding, tool: RecallTool): RecallReason | undefined {
    if (!this.access.allowed(scope, binding, tool)) {
      if (scope !== "project") this.grants.delete(scope);
      return "denied";
    }
    if (scope === "project") return;
    const grant = this.grants.get(scope);
    if (!grant || !sameRecallSession(grant.binding, binding) || grant.body.expiresAt <= this.now() ||
        !this.access.activeClient(grant.authorization.from)) {
      this.grants.delete(scope);
      return "grant_required";
    }
  }

  private outcome(tool: RecallTool, scope: RecallScope | null, reason: RecallReason | undefined, text?: string) {
    try {
      this.audit({
        item: defaultNewId("itm"), kind: "notice", status: "completed", ts: this.now(),
        data: reason
          ? { code: "recall_denied", level: "warning", tool, scope, disposition: "denied", reason }
          : { code: "recall_audit", level: "info", tool, scope, disposition: "allowed" },
      });
    } catch {
      return recallDenial(reason ?? "unavailable");
    }
    return reason ? recallDenial(reason) : toolResult(text!);
  }

  async call(tool: RecallTool, args: unknown, current: () => RecallCallBinding | undefined, signal: AbortSignal) {
    const scope = recallScope(args);
    try {
      return await this.read(tool, args, scope, current, AbortSignal.any([signal, this.retired.signal]));
    } catch {
      return this.outcome(tool, scope, "unavailable");
    }
  }

  private async read(tool: RecallTool, args: unknown, scope: RecallScope | null, current: () => RecallCallBinding | undefined,
    signal: AbortSignal) {
    const binding = current();
    const fail = (reason: RecallReason) => this.outcome(tool, scope, reason);
    const live = () => {
      const actual = current();
      return !!binding && !!actual && actual.run === binding.run && sameRecallSession(binding, actual);
    };
    if (!binding || !live() || signal.aborted) return fail("stale_session");
    const request = scope && parseRecall(tool, args, scope);
    if (!request) return fail("invalid");
    const refusal = this.denied(request.scope, binding, tool);
    if (refusal) return fail(refusal);

    const query = request.tool === "bosun_thread_read" ? undefined : recallQueryBinding(request);
    let after: RecallPosition | undefined;
    if ("cursor" in request && request.cursor) {
      const cursor = this.cursors.get(request.cursor);
      if (!cursor || cursor.expiresAt <= this.now() || !sameRecallSession(cursor.binding, binding) || cursor.query !== query) {
        return fail("invalid");
      }
      after = cursor.position;
    }
    if (this.inFlight >= MAX_CALLS) return fail("unavailable");
    this.inFlight++;
    const revision = this.access.revision();
    let result: RecallPage | null;
    try {
      result = await this.access.page(request, after, signal);
    } catch {
      return fail(!live() || signal.aborted ? "stale_session" : this.denied(request.scope, binding, tool) ?? "unavailable");
    } finally {
      this.inFlight--;
    }
    if (!live() || signal.aborted) return fail("stale_session");
    const late = this.denied(request.scope, binding, tool);
    if (late) return fail(late);
    if (revision !== this.access.revision()) return fail("denied");
    if (!result) return fail("denied");

    let cursor: string | undefined;
    if (query && result.next) {
      cursor = crypto.randomUUID();
      for (const [id, entry] of this.cursors) if (entry.expiresAt <= this.now()) this.cursors.delete(id);
      if (this.cursors.size >= MAX_CURSORS) this.cursors.delete(this.cursors.keys().next().value!);
      this.cursors.set(cursor, { binding, query, position: result.next, expiresAt: this.now() + CURSOR_TTL });
    }
    const text = JSON.stringify({ untrusted: true, items: result.items,
      ...(cursor && { cursor }), ...(request.tool === "bosun_thread_read" && result.next && { nextStart: result.next.offset }) });
    if (Buffer.byteLength(JSON.stringify(toolResult(text))) > MAX_ENVELOPE_BYTES) {
      if (cursor) this.cursors.delete(cursor);
      return fail("unavailable");
    }
    return this.outcome(tool, scope, undefined, text);
  }
}
