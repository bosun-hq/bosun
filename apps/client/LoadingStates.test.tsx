// P4: Loading states (>300ms skeleton, >10s explicit wait, error + Retry + next retry countdown,
// never 未知 during loading/failure) for quota & initial thread list.
import { expect, open, test } from "nsh/test";

test("P4.1 quota: opening Usage triggers live refresh, shows skeleton after 300ms, slow wait after 10s, error + Retry + countdown on failure, never 未知", async () => {
  const app = await open("./testing/LoadingStatesApp.tsx", {
    platform: "macos",
    width: 1100,
    height: 820,
    clock: {},
    host: { params: { mode: "quota" } },
  });
  await app.waitFor("id:usage-limits");
  expect(app.texts()).toContain("quota-calls:1");

  // < 300ms: no skeleton flash yet.
  expect(app.shows("id:quota-loading")).toBe(false);
  expect(app.texts().join("\n")).not.toContain("当前额度未知");
  expect(app.texts().join("\n")).not.toContain("额度未知");

  // > 300ms: skeleton and 正在获取额度… appear.
  await app.wait(350);
  expect(app.shows("id:quota-loading")).toBe(true);
  expect(app.shows("text:正在获取额度…")).toBe(true);

  // > 10s: explicitly state what it is waiting on.
  await app.wait(10_000);
  expect(app.shows("text:正在等待机器返回额度，已超过 10 秒…")).toBe(true);

  // Failure: specific reason + Retry button + next auto-retry countdown, never 未知.
  await app.press("id:quota-fail");
  await app.waitFor("id:quota-retry:Codex:Mac mini");
  const errText = app.texts().join("\n");
  expect(errText).toContain("获取额度失败，请重试");
  expect(errText).toContain("将于 5 秒后自动重试");
  expect(errText).not.toContain("当前额度未知");
  expect(errText).not.toContain("额度未知");

  // Clicking Retry triggers a fresh manual probe.
  await app.press("id:quota-retry:Codex:Mac mini");
  await app.wait(50);
  expect(app.texts()).toContain("quota-calls:2");

  // Resolving clears the error state cleanly.
  await app.press("id:quota-ok");
  await app.wait(50);
  expect(app.shows("id:quota-loading")).toBe(false);
  app.dispose();
});

test("P4.2 initial thread list: delays skeleton 300ms, shows >10s wait text, and shows error + Retry on failure", async () => {
  const app = await open("./testing/LoadingStatesApp.tsx", {
    platform: "macos",
    width: 1100,
    height: 820,
    clock: {},
    host: { params: { mode: "threads" } },
  });
  await app.waitFor("id:sidebar");

  // Under 300ms: no skeleton flash.
  expect(app.shows("id:sidebar-loading")).toBe(false);

  // After 300ms: skeleton appears.
  await app.wait(350);
  expect(app.shows("id:sidebar-loading")).toBe(true);
  expect(app.shows("text:正在读取线程…")).toBe(true);

  // After 10s: explicit waiting message.
  await app.wait(10_000);
  expect(app.shows("text:正在等待同步线程列表，已超过 10 秒…")).toBe(true);

  // On failure: shows reason + Retry button.
  await app.press("id:threads-fail");
  await app.waitFor("id:sidebar-retry");
  expect(app.shows("id:sidebar-error")).toBe(true);

  // Clicking Retry reloads and populates threads.
  await app.press("id:sidebar-retry");
  await app.wait(50);
  await app.press("id:threads-ok");
  await app.waitFor("id:sidebar-error", { state: "gone" });
  app.dispose();
});

