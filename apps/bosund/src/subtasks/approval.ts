import { commandDigest, ProtocolError } from "@bosun/protocol";
import { computeBind, sameBind } from "../adapters/bind.ts";
import { defaultNewId } from "../adapters/types.ts";
import { CommandError, type CommandBody } from "../commands.ts";
import type { ThreadWriter } from "../writer.ts";
import { TASK_MCP_NAME, TaskToolError } from "./tools.ts";
import type { TaskCaller, TaskToolsHost } from "./tools.ts";

type Approve = Extract<CommandBody, { op: "approve" }>;
const choices = ["approve_once", "decline"];
const scope = ["once"];

function sanitizeActionEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const { childKey, attachments, ...visible } = entry;
  return {
    ...visible,
    ...(Object.hasOwn(visible, "model") ? { model: visible.model ?? null } : {}),
    ...(Array.isArray(attachments) && {
      attachments: attachments.map(item =>
        item && typeof item === "object"
          ? (({ fileKey: _key, ...attachment }) => attachment)(item as Record<string, unknown>)
          : item),
    }),
    ...(childKey && typeof childKey === "object" && "thread" in childKey
      ? { childThread: (childKey as { thread: unknown }).thread }
      : {}),
  };
}

/** A signed client decision approves one immutable action for the current runtime generation. */
export class TaskApproval {
  private readonly pending = new Map<string, (cmd: Approve, from: string, commit: () => void) => void>();

  constructor(
    private readonly writer: ThreadWriter,
    private readonly now: () => number,
    private readonly currentEpoch: () => number = () => 0,
  ) {}

  request: TaskToolsHost["authorize"] = (caller, tool, details, apply) => {
    if (caller.signal.aborted || !caller.current()) return Promise.resolve(false);
    const runtimeEpoch = this.currentEpoch();
    const request = defaultNewId("apr");
    const item = defaultNewId("itm");
    // Child thread and attachment keys are covered by the digest and never displayed in the card.
    const { childKey, attachments, tasks, ...visible } = details;
    const input = {
      ...visible, model: visible.model ?? null, digest: commandDigest(details),
      ...(Array.isArray(tasks) && {
        tasks: tasks.map(entry =>
          entry && typeof entry === "object" ? sanitizeActionEntry(entry as Record<string, unknown>) : entry),
      }),
      ...(Array.isArray(attachments) && { attachments: attachments.map(({ fileKey: _key, ...attachment }) => attachment) }),
      ...(childKey && typeof childKey === "object" && "thread" in childKey ? { childThread: childKey.thread } : {}),
    };
    const action = { server: TASK_MCP_NAME, name: tool, input };
    // A subtask that runs under a profile names it in the action, which the bind covers, and beside it for the card.
    const profile = typeof details.profile === "string" ? details.profile : undefined;
    const bind = computeBind({ request, type: "tool", action, choices, scope, native: null, runtimeGen: caller.runtimeGen });
    const record = {
      item, run: caller.run, kind: "approval_request" as const, status: "waiting" as const, ts: this.now(),
      data: { request, type: "tool", tool, action, choices, scope, bind, runtimeGen: caller.runtimeGen, native: null,
        ...(runtimeEpoch && { runtimeEpoch }), ...(profile !== undefined && { profile }) },
    };
    const resolved = { ...record, data: { ...record.data,
      resolution: { decision: "approve_once", by: "d".repeat(128), at: Number.MAX_SAFE_INTEGER },
    } };
    if (this.writer.measure(resolved, true) > this.writer.maxBytes) {
      return Promise.reject(new TaskToolError("too_large"));
    }
    return new Promise<boolean>((resolve, reject) => {
      const settle = (approved: boolean, from?: string, commit?: () => void) => {
        this.pending.delete(request);
        caller.signal.removeEventListener("abort", abort);
        if (!from && runtimeEpoch !== this.currentEpoch()) {
          resolve(false);
          return;
        }
        try {
          this.writer.write({
            ...record, ts: this.now(), status: from ? (approved ? "completed" : "declined") : "cancelled",
            data: { ...record.data, ...(from
              ? { resolution: { decision: approved ? "approve_once" : "decline", by: from, at: this.now() } }
              : { reason: caller.signal.reason === "turn_ended" ? "turn_ended" : "aborted" }) },
          }, commit && (() => {
            if (approved) apply(from);
            commit();
          }));
          resolve(approved);
        } catch (error) {
          reject(error);
          if (approved && (error instanceof TaskToolError || error instanceof ProtocolError || error instanceof CommandError)) {
            this.writer.write({ ...record, ts: this.now(), status: "cancelled",
              data: { ...record.data, reason: "superseded" } });
            throw new CommandError("bind_mismatch");
          }
          throw error;
        }
      };
      const abort = () => { try { settle(false); } catch { /* the awaiting caller receives the error */ } };
      this.pending.set(request, (cmd, from, commit) => {
        if (runtimeEpoch !== this.currentEpoch() || !sameBind(bind, cmd.bind) || !caller.current() || caller.signal.aborted ||
            (cmd.decision !== "approve_once" && cmd.decision !== "decline") ||
            (cmd.scope !== undefined && cmd.scope !== "once") ||
            cmd.mode !== undefined || cmd.planHash !== undefined || cmd.feedback !== undefined ||
            // An approval names exactly the card's profile, and a card without one takes none. A decline needs none.
            (cmd.profile !== undefined || (profile !== undefined && cmd.decision === "approve_once")) && cmd.profile !== profile) {
          throw new CommandError("bind_mismatch");
        }
        settle(cmd.decision === "approve_once", from, commit);
      });
      caller.signal.addEventListener("abort", abort, { once: true });
      try {
        this.writer.write(record);
      } catch (error) {
        this.pending.delete(request);
        caller.signal.removeEventListener("abort", abort);
        reject(error);
      }
    });
  };

  resolve(cmd: Approve, from: string, commit: () => void): boolean {
    const apply = this.pending.get(cmd.request);
    if (!apply) return false;
    apply(cmd, from, commit);
    return true;
  }
}
