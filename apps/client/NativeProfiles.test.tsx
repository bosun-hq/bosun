// Native-mediated execution profiles on the production shells over synthetic data: the DSH consent on a runtime switch
// (testing/ThreadComposerApp.tsx, `dsh`), and the thread's chip, legacy marker and adoption, the source approval card, the task
// cards and the version-2 retry, and the incoming request (testing/NativeProfilesApp.tsx). Nothing is signed before the person
// confirms the profile; a profile this client does not know is never approvable. Headless: `nsh test NativeProfiles.test.tsx`.
// The pure rules are tests/client-profiles/native-profiles.test.ts.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const text = (app: App) => app.texts().join("\n");
const calls = (app: App) => app.texts().find(line => /^(approve|adopt|retry|decide) /.test(line))?.split("|") ?? [];

const composer = async (params: Record<string, string>) => {
  const app = await open("./testing/ThreadComposerApp.tsx", { platform: "macos", width: 1312, height: 900, host: { params } });
  await app.waitFor("id:thread:t-sync");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:composer");
  return app;
};
const switches = (app: App) => text(app).split("\n").filter(line => line.startsWith("switch:")).map(line => JSON.parse(line.slice(7)));

const profiles = async (params: Record<string, string>, wait = "id:composer") => {
  const app = await open("./testing/NativeProfilesApp.tsx", { platform: "macos", width: 1440, height: 3000, clock: {}, host: { params } });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  if (wait.startsWith("id:approval-profile")) {
    const id = wait.split(":").at(-1);
    const reveal = `id:approval-show:${id}`;
    if (app.shows(reveal)) await app.press(reveal);
  }
  await app.waitFor(wait);
  return app;
};

test("switching to DSH shows the consent in full and signs the switch with the profile; cancel sends nothing", async () => {
  const app = await composer({ dsh: "offered" });
  await app.press("id:runtime");
  await app.press("id:model-runtime:DSH");
  await app.press("id:model-option:dsh-1");
  await app.waitFor("id:model-switch-profile");
  expect(text(app)).toContain("使用 DSH");
  expect(text(app)).toContain("从不替你作答");
  expect(text(app)).toContain("每次选择 DSH 时都会显示");
  await app.press("id:model-switch-cancel");
  expect(switches(app)).toEqual([]);
  await app.press("id:runtime");
  await app.press("id:model-runtime:DSH");
  await app.press("id:model-option:dsh-1");
  await app.press("id:model-switch-confirm");
  await app.waitFor("id:model-switch-confirm", { state: "gone" });
  expect(switches(app)).toEqual([{ thread: "t-sync", epoch: 0, runtime: "dsh", settings: { model: "dsh-1", effort: "medium" }, profile: "dsh_native_default" }]);
});

test("a new runtime epoch invalidates an open DSH switch confirmation", async () => {
  const app = await composer({ dsh: "offered", epochChange: "1" });
  await app.press("id:runtime");
  await app.press("id:model-runtime:DSH");
  await app.press("id:model-option:dsh-1");
  await app.waitFor("id:model-switch-profile");
  await app.keyboard.press("alt+v");
  await app.waitFor("id:model-switch-profile", { state: "gone" });
  expect(switches(app)).toEqual([]);
});

test("a writer that does not advertise the profile keeps DSH out of the picker", async () => {
  const app = await composer({ dsh: "outdated" });
  await app.press("id:runtime");
  await app.waitFor("id:model-picker");
  expect(app.shows("id:model-runtime:DSH")).toBe(false);
  expect(app.shows("id:model-option:dsh-1")).toBe(false);
  expect(text(app)).not.toContain("上的 Bosun 需要更新后才能使用 DSH。");
  expect(switches(app)).toEqual([]);
});

test("a profile thread shows its chip and explainer, and offers no adoption", async () => {
  const app = await profiles({ thread: "valid", advertise: "1" }, "id:profile-chip");
  expect(app.shows("id:profile-chip >> text:DSH 执行配置")).toBe(true);
  await app.press("id:profile-chip");
  await app.waitFor("id:profile-explainer");
  expect(app.shows("id:profile-adopt")).toBe(false);
});

