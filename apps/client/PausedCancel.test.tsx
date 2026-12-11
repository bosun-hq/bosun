// 取消 on a subtask paused at a usage limit, and 停止全部 on a limit group (§5.7, §8.1a): both use the card's own signed stop or
// cancel under the card's own gate, so no member is offered a command that could only fail, and a refusal shows on its card.
// Headless: `nsh test PausedCancel.test.tsx`. The signed command itself is tests/integration/client-task-commands.test.ts.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { taskCommandMessage } from "./src/data/subtask-actions";

const start = async (params: Record<string, string> = {}) => {
  const app = await open("./testing/PausedCancelApp.tsx", { platform: "macos", width: 1440, height: 3200, clock: {}, host: { params } });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-lim-multi");
  await app.waitFor("id:limit-group:mac-mini|cl-2|five_hour");
  return app;
};

const calls = (app: App) => (app.texts().find(text => text.startsWith("cancel ")) ?? "").split("|").filter(Boolean).sort();
const running = ["m-st1", "m-st2", "m-st3"];
const paused = ["m-st4", "m-st5", "m-st6", "m-st7", "m-st8"];
const signed = (ids: string[]) => ids.map(id => `cancel t-lim-multi tsk_${id} tsk_${id}.a1`).sort();

test("取消 on a paused card signs the card's cancel for its exact attempt and holds the control", async () => {
  const app = await start();
  expect(app.shows("id:cancel:m-st8 >> text:取消")).toBe(true);
  await app.press("id:cancel:m-st8");
  await app.waitFor("text:cancel t-lim-multi tsk_m-st8 tsk_m-st8.a1");
  expect(app.shows("id:cancel:m-st8 >> text:正在取消…")).toBe(true);
  // The answer is not the record: the card stays paused until the writer's record moves.
  expect(app.shows("id:subtask-state:m-st8 >> text:已暂停")).toBe(true);
});

test("a refused 取消 says why on that card, in the card's words", async () => {
  const app = await start({ refuse: "m-st8" });
  await app.press("id:cancel:m-st8");
  await app.waitFor("id:paused-error:m-st8");
  expect(app.texts()).toContain(taskCommandMessage("cancel", "closed"));
});

test("the single control is not drawn when the card cannot send: no exact attempt, a writer without the command, or no connection", async () => {
  expect((await start({ bare: "m-st8" })).shows("id:cancel:m-st8")).toBe(false);
  expect((await start({ cap: "none" })).shows("id:cancel:m-st8")).toBe(false);
  const app = await start();
  expect(app.shows("id:cancel:m-st8")).toBe(true);
  await app.press("id:go-offline");
  await app.waitFor("id:cancel:m-st8", { state: "gone" });
});

test("停止全部 on a mixed group stops each running member and cancels each paused one, one signed command each", async () => {
  const app = await start();
  expect(app.shows("id:stop-all >> text:停止全部")).toBe(true);
  await app.press("id:stop-all");
  await app.waitFor("text:/tsk_m-st8.a1/");
  await app.wait(200);
  expect(calls(app)).toEqual(signed([...running, ...paused]));
  expect(app.shows("id:task-stop:m-st1 >> text:正在停止…")).toBe(true);
  expect(app.shows("id:cancel:m-st8 >> text:正在取消…")).toBe(true);
});

test("a member that cannot be sent is left out of 停止全部, and the label counts only the members it covers", async () => {
  const app = await start({ bare: "m-st2,m-st5" });
  expect(app.shows("id:stop-all >> text:停止其中 6 个")).toBe(true);
  await app.press("id:stop-all");
  await app.waitFor("text:/tsk_m-st8.a1/");
  await app.wait(200);
  expect(calls(app)).toEqual(signed(["m-st1", "m-st3", "m-st4", "m-st6", "m-st7", "m-st8"]));
});

test("a partial refusal in 停止全部 shows on the refused card only", async () => {
  const app = await start({ refuse: "m-st1,m-st5,m-st8" });
  await app.press("id:stop-all");
  await app.waitFor("id:paused-error:m-st8");
  await app.waitFor("id:task-command-error:m-st1");
  await app.waitFor("id:group-error:m-st5");
  expect(app.shows(`id:group-row:m-st5 >> text:${taskCommandMessage("cancel", "closed")}`)).toBe(true);
  expect(app.shows("id:group-error:m-st4")).toBe(false);
  expect(app.shows("id:task-command-error:m-st2")).toBe(false);
  expect(app.shows("id:task-stop:m-st2 >> text:正在停止…")).toBe(true);
});

test("no 停止全部 when no member can be sent: a writer without the command, or no connection", async () => {
  expect((await start({ cap: "none" })).shows("id:stop-all")).toBe(false);
  const app = await start();
  await app.press("id:go-offline");
  await app.waitFor("id:stop-all", { state: "gone" });
});
