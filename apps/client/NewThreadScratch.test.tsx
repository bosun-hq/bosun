// Project-less (临时目录) new threads on the live-shaped page (#297, protocol §5.2.1): offered only for a machine that
// advertises `scratchThreads: true`, sent as a signed project-less `thread_create`, shown as 临时目录, refused honestly.
//   nsh test NewThreadScratch.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { fixtureProjectRoute } from "./testing/project-route";
import { threadCreateBody } from "./src/commands/thread-creation";
import type { NewThread } from "./src/commands/types";

const start = async (params: Record<string, string> = {}, width = 1440): Promise<App> => {
  const app = await open("./testing/NewThreadScratchApp.tsx", { platform: "macos", width, height: 900, clock: {}, host: { params } });
  await app.waitFor("id:new-thread-view");
  return app;
};
const text = (app: App) => app.texts().join("\n");

test("fresh install sends the first message in the displayed temporary directory without a picker detour", async () => {
  const app = await start();
  await app.waitFor("label:位置：临时目录，Mac mini");
  await app.type("id:new-thread-input", "你的模型ID是");
  expect(app.enabled("id:start-project-thread")).toBe(true);
  await app.keyboard.press("enter");
  await app.waitFor("id:new-thread-view", { state: "gone" });
  expect(await fixtureProjectRoute(app)).toMatchObject({ machineId: "mini", projectId: null, text: "你的模型ID是" });
});

test("an advertising machine offers 无项目 and the first send is a project-less creation that opens the thread page", async () => {
  const app = await start();
  // The runtime is visible before anything is chosen.
  expect(app.shows("id:runtime-pill >> text:Opus 5.5 中")).toBe(true);
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  expect(app.shows("id:project:none")).toBe(true);
  expect(app.shows("text:⌥⌘N")).toBe(true);
  await app.press("id:project:none");
  expect(app.shows("id:project-picker")).toBe(false);
  expect(text(app)).toContain("Mac mini\n/\n临时目录");
  expect(app.shows("label:位置：临时目录，Mac mini")).toBe(true);
  expect(app.shows("id:topbar >> text:临时目录")).toBe(true);
  // One send button, off until there is text; the runtime and effort stay.
  expect(app.shows("id:runtime-pill >> text:Opus 5.5 中")).toBe(true);
  await expect(app.press("id:start-project-thread")).rejects.toThrow("disabled");
  await app.type("id:new-thread-input", "scratch task");
  await app.press("id:start-project-thread");
  await app.waitFor("id:new-thread-view", { state: "gone" });
  await app.waitFor("text:scratch task");
  expect(await fixtureProjectRoute(app)).toEqual({ machineId: "mini", projectId: null, runtime: "claude", model: "claude-opus-5-5", effort: "medium", text: "scratch task" });
  // The local first-message row (this fixture never resolves the creation) is named 临时目录, never a path or an id; the
  // names of a loaded thread are covered below from a real header.
  expect(app.shows("id:topbar >> text:临时目录")).toBe(true);
  expect(text(app)).not.toContain("prj_");
});

for (const shortcut of ["enter", "mod+enter", "command_enter"] as const) {
  test(`The new-thread task sends with ${shortcut}`, async () => {
    const app = await start();
    await app.press("id:location-pill");
    await app.waitFor("id:project-picker");
    await app.press("id:project:none");
    if (shortcut === "command_enter") {
      await app.press("id:settings");
      await app.press("id:settings-nav:general");
      await app.press("id:chat-setting:sendShortcut:command_enter");
      await app.press("id:chat-settings-close");
    }
    await app.type("id:new-thread-input", "scratch task");
    if (shortcut === "enter") {
      await app.keyboard.press("shift+enter");
      expect(app.value("id:new-thread-input")).toBe("scratch task\n");
      await app.keyboard.press("enter");
    } else {
      await app.keyboard.press("mod+enter");
    }
    await app.waitFor("id:new-thread-view", { state: "gone" });
    expect(await fixtureProjectRoute(app)).toEqual({ machineId: "mini", runtime: "claude", projectId: null, model: "claude-opus-5-5", effort: "medium", text: "scratch task" });
  });
}

test("Return sends an unmatched slash command on a narrow Mac window", async () => {
  const app = await start({ projects: "1" }, 590);
  await app.type("id:new-thread-input", "/code-review");
  await app.keyboard.press("enter");
  await app.waitFor("id:new-thread-view", { state: "gone" });
  await app.waitFor("text:/code-review");
});

