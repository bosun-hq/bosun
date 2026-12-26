// Plans, decisions, status watches, webhooks, timers and shared browsers live on the machines. Both clients list and change
// them with the same signed commands. How a command travels is up to each client.
import { ProtocolError } from "@bosun/protocol";
import type {
  BrowserShareSessionRecord,
  BrowserTab,
  ChildDecisionRecord,
  CreateBrowserShareInput,
  CreateWebhookInput,
  DeliveryWatchRecord,
  IngestWebhookInput,
  PlanConfirmOutcomeRecord,
  PlanLifecycleRecord,
  PlanWorkItemRecord,
  ScheduleWakeInput,
  SubmitDeliveryWatchEventInput,
  WakeJobRecord,
  WatchEventOutcomeRecord,
  WebhookBindingRecord,
  WebhookIngestOutcomeRecord,
  WebhookIngestResultRecord,
} from "./automation.ts";
import type { Machine, MachineId, PermissionMode, ThreadId } from "./types.ts";

export abstract class MachineAutomation {
  private readonly wakeJobsByMachine = new Map<MachineId, WakeJobRecord[]>();
  private readonly webhooksByMachine = new Map<MachineId, WebhookBindingRecord[]>();
  private readonly plansByMachine = new Map<MachineId, PlanLifecycleRecord[]>();
  private readonly decisionsByMachine = new Map<MachineId, ChildDecisionRecord[]>();
  private readonly watchesByMachine = new Map<MachineId, DeliveryWatchRecord[]>();
  private readonly browserTabsByMachine = new Map<MachineId, BrowserTab[]>();
  private readonly browserSharesByMachine = new Map<MachineId, BrowserShareSessionRecord[]>();
  private readonly wakeOwnerMachine = new Map<string, MachineId>();
  private readonly webhookOwnerMachine = new Map<string, MachineId>();
  private readonly planOwnerMachine = new Map<string, MachineId>();
  private readonly decisionOwnerMachine = new Map<string, MachineId>();
  private readonly watchOwnerMachine = new Map<string, MachineId>();
  private readonly browserShareOwnerMachine = new Map<string, MachineId>();
  private readonly planConfirmationsById = new Map<string, PlanConfirmOutcomeRecord>();
  private readonly watchOutcomesById = new Map<string, WatchEventOutcomeRecord>();
  private automationConnectionEpoch = 0;
  private readonly automationHydratedEpoch = new Map<MachineId, number>();
  private readonly automationHydrationInFlight = new Set<MachineId>();
  private readonly wakeRefreshInFlight = new Map<MachineId, Promise<void>>();
  private readonly wakeMutationGenByMachine = new Map<MachineId, number>();

  abstract machines(): Machine[];
  /** The session is open and knows the account's devices. */
  protected abstract get automationReady(): boolean;
  protected abstract get automationOnline(): boolean;
  /** Whether it is a machine of the account that was not removed. */
  protected abstract isAutomationMachine(id: MachineId): boolean;
  /** The machine that a known thread runs on. */
  protected abstract automationWriter(threadId: ThreadId): MachineId | undefined;
  /** Resolves to the machine's answer. */
  protected abstract sendAutomation(
    machineId: MachineId, body: { op: string; [k: string]: unknown }, threadId?: ThreadId, options?: { persistOutbox?: boolean },
  ): Promise<Record<string, unknown>>;
  protected abstract automationChanged(): void;
  /** The app's core keeps the timers itself. */
  protected readonly listsWakes: boolean = true;

  protected clearAllAutomationCaches(): void {
    this.wakeJobsByMachine.clear();
    this.webhooksByMachine.clear();
    this.plansByMachine.clear();
    this.decisionsByMachine.clear();
    this.watchesByMachine.clear();
    this.browserSharesByMachine.clear();
    this.browserTabsByMachine.clear();
    this.wakeOwnerMachine.clear();
    this.webhookOwnerMachine.clear();
    this.planOwnerMachine.clear();
    this.decisionOwnerMachine.clear();
    this.watchOwnerMachine.clear();
    this.browserShareOwnerMachine.clear();
    this.planConfirmationsById.clear();
    this.watchOutcomesById.clear();
    this.automationHydratedEpoch.clear();
    this.automationHydrationInFlight.clear();
    this.wakeRefreshInFlight.clear();
    this.wakeMutationGenByMachine.clear();
  }