test("createLoadPhase memoizes busy so unrelated ticks never regress slow back to loading, and resets to idle when key changes", async () => {
  const app = await open("./testing/LoadingStatesApp.tsx", {
    platform: "macos",
    width: 600,
    height: 400,
    clock: {},
    host: { params: { mode: "load-phase" } },
  });
  await app.waitFor("id:load-phase-harness");
  expect(app.shows("text:phase:idle")).toBe(true);

  await app.wait(350);
  expect(app.shows("text:phase:loading")).toBe(true);

  // Ticking an unrelated signal while busy stays true must not delay reaching slow.
  await app.wait(5_000);
  await app.press("id:load-phase-tick");
  await app.wait(5_000);
  expect(app.shows("text:phase:slow")).toBe(true);

  // Ticking while already slow must NEVER regress slow back to loading!
  await app.press("id:load-phase-tick");
  await app.wait(400);
  expect(app.shows("text:phase:slow")).toBe(true);

  // Changing key (switching target thread) synchronously resets phase to idle and restarts 300ms/10s timers.
  await app.press("id:load-phase-switch");
  expect(app.shows("text:phase:idle")).toBe(true);
  await app.wait(350);
  expect(app.shows("text:phase:loading")).toBe(true);
  await app.wait(10_000);
  expect(app.shows("text:phase:slow")).toBe(true);

  await app.press("id:load-phase-done");
  expect(app.shows("text:phase:idle")).toBe(true);
  app.dispose();
});

test("StatusBar quota countdown refreshes now immediately on error and ticks every second while popover is open", async () => {
  const app = await open("./testing/LoadingStatesApp.tsx", {
    platform: "macos",
    width: 1100,
    height: 820,
    clock: {},
    host: { params: { mode: "quota" } },
  });
  await app.waitFor("id:usage-limits");
  // Wait 40s so StatusBar's 60s baseline clock would otherwise be 40s stale!
  await app.wait(40_000);
  await app.press("id:quota-fail");
  await app.waitFor("id:quota-retry:Codex:Mac mini");

  await app.press("id:status-quota");
  await app.waitFor("id:quota-details");
  // Must show ~5s countdown (not stale 45s!) and tick down every 1s while popover is open.
  expect(app.texts().join("\n")).toContain("将于 5 秒后自动重试");
  expect(app.texts().join("\n")).not.toContain("45 秒");
  await app.wait(2_000);
  expect(app.texts().join("\n")).toContain("将于 3 秒后自动重试");
  app.dispose();
});

test("store refreshQuota skips redundant mount probe when quota exists, reschedules early timer jitter, and clears stale errors on fresh quota or reconnect", async () => {
  // 1. Populated quota: mounting Usage tab does NOT trigger an automatic quota_refresh.
  const populated = await open("./testing/LoadingStatesApp.tsx", {
    platform: "macos",
    width: 1100,
    height: 820,
    clock: {},
    host: { params: { mode: "quota-populated" } },
  });
  await populated.waitFor("id:usage-limits");
  await populated.wait(100);
  expect(populated.texts()).toContain("quota-calls:0");
  // Manual refresh still triggers explicitly.
  await populated.press("id:quota-manual");
  await populated.wait(50);
  expect(populated.texts()).toContain("quota-calls:1");
  await populated.press("id:quota-ok");
  populated.dispose();

  // 2. Timer jitter on 429 + clearing stale error on fresh discovery quota & reconnect.
  const app = await open("./testing/LoadingStatesApp.tsx", {
    platform: "macos",
    width: 1100,
    height: 820,
    clock: {},
    host: { params: { mode: "quota" } },
  });
  await app.waitFor("id:usage-limits");
  expect(app.texts()).toContain("quota-calls:1");

  // Simulate 429 failure; then lag limits.source.now() by 5ms so the 60s timer fires 5ms early relative to nextRetryAt.
  await app.press("id:quota-fail-429");
  await app.waitFor("id:quota-retry:Codex:Mac mini");
  await app.press("id:quota-lag-5");
  await app.wait(60_000);
  // Early wake must reschedule rather than halting; once real time catches up, auto-retry fires!
  await app.press("id:quota-lag-0");
  await app.wait(20);
  expect(app.texts()).toContain("quota-calls:2");

  // Fail again, then push fresh discovery quota -> stale error resets back to idle!
  await app.press("id:quota-fail");
  await app.waitFor("text:quota-phase:error");
  await app.press("id:quota-push-fresh");
  await app.waitFor("text:quota-phase:idle");

  // Disconnect + manual retry produces disconnected error; reconnecting clears it back to idle!
  await app.press("id:quota-disconnect");
  await app.press("id:quota-manual");
  await app.waitFor("text:quota-phase:error");
  await app.press("id:quota-reconnect");
  await app.waitFor("text:quota-phase:idle");
  app.dispose();
});
