import { expect, test } from "bun:test";
import { DeviceList, Keyring, threadKey } from "@bosun/identity";
import { CommandClient } from "../../apps/client/src/commands/client";
import { incomingTaskRecord, type IncomingTaskEntry, type IncomingTaskFocus } from "../../apps/client/src/data/incoming-tasks";
import { LiveIncomingTasks } from "../../apps/client/src/data/live-incoming-tasks";
import type { Machine } from "../../apps/client/src/data/types";
import {
  formatOfferExpiry, INCOMING_STATUS_TEXT, isPendingOffer, nextIncomingTickMs, offerBadge, offerBlockReason,
  offerMetaLine, offerModeText, offerNotes, offerResolutionText, partitionIncomingEntries, pendingIncomingCount,
} from "../../apps/client/src/ui/incomingTasksModel";
import { account, ACTIVE, fixtureEntries, mini, phone, vm } from "../../packages/identity/src/fixture";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

const makeOffer = (overrides: Partial<IncomingTaskEntry["request"]> = {}, state?: Partial<IncomingTaskEntry>): IncomingTaskEntry => ({
  request: {
    target: "dev-vm",
    source: "mac-mini",
    thread: "thr_inbox",
    task: "tsk_1",
    attempt: "tsk_1.a1",
    spawnDigest: "A".repeat(43),
    request: "req_1",
    policyRevision: 2,
    expiresAt: NOW + 3_600_000,
    project: "pay-core",
    runtime: "codex",
    mode: "approval_required",
    textPreview: "Verify callback signature",
    ...overrides,
  },
  state: "pending",
  availability: "ready",
  canRemember: true,
  ...state,
} as IncomingTaskEntry);

const machineWithPolicy = (policy: NonNullable<NonNullable<Machine["machineSettings"]>["taskPolicy"]>): Pick<Machine, "machineSettings"> => ({
  machineSettings: { labelRevision: 1, daemonVersion: "0.14.0", registeredProjects: 1, taskPolicy: policy },
});

test("pending offer helpers classify expiry and next tick accurately", () => {
  const soon = makeOffer({ attempt: "tsk_1.a1", expiresAt: NOW + 30_000 });
  const later = makeOffer({ attempt: "tsk_1.a2", expiresAt: NOW + 180_000 });
  const elapsed = makeOffer({ attempt: "tsk_1.a3", expiresAt: NOW - 1 });
  const resolved = makeOffer({ attempt: "tsk_1.a4" }, { state: "resolved", decision: "accept", decidedBy: "dev_mac", at: NOW - 5_000 });

  expect(isPendingOffer(soon, NOW)).toBe(true);
  expect(isPendingOffer(elapsed, NOW)).toBe(false);
  expect(isPendingOffer(resolved, NOW)).toBe(false);
  expect(pendingIncomingCount([soon, later, elapsed, resolved], NOW)).toBe(2);

  // <= 60s remaining wakes up at exact expiry instant; > 60s wakes up every 60s when countdown=true, else at exact expiry.
  expect(nextIncomingTickMs([soon, later], NOW, true)).toBe(30_000);
  expect(nextIncomingTickMs([later], NOW, true)).toBe(60_000);
  expect(nextIncomingTickMs([later], NOW, false)).toBe(180_000);
  expect(nextIncomingTickMs([elapsed, resolved], NOW, true)).toBeNull();
});

test("partitionIncomingEntries puts soonest-expiring pending first, newest history after, and honors focus scope", () => {
  const pLate = makeOffer({ task: "tsk_a", attempt: "tsk_a.a1", expiresAt: NOW + 7_200_000 });
  const pSoon = makeOffer({ task: "tsk_b", attempt: "tsk_b.a1", expiresAt: NOW + 600_000 });
  const hOld = makeOffer({ task: "tsk_c", attempt: "tsk_c.a1", expiresAt: NOW - 120_000 }, { state: "expired" });
  const hNew = makeOffer({ task: "tsk_d", attempt: "tsk_d.a1" }, { state: "resolved", decision: "decline", decidedBy: "dev_mac", at: NOW - 10_000 });

  const all = partitionIncomingEntries([pLate, hOld, pSoon, hNew], null, NOW);
  expect(all.pending.map((e) => e.request.task)).toEqual(["tsk_b", "tsk_a"]);
  expect(all.history.map((e) => e.request.task)).toEqual(["tsk_d", "tsk_c"]);

  const focus: IncomingTaskFocus = { parentThread: "t-pay", itemId: "itm_1", source: "mac-mini", target: "dev-vm", task: "tsk_a", attempt: "tsk_a.a1" };
  const focused = partitionIncomingEntries([pLate, pSoon, hNew], focus, NOW);
  expect(focused.pending.map((e) => e.request.task)).toEqual(["tsk_a"]);
  expect(focused.history).toEqual([]);
});