test("a legacy DSH thread shows the marker; adoption shows the full confirmation and signs exactly the header's runtime and epoch", async () => {
  const app = await profiles({ thread: "legacy", advertise: "1" }, "id:profile-chip");
  expect(app.shows("id:profile-chip >> text:DSH · 未记录执行配置")).toBe(true);
  await app.press("id:profile-chip");
  await app.waitFor("id:profile-adopt");
  expect(calls(app)).toEqual([]);
  await app.press("id:profile-adopt");
  await app.waitFor("id:profile-adoption-confirm");
  const body = text(app);
  expect(body).toContain("线程：“支付回调偶发 500”");
  expect(body).toContain("这个线程是在 Bosun 记录执行配置之前开始的");
  expect(body).toContain("可能会接着运行");
  expect(body).toContain("从不替你作答");
  expect(calls(app)).toEqual([]);
  await app.press("id:profile-adoption-confirm");
  await app.waitUntil(() => calls(app).length === 1);
  expect(calls(app)).toEqual(["adopt t-pay dsh 0 dsh_native_default"]);
});

test("reopening the legacy marker while adoption is in flight cannot submit it again", async () => {
  const app = await profiles({ thread: "legacy", advertise: "1", adopt: "hold" }, "id:profile-chip");
  await app.press("id:profile-chip");
  await app.press("id:profile-adopt");
  await app.press("id:profile-adoption-confirm");
  await app.waitUntil(() => calls(app).length === 1);
  await app.press("id:profile-chip");
  await app.waitFor("id:profile-explainer");
  expect(app.shows("id:profile-adopt")).toBe(false);
  expect(calls(app)).toEqual(["adopt t-pay dsh 0 dsh_native_default"]);
});

test("each adoption refusal has its own line", async () => {
  for (const [reply, words] of [["stale_runtime", "运行时已经变化"], ["unsupported_setting", "不接受这个执行配置"],
    ["runtime_unavailable", "现在不能运行 DSH 执行配置"], ["denied", "拒绝了这次记录"]] as const) {
    const app = await profiles({ thread: "stale", advertise: "1", adopt: reply }, "id:profile-chip");
    await app.press("id:profile-chip");
    await app.press("id:profile-adopt");
    await app.press("id:profile-adoption-confirm");
    await app.waitFor("id:profile-adoption-notice");
    expect(text(app)).toContain(words);
  }
});

test("a writer that does not advertise the profile: the explainer says why and offers no adoption", async () => {
  const app = await profiles({ thread: "legacy" }, "id:profile-chip");
  await app.press("id:profile-chip");
  await app.waitFor("id:profile-explainer");
  expect(app.shows("id:profile-adopt")).toBe(false);
  expect(app.shows("id:profile-adoption-unavailable")).toBe(true);
});

test("the source card names machine, runtime and project, says once only and what the target will do; approve carries the profile", async () => {
  const app = await profiles({ cards: "1", advertise: "1" }, "id:approval-profile:ap_single");
  const card = text(app);
  expect(card).toContain("派发 DSH 子任务 · 执行配置需你批准");
  expect(card).toContain("每次派发、每次重试都需要重新批准");
  expect(app.shows("id:approve:ap_single >> text:批准这一次")).toBe(true);
  expect(app.shows("id:allow-menu:ap_single")).toBe(false);
  await app.wait(2000);
  await app.press("id:approve:ap_single");
  await app.waitUntil(() => calls(app).length === 1);
  expect(calls(app)).toEqual(["approve ap_single approve_once dsh_native_default"]);
});

test("a batch shows its one profile and which entries the signature covers", async () => {
  const app = await profiles({ cards: "1", advertise: "1" }, "id:approval-profile:ap_batch");
  expect(text(app)).toContain("这批任务中有 2 个使用 DSH 执行配置");
  expect(text(app)).toContain("派发时会另外请你批准");
});

test("an unknown or malformed profile keeps the card without an approve control; decline still works", async () => {
  const app = await profiles({ cards: "1", advertise: "1" }, "id:approval-profile-blocked:ap_unknown");
  expect(app.shows("id:approve:ap_unknown")).toBe(false);
  expect(text(app)).toContain("这个客户端版本不认识它");
  expect(app.shows("id:decline:ap_unknown")).toBe(true);
  await app.press("id:approval-show:ap_malformed");
  await app.waitFor("id:approval-profile-blocked:ap_malformed");
  expect(app.shows("id:approve:ap_malformed")).toBe(false);
  expect(app.shows("id:decline:ap_malformed")).toBe(true);
});

test("a subtask awaiting its source approval says so and leads to the approval card", async () => {
  const app = await profiles({ cards: "1", advertise: "1" }, "id:subtask:r_await");
  expect(text(app)).toContain("等你批准执行配置");
  await app.press("id:task-approval-open:r_await");
  expect(app.shows("id:task-approval-missing:r_await")).toBe(false);
});

