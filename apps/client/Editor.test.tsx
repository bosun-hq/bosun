import { expect, open, test } from "nsh/test";

const openWithMockedHost = (options: Parameters<typeof open>[1]) => open("./DesktopHostTestApp.tsx", {
  ...options,
  host: { params: { mockDesktopHost: "1" } },
});

test("opens the remote project and a subtask diff with the saved desktop editor", async () => {
  let preference: unknown = null;
  const modules = {
    "bosun/editor": {
      "editor.discover": { machineId: "mbp", home: "/Users/local", programs: { vscode: "/apps/code", cursor: "/apps/cursor" } },
    },
    "bosun/local-store": {
      "localStore.getSetting": () => preference,
      "localStore.setSetting": (_account: null, _key: string, value: unknown) => { preference = value; },
    },
  };
  const start = () => openWithMockedHost({ platform: "macos", width: 1440, height: 900, clock: {}, modules });
  const app = await start();
  await app.waitFor("id:timeline");
  // The details card is a popover the toggle opens (#603).
  await app.press("id:toggle-details");
  await app.waitFor("text:在 VS Code 中打开");
  await app.press("id:editor-dropdown");
  expect(app.shows("text:Xcode 无法通过 SSH 打开项目")).toBe(true);
  await app.press("id:editor:cursor");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()).toEqual(["cursor://vscode-remote/ssh-remote+mac-mini.local/Users/demo/work/pay-gateway"]);
  expect(preference).toEqual({ defaultEditor: "cursor" });

  const reopened = await start();
  await reopened.waitFor("id:timeline");
  await reopened.press("id:toggle-details");
  await reopened.waitFor("text:在 Cursor 中打开");
  // A path in a message opens the right panel's files tab; the editor opens from the file view.
  await reopened.press("text:POST /v2/callback");
  await reopened.waitFor("id:files-panel");
  await reopened.press("id:thread:t-sync");
  await reopened.waitFor("id:diff:sync-st1");
  await reopened.press("id:diff:sync-st1:line:6");
  await reopened.waitUntil(() => reopened.openedUrls().length === 1);
  expect(reopened.openedUrls()).toEqual([
    "cursor://vscode-remote/ssh-remote+dev-vm/home/demo/src/pay-core/src/pay_core/sign.py:93:1",
  ]);
});

test("passes a configured local editor request to bosund", async () => {
  const requests: unknown[] = [];
  const commands: unknown[] = [];
  const app = await openWithMockedHost({
    platform: "macos", width: 1440, height: 900, clock: {},
    modules: {
      "bosun/editor": {
        "editor.discover": { machineId: "mbp", home: "/Users/local", programs: {} },
        "editor.openLocal": (request: unknown) => { requests.push(request); },
        "editor.configureCustom": (command: unknown) => { commands.push(command); },
      },
      "bosun/local-store": { "localStore.getSetting": null, "localStore.setSetting": null },
    },
  });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-web");
  await app.press("id:toggle-details");
  await app.press("id:editor-dropdown");
  await app.press("id:configure-editor");
  await app.type("id:custom-editor-command", '["/apps/editor","--","{path}"]');
  await app.press("id:save-custom-editor");
  await app.waitFor("text:用自定义命令打开");
  await app.press("id:open-editor");
  await app.waitUntil(() => requests.length === 1);
  expect(commands).toEqual([["/apps/editor", "--", "{path}"]]);
  expect(requests).toEqual([{
    machineId: "mbp", root: "/Users/local/work/platform-web", path: "/Users/local/work/platform-web",
    editor: "custom",
  }]);
  expect(app.openedUrls()).toEqual([]);
});

test("opens HTTPS links from messages alongside editor references", async () => {
  const app = await openWithMockedHost({
    platform: "macos", width: 1440, height: 900, clock: {},
    modules: {
      "bosun/editor": { "editor.discover": null },
      "bosun/local-store": { "localStore.getSetting": null },
    },
  });
  await app.waitFor("text:HTTP 500 说明");
  await app.press("text:HTTP 500 说明");
  expect(app.openedUrls()).toEqual(["https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/500"]);
});

