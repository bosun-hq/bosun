import { expect, open, test } from "nsh/test";

const prompt = "你的模型ID是";
const create = "|thread_create:codex:prj_berth";
async function save(scenario: string, scratch = false) {
  const app = await open("./testing/NewThreadTodoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, host: { params: { scenario } } });
  await app.waitFor("id:new-thread-workspace:shared");
  await app.press(scratch ? "id:new-thread-workspace:scratch" : "id:new-thread-workspace:shared");
  await app.type("id:new-thread-input", prompt);
  await app.press("id:save-todo-thread");
  await app.wait(1500);
  return app;
}
for (const scenario of ["ready", "busy", "metadata-sync"]) {
  test("save a Codex todo with one signed creation and no dispatch during " + scenario, async () => {
    const app = await save(scenario);
    expect(app.texts()).toContain(create + "|" + prompt + "|todo");
    expect(app.value("id:composer")).toBe(prompt);
  });
}
test("a scratch todo creates a project-less thread and keeps the draft", async () => {
  const app = await save("ready", true);
  expect(app.texts()).toContain("|thread_create:codex:null|" + prompt + "|todo");
  expect(app.value("id:composer")).toBe(prompt);
});
test("a paused identity cannot sign, leaves the draft in place, and stops waiting", async () => {
  const app = await save("paused");
  expect(app.texts().join(" ")).not.toContain("thread_create");
  expect(app.shows("text:/设备列表仍在同步/")).toBe(true);
  expect(app.value("id:new-thread-input")).toBe(prompt);
  expect(app.enabled("id:save-todo-thread")).toBe(true);
});
test("a failure after signing does not submit another creation", async () => {
  const app = await save("transport");
  expect(app.texts()).toContain(create);
  expect(app.value("id:new-thread-input")).toBe(prompt);
  expect(app.shows("id:new-thread-todo-error")).toBe(true);
});
test("a permanent metadata failure preserves the new thread and draft and reports partial success", async () => {
  const app = await save("metadata-failure");
  expect(app.texts()).toContain(create + "|" + prompt);
  expect(app.shows("text:/线程已创建，部分任务信息未同步/")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("fixture-only");
  expect(app.value("id:composer")).toBe(prompt);
});