test("a version-2 retry names the profile in its confirmation and signs only after the confirm", async () => {
  const app = await profiles({ cards: "1", advertise: "1" }, "id:task-retry:r_retry2");
  await app.press("id:task-retry:r_retry2");
  await app.waitFor("id:subtask-retry-profile");
  expect(text(app)).toContain("用 DSH 执行配置重试这个子任务？");
  expect(text(app)).toContain("确认就是你对这一次新尝试使用 DSH 执行配置的同意");
  expect(calls(app)).toEqual([]);
  await app.press("id:subtask-retry-confirm");
  await app.waitUntil(() => calls(app).length === 1);
  expect(calls(app)).toEqual(["retry t-pay tsk_retry tsk_retry.a1 approval_required"]);
});

test("the incoming request names the profile, has no remember switch, and accepts once; a withdrawn one says so", async () => {
  const app = await open("./testing/NativeProfilesApp.tsx", { platform: "ios", width: 390, height: 1400,
    safeArea: { top: 47, right: 0, bottom: 34, left: 0 }, clock: {}, host: { params: { incoming: "1", phone: "1" } } });
  await app.waitFor("id:thread-search");
  await app.press("id:tab:subtasks");
  await app.press("id:subtasks-incoming-entry");
  await app.waitFor("id:incoming-task:dev-vm:tsk_in.a1");
  expect(text(app)).toContain("请求在");
  expect(text(app)).toContain("DSH 执行配置");
  expect(app.shows("id:incoming-remember:dev-vm:tsk_in.a1")).toBe(false);
  expect(app.shows("id:incoming-no-remember:dev-vm:tsk_in.a1")).toBe(true);
  expect(app.shows("id:incoming-accept:dev-vm:tsk_in.a1 >> text:仅允许这一次")).toBe(true);
  expect(app.shows("id:incoming-withdrawn:dev-vm:tsk_gone.a1")).toBe(true);
  await app.wait(2000);
  expect(app.shows("id:incoming-task:dev-vm:tsk_unknown.a1")).toBe(true);
  expect(app.shows("id:incoming-unavailable:dev-vm:tsk_unknown.a1")).toBe(true);
  expect(text(app)).toContain("无法识别这项执行配置");
  expect(app.enabled("id:incoming-accept:dev-vm:tsk_unknown.a1")).toBe(false);
  expect(app.shows("id:incoming-remember:dev-vm:tsk_unknown.a1")).toBe(false);
  await app.press("id:incoming-accept:dev-vm:tsk_in.a1");
  await app.waitUntil(() => calls(app).length === 1);
  expect(calls(app)).toEqual(["decide tsk_in.a1 accept remember=false profile=dsh_native_default"]);
});

test("the delegation picker offers DSH with the each-time note where both machines advertise the profile; otherwise it says why", async () => {
  const offered = await open("./testing/DispatchMenuApp.tsx", { platform: "macos", width: 1440, height: 900, host: { params: { profiles: "1" } } });
  await offered.waitFor("id:composer");
  await offered.type("id:composer", "/dis");
  await offered.waitFor("id:composer-menu-cmd:dispatch");
  await offered.keyboard.press("enter");
  await offered.waitFor("id:dispatch-menu");
  await offered.press("id:dispatch-machine:dev-vm");
  await offered.waitFor("id:dispatch-runtime:dsh");
  expect(offered.enabled("id:dispatch-runtime:dsh")).toBe(true);
  expect(offered.shows("id:dispatch-runtime:dsh >> text:/派给 DSH 的任务每次都需要你在本线程批准执行配置/")).toBe(true);
  expect(offered.shows("id:dispatch-runtime:dsh >> text:/接单前还需要在这台机器上批准/")).toBe(true);

  const outdated = await open("./testing/DispatchMenuApp.tsx", { platform: "macos", width: 1440, height: 900, host: { params: { profiles: "outdated" } } });
  await outdated.waitFor("id:composer");
  await outdated.type("id:composer", "/dis");
  await outdated.waitFor("id:composer-menu-cmd:dispatch");
  await outdated.keyboard.press("enter");
  await outdated.waitFor("id:dispatch-menu");
  await outdated.press("id:dispatch-machine:dev-vm");
  await outdated.waitFor("id:dispatch-runtime:dsh");
  expect(outdated.shows("id:dispatch-runtime:dsh:reason") && outdated.shows("id:dispatch-runtime:dsh >> text:目标机器的 Bosun 版本不支持 DSH 子任务")).toBe(true);
});
