import { expect, test } from "bun:test";
import { chartStyle, initialChatSettings, manageChatSettings, readChatSettings, sqliteChatSettings } from "../../apps/client/src/data/chatSettings";

test("loads supported preferences and retains defaults for invalid or absent fields", () => {
  const settings = readChatSettings(
    { sendShortcut: "command_enter", announceReplies: "no", showExecutionLocation: false },
    { duringRun: "queue", subtaskReplyTarget: "unexpected", showSkills: false },
  );
  expect(settings.device).toMatchObject({ sendShortcut: "command_enter", announceReplies: true, showExecutionLocation: false });
  expect(settings.account).toMatchObject({ duringRun: "queue", subtaskReplyTarget: "child", showSkills: false });
});

function settingBridge() {
  const values = new Map<string, unknown>();
  const address = (scope: string | null, key: string) => JSON.stringify([scope, key]);
  return {
    async getSetting(scope: string | null, key: string) {
      return values.get(address(scope, key));
    },
    async setSetting(scope: string | null, key: string, value: unknown) {
      values.set(address(scope, key), JSON.parse(JSON.stringify(value)));
    },
  };
}

test("reopens each account in its own namespace and keeps the device title row independent", async () => {
  const bridge = settingBridge();
  await bridge.setSetting(null, "chat.v1", { windowTitle: "status" });
  const first = sqliteChatSettings(bridge, "a");
  await first.writeDevice({ ...await first.readDevice(), announceReplies: false });
  await first.writeAccount({ ...await first.readAccount(), duringRun: "queue" });

  const reopened = sqliteChatSettings(bridge, "a");
  expect(await reopened.readDevice()).toMatchObject({ announceReplies: false });
  expect(await reopened.readAccount()).toMatchObject({ duringRun: "queue" });
  const second = sqliteChatSettings(bridge, "b");
  expect(await second.readDevice()).toMatchObject({ announceReplies: false });
  expect(await second.readAccount()).toMatchObject({ duringRun: "steer" });
  expect(await bridge.getSetting(null, "chat.v1")).toEqual({ windowTitle: "status" });

  const offline = sqliteChatSettings(bridge);
  expect(offline.hasAccount).toBe(false);
  await expect(offline.writeAccount(await reopened.readAccount())).rejects.toThrow("active account");
  expect(await offline.readAccount()).toMatchObject({ duringRun: "steer" });
});

test("draft publication is opt-in per device and never persists in account defaults", async () => {
  const bridge = settingBridge();
  await bridge.setSetting("a", "chat.v1", { syncDrafts: true });
  const first = sqliteChatSettings(bridge, "a");
  expect((await first.readAccount()).syncDrafts).toBe(false);
  await first.writeAccount({ ...await first.readAccount(), syncDrafts: true });

  const second = sqliteChatSettings(bridge, "b");
  expect((await second.readAccount()).syncDrafts).toBe(true);
  expect(await bridge.getSetting("a", "chat.v1")).not.toHaveProperty("syncDrafts");
  expect((await sqliteChatSettings(settingBridge(), "a").readAccount()).syncDrafts).toBe(false);

  await second.writeAccount({ ...await second.readAccount(), syncDrafts: false });
  expect((await first.readAccount()).syncDrafts).toBe(false);
});

test("applies only committed edits and preserves other fields through overlapping saves", async () => {
  const bridge = settingBridge();
  const repository = sqliteChatSettings(bridge, "a");
  let state = initialChatSettings();
  let fail = true;
  const settings = manageChatSettings({
    ...repository,
    async writeDevice(device) {
      if (fail) { fail = false; throw new Error("write failed"); }
      await repository.writeDevice(device);
    },
  }, next => { state = next; });
  await settings.loaded;
  await settings.setDevice({ richInput: true });
  expect(state.value.device.richInput).toBe(false);
  expect(state.error).toBe(true);

  const first = settings.setDevice({ announceReplies: false });
  const second = settings.setDevice({ sendShortcut: "command_enter" });
  expect(state.busy.device).toBe(true);
  await Promise.all([first, second]);
  expect(state.error).toBe(false);
  expect(state.busy.device).toBe(false);
  expect(await repository.readDevice()).toMatchObject({ richInput: false, announceReplies: false, sendShortcut: "command_enter" });
});

test("usage chart style is validated and shared by accounts on the same device", async () => {
  const bridge = settingBridge();
  const device = sqliteChatSettings(bridge);
  expect((await device.readDevice()).usageChartStyle).toBe("swimlanes");
  expect(readChatSettings({ usageChartStyle: "invalid" }, null).device.usageChartStyle).toBe("swimlanes");
  for (const usageChartStyle of ["stacked", "cumulative_matrix", "swimlanes"] as const) {
    await device.writeDevice({ ...await device.readDevice(), usageChartStyle });
    expect((await sqliteChatSettings(bridge, "a").readDevice()).usageChartStyle).toBe(usageChartStyle);
  }
});

test("a signed-in chart preference survives a reopen and never leaks into another account", async () => {
  const bridge = settingBridge();
  const device = manageChatSettings(sqliteChatSettings(bridge), () => {});
  await device.setUsageChartStyle("stacked");
  const first = manageChatSettings(sqliteChatSettings(bridge, "a"), () => {});
  await first.setUsageChartStyle("cumulative_matrix");
  const reopen = async (id: string) => {
    const repository = sqliteChatSettings(bridge, id);
    return { account: await repository.readAccount(), device: await repository.readDevice() };
  };
  expect((await reopen("a")).account.usageChartStyle).toBe("cumulative_matrix");
  expect(chartStyle(await reopen("a"))).toBe("cumulative_matrix");
  expect((await reopen("b")).account.usageChartStyle).toBeUndefined();
  expect(chartStyle(await reopen("b"))).toBe("stacked");
});