test("routes a selected thread locally when bosund becomes visible after startup", async () => {
  const requests: unknown[] = [];
  let discoveryCount = 0;
  const app = await openWithMockedHost({
    platform: "macos", width: 1440, height: 900, clock: {},
    modules: {
      "bosun/editor": {
        "editor.discover": () => ({
          machineId: ++discoveryCount === 1 ? null : "mbp", home: "/Users/local", programs: { vscode: "/apps/code" },
        }),
        "editor.openLocal": (request: unknown) => { requests.push(request); },
      },
      "bosun/local-store": { "localStore.getSetting": { defaultEditor: "vscode" } },
    },
  });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-web");
  await app.press("id:toggle-details");
  await app.waitFor("id:open-editor >> text:在 VS Code 中打开");
  await app.press("id:open-editor");
  await app.waitUntil(() => requests.length === 1);
  expect(requests).toEqual([{
    machineId: "mbp", root: "/Users/local/work/platform-web", path: "/Users/local/work/platform-web", editor: "vscode",
  }]);
  expect(app.openedUrls()).toEqual([]);
});

test("hides editor opening on iPhone", async () => {
  const app = await openWithMockedHost({ platform: "ios", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:thread-screen");
  await app.waitFor("id:thread-title");
  expect(app.shows("id:open-editor")).toBe(false);
  expect(app.shows("id:editor-dropdown")).toBe(false);
  expect(app.shows("id:reveal-folder")).toBe(false);
});

// The folder icon on the details card's machine row (Desktop-Thread, #605): shows the project folder in
// Finder / the file manager through the local bosund, only for a project on this machine.
const revealApp = async (platform: "macos" | "linux", discover: object | null, requests: unknown[]) => {
  const app = await openWithMockedHost({
    platform, width: 1440, height: 900, clock: {},
    modules: {
      "bosun/editor": {
        "editor.discover": discover,
        "editor.openLocal": (request: unknown) => { requests.push(request); },
      },
      "bosun/local-store": { "localStore.getSetting": null },
    },
  });
  await app.waitFor("id:timeline");
  return app;
};
const localHost = { machineId: "mbp", home: "/Users/local", programs: {} };

test("the folder icon shows this machine's project folder through bosund: only ids and paths are sent", async () => {
  const requests: unknown[] = [];
  const app = await revealApp("macos", localHost, requests);
  await app.press("id:thread:t-web");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-machine");
  expect(app.shows("id:details-machine >> id:reveal-folder")).toBe(true);
  expect(app.shows("label:在 Finder 中显示项目文件夹")).toBe(true);
  await app.press("id:reveal-folder");
  expect(requests).toEqual([{
    machineId: "mbp", root: "/Users/local/work/platform-web", path: "/Users/local/work/platform-web", editor: "reveal",
  }]);
  expect(app.openedUrls()).toEqual([]);
});

test("a launcher that fails says so honestly, and an unreachable bosund is named separately", async () => {
  for (const [failure, expected] of [
    ["EDITOR_LAUNCH_FAILED", /请检查系统的文件管理器.*bosund 版本过旧/],
    ["BOSUND_UNAVAILABLE", /无法连接本机 bosund/],
    ["EDITOR_PATH_UNAVAILABLE", /项目文件夹不存在/],
  ] as const) {
    const app = await openWithMockedHost({
      platform: "macos", width: 1440, height: 900, clock: {},
      modules: {
        "bosun/editor": {
          "editor.discover": localHost,
          "editor.openLocal": () => { throw new Error(failure); },
        },
        "bosun/local-store": { "localStore.getSetting": null },
      },
    });
    let shown = "";
    app.onDialog((dialog) => { shown = dialog.message ?? ""; return "好"; });
    await app.waitFor("id:timeline");
    await app.press("id:thread:t-web");
    await app.press("id:toggle-details");
    await app.waitFor("id:reveal-folder");
    await app.press("id:reveal-folder");
    // The button starts an async identity check and launcher call before showing the dialog.
    await app.waitUntil(() => shown !== "");
    expect(shown).toMatch(expected);
  }
});

test("on Linux the folder icon names the file manager", async () => {
  const app = await revealApp("linux", localHost, []);
  await app.press("id:thread:t-web");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-machine");
  expect(app.shows("label:在文件管理器中显示项目文件夹")).toBe(true);
});

test("a failed identity refresh clears the folder icon before dispatching a local request", async () => {
  let discovering = true;
  const requests: unknown[] = [];
  const app = await openWithMockedHost({
    platform: "macos", width: 1440, height: 900, clock: {},
    modules: {
      "bosun/editor": {
        "editor.discover": () => {
          if (!discovering) throw new Error("discovery failed");
          return localHost;
        },
        "editor.openLocal": (request: unknown) => { requests.push(request); },
      },
      "bosun/local-store": { "localStore.getSetting": null },
    },
  });
  app.onDialog(() => "好");
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-web");
  await app.press("id:toggle-details");
  await app.waitFor("id:reveal-folder");
  discovering = false;
  await app.press("id:reveal-folder");
  expect(app.shows("id:reveal-folder")).toBe(false);
  expect(requests).toEqual([]);
});

test("no folder icon for a project on another machine, without a local bosund, or without the desktop module", async () => {
  const requests: unknown[] = [];
  // Another machine's project: the opening thread is on mac-mini, this machine is mbp.
  const remote = await revealApp("macos", localHost, requests);
  await remote.press("id:toggle-details");
  await remote.waitFor("id:details-machine");
  expect(remote.shows("id:reveal-folder")).toBe(false);
  // No bosund: the local machine id is unknown, so no thread counts as local.
  const none = await revealApp("macos", { machineId: null, home: "/Users/local", programs: {} }, requests);
  await none.press("id:thread:t-web");
  await none.press("id:toggle-details");
  await none.waitFor("id:details-machine");
  expect(none.shows("id:reveal-folder")).toBe(false);
  const undiscovered = await revealApp("macos", null, requests);
  await undiscovered.press("id:thread:t-web");
  await undiscovered.press("id:toggle-details");
  await undiscovered.waitFor("id:details-machine");
  expect(undiscovered.shows("id:reveal-folder")).toBe(false);
  expect(requests).toEqual([]);
});

// "Connect this Mac" (or a bosund restart) can finish after the client launched: the host read at launch knows no
// id, and the icon must follow once the details card asks again (it was hidden for the whole session before).
test("the folder icon appears when the local bosund shows up after launch, while the card stays open", async () => {
  // Not an ordered call count: the daemon "starts" when the test says so.
  let daemonRunning = false;
  const app = await openWithMockedHost({
    platform: "macos", width: 1440, height: 900, clock: {},
    modules: {
      "bosun/editor": {
        "editor.discover": () => daemonRunning ? localHost : { machineId: null, home: "/Users/local", programs: {} },
        "editor.openLocal": () => {},
      },
      "bosun/local-store": { "localStore.getSetting": null },
    },
  });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-web");
  await app.press("id:toggle-details");
  await app.waitFor("id:open-editor");
  expect(app.shows("id:reveal-folder")).toBe(false);
  // bosund starts (or "connect this Mac" finishes) with the card open: the slow re-read picks the id up.
  daemonRunning = true;
  await app.wait(6_000);
  await app.waitFor("id:reveal-folder");
  expect(app.shows("id:details-machine >> id:reveal-folder")).toBe(true);
});

test("the folder icon is for the local bosund's id, including a thread written under its legacy id", async () => {
  // The bosund of this Mac serves a new id; the thread on "mbp" was written under the old placeholder id.
  const legacy = await revealApp("macos", { machineId: "dev_current", legacyMachineId: "mbp", home: "/Users/local", programs: {} }, []);
  await legacy.press("id:thread:t-web");
  await legacy.press("id:toggle-details");
  await legacy.waitFor("id:reveal-folder");
  // Another account machine's id never matches, whatever the local bosund reports.
  const other = await revealApp("macos", { machineId: "dev_current", home: "/Users/local", programs: {} }, []);
  await other.press("id:thread:t-web");
  await other.press("id:toggle-details");
  // The editor row is on screen (positive signal that the card is up), and the local id was read: still no icon.
  await other.waitFor("id:open-editor");
  await other.waitFor("id:details-machine");
  await other.wait(100);
  expect(other.shows("id:reveal-folder")).toBe(false);
});
