// Work paused at a usage limit (§8.8, §8.1b, §5.7): 改派 with its destinations and carried context, 放弃原尝试, what a card
// says about retirement, and 换个运行时 and 不再续跑 on a paused thread. Headless: `nsh test PausedActions.test.tsx`. The
// signed commands themselves are tests/integration and apps/bosund/src/subtasks/paused-actions-e2e.test.ts.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { CARRY_SECRET, CURRENT_RUNTIME, pausedMessage, SCROLL_TO_END } from "./src/data/paused-actions";

/** `ready`: what shows once the thread's paused work is drawn. */
const start = async (params: Record<string, string> = {}, ready = "id:paused-reassign:r_paused") => {
  const app = await open("./testing/PausedActionsApp.tsx", { platform: "macos", width: 1440, height: 3200, clock: {}, host: { params } });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-pay");
  await app.waitFor(ready);
  return app;
};
const calls = (app: App) => (app.texts().find(text => /^(reassign|preview|give-up|end|switch) /.test(text)) ?? "").split("|").filter(Boolean);

test("改派 lists machine and runtime rows, says what it will use, and signs one command", async () => {
  const app = await start();
  await app.press("id:paused-reassign:r_paused");
  await app.waitFor("id:reassign-dialog");
  expect(app.shows(`id:reassign-row:dev-vm:codex >> text:${CURRENT_RUNTIME}`)).toBe(true);
  expect(app.shows("id:reassign-row:dev-vm:claude >> text:使用该机器当前登录的账号")).toBe(true);
  expect(app.shows("id:reassign-confirmation")).toBe(false);
  await app.press("id:reassign-row:dev-vm:claude");
  expect(app.texts()).toContain("将用掉 1 次重试（已用 1/3）。");
  expect(app.texts()).toContain("不带上下文。");
  await app.press("id:reassign-confirm");
  await app.waitFor("text:reassign t-pay tsk_paused.a1 dev-vm claude plain");
});

test("context taken to another machine is shown in full and confirmed only after reading to its end", async () => {
  const app = await start();
  await app.press("id:paused-reassign:r_paused");
  await app.press("id:reassign-row:mac-mini:claude");
  await app.press("id:reassign-carry");
  await app.waitFor("id:reassign-excerpt:r_paused");
  expect(app.texts()).toContain(SCROLL_TO_END);
  expect(app.enabled("id:reassign-confirm")).toBe(false);
  await app.scroll("id:reassign-excerpt:r_paused", 10_000);
  await app.waitFor(`text:${SCROLL_TO_END}`, { state: "gone" });
  await app.press("id:reassign-confirm");
  await app.waitFor("text:/reassign t-pay tsk_paused.a1 mac-mini claude carry/");
});

test("an excerpt that could not be read is asked again by 重试", async () => {
  const app = await start({ unreadable: "1" });
  await app.press("id:paused-reassign:r_paused");
  await app.press("id:reassign-row:mac-mini:claude");
  await app.press("id:reassign-carry");
  await app.waitFor(`text:${pausedMessage("unavailable")}`);
  expect(app.enabled("id:reassign-confirm")).toBe(false);
  await app.press("id:reassign-excerpt-retry");
  await app.waitFor("id:reassign-excerpt:r_paused");
  expect(app.shows("id:reassign-excerpt-retry")).toBe(false);
  expect(app.texts()).not.toContain(pausedMessage("unavailable"));
  expect(calls(app)).toEqual(["preview tsk_paused.a1", "preview tsk_paused.a1"]);
});

test("turning the context off and on asks again for a failed excerpt, and keeps one that was read", async () => {
  const app = await start({ unreadable: "1" });
  await app.press("id:paused-reassign:r_paused");
  await app.press("id:reassign-row:mac-mini:claude");
  await app.press("id:reassign-carry");
  await app.waitFor("id:reassign-excerpt-retry");
  await app.press("id:reassign-carry");
  await app.press("id:reassign-carry");
  await app.waitFor("id:reassign-excerpt:r_paused");
  await app.press("id:reassign-carry");
  await app.press("id:reassign-carry");
  await app.waitFor("id:reassign-excerpt:r_paused");
  expect(calls(app)).toEqual(["preview tsk_paused.a1", "preview tsk_paused.a1"]);
});

test("a group says that an excerpt could not be read, and 重试 reads only that one", async () => {
  const app = await start({ group: "1", unreadable: "1" }, "id:group-reassign-signed");
  await app.press("id:group-reassign-signed");
  await app.press("id:reassign-row:dev-vm:claude");
  await app.press("id:reassign-carry");
  await app.waitFor(`text:${pausedMessage("unavailable")}`);
  expect(app.enabled("id:reassign-confirm")).toBe(false);
  await app.press("id:reassign-excerpt-retry");
  await app.waitFor("id:reassign-excerpt-status", { state: "gone" });
  expect(app.enabled("id:reassign-confirm")).toBe(true);
  expect(calls(app)).toEqual(["preview tsk_paused.a1", "preview tsk_paused2.a1", "preview tsk_paused.a1"]);
});

test("a child that asked for a secret is reassigned only without its context", async () => {
  const app = await start({ noCarry: "1" });
  await app.press("id:paused-reassign:r_paused");
  await app.press("id:reassign-row:dev-vm:claude");
  expect(app.texts()).toContain(CARRY_SECRET);
  expect(app.enabled("id:reassign-carry")).toBe(false);
  expect(calls(app)).toEqual([]);
});

test("放弃原尝试 states what stays unknown before anything is signed", async () => {
  const app = await start();
  expect(app.shows("id:paused-retirement:r_stuck")).toBe(true);
  await app.press("id:paused-give-up:r_stuck");
  await app.waitFor("id:give-up-dialog");
  expect(app.texts()).toContain("它之后产生的结果会被拒收。");
  expect(calls(app)).toEqual([]);
  await app.press("id:give-up-confirm");
  await app.waitFor("text:give-up tsk_stuck.a0 gone");
});

test("a card with an unconfirmed delivery says it may have run", async () => {
  const app = await start();
  expect(app.shows("id:paused-delivery:r_lost")).toBe(true);
  expect(app.texts()).toContain("上下文是否送达无法确认；这次尝试可能已经执行过一部分。不会自动重发。");
});

test("a paused thread ends or switches at its pause", async () => {
  const app = await start();
  await app.press("id:strip-end");
  await app.waitFor("text:end t-pay pause_thread");
  await app.press("id:strip-switch-pause");
  await app.waitFor("id:paused-switch-list");
  // The thread's writer is Mac mini: only its runtimes can be picked.
  expect(app.texts()).toContain("线程在 Mac mini 上，只能换这台的运行时");
  await app.press("id:switch-row:mac-mini:Codex");
  await app.press("id:paused-switch-confirm");
  await app.waitFor("text:/switch t-pay codex pause_thread/");
});

test("a writer without the actions offers none of them", async () => {
  const app = await open("./testing/PausedActionsApp.tsx",
    { platform: "macos", width: 1440, height: 3200, clock: {}, host: { params: { cap: "none" } } });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:paused-retirement:r_stuck");
  expect(app.shows("id:paused-reassign:r_paused")).toBe(false);
  expect(app.shows("id:strip-end")).toBe(false);
});
