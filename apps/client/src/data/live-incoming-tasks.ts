import { ProtocolError } from "@bosun/protocol";
import { CommandOutcomeError, type CommandClient } from "../commands/client";
import type { ClientIdentityPort } from "../identity";
import {
  currentIncomingTask, matchesIncomingTaskScope, type IncomingTask, type IncomingTaskEntry, type IncomingTaskFocus, type IncomingTaskSource,
  type TaskDecisionResult,
} from "./incoming-tasks";
import { object } from "./record-view";
import type { RecordProjection } from "./record-projection";

export class LiveIncomingTasks implements IncomingTaskSource {
  private readonly byThread = new Map<string, Awaited<ReturnType<RecordProjection["incomingTasks"]>>>();

  constructor(private readonly projection: Pick<RecordProjection, "incomingTasks" | "committedRecord" | "committedWriter">,
    private readonly identity: Pick<ClientIdentityPort, "status" | "deviceId" | "recordContext">,
    private readonly commands: Pick<CommandClient, "decideTask">, private readonly ready: (request: IncomingTask) => boolean,
    private readonly parentLive: (thread: string) => boolean) {}

  /** Read only threads followed via verified writer-bound grants. */
  async refresh(thread: string): Promise<boolean> {
    const batch = await this.projection.incomingTasks(thread);
    const had = this.byThread.has(thread);
    if (batch.length) this.byThread.set(thread, batch);
    else this.byThread.delete(thread);
    return had || batch.length > 0;
  }

  discardRevokedWriters(isRevoked: (thread: string) => boolean): void {
    for (const thread of this.byThread.keys()) if (isRevoked(thread)) this.byThread.delete(thread);
  }

  snapshot(): IncomingTaskEntry[] {
    return [...this.byThread.values()].flatMap(batch => batch.map(entry => {
      const authorized = entry.state === "pending" && !entry.request.unsupportedProfile && this.authorized(entry.request);
      // A decision on a request that names a profile, or on one of the machine itself, is never remembered (§8.6).
      const { profile, source, target } = entry.request;
      return { ...entry, canRemember: authorized && profile === undefined && source !== target, availability: !authorized ? "forbidden" :
        this.ready(entry.request) ? "ready" : "offline" };
    }));
  }

  focusReady(focus: IncomingTaskFocus): boolean {
    const { parentThread, itemId, source, target, task, attempt } = focus;
    if (!this.parentLive(parentThread) || this.projection.committedWriter(parentThread) !== source) return false;
    const record = this.projection.committedRecord(parentThread, itemId);
    return record?.kind === "task" && record.data.state === "pending_policy" && record.data.task === task &&
      record.data.attempt === attempt && object(record.data.target).machine === target;
  }

  async decide({ request, decision, remember, focus, stillViewing }: Parameters<IncomingTaskSource["decide"]>[0]): Promise<TaskDecisionResult> {
    // A render may lag a committed update. Refresh that stream, then verify its writer and scope again.
    await this.refresh(request.thread);
    const entry = currentIncomingTask(this.snapshot(), request);
    if ((stillViewing && !stillViewing()) || (focus && (!matchesIncomingTaskScope(request, focus) || !this.focusReady(focus)))) {
      return "not_sent";
    }
    if (entry?.availability !== "ready" || (remember && !entry.canRemember)) return "not_sent";
    // The profile signed is the one the current verified request names, and it must be the one the person was shown.
    const { target, task, attempt, request: id, spawnDigest, profile } = entry.request;
    if (profile !== request.profile || (profile !== undefined && remember)) return "not_sent";
    try {
      const value = await this.commands.decideTask({ target, task, attempt, request: id, spawnDigest, ...(profile !== undefined && { profile }) },
        decision, remember || undefined);
      if (value.outcome !== "accepted" || value.disposition !== "applied" || value.attempt !== attempt ||
          value.state !== (decision === "accept" ? "accepted" : "declined") ||
          typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
          (value.rememberSkipped !== undefined && value.rememberSkipped !== true) ||
          (value.rememberSkipped === true && !remember)) return "unknown";
      return value.rememberSkipped ? "remember_skipped" : "confirmed";
    } catch (error) {
      if (error instanceof CommandOutcomeError && error.result.outcome === "rejected") {
        if (["expired", "stale_task", "not_client", "fork", "invalid"].includes(error.result.reason)) return "stale";
      }
      if (error instanceof ProtocolError && error.code === "not_sent") return "not_sent";
      return "unknown";
    }
  }

  private authorized(request: IncomingTask): boolean {
    if (this.identity.status !== "ready") return false;
    try {
      const { keyring, list } = this.identity.recordContext(request.thread);
      if (keyring.writer !== request.target) return false;
      list.requireActive(this.identity.deviceId, "client");
      list.requireActive(request.target, "machine");
      list.requireActive(request.source, "machine");
      return true;
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      return false;
    }
  }
}
