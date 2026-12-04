// Phone incoming task-admission inbox tests (Issue #967) at 390x844 and 320pt narrow viewports, light and dark.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import type { ThreadSummary } from "./src/data/types";
import { threadSections, waitingBadge, waitingDetail } from "./src/ui/mobile/threadListModel";
import { touchTargets, undersized } from "./testing/touch";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 }, clock: {} } as const;
const start = async (params: Record<string, string> = {}, opts: { width?: number; scheme?: "light" | "dark" } = {}): Promise<App> => {
  const app = await open("./testing/MobileIncomingApp.tsx", { ...phone, width: opts.width ?? 390, host: { params } });
  if (opts.scheme === "dark") await app.setColorScheme("dark");
  await app.waitFor("id:thread-search");
  return app;
};
const disabled = { code: "ERR_NSH_TEST_DISABLED" };
const text = (app: App) => app.texts().join("\n");

test("pending offers surface on Threads, Subtasks tab badge, and Subtasks tab; accept and decline sign directly on phone", async () => {
  const app = await start();
  await app.waitFor("id:incoming-tasks-entry");
  expect(app.shows("id:incoming-tasks-entry >> text:接单请求")).toBe(true);
  expect(app.shows("id:incoming-tasks-entry >> text:2 条待处理")).toBe(true);
  expect(app.shows("id:tab-badge:subtasks")).toBe(true);

  // Also reachable from the Subtasks tab.
  await app.press("id:tab:subtasks");
  await app.waitFor("id:subtasks-incoming-entry");
  expect(app.shows("id:subtasks-incoming-entry >> text:2 条待处理")).toBe(true);
  await app.press("id:subtasks-incoming-entry");
  await app.waitFor("id:incoming-tasks-screen");

  // Offer details show source, target, project, mode (with Rule 4 target cap), runtime, and expiry.
  const first = "dev-vm:tsk_incoming.a1";
  const second = "mbp:tsk_second.a1";
  await app.waitFor(`id:incoming-task:${first}`);
  expect(app.shows(`id:incoming-task:${first} >> text:接单请求 · Codex`)).toBe(true);
  expect(app.shows(`id:incoming-task:${first} >> text:Mac mini → Remote Dev VM`)).toBe(true);
  expect(app.shows(`id:incoming-task:${first} >> text:/pay-core · 自动（目标上限：需审批） · 剩余/`)).toBe(true);
  expect(app.shows(`id:incoming-badge:${first} >> text:等你允许`)).toBe(true);
  expect(app.shows(`id:incoming-task:${second} >> text:接单请求 · Claude Code`)).toBe(true);

  // Decision guard blocks immediate presses right after opening.
  await expect(app.press(`id:incoming-accept:${first}`)).rejects.toMatchObject(disabled);
  await expect(app.press(`id:incoming-decline:${second}`)).rejects.toMatchObject(disabled);
  await app.wait(2000);

  // Accept first offer with remember enabled.
  await app.press(`id:incoming-remember:${first}`);
  await app.press(`id:incoming-accept:${first}`);
  await app.waitFor(`id:incoming-badge:${first} >> text:已接单`);
  expect(app.texts()).toContain(`decided:${first}:accept:true`);
  expect(app.shows(`id:incoming-task:${first} >> text:/由 这台设备 处理/`)).toBe(true);
  expect(app.shows(`id:incoming-accept:${first}`)).toBe(false);

  // Wait out layout-shift dwell after first card moved to history, then decline second offer.
  await app.wait(2000);
  await app.press(`id:incoming-decline:${second}`);
  await app.waitFor(`id:incoming-badge:${second} >> text:已拒绝`);
  expect(app.texts()).toContain(`decided:${second}:decline:false`);

  // Returning to tabs shows zero pending offers: tab dot and Threads entry disappear.
  await app.press("id:mobile-back");
  await app.waitFor("id:subtasks-incoming-entry");
  expect(app.shows("id:tab-badge:subtasks")).toBe(false);
  expect(app.shows("id:subtasks-incoming-entry >> text:2 条")).toBe(true);
  await app.press("id:tab:threads");
  await app.waitFor("id:thread-search");
  expect(app.shows("id:incoming-tasks-entry")).toBe(false);
});