  protected pruneInactiveAutomationMachines(): void {
    let changed = false;
    const allMaps: Array<[Map<MachineId, Array<{ id: string }>>, Map<string, MachineId>]> = [
      [this.wakeJobsByMachine as Map<MachineId, Array<{ id: string }>>, this.wakeOwnerMachine],
      [this.webhooksByMachine as Map<MachineId, Array<{ id: string }>>, this.webhookOwnerMachine],
      [this.plansByMachine as Map<MachineId, Array<{ id: string }>>, this.planOwnerMachine],
      [this.decisionsByMachine as Map<MachineId, Array<{ id: string }>>, this.decisionOwnerMachine],
      [this.watchesByMachine as Map<MachineId, Array<{ id: string }>>, this.watchOwnerMachine],
      [this.browserSharesByMachine as Map<MachineId, Array<{ id: string }>>, this.browserShareOwnerMachine],
    ];
    for (const [byMachine, ownerMap] of allMaps) {
      for (const [machineId, items] of [...byMachine.entries()]) {
        if (!this.isAutomationMachine(machineId)) {
          byMachine.delete(machineId);
          for (const item of items) {
            if (ownerMap.get(item.id) === machineId) {
              ownerMap.delete(item.id);
            }
          }
          this.automationHydratedEpoch.delete(machineId);
          this.wakeMutationGenByMachine.delete(machineId);
          changed = true;
        }
      }
    }
    if (changed) this.automationChanged();
  }

  protected isRecordObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  private requireAckRecord<T extends { id: string }>(
    result: Record<string, unknown>,
    field: string,
    op: string,
  ): T {
    const raw = result[field];
    if (!this.isRecordObject(raw) || typeof raw.id !== "string" || raw.id.trim().length === 0) {
      throw new ProtocolError("invalid_ack", `${op} 确认响应缺少有效的 ${field} 记录`);
    }
    return raw as unknown as T;
  }

  private requireAckRecordArray<T extends { id: string }>(
    result: Record<string, unknown>,
    field: string,
    op: string,
  ): T[] {
    const raw = result[field];
    if (!Array.isArray(raw)) {
      throw new ProtocolError("invalid_ack", `${op} 确认响应缺少有效的 ${field} 列表`);
    }
    for (const item of raw) {
      if (!this.isRecordObject(item) || typeof item.id !== "string" || item.id.trim().length === 0) {
        throw new ProtocolError("invalid_ack", `${op} 确认响应中的 ${field} 包含无效记录`);
      }
    }
    return raw as unknown as T[];
  }

  private requireAckDeleted(result: Record<string, unknown>, op: string): void {
    if (result.deleted !== true) {
      throw new ProtocolError("invalid_ack", `${op} 确认响应未确认删除成功`);
    }
  }

  private parsePlanConfirmationOutcome(
    result: Record<string, unknown>,
  ): PlanConfirmOutcomeRecord {
    const rawConf = result.confirmation;
    if (!this.isRecordObject(rawConf)) {
      throw new ProtocolError("invalid_ack", "plan_lifecycle_confirm 确认响应缺少 confirmation 字段");
    }
    if (typeof rawConf.executed !== "boolean") {
      throw new ProtocolError("invalid_ack", "plan_lifecycle_confirm 的 confirmation.executed 必须为布尔值");
    }
    if (typeof rawConf.confirmationDigest !== "string" || !rawConf.confirmationDigest.trim()) {
      throw new ProtocolError("invalid_ack", "plan_lifecycle_confirm 缺少 confirmationDigest");
    }
    const plan = this.requireAckRecord<PlanLifecycleRecord>(
      { plan: result.plan ?? rawConf.plan },
      "plan",
      "plan_lifecycle_confirm",
    );
    if (this.isRecordObject(rawConf.plan) && typeof rawConf.plan.id === "string" && rawConf.plan.id !== plan.id) {
      throw new ProtocolError("invalid_ack", "plan_lifecycle_confirm 的 plan 与 confirmation.plan 不一致");
    }
    return {
      plan,
      executed: rawConf.executed,
      confirmationDigest: rawConf.confirmationDigest,
    };
  }

