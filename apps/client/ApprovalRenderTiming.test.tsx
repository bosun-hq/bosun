import { expect, open, test, type App } from "nsh/test";

const approve = "id:approve:itm_timing";
const decline = "id:decline:itm_timing";
const command = "id:full-command:itm_timing";
const decisions = (app: App) => app.texts().find((text) => text.startsWith("approvals:"));
const start = (fault: "stalled" | "recovering" | "folded", phone = false) =>
  open("./testing/ApprovalRenderTimingApp.tsx", {
    platform: phone ? "ios" : "macos",
    width: phone ? 320 : 720,
    height: 760,
    clock: {},
    host: { params: { fault, phone: phone ? "1" : "0" } },
  });

for (const phone of [false, true]) {
  test(`${phone ? "320pt iPhone" : "desktop"} cannot approve while fallback is still measuring after the decision dwell`, async () => {
    const app = await start("stalled", phone);
    await app.waitFor(approve);
    await app.wait(525);
    expect(app.shows(`${command}:fallback`)).toBe(true);
    expect(app.shows(`${command}:unverified`)).toBe(false);
    expect(app.enabled(decline)).toBe(true);
    await expect(app.press(approve)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    expect(decisions(app)).toBe("approvals:");
    await app.waitFor(`${command}:unverified`);
    expect(app.enabled(approve)).toBe(false);
  });
}

test("a fallback preview unlocks once native measurement succeeds", async () => {
  const app = await start("recovering");
  await app.waitFor(approve);
  await app.wait(525);
  expect(app.shows(`${command}:fallback`)).toBe(true);
  expect(app.enabled(decline)).toBe(true);
  expect(app.enabled(approve)).toBe(false);
  await app.press("id:release-preview-measurement");
  await app.waitUntil(() => app.enabled(approve));
  await app.press(approve);
  expect(decisions(app)).toBe("approvals:itm_timing:approve_once");
});

for (const phone of [false, true]) {
  test(`${phone ? "320pt iPhone" : "desktop"} requires expansion and verified full text before approval`, async () => {
    const app = await start("folded", phone);
    const toggle = phone ? "id:fold:itm_timing" : "id:command-toggle:itm_timing";
    await app.waitFor(toggle);
    await app.wait(525);
    expect(app.shows(command)).toBe(false);
    await expect(app.press(approve)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    expect(decisions(app)).toBe("approvals:");
    await app.press(toggle);
    await app.waitFor(command);
    await app.wait(600);
    await app.waitUntil(() => app.enabled(approve));
    await app.press(approve);
    await app.waitUntil(() => decisions(app) === "approvals:itm_timing:approve_once");
  });
}