test("parent pending_policy subtask card drops go-to-desktop copy and focuses the exact offer in the phone inbox", async () => {
  const app = await start();
  await app.press("id:thread:t-pay");
  await app.waitFor("id:incoming-task-view:itm_pending");
  expect(app.shows("id:subtask:itm_pending >> text:Remote Dev VM 要求你允许 Mac mini 给它派任务。")).toBe(true);
  expect(text(app)).not.toContain("请在桌面版处理接单请求");

  await app.press("id:incoming-task-view:itm_pending");
  await app.waitFor("id:incoming-task:dev-vm:tsk_incoming.a1");
  // Focused view hides unrelated offers until 查看全部接单请求 is tapped.
  expect(app.shows("id:incoming-task:mbp:tsk_second.a1")).toBe(false);
  expect(app.shows("id:incoming-show-all")).toBe(true);

  await app.press("id:incoming-show-all");
  await app.waitFor("id:incoming-task:mbp:tsk_second.a1");
  expect(app.shows("id:incoming-show-all")).toBe(false);

  // Back returns cleanly to the parent thread with composer intact.
  await app.press("id:mobile-back");
  await app.waitFor("id:incoming-task-view:itm_pending");

  // Read-only imported thread never exposes 查看接单请求 or desktop redirect copy.
  await app.press("id:mobile-back");
  await app.waitFor("id:thread:t-imp-retry");
  await app.press("id:thread:t-imp-retry");
  await app.waitFor("id:subtask:itm_pending");
  expect(app.shows("id:incoming-task-view:itm_pending")).toBe(false);
  expect(text(app)).not.toContain("请在桌面版处理接单请求");
});

test("covers waiting, target offline, expired, resolved on another device, and live expiry on phone", async () => {
  const app = await start({ mode: "states" });
  await app.waitFor("id:incoming-tasks-entry");
  await app.press("id:incoming-tasks-entry");
  await app.waitFor("id:incoming-task:dev-vm:tsk_wait.a1");

  // Waiting offer.
  expect(app.shows("id:incoming-badge:dev-vm:tsk_wait.a1 >> text:等你允许")).toBe(true);
  // Offline target machine offer: disabled with clear offline notice.
  expect(app.shows("id:incoming-task:mbp:tsk_off.a1 >> text:/当前离线，上线后可处理/")).toBe(true);
  await app.wait(2000);
  await expect(app.press("id:incoming-accept:mbp:tsk_off.a1")).rejects.toMatchObject(disabled);
  // Expired offer: badge 已过期, no decision buttons.
  expect(app.shows("id:incoming-badge:dev-vm:tsk_exp.a1 >> text:已过期")).toBe(true);
  expect(app.shows("id:incoming-accept:dev-vm:tsk_exp.a1")).toBe(false);
  // Resolved on another device: badge 已接单, names the deciding device, no decision buttons.
  expect(app.shows("id:incoming-badge:dev-vm:tsk_other.a1 >> text:已接单")).toBe(true);
  expect(app.shows("id:incoming-task:dev-vm:tsk_other.a1 >> text:/由 Mac mini 处理/")).toBe(true);
  expect(app.shows("id:incoming-accept:dev-vm:tsk_other.a1")).toBe(false);

  // Live expiry transition while open on phone.
  const expiring = await start({ mode: "expire" });
  await expiring.waitFor("id:incoming-tasks-entry");
  await expiring.press("id:incoming-tasks-entry");
  await expiring.waitFor("id:incoming-badge:dev-vm:tsk_incoming.a1 >> text:等你允许");
  await expiring.wait(5_500);
  await expiring.waitFor("id:incoming-badge:dev-vm:tsk_incoming.a1 >> text:已过期");
  expect(expiring.shows("id:incoming-accept:dev-vm:tsk_incoming.a1")).toBe(false);
});