test("formatOfferExpiry formats remaining durations with units and never shows 0 minutes", () => {
  expect(formatOfferExpiry(NOW, NOW)).toBe("已过期");
  expect(formatOfferExpiry(NOW - 5_000, NOW)).toBe("已过期");
  expect(formatOfferExpiry(Number.NaN, NOW)).toBe("已过期");
  expect(formatOfferExpiry(NOW + 45_000, NOW)).toBe("不足 1 分钟");
  expect(formatOfferExpiry(NOW + 90_000, NOW)).toBe("2 分钟");
  expect(formatOfferExpiry(NOW + 2 * 3_600_000, NOW)).toBe("2 小时");
  expect(formatOfferExpiry(NOW + 2 * 3_600_000 + 15 * 60_000, NOW)).toBe("2 小时 15 分钟");
  expect(formatOfferExpiry(NOW + 26 * 3_600_000, NOW)).toBe("1 天");
});

test("offerModeText surfaces Rule 4 mode ceiling narrowing without loosening requested mode", () => {
  const basePolicy = {
    revision: 1,
    default: { decision: "ask" as const, maxMode: "auto_edit" as const, projects: "all" as const, runtimes: "all" as const },
    cap: null,
    localCap: null,
    peers: [],
  };
  expect(offerModeText("auto", undefined)).toBe("自动");
  expect(offerModeText("auto", machineWithPolicy(basePolicy))).toBe("自动");
  expect(offerModeText("auto", machineWithPolicy({ ...basePolicy, cap: "approval_required" }))).toBe("自动（目标上限：需审批）");
  expect(offerModeText("approval_required", machineWithPolicy({ ...basePolicy, cap: "auto_edit", localCap: "read_only" }))).toBe("需审批（目标上限：只读）");
  expect(offerModeText("read_only", machineWithPolicy({ ...basePolicy, cap: "approval_required", localCap: "read_only" }))).toBe("只读");
});