  private parseWatchEventOutcome(raw: unknown, op: string): WatchEventOutcomeRecord {
    if (!this.isRecordObject(raw) || typeof raw.action !== "string") {
      throw new ProtocolError("invalid_ack", `${op} 确认响应缺少有效的 watchOutcome`);
    }
    const action = raw.action;
    if (action === "still_waiting") {
      const watch = this.requireAckRecord<DeliveryWatchRecord>(raw, "watch", op);
      const rawRetry = raw.retryAfterMs !== undefined ? raw.retryAfterMs : raw.retry_after_ms;
      const retryAfterMs =
        rawRetry === undefined || rawRetry === null || typeof rawRetry === "number"
          ? (rawRetry as number | null | undefined)
          : undefined;
      return { action, watch, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    }
    if (action === "continue_once") {
      const watch = this.requireAckRecord<DeliveryWatchRecord>(raw, "watch", op);
      if (typeof raw.passed !== "boolean") {
        throw new ProtocolError("invalid_ack", `${op} 的 watchOutcome.passed 必须为布尔值`);
      }
      if (!this.isRecordObject(raw.authority)) {
        throw new ProtocolError("invalid_ack", `${op} 的 watchOutcome 缺少 authority`);
      }
      return {
        action,
        watch,
        passed: raw.passed,
        authority: raw.authority as unknown as DeliveryWatchRecord["authority"],
      };
    }
    if (action === "ignored_stale_commit") {
      const expectedCommit = raw.expectedCommit ?? raw.expected_commit;
      const receivedCommit = raw.receivedCommit ?? raw.received_commit;
      if (typeof expectedCommit !== "string" || typeof receivedCommit !== "string") {
        throw new ProtocolError("invalid_ack", `${op} 的 watchOutcome 缺少提交哈希比对字段`);
      }
      return { action, expectedCommit, receivedCommit };
    }
    if (action === "ignored_mismatch") {
      if (typeof raw.reason !== "string") {
        throw new ProtocolError("invalid_ack", `${op} 的 watchOutcome 缺少不匹配原因`);
      }
      return { action, reason: raw.reason };
    }
    if (action === "ignored_duplicate" || action === "ignored_cancelled") {
      const watch = this.requireAckRecord<DeliveryWatchRecord>(raw, "watch", op);
      return { action, watch };
    }
    throw new ProtocolError("invalid_ack", `${op} 返回了未知的 watchOutcome.action: ${action}`);
  }

  private applyWatchOutcome(
    target: MachineId,
    watchIdHint: string | undefined,
    outcome: WatchEventOutcomeRecord,
  ): void {
    if ("watch" in outcome) {
      this.upsertMachineRecord(this.watchesByMachine, this.watchOwnerMachine, target, outcome.watch);
      this.watchOutcomesById.set(outcome.watch.id, outcome);
      if (outcome.action === "continue_once" && outcome.watch.planId) {
        // Refresh plan slice in background because daemon synced watch outcome into the linked Plan.
        void this.sendAutomation(target, { op: "plan_lifecycle_list" })
          .then(result => {
            const plans = this.requireAckRecordArray<PlanLifecycleRecord>(result, "plans", "plan_lifecycle_list");
            this.replaceMachineSlice(this.plansByMachine, this.planOwnerMachine, target, plans);
            this.automationChanged();
          })
          .catch(() => {
            // Non-fatal; explicit refreshAutomation can reconcile later.
          });
      }
    } else if (watchIdHint) {
      this.watchOutcomesById.set(watchIdHint, outcome);
    }
  }

  private assertActiveTargetMachine(machineId: MachineId | undefined, context: string): MachineId {
    if (!machineId || typeof machineId !== "string" || !machineId.trim() || !this.isAutomationMachine(machineId)) {
      throw new ProtocolError("unknown_target_machine", `无法将 ${context} 路由到未知或未激活的机器`);
    }
    return machineId;
  }

  private resolveAuthoritativeTarget(
    entityKind: string,
    id: string,
    ownerMap: Map<string, MachineId>,
    fallbackThreadId?: ThreadId,
  ): MachineId {
    const owned = ownerMap.get(id);
    if (owned && this.isAutomationMachine(owned)) {
      return owned;
    }
    const writer = fallbackThreadId && this.automationWriter(fallbackThreadId);
    if (writer && this.isAutomationMachine(writer)) return writer;
    throw new ProtocolError(
      "unknown_target_machine",
      `无法确定 ${entityKind}（${id}）所属的执行机器，请先同步机器自动化状态`,
    );
  }

  private replaceMachineSlice<T extends { id: string }>(
    byMachine: Map<MachineId, T[]>,
    ownerMap: Map<string, MachineId>,
    machineId: MachineId,
    records: T[],
  ): void {
    const prev = byMachine.get(machineId) ?? [];
    for (const item of prev) {
      if (ownerMap.get(item.id) === machineId) {
        ownerMap.delete(item.id);
      }
    }
    const copy = records.map(r => ({ ...r }));
    byMachine.set(machineId, copy);
    for (const item of copy) {
      ownerMap.set(item.id, machineId);
    }
  }

  private upsertMachineRecord<T extends { id: string }>(
    byMachine: Map<MachineId, T[]>,
    ownerMap: Map<string, MachineId>,
    machineId: MachineId,
    record: T,
  ): void {
    const current = byMachine.get(machineId) ?? [];
    const next = [{ ...record }, ...current.filter(item => item.id !== record.id)];
    byMachine.set(machineId, next);
    ownerMap.set(record.id, machineId);
  }

  private removeMachineRecord<T extends { id: string }>(
    byMachine: Map<MachineId, T[]>,
    ownerMap: Map<string, MachineId>,
    machineId: MachineId,
    id: string,
  ): void {
    const current = byMachine.get(machineId);
    if (current) {
      byMachine.set(machineId, current.filter(item => item.id !== id));
    }
    if (ownerMap.get(id) === machineId) {
      ownerMap.delete(id);
    }
  }

  private findOwnedRecord<T extends { id: string }>(
    byMachine: Map<MachineId, T[]>,
    ownerMap: Map<string, MachineId>,
    id: string,
  ): { machineId: MachineId; record: T } | undefined {
    const machineId = ownerMap.get(id);
    if (!machineId) return undefined;
    const record = (byMachine.get(machineId) ?? []).find(item => item.id === id);
    return record ? { machineId, record } : undefined;
  }

  private flattenMachineRecords<T>(byMachine: Map<MachineId, T[]>): T[] {
    const out: T[] = [];
    for (const items of byMachine.values()) {
      for (const item of items) {
        out.push(item);
      }
    }
    return out;
  }

  protected startAutomationConnection(): void {
    this.automationConnectionEpoch += 1;
    this.automationHydratedEpoch.clear();
    this.automationHydrationInFlight.clear();
  }

  /** The next time it is asked again. */
  protected forgetAutomationState(machineId: MachineId): void {
    this.automationHydratedEpoch.delete(machineId);
  }

  protected scheduleMachineAutomationHydration(machineId: MachineId): void {
    if (!this.automationReady) return;
    if (!this.isAutomationMachine(machineId)) return;
    const epoch = this.automationConnectionEpoch;
    if (this.automationHydratedEpoch.get(machineId) === epoch) return;
    if (this.automationHydrationInFlight.has(machineId)) return;
    this.automationHydrationInFlight.add(machineId);
    void this.hydrateSingleMachineAutomation(machineId, epoch, false).finally(() => {
      this.automationHydrationInFlight.delete(machineId);
    });
  }

  private bumpWakeMutationGen(machineId: MachineId): void {
    this.wakeMutationGenByMachine.set(machineId, (this.wakeMutationGenByMachine.get(machineId) ?? 0) + 1);
  }

  private async hydrateSingleMachineAutomation(
    machineId: MachineId,
    epoch: number,
    strict: boolean,
  ): Promise<void> {
    if (!this.automationReady || !this.isAutomationMachine(machineId)) return;
    const wakeStartGen = this.wakeMutationGenByMachine.get(machineId) ?? 0;
    const queries: Array<{
      op: string;
      field: string;
      apply: (rows: Array<{ id: string }>, result: Record<string, unknown>) => void;
    }> = [
      {
        op: "wake_list",
        field: "jobs",
        apply: rows => {
          if ((this.wakeMutationGenByMachine.get(machineId) ?? 0) !== wakeStartGen) return;
          this.replaceMachineSlice(this.wakeJobsByMachine, this.wakeOwnerMachine, machineId, rows as WakeJobRecord[]);
        },
      },
      {
        op: "webhook_list",
        field: "webhooks",
        apply: rows => this.replaceMachineSlice(this.webhooksByMachine, this.webhookOwnerMachine, machineId, rows as WebhookBindingRecord[]),
      },
      {
        op: "plan_lifecycle_list",
        field: "plans",
        apply: rows => this.replaceMachineSlice(this.plansByMachine, this.planOwnerMachine, machineId, rows as PlanLifecycleRecord[]),
      },
      {
        op: "child_decision_list",
        field: "decisions",
        apply: rows => this.replaceMachineSlice(this.decisionsByMachine, this.decisionOwnerMachine, machineId, rows as ChildDecisionRecord[]),
      },
      {
        op: "delivery_watch_list",
        field: "watches",
        apply: rows => this.replaceMachineSlice(this.watchesByMachine, this.watchOwnerMachine, machineId, rows as DeliveryWatchRecord[]),
      },
      {
        op: "browser_share_list",
        field: "sessions",
        apply: (rows, { tabs }) => {
          this.replaceMachineSlice(this.browserSharesByMachine, this.browserShareOwnerMachine, machineId, rows as BrowserShareSessionRecord[]);
          this.browserTabsByMachine.set(machineId, Array.isArray(tabs) ? tabs as BrowserTab[] : []);
        },
      },
    ];

    if (!this.listsWakes) queries.shift();

    let anyUpdated = false;
    let anySucceeded = false;
    const results = await Promise.all(
      queries.map(async q => {
        try {
          const result = await this.sendAutomation(
            machineId,
            { op: q.op },
            undefined,
            { persistOutbox: false },
          );
          const rows = this.requireAckRecordArray<{ id: string }>(result, q.field, q.op);
          return { ok: true as const, q, rows, result };
        } catch (err) {
          return { ok: false as const, q, err };
        }
      }),
    );

    if (!this.automationReady || this.automationConnectionEpoch !== epoch) return;

    for (const entry of results) {
      if (entry.ok) {
        entry.q.apply(entry.rows, entry.result);
        anyUpdated = true;
        anySucceeded = true;
      } else if (strict) {
        throw entry.err;
      }
    }

    if (anySucceeded) {
      this.automationHydratedEpoch.set(machineId, epoch);
    }
    if (anyUpdated) {
      this.automationChanged();
    }
  }

  /**
   * Explicitly refreshes authoritative automation lists (`wake`, `webhook`, `plan`,
   * `child_decision`, `delivery_watch`, `browser_share`) from `machineId` (or all
   * currently online active machines when omitted).
   */
  async refreshAutomation(machineId?: MachineId): Promise<void> {
    if (machineId !== undefined) {
      const target = this.assertActiveTargetMachine(machineId, "refreshAutomation");
      await this.hydrateSingleMachineAutomation(target, this.automationConnectionEpoch, true);
      return;
    }
    const targets = this.machines()
      .filter(m => m.online && this.isAutomationMachine(m.id))
      .map(m => m.id);
    await Promise.all(
      targets.map(id => this.hydrateSingleMachineAutomation(id, this.automationConnectionEpoch, true)),
    );
  }

  wakeJobs(): WakeJobRecord[] {
    return this.flattenMachineRecords(this.wakeJobsByMachine);
  }

  private refreshSingleMachineWakeJobs(machineId: MachineId): Promise<void> {
    if (!this.automationReady || !this.automationOnline) {
      return Promise.resolve();
    }
    if (!this.isAutomationMachine(machineId) || !this.machines().some(m => m.id === machineId && m.online)) {
      return Promise.resolve();
    }
    const existing = this.wakeRefreshInFlight.get(machineId);
    if (existing) return existing;
    if (this.automationHydrationInFlight.has(machineId)) {
      return Promise.resolve();
    }

    const epoch = this.automationConnectionEpoch;
    const startMutGen = this.wakeMutationGenByMachine.get(machineId) ?? 0;
    const task = (async () => {
      const result = await this.sendAutomation(
        machineId,
        { op: "wake_list" },
        undefined,
        { persistOutbox: false },
      );
      const rows = this.requireAckRecordArray<WakeJobRecord>(result, "jobs", "wake_list");
      if (!this.automationReady || this.automationConnectionEpoch !== epoch || !this.isAutomationMachine(machineId)) {
        return;
      }
      if ((this.wakeMutationGenByMachine.get(machineId) ?? 0) !== startMutGen) {
        return;
      }
      const prevJson = JSON.stringify(this.wakeJobsByMachine.get(machineId) ?? []);
      this.replaceMachineSlice(this.wakeJobsByMachine, this.wakeOwnerMachine, machineId, rows);
      const nextJson = JSON.stringify(this.wakeJobsByMachine.get(machineId) ?? []);
      if (prevJson !== nextJson) {
        this.automationChanged();
      }
    })();

    this.wakeRefreshInFlight.set(machineId, task);
    return task.finally(() => {
      if (this.wakeRefreshInFlight.get(machineId) === task) {
        this.wakeRefreshInFlight.delete(machineId);
      }
    });
  }

  /**
   * Reconciles authoritative Wake jobs via read-only `wake_list` only (`persistOutbox: false`).
   * Coalesces concurrent refreshes per machine, never refreshes unrelated automation lists,
   * never enqueues persistent outbox records, and never runs local Wake execution.
   */
  async refreshWakeJobs(machineId?: MachineId): Promise<void> {
    if (!this.automationReady || !this.automationOnline) {
      return;
    }
    if (machineId !== undefined) {
      await this.refreshSingleMachineWakeJobs(machineId);
      return;
    }
    const targets = this.machines()
      .filter(m => m.online && this.isAutomationMachine(m.id))
      .map(m => m.id);
    if (targets.length === 0) return;
    await Promise.allSettled(targets.map(id => this.refreshSingleMachineWakeJobs(id)));
  }

  async scheduleWake(input: ScheduleWakeInput): Promise<WakeJobRecord> {
    const target = this.assertActiveTargetMachine(input.machineId, "wake_schedule");
    const result = await this.sendAutomation(
      target,
      {
        op: "wake_schedule",
        thread: input.threadId,
        machineId: target,
        title: input.title,
        kind: input.kind,
        ...(input.action ? { action: input.action } : {}),
        ...(input.continuationPrompt ? { continuationPrompt: input.continuationPrompt } : {}),
        timezone: input.timezone,
        ...(input.runAtMs !== undefined ? { runAtMs: input.runAtMs } : {}),
        ...(input.delayMs !== undefined ? { delayMs: input.delayMs } : {}),
        ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
        ...(input.cronExpr ? { cronExpr: input.cronExpr } : {}),
        ...(input.misfirePolicy ? { misfirePolicy: input.misfirePolicy } : {}),
        ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
        ...(input.minIntervalMs !== undefined ? { minIntervalMs: input.minIntervalMs } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
      },
      input.threadId,
    );
    const job = this.requireAckRecord<WakeJobRecord>(result, "job", "wake_schedule");
    this.bumpWakeMutationGen(target);
    this.upsertMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, job);
    this.automationChanged();
    return job;
  }

  async pauseWake(jobId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, jobId);
    const target = this.resolveAuthoritativeTarget("定时唤醒", jobId, this.wakeOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(target, { op: "wake_pause", jobId }, owned?.record.threadId);
    const job = this.requireAckRecord<WakeJobRecord>(result, "job", "wake_pause");
    this.bumpWakeMutationGen(target);
    this.upsertMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, job);
    this.automationChanged();
  }