test("covers disconnected client, stale rejection, retryable not_sent, unknown outcome, remember_skipped, and empty state", async () => {
  // Empty inbox.
  const empty = await start({ mode: "empty" });
  expect(empty.shows("id:incoming-tasks-entry")).toBe(false);
  expect(empty.shows("id:tab-badge:subtasks")).toBe(false);
  await empty.press("id:tab:subtasks");
  await empty.waitFor("id:subtasks-incoming-entry");
  await empty.press("id:subtasks-incoming-entry");
  await empty.waitFor("id:incoming-tasks-empty");
  expect(empty.shows("id:incoming-tasks >> text:没有待处理的接单请求")).toBe(true);

  // Disconnected client.
  const offline = await start({ mode: "offline" });
  await offline.waitFor("id:incoming-tasks-entry");
  await offline.press("id:incoming-tasks-entry");
  await offline.waitFor("id:incoming-offline-banner");
  expect(offline.shows("id:incoming-task:dev-vm:tsk_incoming.a1 >> text:当前已离线，重新连接后可处理。")).toBe(true);
  await offline.wait(2000);
  await expect(offline.press("id:incoming-accept:dev-vm:tsk_incoming.a1")).rejects.toMatchObject(disabled);

  // Stale offer rejection locks controls and shows stale message.
  const stale = await start({ mode: "stale" });
  await stale.waitFor("id:incoming-tasks-entry");
  await stale.press("id:incoming-tasks-entry");
  await stale.waitFor("id:incoming-accept:dev-vm:tsk_incoming.a1");
  await stale.wait(2000);
  await stale.press("id:incoming-accept:dev-vm:tsk_incoming.a1");
  await stale.waitFor("id:incoming-task:dev-vm:tsk_incoming.a1 >> text:这次尝试已不再等待接单决定。");
  await expect(stale.press("id:incoming-accept:dev-vm:tsk_incoming.a1")).rejects.toMatchObject(disabled);

  // not_sent stays retryable and succeeds on retry after the anti-double-tap cooldown.
  const retry = await start({ mode: "not_sent" });
  await retry.waitFor("id:incoming-tasks-entry");
  await retry.press("id:incoming-tasks-entry");
  await retry.waitFor("id:incoming-accept:dev-vm:tsk_incoming.a1");
  await retry.wait(2000);
  await retry.press("id:incoming-accept:dev-vm:tsk_incoming.a1");
  await retry.waitFor("id:incoming-task:dev-vm:tsk_incoming.a1 >> text:决定未发送，可以重试。");
  await retry.wait(2000);
  await retry.press("id:incoming-accept:dev-vm:tsk_incoming.a1");
  await retry.waitFor("id:incoming-badge:dev-vm:tsk_incoming.a1 >> text:已接单");

  // unknown locks controls so an indeterminate delivery never double-decides.
  const unknown = await start({ mode: "unknown" });
  await unknown.waitFor("id:incoming-tasks-entry");
  await unknown.press("id:incoming-tasks-entry");
  await unknown.waitFor("id:incoming-accept:dev-vm:tsk_incoming.a1");
  await unknown.wait(2000);
  await unknown.press("id:incoming-accept:dev-vm:tsk_incoming.a1");
  await unknown.waitFor("id:incoming-task:dev-vm:tsk_incoming.a1 >> text:暂时无法确认决定是否生效。等待目标机器同步。");
  await expect(unknown.press("id:incoming-decline:dev-vm:tsk_incoming.a1")).rejects.toMatchObject(disabled);

  // remember_skipped stays visible after resolved.
  const skipped = await start({ mode: "remember_skipped" });
  await skipped.waitFor("id:incoming-tasks-entry");
  await skipped.press("id:incoming-tasks-entry");
  await skipped.waitFor("id:incoming-remember:dev-vm:tsk_incoming.a1");
  await skipped.wait(2000);
  await skipped.press("id:incoming-remember:dev-vm:tsk_incoming.a1");
  await skipped.press("id:incoming-accept:dev-vm:tsk_incoming.a1");
  await skipped.waitFor("id:incoming-task:dev-vm:tsk_incoming.a1 >> text:决定已生效。接单规则已更新，本次没有修改规则。");
});