test("offerBadge, offerMetaLine, offerBlockReason, offerResolutionText, and offerNotes cover waiting, expired, disconnected, resolved, and stale states", () => {
  const entry = makeOffer({ mode: "auto", expiresAt: NOW + 45 * 60_000 });
  const capped = machineWithPolicy({
    revision: 1,
    default: { decision: "ask", maxMode: "approval_required", projects: "all", runtimes: "all" },
    cap: null,
    localCap: null,
    peers: [],
  });
  expect(offerBadge(entry, true)).toEqual({ text: "等你允许", tone: "warning" });
  expect(offerBadge(entry, false)).toEqual({ text: "已过期", tone: "muted" });
  expect(offerMetaLine(entry.request, { projectName: "pay-core", target: capped, resolved: false, pending: true, now: NOW }))
    .toBe("pay-core · 自动（目标上限：需审批） · 剩余 45 分钟");
  expect(offerMetaLine(entry.request, { projectName: "pay-core", target: capped, resolved: false, pending: false, now: NOW }))
    .toBe("pay-core · 自动（目标上限：需审批） · 已过期");

  expect(offerBlockReason({ readOnly: true, online: true, focusValid: true, availability: "ready", targetName: "Remote Dev VM" }))
    .toBe("当前为只读状态，无法处理此请求。");
  expect(offerBlockReason({ readOnly: false, online: false, focusValid: true, availability: "ready", targetName: "Remote Dev VM" }))
    .toBe("当前已离线，重新连接后可处理。");
  expect(offerBlockReason({ readOnly: false, online: true, focusValid: false, availability: "ready", targetName: "Remote Dev VM" }))
    .toBe("这次尝试已不再等待接单决定。");
  expect(offerBlockReason({ readOnly: false, online: true, focusValid: true, availability: "offline", targetName: "Remote Dev VM" }))
    .toBe("Remote Dev VM 当前离线，上线后可处理。");
  expect(offerBlockReason({ readOnly: false, online: true, focusValid: true, availability: "forbidden", targetName: "Remote Dev VM" }))
    .toBe("当前无法在这台设备上处理此请求。");

  const devices = [{ id: "dev_phone", name: "iPhone", current: true }, { id: "dev_mac", name: "Mac mini" }];
  const machines = [{ id: "dev_vm", name: "Remote Dev VM" }];
  expect(offerResolutionText("dev_phone", NOW - 60_000, NOW, devices, machines)).toContain("由 这台设备 处理");
  expect(offerResolutionText("dev_mac", NOW - 60_000, NOW, devices, machines)).toContain("由 Mac mini 处理");
  expect(offerResolutionText("dev_vm", NOW - 60_000, NOW, devices, machines)).toContain("由 Remote Dev VM 处理");
  const unknownResolution = offerResolutionText("dev_unknown", NOW - 60_000, NOW, devices, machines);
  expect(unknownResolution).toContain("由 另一台设备 处理");
  expect(unknownResolution).not.toContain("dev_unknown");

  const resolvedEntry = makeOffer({}, { state: "resolved", decision: "accept", decidedBy: "dev_mac", at: NOW - 60_000 });
  const resolvedWithSkip = offerNotes({
    id: "dev-vm:tsk_1.a1", entry: resolvedEntry, pending: false, ready: false, status: "remember_skipped",
    slowSending: false, readOnly: false, online: true, focusValid: true, targetName: "Remote Dev VM", now: NOW, devices,
  });
  expect(resolvedWithSkip.map((n) => n.testID)).toEqual(["incoming-resolved:dev-vm:tsk_1.a1", "incoming-status:dev-vm:tsk_1.a1"]);
  expect(resolvedWithSkip[1]!.text).toBe(INCOMING_STATUS_TEXT.remember_skipped);

  const staleNote = offerNotes({
    id: "dev-vm:tsk_1.a1", entry, pending: true, ready: false, status: "stale",
    slowSending: false, readOnly: false, online: true, focusValid: true, targetName: "Remote Dev VM", now: NOW,
  });
  expect(staleNote).toEqual([{ testID: "incoming-status:dev-vm:tsk_1.a1", text: INCOMING_STATUS_TEXT.stale, tone: "warning" }]);

  const offlineNote = offerNotes({
    id: "dev-vm:tsk_1.a1", entry: { ...entry, availability: "offline" }, pending: true, ready: false, status: undefined,
    slowSending: false, readOnly: false, online: true, focusValid: true, targetName: "Remote Dev VM", now: NOW,
  });
  expect(offlineNote).toEqual([{ testID: "incoming-unavailable:dev-vm:tsk_1.a1", text: "Remote Dev VM 当前离线，上线后可处理。", tone: "warning" }]);
});

test("phone inbox decision aborts with not_sent if user leaves the screen during refresh before signing", async () => {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const { key, thread } = threadKey({ list, writer: vm });
  const keyring = new Keyring(thread.thread);
  keyring.add(key);
  let viewing = true;
  let signed = 0;
  const offer = incomingTaskRecord({ target: vm.device, thread: thread.thread }, {
    item: "req_phone", kind: "task_request", status: "pending", ts: 1,
    data: {
      request: "req_phone", source: mini.device, task: "tsk_phone", attempt: "tsk_phone.a1",
      spawnDigest: "C".repeat(42) + "A", project: "pay-core", runtime: "codex", mode: "approval_required",
      textPreview: "Run phone admission check", expiresAt: Date.now() + 60_000, policyRevision: 1,
    },
  })!;
  const commands = Object.assign(new CommandClient({
    account: account.account,
    signCommand() { throw new Error("unused"); },
    async openCommand() { throw new Error("unused"); },
    recordContext: () => ({ list }),
  }, { send: () => false }), {
    async decideTask() {
      signed++;
      return { replyTo: "cmd_1", outcome: "accepted", disposition: "applied", at: 1, attempt: "tsk_phone.a1", state: "accepted", revision: 2 } as const;
    },
  });
  const adapter = new LiveIncomingTasks({
    async incomingTasks() {
      // Simulate navigating back from the phone inbox while the stream refresh is in flight.
      viewing = false;
      return [offer];
    },
    committedWriter: () => mini.device,
    committedRecord: () => undefined,
  }, { status: "ready", deviceId: phone.device, recordContext: () => ({ list, keyring }) }, commands, () => true, () => true);

  await adapter.refresh(thread.thread);
  expect(await adapter.decide({ request: offer.request, decision: "accept", remember: false, stillViewing: () => viewing })).toBe("not_sent");
  expect(signed).toBe(0);
});
