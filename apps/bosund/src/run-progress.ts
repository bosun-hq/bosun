import {
  mergeRunProgress, parseRunProgress, progressEnd, progressTerminal, progressTime,
  RUN_PROGRESS_BLOCKERS, RUN_PROGRESS_MAX_CHILDREN,
  type ChildProgressStatus, type ProgressTerminal, type RecordBody, type RunProgressData, type WaitingFor,
} from "@bosun/protocol";
import type { DaemonStore } from "./store.ts";
import type { ThreadWriter } from "./writer.ts";

export type ChildObservation = {
  session: string;
  generation: string;
  run?: string;
  /** Provider identities used locally for correlation only. */
  nativeId?: string;
  spawnId?: string;
  at: number;
  existingOnly?: boolean;
} & (
  | { type: "subagent"; status: ChildProgressStatus; childItem?: string }
  | { type: "background"; status: "running" | "completed"; name: "Background command" | "Monitor" }
);

const blockerKinds = Object.keys(RUN_PROGRESS_BLOCKERS) as (keyof typeof RUN_PROGRESS_BLOCKERS)[];
export const affectsRunProgress = (body: RecordBody) => body.kind === "run" ||
  (!!body.run && Object.hasOwn(RUN_PROGRESS_BLOCKERS, body.kind));

export class ThreadRunProgress {
  constructor(private readonly writer: ThreadWriter, private readonly store: DaemonStore) {}
  private get thread() { return this.writer.thread; }

  private entries(run: string) {
    return this.store.runItems(this.thread, run, "run_progress");
  }

  private turn(run: string) {
    return this.entries(run).find(body => body.data.type === "turn");
  }

  private waitingFor(run: string): WaitingFor | undefined {
    const kind = blockerKinds.find(kind => this.store.runItems(this.thread, run, kind, "waiting").length > 0);
    return kind && RUN_PROGRESS_BLOCKERS[kind];
  }

  before(body: RecordBody) {
    if (body.kind !== "run" || !progressTerminal(body.status)) return;
    this.endRun(body.item, body.status, progressTime(body.data.endedAt) ? body.data.endedAt : body.ts);
  }

  after(body: RecordBody, previous: RecordBody | null) {
    const run = body.kind === "run" ? body.item : body.run;
    if (!run) return;
    if (body.kind !== "run" && body.status !== "waiting" && previous?.status !== "waiting") return;
    const canonical = body.kind === "run" ? body : this.store.item(this.thread, run);
    if (canonical?.kind !== "run" || (canonical.status !== "running" && canonical.status !== "waiting")) return;
    const existing = this.turn(run);
    if (existing && progressTerminal(existing.status)) return;
    const startedAt = existing?.data.startedAt ?? canonical.data.startedAt;
    if (!progressTime(startedAt)) return;
    const waitingFor = this.waitingFor(run);
    const status = waitingFor ? "waiting" : "running";
    if (existing?.status === status && existing.data.waitingFor === waitingFor) return;
    this.writer.writeProgress({
      item: existing?.item ?? `itm_${crypto.randomUUID()}`, run, kind: "run_progress", ts: existing ? body.ts : startedAt, status,
      data: { type: "turn", startedAt, ...(waitingFor && { waitingFor }) },
    });
  }

  private end(body: RecordBody, data: RunProgressData, status: ProgressTerminal, at: number) {
    const endedAt = progressEnd(data, at);
    const terminal = data.type === "turn" ? { type: "turn", startedAt: data.startedAt, endedAt } : { ...data, endedAt };
    this.writer.writeProgress({ ...body, status, ts: endedAt, data: terminal });
  }

  private endRun(run: string, status: ProgressTerminal, at: number) {
    for (const body of this.entries(run)) {
      if (progressTerminal(body.status)) continue;
      const data = parseRunProgress(body);
      if (data) this.end(body, data, data.type === "turn" ? status : "interrupted", at);
    }
  }

