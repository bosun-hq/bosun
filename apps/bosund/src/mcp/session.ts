import type { CommandEnvelope } from "@bosun/protocol";
import { defaultNewId } from "../adapters/types.ts";
import { CommandError } from "../commands.ts";
import type { ThreadWriter } from "../writer.ts";
import type { ManagedMcpRegistration, McpManagement } from "./management.ts";
import { computeMcpApprovalBind, mcpApprovalNative, type McpApprovalContext, type McpRisk } from "./rules.ts";

interface LiveSession {
  run: string;
  session: string;
  runtimeGen: string;
  runtimeEpoch?: number;
  readOnly: boolean;
  project?: string;
  workspace?: string;
  child?: boolean;
}

interface Pending {
  run: string;
  runtimeEpoch: number;
  item: string;
  context: McpApprovalContext;
  registration: ManagedMcpRegistration;
  signal: AbortSignal;
  end(status: "completed" | "declined" | "cancelled", by?: string, commit?: () => void, alreadyRecorded?: boolean, rule?: string): void;
}

export class McpSession {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly management: McpManagement,
    private readonly writer: ThreadWriter,
    private readonly thread: string,
    private readonly live: () => LiveSession | undefined,
    private readonly now: () => number,
  ) {}

  private risk(registration: ManagedMcpRegistration, tool: string): McpRisk | undefined {
    const current = this.management.registration(registration.id);
    if (!current || current.endpoint !== registration.endpoint || !current.enforcesRules || current.status === "disabled") return;
    const entry = current.tools.find(entry => entry.id === tool);
    return entry ? this.management.rules.effectiveRisk(current.id, tool, entry.metadataRisk) : "unclassified";
  }

  async allow(registration: ManagedMcpRegistration, tool: string, args: unknown, signal: AbortSignal): Promise<boolean> {
    const live = this.live();
    const risk = this.risk(registration, tool);
    if (signal.aborted || !live || !risk || (live.readOnly && risk !== "read")) return false;
    const binding = { ...live, thread: this.thread };
    const setting = live.child ? "ask" :
      this.management.rules.decision(registration.id, tool, risk, live.session, true, binding, this.management.target(registration));
    if (setting !== "ask") return setting === "allow";
    if (this.pending.size >= 16) return false;
    const request = defaultNewId("apr");
    const item = defaultNewId("itm");
    const scopes: McpApprovalContext["scopes"] = risk === "unclassified" || live.child ? ["once"] : [
      "once", "session", "machine",
      ...(live.project && live.workspace && this.management.projectWorkspace(live.project) === live.workspace ? ["project" as const] : []),
      ...(risk === "read" ? ["server_readonly" as const] : []),
    ];
    const choices = scopes.length === 1 ? ["approve_once", "decline"] : ["approve_once", "approve_session", "decline"];
    const context: McpApprovalContext = {
      request, thread: this.thread, server: registration.name, registration: registration.id,
      tool, risk, args, scopes, choices, runtimeGen: live.runtimeGen, session: live.session,
      ...(live.project && { project: live.project }), ...(live.workspace && { workspace: live.workspace }),
      native: { provider: "bosun", requestId: request },
    };
    const body = {
      item, kind: "approval_request", run: live.run,
      data: {
        request, type: "tool", action: { server: context.server, registration: registration.id, name: tool, risk, input: args },
        choices, scope: scopes, bind: computeMcpApprovalBind(context), runtimeGen: context.runtimeGen,
        ...(live.runtimeEpoch && { runtimeEpoch: live.runtimeEpoch }),
        native: mcpApprovalNative(context),
      },
    } as const;
    return new Promise<boolean>(resolve => {
      const end: Pending["end"] = (status, by, commit, alreadyRecorded, rule) => {
        if (!this.pending.delete(request)) return;
        signal.removeEventListener("abort", abort);
        try {
          if (!alreadyRecorded) this.writer.write({ ...body, status, ts: this.now(),
            data: { ...body.data, ...(by && { resolution: { by, at: this.now(), decision: status === "completed" ? "approve_once" : "decline", ...(rule && { rule }) } }),
              ...(status === "cancelled" && { reason: "aborted" }) },
          }, commit);
          resolve(status === "completed");
        } catch (error) {
          resolve(false);
          throw error;
        }
      };
      const abort = () => {
        try { end("cancelled"); } catch { /* Authorization is settled even if the writer closed. */ }
      };
      signal.addEventListener("abort", abort, { once: true });
      this.pending.set(request, { run: live.run, runtimeEpoch: live.runtimeEpoch ?? 0, item, context, registration, signal, end });
      try {
        const waiting = { ...body, status: "waiting" as const, ts: this.now() };
        const terminal = { ...waiting, data: { ...body.data,
          resolution: { at: waiting.ts, by: "x".repeat(128), decision: "approve_once", rule: "x".repeat(128) },
        } };
        if (this.writer.measure(terminal, true) > this.writer.maxBytes) throw new CommandError("too_large");
        this.writer.write(waiting);
      } catch {
        this.pending.delete(request);
        signal.removeEventListener("abort", abort);
        resolve(false);
      }
    });
  }

  resolve(body: Record<string, unknown>, envelope: CommandEnvelope, commit: (item: string) => void): boolean {
    const pending = typeof body.request === "string" ? this.pending.get(body.request) : undefined;
    if (!pending) return false;
    if (body.planHash !== undefined || body.mode !== undefined ||
        (body.feedback !== undefined && (body.decision !== "decline" || typeof body.feedback !== "string" ||
         body.feedback.length > 256 * 1024))) throw new CommandError("invalid");
    const { context } = pending;
    const live = this.live();
    if (pending.signal.aborted || !live || (live.runtimeEpoch ?? 0) !== pending.runtimeEpoch || live.run !== pending.run || live.runtimeGen !== context.runtimeGen || live.session !== context.session ||
        this.risk(pending.registration, context.tool) !== context.risk ||
        (live.readOnly && context.risk !== "read")) {
      pending.end("cancelled");
      throw new CommandError("bind_mismatch");
    }
    const allow = body.decision === "approve_once" || body.decision === "approve_session";
    if (allow && !live.child && this.management.rules.decision(context.registration, context.tool, context.risk, live.session, true,
        { ...live, thread: this.thread }, this.management.target(pending.registration)) === "deny") {
      pending.end("cancelled");
      throw new CommandError("denied");
    }
    const rule = this.management.rules.verifyApproval(context, envelope);
    pending.end(allow ? "completed" : "declined", envelope.from, () => {
      this.management.rules.approve(context, envelope, this.now());
      commit(pending.item);
    }, false, rule);
    return true;
  }

  cancel(run?: string, reason?: "runtime_switched"): void {
    for (const pending of this.pending.values()) {
      if (run && pending.run !== run) continue;
      try { pending.end("cancelled", undefined, undefined, reason === "runtime_switched"); } catch { /* The writer may have been retired. */ }
    }
  }
}