  async resumeWake(jobId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, jobId);
    const target = this.resolveAuthoritativeTarget("定时唤醒", jobId, this.wakeOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(target, { op: "wake_resume", jobId }, owned?.record.threadId);
    const job = this.requireAckRecord<WakeJobRecord>(result, "job", "wake_resume");
    this.bumpWakeMutationGen(target);
    this.upsertMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, job);
    this.automationChanged();
  }

  async cancelWake(jobId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, jobId);
    const target = this.resolveAuthoritativeTarget("定时唤醒", jobId, this.wakeOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(target, { op: "wake_cancel", jobId }, owned?.record.threadId);
    const job = this.requireAckRecord<WakeJobRecord>(result, "job", "wake_cancel");
    this.bumpWakeMutationGen(target);
    this.upsertMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, job);
    this.automationChanged();
  }

  async deleteWake(jobId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, jobId);
    const target = this.resolveAuthoritativeTarget("定时唤醒", jobId, this.wakeOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(target, { op: "wake_delete", jobId }, owned?.record.threadId);
    this.requireAckDeleted(result, "wake_delete");
    this.bumpWakeMutationGen(target);
    this.removeMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, jobId);
    this.automationChanged();
  }

  webhookBindings(): WebhookBindingRecord[] {
    return this.flattenMachineRecords(this.webhooksByMachine);
  }

  async createWebhook(input: CreateWebhookInput): Promise<WebhookBindingRecord> {
    const target = this.assertActiveTargetMachine(input.machineId, "webhook_create");
    const result = await this.sendAutomation(
      target,
      {
        op: "webhook_create",
        thread: input.threadId,
        name: input.name,
        secret: input.secret,
        allowedEvents: input.allowedEvents,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        ...(input.rateLimitPerMin !== undefined ? { rateLimitPerMin: input.rateLimitPerMin } : {}),
      },
      input.threadId,
    );
    const binding = this.requireAckRecord<WebhookBindingRecord>(result, "webhook", "webhook_create");
    this.upsertMachineRecord(this.webhooksByMachine, this.webhookOwnerMachine, target, binding);
    this.automationChanged();
    return binding;
  }

  async ingestWebhook(input: IngestWebhookInput): Promise<WebhookIngestOutcomeRecord> {
    const owned = this.findOwnedRecord(this.webhooksByMachine, this.webhookOwnerMachine, input.bindingId);
    const target = this.resolveAuthoritativeTarget(
      "Webhook",
      input.bindingId,
      this.webhookOwnerMachine,
      owned?.record.threadId,
    );
    const result = await this.sendAutomation(
      target,
      {
        op: "webhook_ingest",
        bindingId: input.bindingId,
        deliveryId: input.deliveryId,
        eventType: input.eventType,
        timestampMs: input.timestampMs,
        signature: input.signature,
        body: input.body,
      },
      owned?.record.threadId,
    );
    const rawIngest = result.result;
    if (!this.isRecordObject(rawIngest)) {
      throw new ProtocolError("invalid_ack", "webhook_ingest 确认响应缺少有效的 result 字段");
    }
    let ingestResult: WebhookIngestResultRecord;
    if (
      (rawIngest.status === "accepted" || rawIngest.status === "duplicate") &&
      this.isRecordObject(rawIngest.delivery)
    ) {
      ingestResult = rawIngest as unknown as WebhookIngestResultRecord;
    } else if (rawIngest.outcome === "accepted" || rawIngest.outcome === "duplicate") {
      const deliveryId = rawIngest.delivery_id ?? rawIngest.deliveryId;
      if (typeof deliveryId !== "string" || !deliveryId.trim()) {
        throw new ProtocolError("invalid_ack", "webhook_ingest 确认响应缺少 delivery_id");
      }
      const rawWakeJob = rawIngest.wake_job ?? rawIngest.wakeJob;
      if (
        rawIngest.outcome === "accepted" &&
        (!this.isRecordObject(rawWakeJob) || typeof rawWakeJob.id !== "string" || !rawWakeJob.id.trim())
      ) {
        throw new ProtocolError("invalid_ack", "webhook_ingest 接受响应缺少有效的 wake_job");
      }
      const delivery = {
        deliveryId,
        bindingId: input.bindingId,
        eventType: input.eventType,
        receivedAtMs: input.timestampMs,
        status: rawIngest.outcome,
        summary: rawIngest.outcome === "accepted" ? "已验签并调度唤醒" : "重复投递已去重",
      } as const;
      ingestResult = {
        status: rawIngest.outcome,
        delivery,
        ...(rawIngest.outcome === "accepted" && this.isRecordObject(rawWakeJob)
          ? { wakeJob: rawWakeJob as unknown as WakeJobRecord }
          : {}),
      };
    } else {
      throw new ProtocolError("invalid_ack", "webhook_ingest 确认响应缺少有效的 result 字段");
    }
    if (ingestResult.status === "accepted" && ingestResult.wakeJob && typeof ingestResult.wakeJob.id === "string") {
      this.bumpWakeMutationGen(target);
      this.upsertMachineRecord(this.wakeJobsByMachine, this.wakeOwnerMachine, target, ingestResult.wakeJob);
    }
    let watchOutcome: WatchEventOutcomeRecord | undefined;
    if (result.watchOutcome !== undefined) {
      let watchIdHint: string | undefined;
      try {
        const parsedBody = JSON.parse(input.body) as Record<string, unknown>;
        if (typeof parsedBody.watchId === "string") watchIdHint = parsedBody.watchId;
      } catch {
        // Non-JSON webhook body is allowed when not linked to a watch.
      }
      watchOutcome = this.parseWatchEventOutcome(result.watchOutcome, "webhook_ingest");
      this.applyWatchOutcome(target, watchIdHint, watchOutcome);
    }
    this.automationChanged();
    return {
      result: ingestResult,
      ...(watchOutcome ? { watchOutcome } : {}),
    };
  }

  async setWebhookPaused(bindingId: string, paused: boolean): Promise<void> {
    const owned = this.findOwnedRecord(this.webhooksByMachine, this.webhookOwnerMachine, bindingId);
    const target = this.resolveAuthoritativeTarget("Webhook", bindingId, this.webhookOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      { op: "webhook_pause", bindingId, paused },
      owned?.record.threadId,
    );
    const binding = this.requireAckRecord<WebhookBindingRecord>(result, "webhook", "webhook_pause");
    this.upsertMachineRecord(this.webhooksByMachine, this.webhookOwnerMachine, target, binding);
    this.automationChanged();
  }

  async deleteWebhook(bindingId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.webhooksByMachine, this.webhookOwnerMachine, bindingId);
    const target = this.resolveAuthoritativeTarget("Webhook", bindingId, this.webhookOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      { op: "webhook_delete", bindingId },
      owned?.record.threadId,
    );
    this.requireAckDeleted(result, "webhook_delete");
    this.removeMachineRecord(this.webhooksByMachine, this.webhookOwnerMachine, target, bindingId);
    this.automationChanged();
  }

  planLifecycles(): PlanLifecycleRecord[] {
    return this.flattenMachineRecords(this.plansByMachine);
  }

  lastPlanConfirmation(planId: string): PlanConfirmOutcomeRecord | undefined {
    return this.planConfirmationsById.get(planId);
  }

  async updatePlanLifecycle(
    planId: string,
    patch: { expectedRevision: number; title?: string; items?: PlanWorkItemRecord[] },
  ): Promise<PlanLifecycleRecord> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      {
        op: "plan_lifecycle_update",
        planId,
        expectedRevision: patch.expectedRevision,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.items ? { items: patch.items } : {}),
      },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_update");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.automationChanged();
    return updated;
  }

  async confirmPlanLifecycle(
    planId: string,
    expectedRevision: number,
    mode: PermissionMode,
  ): Promise<PlanLifecycleRecord> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      {
        op: "plan_lifecycle_confirm",
        planId,
        expectedRevision,
        permissionMode: mode,
      },
      owned?.record.threadId,
    );
    const outcome = this.parsePlanConfirmationOutcome(result);
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, outcome.plan);
    this.planConfirmationsById.set(outcome.plan.id, outcome);
    this.automationChanged();
    return outcome.plan;
  }

  async requestPlanRevision(planId: string, feedback: string): Promise<PlanLifecycleRecord> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      { op: "plan_lifecycle_request_revision", planId, feedback },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_request_revision");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.automationChanged();
    return updated;
  }

  async pausePlan(planId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      { op: "plan_lifecycle_pause", planId },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_pause");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.automationChanged();
  }

  async resumePlan(planId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      { op: "plan_lifecycle_resume", planId },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_resume");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.automationChanged();
  }

  async completePlan(planId: string, summary: string): Promise<void> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      { op: "plan_lifecycle_complete", planId, resultSummary: summary },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_complete");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.automationChanged();
  }

  async cancelPlan(planId: string, reason?: string): Promise<void> {
    const owned = this.findOwnedRecord(this.plansByMachine, this.planOwnerMachine, planId);
    const target = this.resolveAuthoritativeTarget("计划", planId, this.planOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      { op: "plan_lifecycle_cancel", planId, ...(reason ? { reason } : {}) },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<PlanLifecycleRecord>(result, "plan", "plan_lifecycle_cancel");
    this.upsertMachineRecord(this.plansByMachine, this.planOwnerMachine, target, updated);
    this.automationChanged();
  }

  childDecisions(): ChildDecisionRecord[] {
    return this.flattenMachineRecords(this.decisionsByMachine);
  }

  async answerChildDecision(
    decisionId: string,
    approved: boolean,
    answer: string,
    rationale?: string,
  ): Promise<ChildDecisionRecord> {
    const owned = this.findOwnedRecord(this.decisionsByMachine, this.decisionOwnerMachine, decisionId);
    const target = this.resolveAuthoritativeTarget("子任务决策", decisionId, this.decisionOwnerMachine, owned?.record.parentThreadId);
    const result = await this.sendAutomation(
      target,
      {
        op: "child_decision_answer",
        decisionId,
        approved,
        answer,
        ...(rationale ? { rationale } : {}),
      },
      owned?.record.parentThreadId,
    );
    const updated = this.requireAckRecord<ChildDecisionRecord>(result, "decision", "child_decision_answer");
    this.upsertMachineRecord(this.decisionsByMachine, this.decisionOwnerMachine, target, updated);
    this.automationChanged();
    return updated;
  }

  deliveryWatches(): DeliveryWatchRecord[] {
    return this.flattenMachineRecords(this.watchesByMachine);
  }

  lastWatchOutcome(watchId: string): WatchEventOutcomeRecord | undefined {
    return this.watchOutcomesById.get(watchId);
  }

  async submitDeliveryWatchEvent(input: SubmitDeliveryWatchEventInput): Promise<WatchEventOutcomeRecord> {
    const owned = this.findOwnedRecord(this.watchesByMachine, this.watchOwnerMachine, input.watchId);
    const target = this.resolveAuthoritativeTarget(
      "状态监听",
      input.watchId,
      this.watchOwnerMachine,
      owned?.record.threadId,
    );
    const result = await this.sendAutomation(
      target,
      {
        op: "delivery_watch_event",
        event: {
          eventId: input.eventId,
          watchId: input.watchId,
          repo: input.repo,
          commitSha: input.commitSha,
          workflow: input.workflow,
          environment: input.environment,
          ...(input.deploymentVersion !== undefined ? { deploymentVersion: input.deploymentVersion } : {}),
          status: input.status,
          ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
          ...(input.logUrl !== undefined ? { logUrl: input.logUrl } : {}),
          ...(input.nextStep !== undefined ? { nextStep: input.nextStep } : {}),
          ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
          observedAtMs: input.observedAtMs ?? Date.now(),
        },
      },
      owned?.record.threadId,
    );
    const outcome = this.parseWatchEventOutcome(result.watchOutcome, "delivery_watch_event");
    this.applyWatchOutcome(target, input.watchId, outcome);
    this.automationChanged();
    return outcome;
  }

  async cancelDeliveryWatch(watchId: string): Promise<void> {
    const owned = this.findOwnedRecord(this.watchesByMachine, this.watchOwnerMachine, watchId);
    const target = this.resolveAuthoritativeTarget("状态监听", watchId, this.watchOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      { op: "delivery_watch_cancel", watchId },
      owned?.record.threadId,
    );
    const updated = this.requireAckRecord<DeliveryWatchRecord>(result, "watch", "delivery_watch_cancel");
    this.upsertMachineRecord(this.watchesByMachine, this.watchOwnerMachine, target, updated);
    if (updated.planId) {
      void this.sendAutomation(target, { op: "plan_lifecycle_list" })
        .then(listRes => {
          const plans = this.requireAckRecordArray<PlanLifecycleRecord>(listRes, "plans", "plan_lifecycle_list");
          this.replaceMachineSlice(this.plansByMachine, this.planOwnerMachine, target, plans);
          this.automationChanged();
        })
        .catch(() => {
          // Non-fatal; explicit refreshAutomation can reconcile later.
        });
    }
    this.automationChanged();
  }

  browserShares(): BrowserShareSessionRecord[] {
    return this.flattenMachineRecords(this.browserSharesByMachine);
  }

  browserTabs(machineId: MachineId): readonly BrowserTab[] | undefined {
    return this.browserTabsByMachine.get(machineId);
  }

  async createBrowserShare(input: CreateBrowserShareInput): Promise<BrowserShareSessionRecord> {
    const target = this.assertActiveTargetMachine(input.targetMachineId, "browser_share_create");
    const result = await this.sendAutomation(
      target,
      {
        op: "browser_share_create",
        thread: input.threadId,
        targetMachineId: target,
        label: input.label,
        scope: input.scope,
        allowedOrigin: input.allowedOrigin,
        allowedTabId: input.allowedTabId,
        ...(input.allowedPathPrefix ? { allowedPathPrefix: input.allowedPathPrefix } : {}),
        ttlMs: input.ttlMs,
      },
      input.threadId,
    );
    const share = this.requireAckRecord<BrowserShareSessionRecord>(result, "session", "browser_share_create");
    this.upsertMachineRecord(this.browserSharesByMachine, this.browserShareOwnerMachine, target, share);
    this.automationChanged();
    return share;
  }

  async revokeBrowserShare(sessionId: string, reason = "user_revoked"): Promise<void> {
    const owned = this.findOwnedRecord(this.browserSharesByMachine, this.browserShareOwnerMachine, sessionId);
    const target = this.resolveAuthoritativeTarget("浏览器共享", sessionId, this.browserShareOwnerMachine, owned?.record.threadId);
    const result = await this.sendAutomation(
      target,
      { op: "browser_share_revoke", sessionId, reason },
      owned?.record.threadId,
    );
    const share = this.requireAckRecord<BrowserShareSessionRecord>(result, "session", "browser_share_revoke");
    this.upsertMachineRecord(this.browserSharesByMachine, this.browserShareOwnerMachine, target, share);
    this.automationChanged();
  }
}
