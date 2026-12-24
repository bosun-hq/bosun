import { describe, expect, it } from "bun:test";
import {
  accountKey,
  addEntry,
  buildCommand,
  buildDiscovery,
  createAccount,
  createDevice,
  DeviceList,
  genesisEntry,
  joinRequest,
  openCommand,
  type DeviceIdentity,
} from "@bosun/identity";
import { b64u, resultCommandId } from "@bosun/protocol";
import {
  buildGlobalInboxItems,
  DemoDataSource,
  formatWakeDateTimeInTimezone,
  formatWakeRelativeTime,
  formatWakeTimeInTimezone,
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  nextShanghaiWeekdayNineAmMs,
  resolveAuthorizedSubtaskChild,
  saveDeviceKeys,
  selectThreadWakeSummary,
  WebLiveSession,
  type BrowserShareSessionRecord,
  type ChildDecisionRecord,
  type DeliveryWatchRecord,
  type PlanLifecycleRecord,
  type WakeJobRecord,
  type WebhookBindingRecord,
} from "./index.ts";

describe("P0 & P1 Automation & Global Inbox (client-core)", () => {
  it("aggregates Global Inbox with strict needs_user vs waiting_external separation, deduplication, and routine collapsing", () => {
    const demo = new DemoDataSource();
    const inbox = buildGlobalInboxItems({
      threads: demo.threads(),
      attentionItems: demo.attentionItems(),
      subtasks: demo.subtasks(),
      plans: demo.planLifecycles(),
      childDecisions: demo.childDecisions(),
      deliveryWatches: demo.deliveryWatches(),
      wakeJobs: demo.wakeJobs(),
    });

    // Strict separation: escalated child decision + pending plan are `needs_user`; CI watch + waiting_external plan + wake are `waiting_external`
    expect(inbox.some(i => i.sourceKind === "child_decision" && i.category === "needs_user")).toBe(true);
    expect(inbox.some(i => i.sourceKind === "delivery_watch" && i.category === "waiting_external")).toBe(true);
    expect(inbox.some(i => i.sourceKind === "delivery_watch" && i.category === "failed")).toBe(true);
    expect(inbox.some(i => i.sourceKind === "wake" && i.badge === "等待在线" && i.category === "waiting_external")).toBe(true);
    expect(inbox.some(i => i.sourceKind === "plan" && i.badge === "等待外部" && i.category === "waiting_external")).toBe(true);

    // Parent-agent resolved child decisions stay quiet and are NOT escalated into `needs_user`
    expect(inbox.some(i => i.actionTargetId === "dec_parent_auto_1")).toBe(false);

    // Deduplication: repeating identical inputs produces zero duplicate keys
    const duplicated = buildGlobalInboxItems({
      threads: demo.threads(),
      attentionItems: [...demo.attentionItems(), ...demo.attentionItems()],
      subtasks: [...demo.subtasks(), ...demo.subtasks()],
      plans: [...demo.planLifecycles(), ...demo.planLifecycles()],
      childDecisions: [...demo.childDecisions(), ...demo.childDecisions()],
      deliveryWatches: [...demo.deliveryWatches(), ...demo.deliveryWatches()],
      wakeJobs: [...demo.wakeJobs(), ...demo.wakeJobs()],
    });
    expect(duplicated.length).toBe(inbox.length);

    // Routine running/done subtasks are flagged `routine: true` so the UI collapses them by default
    const routineSubs = inbox.filter(i => i.sourceKind === "subtask" && i.routine);
    expect(routineSubs.length).toBeGreaterThan(0);

    demo.close();
  });

  it("enforces Wake frequency floor, offline waiting state, idempotent Plan confirm, decision single-answer, and scoped Browser Share revocation", async () => {
    const demo = new DemoDataSource();

    // 1. Wake min-interval floor + offline machine enters waiting_online + pause/resume/cancel/delete
    await expect(
      demo.scheduleWake({
        threadId: "thr_web_push",
        machineId: "dev_macbook_pro",
        title: "高频轮询",
        kind: "next_check",
        timezone: "Asia/Shanghai",
        intervalMs: 10_000,
      }),
    ).rejects.toThrow("60 秒");

    const offlineWake = await demo.scheduleWake({
      threadId: "thr_web_push",
      machineId: "dev_build_arm_02",
      title: "离线节点唤醒",
      kind: "delay",
      timezone: "UTC",
      delayMs: 300_000,
      idempotencyKey: "idem_offline_test",
    });
    expect(offlineWake.state).toBe("waiting_online");

    // Idempotent duplicate schedule returns existing record
    const dupWake = await demo.scheduleWake({
      threadId: "thr_web_push",
      machineId: "dev_build_arm_02",
      title: "离线节点唤醒",
      kind: "delay",
      timezone: "UTC",
      delayMs: 300_000,
      idempotencyKey: "idem_offline_test",
    });
    expect(dupWake.id).toBe(offlineWake.id);

    await demo.pauseWake(offlineWake.id);
    expect(demo.wakeJobs().find(j => j.id === offlineWake.id)?.state).toBe("paused");
    await demo.resumeWake(offlineWake.id);
    expect(demo.wakeJobs().find(j => j.id === offlineWake.id)?.state).toBe("waiting_online");
    await demo.cancelWake(offlineWake.id);
    expect(demo.wakeJobs().find(j => j.id === offlineWake.id)?.state).toBe("cancelled");
    await demo.deleteWake(offlineWake.id);
    expect(demo.wakeJobs().some(j => j.id === offlineWake.id)).toBe(false);

    // 2. Webhook secret validation + pause/delete
    await expect(
      demo.createWebhook({
        name: "Bad Secret",
        threadId: "thr_web_push",
        machineId: "dev_macbook_pro",
        allowedEvents: ["workflow_run"],
        secret: "short",
      }),
    ).rejects.toThrow("至少 16 位");
    const wh = await demo.createWebhook({
      name: "Staging Hook",
      threadId: "thr_web_push",
      machineId: "dev_macbook_pro",
      allowedEvents: ["deployment_status"],
      secret: "whsec_demo_0123456789",
      rateLimitPerMin: 15,
    });
    await demo.setWebhookPaused(wh.id, true);
    expect(demo.webhookBindings().find(b => b.id === wh.id)?.paused).toBe(true);
    await demo.deleteWebhook(wh.id);
    expect(demo.webhookBindings().some(b => b.id === wh.id)).toBe(false);

    // 3. Plan lifecycle edit + stale revision rejection + idempotent single-execution confirm + pause/resume/complete
    const plan = demo.planLifecycles().find(p => p.id === "plan_kv_rollout")!;
    await expect(
      demo.updatePlanLifecycle(plan.id, { expectedRevision: 99, title: "Stale" }),
    ).rejects.toThrow("版本已更新");
    const edited = await demo.updatePlanLifecycle(plan.id, {
      expectedRevision: plan.revision,
      title: "KV Cache 分块回收优化方案（修订）",
    });
    expect(edited.revision).toBe(plan.revision + 1);

    const confirmed1 = await demo.confirmPlanLifecycle(plan.id, edited.revision, "auto_edit");
    expect(confirmed1.confirmedExecutions).toBe(1);
    expect(confirmed1.status).toBe("running");
    // Replaying the exact same revision confirmation MUST NOT increment confirmedExecutions again!
    const confirmedReplay = await demo.confirmPlanLifecycle(plan.id, edited.revision, "auto_edit");
    expect(confirmedReplay.confirmedExecutions).toBe(1);

    await demo.pausePlan(plan.id);
    expect(demo.planLifecycles().find(p => p.id === plan.id)?.status).toBe("paused");
    await demo.resumePlan(plan.id);
    expect(demo.planLifecycles().find(p => p.id === plan.id)?.status).toBe("running");
    await demo.completePlan(plan.id, "基准对比达标");
    expect(demo.planLifecycles().find(p => p.id === plan.id)?.status).toBe("completed");

    // 4. Escalated child decision answered once, duplicate rejected
    const answered = await demo.answerChildDecision("dec_escalate_prod_1", false, "保持 64 仅测本地");
    expect(answered.state).toBe("rejected");
    await expect(
      demo.answerChildDecision("dec_escalate_prod_1", true, "重复批准"),
    ).rejects.toThrow("不可重复提交");

    // 5. Delivery watch read-only authority + cancel
    const watch = demo.deliveryWatches().find(w => w.id === "watch_ci_412")!;
    expect(watch.authority).toEqual({
      observeStatus: true,
      canMerge: false,
      canRelease: false,
      canWriteProd: false,
    });
    await demo.cancelDeliveryWatch(watch.id);
    expect(demo.deliveryWatches().find(w => w.id === watch.id)?.state).toBe("cancelled");

    // 6. Browser share origin validation + create + instant revoke
    await expect(
      demo.createBrowserShare({
        threadId: "thr_web_push",
        targetMachineId: "dev_macbook_pro",
        label: "Illegal Scheme",
        scope: "read_only",
        allowedOrigin: "chrome://extensions",
        allowedTabId: "tab_1",
        ttlMs: 600_000,
      }),
    ).rejects.toThrow("http://");

    const share = await demo.createBrowserShare({
      threadId: "thr_web_push",
      targetMachineId: "dev_macbook_pro",
      label: "Staging Preview",
      scope: "operate",
      allowedOrigin: "http://127.0.0.1:8080/app",
      allowedTabId: "tab_stage_2",
      allowedPathPrefix: "/app",
      ttlMs: 900_000,
    });
    expect(share.allowedOrigin).toBe("http://127.0.0.1:8080");
    expect(share.revokedAtMs).toBeUndefined();
    await demo.revokeBrowserShare(share.id, "manual_stop");
    expect(demo.browserShares().find(s => s.id === share.id)?.revokedAtMs).toBeDefined();

    demo.close();
  });

  it("hydrates per-machine automation lists on discovery & reconnect, routes strictly by owner, and rejects malformed ACKs without fabricating IDs", async () => {
    const now = Date.now();
    const { keys } = createAccount();
    const client = createDevice("client");
    const machineA = createDevice("machine");
    const machineB = createDevice("machine");

    const signer = { id: client.device, seed: client.sign.seed };
    const genesis = genesisEntry(keys, joinRequest(client, keys.account), now - 5_000);
    const list = DeviceList.verify([genesis], { account: keys.account });
    const addA = addEntry(list, signer, joinRequest(machineA, keys.account), now - 4_000);
    list.append(addA);
    const addB = addEntry(list, signer, joinRequest(machineB, keys.account), now - 3_000);
    list.append(addB);
    const acctKey = accountKey({ list, author: client, at: now - 2_000, signer });
    list.append(acctKey.entry);

    const discA = buildDiscovery({
      account: keys.account,
      author: machineA,
      seq: 1,
      accountKey: acctKey.material,
      inventory: {
        at: now,
        name: "MacBook Pro",
        runtimes: [],
        projects: [{ id: "prj_a", name: "bosun" }],
      },
    });
    const discB = buildDiscovery({
      account: keys.account,
      author: machineB,
      seq: 1,
      accountKey: acctKey.material,
      inventory: {
        at: now,
        name: "gpu-box-01",
        runtimes: [],
        projects: [{ id: "prj_b", name: "inference" }],
      },
    });

    const keyStore = new MemoryDeviceKeyStore();
    await saveDeviceKeys(keyStore, client);
    const localStore = new MemoryLocalStore();

    // Per-machine authoritative backend fixtures
    const machineRecords: Record<
      string,
      {
        jobs: WakeJobRecord[];
        webhooks: WebhookBindingRecord[];
        plans: PlanLifecycleRecord[];
        decisions: ChildDecisionRecord[];
        watches: DeliveryWatchRecord[];
        sessions: BrowserShareSessionRecord[];
      }
    > = {
      [machineA.device]: {
        jobs: [
          {
            id: "wake_a_1",
            accountId: keys.account,
            threadId: "thr_a",
            machineId: machineA.device,
            title: "Machine A Nightly",
            kind: "cron",
            state: "scheduled",
            timezone: "UTC",
            cronExpr: "0 2 * * *",
            misfirePolicy: "coalesce_once",
            retryCount: 0,
            maxRetries: 3,
            minIntervalMs: 60_000,
            revision: 1,
            idempotencyKey: "idem_a_1",
            permissionMode: "auto_edit",
            createdAtMs: now - 10_000,
            updatedAtMs: now - 10_000,
          },
        ],
        webhooks: [],
        plans: [
          {
            id: "plan_a_1",
            accountId: keys.account,
            threadId: "thr_a",
            title: "Plan on Machine A",
            goal: "Verify Mac build",
            status: "waiting_user",
            revision: 1,
            permissionMode: "auto_edit",
            confirmedExecutions: 0,
            items: [],
            prLinks: [],
            createdAtMs: now - 10_000,
            updatedAtMs: now - 10_000,
          },
        ],
        decisions: [],
        watches: [
          {
            id: "watch_a_1",
            accountId: keys.account,
            threadId: "thr_a",
            planId: "plan_a_1",
            kind: "ci",
            repo: "bosun/bosun",
            commitSha: "aaaa111122223333",
            workflow: "ci-verify",
            environment: "ci",
            state: "watching",
            authority: { observeStatus: true, canMerge: false, canRelease: false, canWriteProd: false },
            timeoutAtMs: now + 600_000,
            rateLimitHits: 0,
            continuationCount: 0,
            createdAtMs: now - 5_000,
            updatedAtMs: now - 5_000,
          },
        ],
        sessions: [],
      },
      [machineB.device]: {
        jobs: [
          {
            id: "wake_b_1",
            accountId: keys.account,
            threadId: "thr_b",
            machineId: machineB.device,
            title: "Machine B GPU Check",
            kind: "at",
            state: "scheduled",
            timezone: "UTC",
            misfirePolicy: "coalesce_once",
            retryCount: 0,
            maxRetries: 3,
            minIntervalMs: 60_000,
            revision: 1,
            idempotencyKey: "idem_b_1",
            permissionMode: "auto_edit",
            createdAtMs: now - 5_000,
            updatedAtMs: now - 5_000,
          },
        ],
        webhooks: [],
        plans: [],
        decisions: [
          {
            id: "dec_b_1",
            parentThreadId: "thr_b",
            subtaskId: "sub_b_1",
            childMachineId: machineB.device,
            remote: false,
            trustedMachine: true,
            question: "Upgrade batch size?",
            options: ["Yes", "No"],
            risk: "high",
            requiresSecret: false,
            outOfScope: false,
            explicitAsk: true,
            needsHumanChoice: true,
            parentMode: "auto_edit",
            requestedMode: "auto_edit",
            machineCap: "auto_edit",
            state: "pending_user",
            idempotencyKey: "idem_dec_b_1",
            createdAtMs: now - 4_000,
            updatedAtMs: now - 4_000,
          },
        ],
        watches: [],
        sessions: [],
      },
    };

    const machineById: Record<string, DeviceIdentity> = {
      [machineA.device]: machineA,
      [machineB.device]: machineB,
    };

    const receivedCmds: Array<{ to: string; op: string; body: Record<string, unknown> }> = [];
    let ackOverride: ((to: string, op: string, body: Record<string, unknown>) => Record<string, unknown> | null) | null =
      null;

    interface MockSocket {
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((e: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      send(data: string): void;
      close(): void;
    }
    let activeSocket: MockSocket | null = null;

    const deliverResult = (targetMachine: DeviceIdentity, cmdId: string, extra: Record<string, unknown>) => {
      const resId = resultCommandId({ from: client.device, to: targetMachine.device, id: cmdId });
      const resEnv = buildCommand({
        list,
        from: targetMachine,
        to: client.device,
        id: resId,
        body: {
          op: "command_result",
          replyTo: cmdId,
          outcome: "accepted",
          disposition: "applied",
          at: Date.now(),
          ...extra,
        },
      });
      queueMicrotask(() => {
        activeSocket?.onmessage?.({ data: JSON.stringify(resEnv) });
      });
    };

    const session = new WebLiveSession({
      relayUrl: "ws://127.0.0.1:8788/ws",
      accountId: keys.account,
      keyStore,
      localStore,
      initialDeviceEntries: [genesis, addA, addB, acctKey.entry],
      commandAckTimeoutMs: 2_000,
      openSocket: () => {
        activeSocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send(raw: string) {
            const msg = JSON.parse(raw) as Record<string, unknown>;
            if (msg.t === "cmd" && typeof msg.to === "string" && typeof msg.id === "string") {
              const target = machineById[msg.to];
              if (!target) return;
              const opened = openCommand(msg, { list, me: target });
              const body = opened.body as Record<string, unknown>;
              const op = String(body.op ?? "");
              receivedCmds.push({ to: msg.to, op, body });

              const custom = ackOverride?.(msg.to, op, body);
              if (custom !== null && custom !== undefined) {
                deliverResult(target, msg.id, custom);
                return;
              }
              const store = machineRecords[msg.to]!;
              if (op === "wake_list") deliverResult(target, msg.id, { jobs: store.jobs });
              else if (op === "webhook_list") deliverResult(target, msg.id, { webhooks: store.webhooks });
              else if (op === "plan_lifecycle_list") deliverResult(target, msg.id, { plans: store.plans });
              else if (op === "child_decision_list") deliverResult(target, msg.id, { decisions: store.decisions });
              else if (op === "delivery_watch_list") deliverResult(target, msg.id, { watches: store.watches });
              else if (op === "browser_share_list") deliverResult(target, msg.id, { sessions: store.sessions });
              else if (op === "wake_pause") {
                const job = store.jobs.find(j => j.id === body.jobId)!;
                const updated = { ...job, state: "paused" as const, updatedAtMs: Date.now() };
                store.jobs = store.jobs.map(j => (j.id === job.id ? updated : j));
                deliverResult(target, msg.id, { job: updated });
              } else if (op === "wake_cancel") {
                const job = store.jobs.find(j => j.id === body.jobId)!;
                const { nextRunAtMs: _drop, ...rest } = job;
                const updated: WakeJobRecord = {
                  ...rest,
                  state: "cancelled",
                  revision: job.revision + 1,
                  updatedAtMs: Date.now(),
                };
                store.jobs = store.jobs.map(j => (j.id === job.id ? updated : j));
                deliverResult(target, msg.id, { job: updated });
              } else if (op === "plan_lifecycle_confirm") {
                const plan = store.plans.find(p => p.id === body.planId)!;
                const alreadyConfirmed = plan.confirmedExecutions >= 1;
                const updated: PlanLifecycleRecord = alreadyConfirmed
                  ? plan
                  : {
                      ...plan,
                      status: "running",
                      confirmedExecutions: 1,
                      confirmationDigest: "dig_1",
                      updatedAtMs: Date.now(),
                    };
                store.plans = store.plans.map(p => (p.id === plan.id ? updated : p));
                deliverResult(target, msg.id, {
                  plan: updated,
                  confirmation: {
                    plan: updated,
                    executed: !alreadyConfirmed,
                    confirmationDigest: "dig_1",
                  },
                });
              } else if (op === "delivery_watch_event") {
                const ev = body.event as Record<string, unknown>;
                const watch = store.watches.find(w => w.id === ev.watchId)!;
                if (ev.commitSha !== watch.commitSha) {
                  deliverResult(target, msg.id, {
                    watchOutcome: {
                      action: "ignored_stale_commit",
                      expectedCommit: watch.commitSha,
                      receivedCommit: ev.commitSha,
                    },
                  });
                } else {
                  const updatedWatch: DeliveryWatchRecord = {
                    ...watch,
                    state: ev.status === "passed" ? "passed" : "watching",
                    continuationCount: ev.status === "passed" ? 1 : watch.continuationCount,
                    updatedAtMs: Date.now(),
                  };
                  store.watches = store.watches.map(w => (w.id === watch.id ? updatedWatch : w));
                  deliverResult(target, msg.id, {
                    watchOutcome:
                      ev.status === "passed"
                        ? {
                            action: "continue_once",
                            watch: updatedWatch,
                            passed: true,
                            authority: updatedWatch.authority,
                          }
                        : {
                            action: "still_waiting",
                            watch: updatedWatch,
                            retryAfterMs: 15_000,
                          },
                  });
                }
              } else if (op === "webhook_ingest") {
                const parsed = JSON.parse(String(body.body ?? "{}")) as Record<string, unknown>;
                const watch = store.watches.find(w => w.id === parsed.watchId);
                const updatedWatch: DeliveryWatchRecord | undefined = watch
                  ? { ...watch, state: "passed", continuationCount: 1, updatedAtMs: Date.now() }
                  : undefined;
                if (updatedWatch) {
                  store.watches = store.watches.map(w => (w.id === updatedWatch.id ? updatedWatch : w));
                }
                deliverResult(target, msg.id, {
                  result: {
                    status: "accepted",
                    delivery: {
                      deliveryId: String(body.deliveryId),
                      bindingId: String(body.bindingId),
                      eventType: String(body.eventType),
                      receivedAtMs: Date.now(),
                      status: "accepted",
                      summary: "verified hmac",
                    },
                  },
                  ...(updatedWatch
                    ? {
                        watchOutcome: {
                          action: "continue_once",
                          watch: updatedWatch,
                          passed: true,
                          authority: updatedWatch.authority,
                        },
                      }
                    : {}),
                });
              } else if (op === "webhook_create") {
                const wh: WebhookBindingRecord = {
                  id: "wh_real_srv_1",
                  accountId: keys.account,
                  name: String(body.name),
                  threadId: String(body.thread),
                  machineId: msg.to,
                  permissionMode: "auto_edit",
                  allowedEvents: (body.allowedEvents as string[]) ?? [],
                  paused: false,
                  rateLimitPerMin: 20,
                  createdAtMs: Date.now(),
                  updatedAtMs: Date.now(),
                };
                store.webhooks.push(wh);
                deliverResult(target, msg.id, { webhook: wh });
              }
            }
          },
          close() {
            this.readyState = 3;
          },
        };
        return activeSocket as unknown as WebSocket;
      },
    });

    try {
      await session.start();
      activeSocket!.onopen!();
      const nonceBytes = new Uint8Array(32);
      crypto.getRandomValues(nonceBytes);
      activeSocket!.onmessage!({
        data: JSON.stringify({ v: 0, t: "challenge", nonce: b64u(nonceBytes), relay: "ws://127.0.0.1:8788", at: now }),
      });
      await new Promise(r => setTimeout(r, 15));

      activeSocket!.onmessage!({
        data: JSON.stringify({
          v: 0,
          t: "welcome",
          online: [client.device, machineA.device, machineB.device],
        }),
      });
      activeSocket!.onmessage!({
        data: JSON.stringify({ v: 0, t: "devs_end", account: keys.account, next: 4, more: false }),
      });
      for (const grant of acctKey.grants) {
        if (grant.to === client.device) {
          activeSocket!.onmessage!({ data: JSON.stringify(grant) });
        }
      }
      activeSocket!.onmessage!({ data: JSON.stringify(discA) });
      activeSocket!.onmessage!({ data: JSON.stringify(discB) });
      await new Promise(r => setTimeout(r, 50));

      // 1. Both machines automatically hydrated their isolated lists!
      expect(session.wakeJobs().map(j => j.id).sort()).toEqual(["wake_a_1", "wake_b_1"]);
      expect(session.planLifecycles().map(p => p.id)).toEqual(["plan_a_1"]);
      expect(session.childDecisions().map(d => d.id)).toEqual(["dec_b_1"]);

      // 2. Mutations route STRICTLY to the authoritative owning machine!
      receivedCmds.length = 0;
      await session.pauseWake("wake_b_1");
      expect(receivedCmds).toHaveLength(1);
      expect(receivedCmds[0]?.to).toBe(machineB.device);
      expect(receivedCmds[0]?.op).toBe("wake_pause");
      expect(session.wakeJobs().find(j => j.id === "wake_b_1")?.state).toBe("paused");

      receivedCmds.length = 0;
      const confirmed = await session.confirmPlanLifecycle("plan_a_1", 1, "auto_edit");
      expect(receivedCmds).toHaveLength(1);
      expect(receivedCmds[0]?.to).toBe(machineA.device);
      expect(confirmed.confirmedExecutions).toBe(1);
      expect(confirmed.status).toBe("running");
      // Distinct `confirmation` field parsed and persisted (first confirm: executed=true; replay: executed=false)!
      expect(session.lastPlanConfirmation("plan_a_1")).toMatchObject({
        executed: true,
        confirmationDigest: "dig_1",
      });
      await session.confirmPlanLifecycle("plan_a_1", 1, "auto_edit");
      expect(session.lastPlanConfirmation("plan_a_1")).toMatchObject({
        executed: false,
        confirmationDigest: "dig_1",
      });

      // Distinct `watchOutcome` field consumed cleanly on `delivery_watch_event` & `webhook_ingest`!
      const staleWatchOut = await session.submitDeliveryWatchEvent({
        eventId: "evt_stale_1",
        watchId: "watch_a_1",
        repo: "bosun/bosun",
        commitSha: "old_commit_sha",
        workflow: "ci-verify",
        environment: "ci",
        status: "passed",
      });
      expect(staleWatchOut).toEqual({
        action: "ignored_stale_commit",
        expectedCommit: "aaaa111122223333",
        receivedCommit: "old_commit_sha",
      });
      expect(session.lastWatchOutcome("watch_a_1")).toEqual(staleWatchOut);

      // Valid webhook_create reads canonical `result.webhook` (never fabricates `wh_*`)
      const createdWh = await session.createWebhook({
        name: "Deploy Hook",
        threadId: "thr_a",
        machineId: machineA.device,
        allowedEvents: ["deployment_status"],
        secret: "whsec_real_1234567890",
      });
      expect(createdWh.id).toBe("wh_real_srv_1");

      // `webhook_ingest` consumes BOTH `result.result` AND distinct `result.watchOutcome`!
      const whOutcome = await session.ingestWebhook({
        bindingId: createdWh.id,
        deliveryId: "dlv_live_1",
        eventType: "deployment_status",
        timestampMs: Date.now(),
        signature: "sha256=mock",
        body: JSON.stringify({ watchId: "watch_a_1", status: "passed" }),
      });
      expect(whOutcome.result.status).toBe("accepted");
      expect(whOutcome.watchOutcome?.action).toBe("continue_once");
      expect(session.lastWatchOutcome("watch_a_1")?.action).toBe("continue_once");
      expect(session.deliveryWatches().find(w => w.id === "watch_a_1")?.state).toBe("passed");

      // Exact Rust `bosund` wire format (`outcome`, `delivery_id`, `wake_job`, `retry_after_ms`)!
      ackOverride = () => ({
        result: {
          outcome: "accepted",
          delivery_id: "dlv_rust_wire_1",
          wake_job: {
            id: "wake_from_wh_1",
            accountId: keys.account,
            threadId: "thr_a",
            machineId: machineA.device,
            title: "Webhook: Deploy Hook (deployment_status)",
            kind: "at",
            action: "notify_only",
            state: "scheduled",
            timezone: "UTC",
            nextRunAtMs: now + 1000,
            misfirePolicy: "coalesce_once",
            retryCount: 0,
            maxRetries: 3,
            minIntervalMs: 5000,
            revision: 1,
            idempotencyKey: "whk:wh_real_srv_1:dlv_rust_wire_1",
            permissionMode: "auto_edit",
            createdAtMs: now,
            updatedAtMs: now,
          },
        },
        watchOutcome: {
          action: "still_waiting",
          watch: {
            ...machineRecords[machineA.device]!.watches[0]!,
            state: "rate_limited",
            retryAfterMs: 15_000,
          },
          retry_after_ms: 15_000,
        },
      });
      const rustWh = await session.ingestWebhook({
        bindingId: createdWh.id,
        deliveryId: "dlv_rust_wire_1",
        eventType: "deployment_status",
        timestampMs: now,
        signature: "sha256=rust",
        body: JSON.stringify({ watchId: "watch_a_1", status: "rate_limited" }),
      });
      expect(rustWh.result.status).toBe("accepted");
      expect(rustWh.result.delivery.deliveryId).toBe("dlv_rust_wire_1");
      if (rustWh.result.status !== "accepted") {
        throw new Error("expected accepted rust webhook ingest result");
      }
      expect(rustWh.result.wakeJob?.id).toBe("wake_from_wh_1");
      expect(session.wakeJobs().some(j => j.id === "wake_from_wh_1")).toBe(true);
      expect(rustWh.watchOutcome).toMatchObject({ action: "still_waiting", retryAfterMs: 15_000 });

      ackOverride = () => ({
        result: {
          outcome: "duplicate",
          delivery_id: "dlv_rust_wire_1",
        },
      });
      const rustDup = await session.ingestWebhook({
        bindingId: createdWh.id,
        deliveryId: "dlv_rust_wire_1",
        eventType: "deployment_status",
        timestampMs: now,
        signature: "sha256=rust",
        body: "{}",
      });
      expect(rustDup.result.status).toBe("duplicate");
      expect(rustDup.result.delivery.deliveryId).toBe("dlv_rust_wire_1");

      ackOverride = () => ({
        result: { outcome: "accepted", delivery_id: "dlv_missing_job" },
      });
      await expect(
        session.ingestWebhook({
          bindingId: createdWh.id,
          deliveryId: "dlv_missing_job",
          eventType: "deployment_status",
          timestampMs: now,
          signature: "sha256=rust",
          body: "{}",
        }),
      ).rejects.toMatchObject({ code: "invalid_ack" });
      ackOverride = null;

      // 3. Unknown entity IDs MUST NEVER guess the first online machine (`unknown_target_machine`, 0 wire cmds)!
      receivedCmds.length = 0;
      await expect(session.pauseWake("wake_does_not_exist")).rejects.toMatchObject({ code: "unknown_target_machine" });
      await expect(session.cancelPlan("plan_does_not_exist")).rejects.toMatchObject({ code: "unknown_target_machine" });
      await expect(session.answerChildDecision("dec_does_not_exist", true, "ok")).rejects.toMatchObject({
        code: "unknown_target_machine",
      });
      await expect(session.cancelDeliveryWatch("wtc_does_not_exist")).rejects.toMatchObject({
        code: "unknown_target_machine",
      });
      await expect(session.revokeBrowserShare("bsh_does_not_exist")).rejects.toMatchObject({
        code: "unknown_target_machine",
      });
      expect(receivedCmds).toHaveLength(0);

      // 4. Malformed / missing ACK fields MUST throw `ProtocolError("invalid_ack")` and NEVER fabricate IDs!
      ackOverride = () => ({});
      const wakesBefore = session.wakeJobs().length;
      const webhooksBefore = session.webhookBindings().length;
      const sharesBefore = session.browserShares().length;

      await expect(
        session.scheduleWake({
          threadId: "thr_a",
          machineId: machineA.device,
          title: "Missing ACK Job",
          kind: "at",
          timezone: "UTC",
          runAtMs: now + 60_000,
        }),
      ).rejects.toMatchObject({ code: "invalid_ack" });
      expect(session.wakeJobs()).toHaveLength(wakesBefore);

      // Wrong key `binding` instead of `webhook` is rejected cleanly!
      ackOverride = () => ({ binding: { id: "wrong_key" } });
      await expect(
        session.createWebhook({
          name: "Bad ACK Hook",
          threadId: "thr_a",
          machineId: machineA.device,
          allowedEvents: ["ci"],
          secret: "whsec_bad_ack_123456",
        }),
      ).rejects.toMatchObject({ code: "invalid_ack" });
      expect(session.webhookBindings()).toHaveLength(webhooksBefore);

      ackOverride = () => ({});
      await expect(
        session.createBrowserShare({
          threadId: "thr_a",
          targetMachineId: machineA.device,
          label: "Missing ACK Share",
          scope: "read_only",
          allowedOrigin: "http://127.0.0.1:4173",
          allowedTabId: "tab_1",
          ttlMs: 60_000,
        }),
      ).rejects.toMatchObject({ code: "invalid_ack" });
      expect(session.browserShares()).toHaveLength(sharesBefore);

      await expect(session.confirmPlanLifecycle("plan_a_1", 1, "auto_edit")).rejects.toMatchObject({
        code: "invalid_ack",
      });
      // `plan` without distinct `confirmation` MUST also fail closed as `invalid_ack`!
      ackOverride = () => ({ plan: machineRecords[machineA.device]!.plans[0] });
      await expect(session.confirmPlanLifecycle("plan_a_1", 1, "auto_edit")).rejects.toMatchObject({
        code: "invalid_ack",
      });
      // Malformed `watchOutcome` MUST fail closed as `invalid_ack`!
      ackOverride = () => ({ watchOutcome: { action: "unknown_action" } });
      await expect(
        session.submitDeliveryWatchEvent({
          eventId: "evt_bad",
          watchId: "watch_a_1",
          repo: "bosun/bosun",
          commitSha: "aaaa111122223333",
          workflow: "ci-verify",
          environment: "ci",
          status: "passed",
        }),
      ).rejects.toMatchObject({ code: "invalid_ack" });

      ackOverride = () => ({ deleted: false });
      await expect(session.deleteWake("wake_b_1")).rejects.toMatchObject({ code: "invalid_ack" });
      expect(session.wakeJobs().some(j => j.id === "wake_b_1")).toBe(true);

      // 5. Targeted Wake reconciliation (`refreshWakeJobs`) uses ONLY `wake_list`, coalesces concurrent calls,
      // never persists read ops to outbox, reflects machine-side firings & remote cancellations, and never
      // lets an older in-flight `wake_list` overwrite a newer same-client mutation ACK!
      ackOverride = null;
      receivedCmds.length = 0;

      // Simulate machine-side firing on Machine A (`wake_a_1` -> completed) and remote cancel on Machine B (`wake_b_1` -> cancelled)
      const { nextRunAtMs: _dropA, ...baseJobA } = machineRecords[machineA.device]!.jobs[0]!;
      machineRecords[machineA.device]!.jobs = [
        {
          ...baseJobA,
          state: "completed",
          lastFiredAtMs: now + 30_000,
          revision: 3,
          updatedAtMs: now + 30_000,
        },
      ];
      const { nextRunAtMs: _dropB, ...baseJobB } = machineRecords[machineB.device]!.jobs[0]!;
      machineRecords[machineB.device]!.jobs = [
        {
          ...baseJobB,
          state: "cancelled",
          revision: 4,
          updatedAtMs: now + 35_000,
        },
      ];

      // Concurrent `refreshWakeJobs()` calls coalesce into ONE `wake_list` per online machine and NEVER touch persistent outbox!
      let outboxEnqueueCount = 0;
      const origEnqueue = localStore.enqueue.bind(localStore);
      localStore.enqueue = async cmd => {
        outboxEnqueueCount += 1;
        return origEnqueue(cmd);
      };
      await Promise.all([session.refreshWakeJobs(), session.refreshWakeJobs(), session.refreshWakeJobs()]);
      expect(receivedCmds.every(c => c.op === "wake_list")).toBe(true);
      expect(receivedCmds.filter(c => c.to === machineA.device)).toHaveLength(1);
      expect(receivedCmds.filter(c => c.to === machineB.device)).toHaveLength(1);
      expect(outboxEnqueueCount).toBe(0);
      expect(await localStore.pendingCommands()).toHaveLength(0);
      localStore.enqueue = origEnqueue;
      expect(session.wakeJobs().find(j => j.id === "wake_a_1")?.state).toBe("completed");
      expect(session.wakeJobs().find(j => j.id === "wake_a_1")?.lastFiredAtMs).toBe(now + 30_000);
      expect(session.wakeJobs().find(j => j.id === "wake_b_1")?.state).toBe("cancelled");

      // Stale in-flight `wake_list` must NEVER revert a newer same-client `cancelWake` ACK!
      const liveJobA: WakeJobRecord = {
        ...machineRecords[machineA.device]!.jobs[0]!,
        id: "wake_race_1",
        state: "scheduled",
        nextRunAtMs: now + 60_000,
        revision: 1,
      };
      machineRecords[machineA.device]!.jobs = [liveJobA];
      await session.refreshWakeJobs(machineA.device);
      expect(session.wakeJobs().find(j => j.id === "wake_race_1")?.state).toBe("scheduled");

      // Hold the next `wake_list` ACK until AFTER `cancelWake` has already succeeded
      let releaseStaleWakeList: (() => void) | null = null;
      const origSend = activeSocket!.send.bind(activeSocket!);
      activeSocket!.send = (raw: string) => {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.t === "cmd" && typeof msg.to === "string" && msg.to === machineA.device && typeof msg.id === "string") {
          const opened = openCommand(msg, { list, me: machineA });
          if ((opened.body as Record<string, unknown>).op === "wake_list") {
            const cmdId = msg.id;
            const staleSnapshot = [{ ...liveJobA }]; // stale `scheduled` snapshot
            releaseStaleWakeList = () => deliverResult(machineA, cmdId, { jobs: staleSnapshot });
            return;
          }
        }
        origSend(raw);
      };

      const staleRefreshPromise = session.refreshWakeJobs(machineA.device);
      await new Promise(r => setTimeout(r, 10));
      // User cancels the job while `wake_list` is still in flight
      await session.cancelWake("wake_race_1");
      expect(session.wakeJobs().find(j => j.id === "wake_race_1")?.state).toBe("cancelled");
      // Now the stale `wake_list` response arrives late -> MUST NOT revert to `scheduled`!
      releaseStaleWakeList!();
      await staleRefreshPromise;
      expect(session.wakeJobs().find(j => j.id === "wake_race_1")?.state).toBe("cancelled");
      activeSocket!.send = origSend;

      // Restore Machine A's canonical job before reconnect test
      machineRecords[machineA.device]!.jobs = [
        {
          ...machineRecords[machineA.device]!.jobs[0]!,
          id: "wake_a_1",
          state: "scheduled",
          revision: 5,
        },
      ];

      // 6. Reconnect (`welcome` -> `devs_end`) re-hydrates per-machine authoritative slices cleanly!
      ackOverride = null;
      machineRecords[machineB.device]!.jobs = [
        {
          id: "wake_b_2",
          accountId: keys.account,
          threadId: "thr_b",
          machineId: machineB.device,
          title: "Reconnect New Job",
          kind: "at",
          state: "scheduled",
          timezone: "UTC",
          misfirePolicy: "coalesce_once",
          retryCount: 0,
          maxRetries: 3,
          minIntervalMs: 60_000,
          revision: 1,
          idempotencyKey: "idem_b_2",
          permissionMode: "auto_edit",
          createdAtMs: now,
          updatedAtMs: now,
        },
      ];
      activeSocket!.onmessage!({
        data: JSON.stringify({
          v: 0,
          t: "welcome",
          online: [client.device, machineA.device, machineB.device],
        }),
      });
      activeSocket!.onmessage!({
        data: JSON.stringify({ v: 0, t: "devs_end", account: keys.account, next: 4, more: false }),
      });
      await new Promise(r => setTimeout(r, 50));

      // Machine A's wake_a_1 preserved; Machine B's old wake_b_1 replaced by authoritative wake_b_2!
      expect(session.wakeJobs().map(j => j.id).sort()).toEqual(["wake_a_1", "wake_b_2"]);
      // Old owner mapping for removed wake_b_1 cleaned up so mutating it fails closed!
      await expect(session.pauseWake("wake_b_1")).rejects.toMatchObject({ code: "unknown_target_machine" });

      // 7. Offline `refreshWakeJobs()` is a no-op with zero outbox writes
      outboxEnqueueCount = 0;
      localStore.enqueue = async cmd => {
        outboxEnqueueCount += 1;
        return origEnqueue(cmd);
      };
      activeSocket!.onclose?.();
      await session.refreshWakeJobs();
      expect(outboxEnqueueCount).toBe(0);
      expect(await localStore.pendingCommands()).toHaveLength(0);
      localStore.enqueue = origEnqueue;
    } finally {
      session.close();
    }
  });

  it("validates parent-child subtask link authorization and demo parent-child fixtures cleanly", () => {
    const demo = new DemoDataSource();
    const subs = demo.subtasks();
    const runningSub = subs.find(s => s.id === "itm_sub_1")!;
    const offlineSub = subs.find(s => s.id === "itm_sub_offline_long")!;

    const ok = resolveAuthorizedSubtaskChild(demo, "thr_web_push", runningSub);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.childThreadId).toBe("thr_sub_sw_verify");
      expect(ok.snapshot.summary.parentThreadId).toBe("thr_web_push");
    }

    // Wrong parent rejected cleanly
    const wrongParent = resolveAuthorizedSubtaskChild(demo, "thr_kv_cache", runningSub);
    expect(wrongParent.ok).toBe(false);
    if (!wrongParent.ok) expect(wrongParent.reason).toBe("untrusted_parent");

    // Offline / unlinked child returns missing_child without crashing
    const missing = resolveAuthorizedSubtaskChild(demo, "thr_web_push", offlineSub);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe("missing_child");

    // Non-existent child snapshot returns unavailable
    const unavailable = resolveAuthorizedSubtaskChild(demo, "thr_web_push", {
      parentThreadId: "thr_web_push",
      childThreadId: "thr_ghost_child",
      machine: "MacBook Pro",
      machineOnline: true,
    });
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) expect(unavailable.reason).toBe("unavailable");

    demo.close();
  });

  it("formats Wake timestamps strictly in job timezone and seeds demo weekday 09:00 Asia/Shanghai accurately", () => {
    // 2026-12-25T01:00:00Z == 09:00 Asia/Shanghai == 01:00 UTC == 17:00 America/Los_Angeles (PST)
    const targetUtc = Date.UTC(2026, 11, 25, 1, 0, 0);
    expect(formatWakeTimeInTimezone(targetUtc, "Asia/Shanghai")).toBe("09:00");
    expect(formatWakeTimeInTimezone(targetUtc, "UTC")).toBe("01:00");
    expect(formatWakeTimeInTimezone(targetUtc, "America/Los_Angeles")).toBe("17:00");
    // Midnight in Asia/Shanghai (16:00 UTC) must format as 00:00 (h23), never 24:00
    expect(formatWakeTimeInTimezone(Date.UTC(2026, 11, 24, 16, 0, 0), "Asia/Shanghai")).toBe("00:00");
    // Invalid timezone degrades safely without throwing
    expect(formatWakeTimeInTimezone(targetUtc, "Invalid/Timezone")).toMatch(/^\d{2}:\d{2}$/);

    // Verify demo weekday 09:00 Shanghai calculation across afternoon (where old `t + 8h` yielded midnight!),
    // Friday post-09:00 -> Monday 09:00, weekend -> Monday 09:00, and weekday pre-09:00 -> same-day 09:00
    const cases: Array<{ nowUtc: number; expectedUtc: number }> = [
      // Thu 2026-12-24 16:38 Asia/Shanghai (08:38Z) -> Fri 2026-12-25 09:00 Asia/Shanghai (01:00Z)
      { nowUtc: Date.UTC(2026, 11, 24, 8, 38), expectedUtc: Date.UTC(2026, 11, 25, 1, 0) },
      // Fri 2026-12-25 10:00 Asia/Shanghai (02:00Z) -> Mon 2026-12-28 09:00 Asia/Shanghai (01:00Z)
      { nowUtc: Date.UTC(2026, 11, 25, 2, 0), expectedUtc: Date.UTC(2026, 11, 28, 1, 0) },
      // Sat 2026-12-26 12:00 Asia/Shanghai (04:00Z) -> Mon 2026-12-28 09:00 Asia/Shanghai (01:00Z)
      { nowUtc: Date.UTC(2026, 11, 26, 4, 0), expectedUtc: Date.UTC(2026, 11, 28, 1, 0) },
      // Tue 2026-12-29 08:15 Asia/Shanghai (00:15Z) -> Tue 2026-12-29 09:00 Asia/Shanghai (01:00Z)
      { nowUtc: Date.UTC(2026, 11, 29, 0, 15), expectedUtc: Date.UTC(2026, 11, 29, 1, 0) },
    ];
    for (const c of cases) {
      const nextMs = nextShanghaiWeekdayNineAmMs(c.nowUtc);
      expect(nextMs).toBe(c.expectedUtc);
      expect(nextMs).toBeGreaterThan(c.nowUtc);
      expect(formatWakeTimeInTimezone(nextMs, "Asia/Shanghai")).toBe("09:00");

      const demo = new DemoDataSource(() => c.nowUtc);
      const cronJob = demo.wakeJobs().find(j => j.id === "wake_nightly_audit")!;
      expect(cronJob.cronExpr).toBe("0 9 * * 1-5");
      expect(cronJob.timezone).toBe("Asia/Shanghai");
      expect(cronJob.nextRunAtMs).toBe(c.expectedUtc);
      expect(formatWakeTimeInTimezone(cronJob.nextRunAtMs!, cronJob.timezone)).toBe("09:00");
      demo.close();
    }
  });

  it("selects thread-scoped next wake accurately (prioritizing running -> earliest scheduled -> paused, excluding terminal) and formats date/timezone/relative", () => {
    const nowUtc = Date.UTC(2026, 11, 24, 10, 0, 0); // 2026-12-24 18:00 Asia/Shanghai
    const nextUtc = Date.UTC(2026, 11, 25, 1, 0, 0); // 2026-12-25 09:00 Asia/Shanghai (15h later)

    const sh = formatWakeDateTimeInTimezone(nextUtc, "Asia/Shanghai", nowUtc);
    expect(sh.dateLabel).toBe("2026-12-25");
    expect(sh.timeLabel).toBe("09:00");
    expect(sh.dateTimeLabel).toBe("2026-12-25 09:00");
    expect(sh.timezoneLabel).toBe("Asia/Shanghai");
    expect(sh.relativeLabel).toBe("15 小时后");

    const la = formatWakeDateTimeInTimezone(nextUtc, "America/Los_Angeles", nowUtc);
    expect(la.dateLabel).toBe("2026-12-24");
    expect(la.timeLabel).toBe("17:00");
    expect(la.timezoneLabel).toBe("America/Los_Angeles");

    // Overdue / due relative formatting never fabricates completion
    expect(formatWakeRelativeTime(nowUtc - 20_000, nowUtc)).toBe("已到点");
    expect(formatWakeRelativeTime(nowUtc - 5 * 60_000, nowUtc)).toBe("已逾 5 分钟");

    const base = {
      accountId: "acc_1",
      machineId: "dev_m1",
      kind: "delay" as const,
      timezone: "Asia/Shanghai",
      misfirePolicy: "coalesce_once" as const,
      retryCount: 0,
      maxRetries: 3,
      minIntervalMs: 60_000,
      revision: 1,
      idempotencyKey: "k",
      permissionMode: "auto_edit" as const,
      createdAtMs: nowUtc - 10_000,
      updatedAtMs: nowUtc - 5_000,
    };

    const jobs: WakeJobRecord[] = [
      { ...base, id: "wake_other_thread", threadId: "thr_other", title: "其他会话", state: "scheduled", nextRunAtMs: nowUtc + 60_000 },
      { ...base, id: "wake_completed", threadId: "thr_1", title: "已触发完成", state: "completed", nextRunAtMs: nowUtc - 10_000 },
      { ...base, id: "wake_cancelled", threadId: "thr_1", title: "已取消", state: "cancelled", nextRunAtMs: nowUtc + 120_000 },
      { ...base, id: "wake_paused", threadId: "thr_1", title: "暂停的巡检", state: "paused", nextRunAtMs: nowUtc + 300_000 },
      { ...base, id: "wake_later", threadId: "thr_1", title: "晚一点", state: "scheduled", nextRunAtMs: nowUtc + 3_600_000 },
      { ...base, id: "wake_earliest", threadId: "thr_1", title: "最早触发", state: "scheduled", nextRunAtMs: nowUtc + 600_000 },
    ];

    const summary = selectThreadWakeSummary(jobs, "thr_1");
    expect(summary).not.toBeNull();
    expect(summary!.primary.id).toBe("wake_earliest");
    expect(summary!.all.map(j => j.id)).toEqual(["wake_earliest", "wake_later", "wake_paused"]);
    expect(summary!.pausedCount).toBe(1);
    expect(summary!.activeCount).toBe(2);

    // Terminal-only thread returns null so fired/cancelled wakes disappear cleanly
    const terminalOnly = selectThreadWakeSummary(
      [{ ...base, id: "wake_done_only", threadId: "thr_done", title: "已完成", state: "completed" }],
      "thr_done",
    );
    expect(terminalOnly).toBeNull();
  });
});