test("Return in the project picker leaves the new-thread draft unsent", async () => {
  const app = await start({ projects: "1" });
  await app.type("id:new-thread-input", "scratch task");
  await app.keyboard.press("mod+p");
  await app.waitFor("id:project-picker");
  await app.keyboard.press("enter");
  expect(app.shows("id:new-thread-view")).toBe(true);
  expect(app.value("id:new-thread-input")).toBe("scratch task");
});

test("⌥⌘N chooses 无项目 from the keyboard", async () => {
  const app = await start();
  await app.press("id:location-pill");
  await app.keyboard.press("alt+mod+n");
  expect(app.shows("id:project-picker")).toBe(false);
  expect(app.shows("label:位置：临时目录，Mac mini")).toBe(true);
});

test("a machine that does not advertise scratch threads never offers it, and neither does ⌥⌘N", async () => {
  const app = await start({ machines: "plain" });
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  expect(app.shows("id:project:none")).toBe(false);
  expect(text(app)).not.toContain("⌥⌘N");
  await app.keyboard.press("alt+mod+n");
  expect(app.shows("id:project-picker")).toBe(true);
  expect(text(app)).toContain("选择项目");
});

test("with two machines the machine filter decides whether 无项目 is offered and where it runs", async () => {
  const app = await start({ machines: "two" });
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  // No filter: the advertising machine is the target.
  expect(app.shows("id:project:none")).toBe(true);
  await app.press("id:machine-filter:mini");
  expect(app.shows("id:project:none")).toBe(false);
  await app.press("id:machine-filter:dev");
  expect(app.shows("id:project:none")).toBe(true);
  await app.press("id:project:none");
  expect(app.shows("label:位置：临时目录，dev-vm")).toBe(true);
});

test("a registered project stays the default; 无项目 replaces it and a project can be chosen again", async () => {
  const app = await start({ projects: "1" });
  await app.waitFor("text:要在 pay-gateway 里做什么？");
  await app.press("id:location-pill");
  await app.press("id:project:none");
  expect(app.shows("label:位置：临时目录，Mac mini")).toBe(true);
  expect(text(app)).toContain("想做什么？");
  await app.press("id:location-pill");
  await app.press("id:project:mini/prj_pay");
  await app.waitFor("text:要在 pay-gateway 里做什么？");
});

test("a writer older than §5.2.1 refuses with unsupported_op: the prompt comes back in the composer with an honest reason", async () => {
  const app = await start({ refuse: "1" });
  await app.press("id:location-pill");
  await app.press("id:project:none");
  await app.type("id:new-thread-input", "legacy task");
  await app.press("id:start-project-thread");
  await app.waitFor("text:这台机器不支持临时目录线程");
  // The prompt is back in the thread page's composer (the failed row also shows it, so read the input's value).
  expect(app.value("id:composer")).toBe("legacy task");
});

const startLoaded = async (): Promise<App> => {
  const app = await open("./testing/NewThreadScratchLoadedApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:new-thread-view");
  return app;
};

test("a scratch thread loaded from its real project: null header is 临时目录 in the sidebar, the crumb and the composer, never 无项目", async () => {
  const app = await startLoaded();
  // The sidebar groups it from the summarized header, before anything was sent from this page.
  await app.waitFor("id:group:scratch:mini");
  expect(app.shows("id:group:scratch:mini >> text:临时目录")).toBe(true);
  expect(app.shows("id:group:scratch:mini >> text:无项目")).toBe(false);
  // Sending from the page opens that thread; its names come from the loaded summary.
  await app.press("id:location-pill");
  await app.press("id:project:none");
  await app.type("id:new-thread-input", "scratch task");
  await app.press("id:start-project-thread");
  await app.waitFor("id:new-thread-view", { state: "gone" });
  await app.waitFor("id:workspace-chip >> text:临时目录");
  expect(app.count("id:composer-project")).toBe(0);
  expect(app.shows("id:topbar >> text:临时目录")).toBe(true);
  expect(app.shows("id:topbar >> text:无项目")).toBe(false);
});

test("a machine that stops advertising scratch threads after the choice sends nothing and says so", async () => {
  const app = await startLoaded();
  await app.press("id:location-pill");
  await app.press("id:project:none");
  await app.type("id:new-thread-input", "scratch task");
  expect(app.shows("id:scratch-unsupported")).toBe(false);
  await app.keyboard.press("alt+x");
  await app.waitFor("id:scratch-unsupported");
  expect(app.shows("text:这台机器不支持临时目录线程")).toBe(true);
  await expect(app.press("id:start-project-thread")).rejects.toThrow("disabled");
  // The palette no longer offers it either.
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  expect(app.shows("id:project:none")).toBe(false);
});