test("focused offer becomes non-actionable when parent attempt stops waiting", async () => {
  const app = await start();
  await app.press("id:thread:t-pay");
  await app.waitFor("id:incoming-task-view:itm_pending");
  await app.press("id:incoming-task-view:itm_pending");
  await app.waitFor("id:incoming-accept:dev-vm:tsk_incoming.a1");
  await app.wait(2000);
  await app.press("id:fixture-stale-focus");
  await app.waitFor("id:incoming-task:dev-vm:tsk_incoming.a1 >> text:这次尝试已不再等待接单决定。");
  await expect(app.press("id:incoming-accept:dev-vm:tsk_incoming.a1")).rejects.toMatchObject(disabled);
});

for (const width of [320, 390] as const) {
  test(`viewport ${width}pt with long names: >=44pt touch targets, zero horizontal overflow, light and dark render`, async () => {
    const app = await start({ long: "1" }, { width, scheme: width === 390 ? "dark" : "light" });
    await app.waitFor("id:incoming-tasks-entry");
    const listTargets = await touchTargets(app);
    expect(listTargets["incoming-tasks-entry"]).toBeDefined();
    expect(undersized(listTargets)).toEqual([]);

    await app.press("id:incoming-tasks-entry");
    await app.waitFor("id:incoming-accept:dev-vm:tsk_incoming.a1");
    await app.press("id:probe-touch");
    await app.waitUntil(() => app.texts().some((line) => line.startsWith("touch:mobile-back=")));
    const inboxTargets: Record<string, { width: number; height: number }> = {};
    for (const line of app.texts()) {
      const m = /^touch:(.+)=(\d+)x(\d+)$/.exec(line);
      if (m) inboxTargets[m[1]!] = { width: +m[2]!, height: +m[3]! };
    }
    for (const id of ["mobile-back", "incoming-remember:dev-vm:tsk_incoming.a1", "incoming-accept:dev-vm:tsk_incoming.a1", "incoming-decline:dev-vm:tsk_incoming.a1"]) {
      expect(inboxTargets[id]).toBeDefined();
    }
    expect(undersized(inboxTargets)).toEqual([]);

    await app.press("id:probe-frames");
    await app.waitFor("text:/^frames:/");
    const line = app.texts().find((t) => t.startsWith("frames:"))!;
    const frames = JSON.parse(line.slice("frames:".length)) as Record<string, number[]>;
    const accept = frames["incoming-accept:dev-vm:tsk_incoming.a1"]!;
    const decline = frames["incoming-decline:dev-vm:tsk_incoming.a1"]!;
    const remember = frames["incoming-remember:dev-vm:tsk_incoming.a1"]!;
    for (const rect of [accept, decline, remember]) {
      expect(rect).toBeDefined();
      expect(rect[0]!).toBeGreaterThanOrEqual(0);
      expect(rect[0]! + rect[2]!).toBeLessThanOrEqual(width + 1);
      expect(rect[3]!).toBeGreaterThanOrEqual(44);
    }
    // Accept and decline never overlap horizontally or vertically.
    const clearH = accept[0]! + accept[2]! <= decline[0]! + 1 || decline[0]! + decline[2]! <= accept[0]! + 1;
    const clearV = accept[1]! + accept[3]! <= decline[1]! + 1 || decline[1]! + decline[3]! <= accept[1]! + 1;
    expect(clearH || clearV).toBe(true);
  });
}

test("threadListModel surfaces pending_policy threads in recent waiting rows with 等你允许 badge", () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  const thread: ThreadSummary = {
    id: "t-policy",
    title: "Cross-machine callback check",
    location: { machineId: "mac-mini", project: "pay-gateway", path: "~/src/pay-gateway", branch: "main", runtime: "Claude Code", model: "Sonnet", mode: "需审批" },
    badge: null,
    waiting: [],
    messageCount: 1,
    updatedAt: now - 3 * 86_400_000,
    subtasks: [{ id: "st_1", title: "Verify callback", machine: "dev-vm", runtime: "Codex", state: "pending_policy" }],
  };
  expect(waitingBadge(thread)).toBe("等你允许");
  expect(waitingDetail(thread)).toBe("1 个接单请求等你允许");
  const sections = threadSections([thread], now);
  expect(sections.recent.map((t) => t.id)).toEqual(["t-policy"]);
  expect(sections.ended).toEqual([]);
});
