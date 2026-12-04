// 派给另一台机器 in the desktop composer (testing/DispatchMenuApp.tsx, synthetic data):
// - the `/dispatch` entry exists only for a writable, non-scratch thread whose writer advertises taskOrchestrationV1
// - offline, logged-out, unknown-login, policy-rejected and policy-excluded entries are greyed with their reason
// - a pick writes a visible instruction into the draft and sends nothing; Enter in the menu never sends (the draft built around
//   text already typed is covered as data in tests/client-composer/dispatch-targets.test.ts)
// - an input method's composition never opens or drives the menu
import { expect, open, test } from "nsh/test";

const desktop = { platform: "macos", width: 1440, height: 900 } as const;
const start = (params: Record<string, string> = {}) =>
  open("./testing/DispatchMenuApp.tsx", { ...desktop, host: { params } });

test("`/dispatch` lists other machines, greys what cannot take the task with its reason, and writes the draft without sending", async () => {
  const app = await start();
  await app.waitFor("id:composer");

  await app.type("id:composer", "/dis");
  await app.waitFor("id:composer-menu-cmd:dispatch");
  expect(app.shows("text:派给另一台机器")).toBe(true);
  await app.keyboard.press("enter");
  await app.waitFor("id:dispatch-menu");
  expect(app.value("id:composer")).toBe("");

  // The writer itself is not a target. Each other machine is listed; greyed ones say why.
  expect(app.shows("id:dispatch-machine:mac-mini")).toBe(false);
  expect(app.shows("id:dispatch-machine:dev-vm")).toBe(true);
  expect(app.shows("id:dispatch-machine:dev-vm >> text:/接单前需要在这台机器上批准/")).toBe(true);
  expect(app.shows("id:dispatch-machine:mbp:reason") && app.shows("id:dispatch-machine:mbp >> text:离线")).toBe(true);
  expect(app.shows("id:dispatch-machine:build-box:reason") && app.shows("id:dispatch-machine:build-box >> text:这台机器拒绝来自当前机器的任务")).toBe(true);

  // A greyed machine cannot be entered.
  expect(app.enabled("id:dispatch-machine:mbp")).toBe(false);
  expect(app.enabled("id:dispatch-machine:build-box")).toBe(false);
  expect(app.enabled("id:dispatch-machine:dev-vm")).toBe(true);

  // Enter on the highlighted (first pickable) machine goes to its runtimes; Enter in the menu never sends.
  await app.keyboard.press("enter");
  await app.waitFor("id:dispatch-crumb");
  expect(app.texts()).toContain("dev-vm");
  expect(app.shows("id:dispatch-runtime:claude:reason") && app.shows("id:dispatch-runtime:claude >> text:未登录")).toBe(true);
  expect(app.shows("id:dispatch-runtime:dsh:reason") && app.shows("id:dispatch-runtime:dsh >> text:登录状态未知")).toBe(true);
  expect(app.shows("id:dispatch-runtime:codex:reason")).toBe(false);

  // Back, then forward again with the pointer.
  await app.press("id:dispatch-back");
  await app.waitFor("id:dispatch-crumb", { state: "gone" });
  await app.press("id:dispatch-machine:dev-vm");
  await app.press("id:dispatch-runtime:codex");
  await app.waitFor("id:dispatch-project:prj_pay-core");
  expect(app.texts()).toContain("dev-vm · Codex");
  // The default rule accepts only one of dev-vm's projects.
  expect(app.shows("id:dispatch-project:prj_berth:reason") && app.shows("id:dispatch-project:prj_berth >> text:这台机器不接受这个项目的任务")).toBe(true);
  expect(app.shows("id:dispatch-project:prj_pay-core:reason")).toBe(false);

  await app.keyboard.press("enter");
  await app.waitFor("id:dispatch-menu", { state: "gone" });
  expect(app.value("id:composer")).toBe([
    "请用 bosun 的 spawn_task 把下面的任务派给另一台机器，不要在当前机器上做：",
    "执行机：dev-vm（target: dev-vm）",
    "运行器：Codex（runtime: codex）",
    "项目：pay-core（project: prj_pay-core）",
    "任务：",
  ].join("\n"));
  // Nothing was sent: the instruction is only in the draft.
  expect(app.shows("id:timeline >> text:/spawn_task/")).toBe(false);
});

test("Escape closes the menu and keeps the draft", async () => {
  const app = await start();
  await app.waitFor("id:composer");
  await app.type("id:composer", "/dispatch");
  await app.keyboard.press("enter");
  await app.waitFor("id:dispatch-menu");
  await app.keyboard.press("escape");
  await app.waitFor("id:dispatch-menu", { state: "gone" });
  expect(app.value("id:composer")).toBe("");
});

test("an input method's composition never opens or drives the menu", async () => {
  const app = await start();
  await app.waitFor("id:composer");
  await app.compose("id:composer", "/dis");
  expect(app.shows("id:composer-menu")).toBe(false);
  await app.compose("id:composer", "");

  await app.type("id:composer", "/dispatch");
  await app.keyboard.press("enter");
  await app.waitFor("id:dispatch-menu");
  // While composing, Enter belongs to the input method: the menu stays on its first step and nothing is sent.
  await app.compose("id:composer", "pai");
  await app.keyboard.press("enter");
  expect(app.shows("id:dispatch-crumb")).toBe(false);
  expect(app.shows("id:dispatch-menu")).toBe(true);
  await app.compose("id:composer", "");
});

for (const [name, params] of [
  ["the writer does not advertise taskOrchestrationV1", { orch: "0" }],
  ["the thread is a scratch thread", { scratch: "1" }],
  ["the source is read-only", { readonly: "1" }],
] as const) {
  test(`no entry when ${name}`, async () => {
    const app = await start(params);
    await app.waitFor("id:composer");
    if (params.readonly !== "1") {
      await app.type("id:composer", "/");
      await app.waitFor("id:composer-menu");
    }
    expect(app.shows("id:composer-menu-cmd:dispatch")).toBe(false);
    expect(app.shows("text:派给另一台机器")).toBe(false);
  });
}

test("a subtask card says when its machine is offline, beside the machine, runtime and place it already shows", async () => {
  const online = await start();
  await online.waitFor("text:子任务 · dev-vm · Codex");
  expect(online.shows("text:~/src/pay-core")).toBe(true);
  expect(online.shows("text:/执行机离线/")).toBe(false);

  const app = await start({ offline: "dev-vm" });
  await app.waitFor("text:子任务 · dev-vm · Codex");
  await app.waitFor("text:执行机离线 · 最后在线 8 分钟前");
  // The offline machine is greyed in the menu with the same fact.
  await app.type("id:composer", "/dispatch");
  await app.keyboard.press("enter");
  await app.waitFor("id:dispatch-machine:dev-vm:reason");
  expect(app.enabled("id:dispatch-machine:dev-vm")).toBe(false);
});