  recover(now: number): boolean {
    let interrupted = false;
    const runs = new Set(
      ["pending", "running", "waiting"].flatMap(status => this.store.items(this.thread, "run_progress", status))
        .flatMap(body => body.run ? [body.run] : []),
    );
    for (const run of runs) {
      const canonical = this.store.item(this.thread, run);
      this.writer.atomic(() => {
        if (canonical?.kind === "run") {
          if (progressTerminal(canonical.status)) {
            this.endRun(run, canonical.status, progressTime(canonical.data.endedAt) ? canonical.data.endedAt : canonical.ts);
          } else {
            const startedAt = canonical.data.startedAt;
            const endedAt = Math.max(progressTime(startedAt) ? startedAt : 0, now);
            this.writer.write({
              ...canonical, status: "interrupted", ts: endedAt, data: { ...canonical.data, endedAt, reason: "server_restarted" },
            });
            interrupted = true;
          }
        } else {
          this.endRun(run, "interrupted", now);
        }
      });
    }
    return interrupted;
  }

  observe(event: ChildObservation) {
    const { generation, session, type, nativeId, spawnId, at } = event;
    if (!session || !generation || !progressTime(at) || session.length > 512 || generation.length > 512) return;
    const aliases = [["native", nativeId], ["spawn", spawnId]] as const;
    if (aliases.some(([, id]) => id !== undefined && (typeof id !== "string" || !id || id.length > 512))) return;
    const keys = aliases.flatMap(([role, id]) => id === undefined ? [] : [{
      role, key: new Bun.CryptoHasher("sha256").update(JSON.stringify([generation, session, type, role, id])).digest("hex"),
    }]);
    if (!keys.length) return;
    const matches = new Set(keys.flatMap(({ key }) => this.store.progressAlias(this.thread, key) ?? []));
    if (matches.size > 1) return; // Conflicting aliases must not merge two existing children.
    const item = matches.values().next().value;
    if (item && keys.some(({ role, key }) => {
      const existing = this.store.progressAliasForRole(this.thread, item, role);
      return existing !== undefined && existing !== key;
    })) return; // A spawn identity cannot be rebound to another native child, or vice versa.
    const previous = item ? this.store.item(this.thread, item) : null;
    const origin = previous?.run ?? event.run;
    if (!origin) return;
    const canonical = this.store.item(this.thread, origin);
    if (!previous) {
      if (event.existingOnly || canonical?.kind !== "run" || !this.turn(origin) ||
          (canonical.status !== "running" && canonical.status !== "waiting")) return;
      if (this.entries(origin).filter(body => body.data.type !== "turn").length >= RUN_PROGRESS_MAX_CHILDREN) return;
    }
    const before = previous && parseRunProgress(previous);
    if (previous && (!before || before.type !== type)) return;
    // A terminal event from the provider may fill metadata on an interrupted item but cannot reopen it.
    const endedAt = progressTerminal(event.status) ? { endedAt: at } : {};
    let data: RunProgressData;
    if (type === "background") {
      if (event.status !== "running" && before?.type !== "background") return;
      data = { type, name: event.name, startedAt: before?.startedAt ?? at, ...endedAt };
    } else {
      const verifiedLink = event.childItem && this.store.item(this.thread, event.childItem)?.kind === "subagent";
      data = { type, title: "Subagent", ...endedAt,
        ...(event.status === "pending" && { spawnedAt: at }),
        ...(event.status === "running" && { startedAt: at }),
        ...(verifiedLink && { childItem: event.childItem }),
      };
    }
    if (data.endedAt !== undefined) data.endedAt = progressEnd(data, at);
    const next = { status: event.status, data };
    const version = previous && before ? mergeRunProgress({ status: previous.status, data: before }, next) : next;
    const id = item ?? `itm_${crypto.randomUUID()}`;
    const body = { ...version, item: id, kind: "run_progress" as const, run: origin, ts: at };
    const normalized = parseRunProgress(body);
    if (!normalized) return;
    this.writer.atomic(() => {
      const changed = !previous || previous.status !== version.status || JSON.stringify(before) !== JSON.stringify(normalized);
      if (changed && !this.writer.writeProgress(body)) return;
      for (const { key, role } of keys) this.store.setProgressAlias(this.thread, key, id, role);
    });
  }
}