// The V1 picker only offers Claude Code, Codex and Antigravity. Legacy writers
// can advertise DSH but must not make it selectable, even with its valid profile.
for (const location of ["scratch", "project"] as const) {
  test(`the ${location} picker hides legacy DSH and an Antigravity without its advertised profile`, async () => {
    const app = await start({ dsh: "1", agy: "unavailable", ...(location === "project" && { projects: "1" }) });
    if (location === "scratch") {
      await app.press("id:location-pill");
      await app.waitFor("id:project-picker");
      await app.press("id:project:none");
    }
    await app.waitFor(location === "project" ? "id:topbar >> text:pay-gateway" : "id:topbar >> text:临时目录");
    await app.press("id:runtime-pill");
    await app.waitFor("id:model-runtime:Codex");
    expect(app.shows("id:model-runtime:DSH")).toBe(false);
    expect(app.shows("id:model-option:dsh-1")).toBe(false);
    expect(app.shows("id:model-runtime:Antigravity")).toBe(false);
    expect(app.shows("id:new-thread-profile-consent")).toBe(false);
    expect(text(app)).not.toContain('"profile":"dsh_native_default"');
  });
}

test("desktop scratch creation sends the Antigravity profile only after consent", async () => {
  const app = await start({ agy: "1" });
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  await app.press("id:project:none");
  await app.press("id:runtime-pill");
  await app.press("id:model-runtime:Antigravity");
  await app.press("id:model-option:gemini-test");
  await app.type("id:new-thread-input", "profile scratch task");
  await app.press("id:start-project-thread");
  await app.waitFor("id:new-thread-profile-consent");
  expect(text(app)).not.toContain('"profile":"agy_native_default"');
  expect(app.texts().some(line => line.includes('"machineId":'))).toBe(false);
  expect(text(app)).toContain("在 Mac mini 上用 Antigravity 新建临时线程");
  await app.press("id:new-thread-profile-cancel");
  await app.waitFor("id:new-thread-profile-consent", { state: "gone" });
  expect(app.value("id:new-thread-input")).toBe("profile scratch task");
  expect(app.texts().some(line => line.includes('"machineId":'))).toBe(false);
  await app.press("id:start-project-thread");
  await app.waitFor("id:new-thread-profile-consent");
  await app.compose("id:new-thread-input", "ni");
  await app.press("id:new-thread-profile-confirm");
  expect(app.shows("id:new-thread-profile-consent")).toBe(true);
  expect(text(app)).not.toContain('"profile":"agy_native_default"');
  expect(app.texts().some(line => line.includes('"machineId":'))).toBe(false);
  await app.compose("id:new-thread-input", "");
  await app.press("id:new-thread-profile-confirm");
  await app.waitFor("id:new-thread-view", { state: "gone" });
  const input = await fixtureProjectRoute(app) as NewThread;
  expect(input).toMatchObject({
    machineId: "mini", projectId: null, runtime: "agy", model: "gemini-test",
    profile: "agy_native_default", text: "profile scratch task",
  });
  // Profile runtimes don't expose a mode picker. Verify the actual wire default.
  expect(threadCreateBody(input, { thread: "thr_scratch", nonce: "nonce" })).toMatchObject({
    op: "thread_create", project: null, runtime: "agy", profile: "agy_native_default", mode: "approval_required",
  });
});

for (const change of ["project", "machine", "runtime", "profile"] as const) {
  test(`Antigravity consent closes when its ${change} changes before confirmation`, async () => {
    const app = await start({ agy: "1", change, ...(change === "project" && { projects: "1" }) });
    if (change !== "project") {
      await app.press("id:location-pill");
      await app.waitFor("id:project-picker");
      await app.press("id:project:none");
    }
    await app.press("id:runtime-pill");
    await app.press("id:model-runtime:Antigravity");
    await app.press("id:model-option:gemini-test");
    await app.type("id:new-thread-input", "profile task");
    await app.press("id:start-project-thread");
    await app.waitFor("id:new-thread-profile-consent");
    await app.keyboard.press("alt+v");
    await app.waitFor("id:new-thread-profile-consent", { state: "gone" });
    expect(app.value("id:new-thread-input")).toBe("profile task");
    expect(text(app)).not.toContain('"runtime":"agy"');
    expect(app.texts().some(line => line.includes('"machineId":'))).toBe(false);
  });
}
