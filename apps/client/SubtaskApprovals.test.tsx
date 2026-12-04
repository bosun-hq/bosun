// The approval of a subtask, answered on its card (desktop and iPhone): a card that has just shown the child's approval, or
// whose approval was just re-written, holds its decision controls for the dwell, and a decision is signed for the approval that
// was seen (its attempt, request and bind). Headless, no native module: `nsh test SubtaskApprovals.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}, phone = false): Promise<App> => {
  const app = await open("./testing/SubtaskApprovalApp.tsx", {
    platform: phone ? "ios" : "macos", ...(phone ? { width: 390, height: 844 } : { width: 900, height: 1400 }), clock: {},
    host: { params: { ...(phone ? { phone: "1" } : {}), ...params } },
  });
  return app;
};
const delivery = (app: App) => app.texts().find((t) => /^(approve_once|decline) /.test(t)) ?? "";

for (const phone of [false, true]) {
  const name = phone ? "iPhone" : "desktop";

  test(`${name}: a tap or ⏎ right after the child's approval appears signs nothing; after the dwell the same press signs that approval`, async () => {
    const app = await start({}, phone);
    await app.waitFor("id:approve:pay-st1");
    // The approval has only just appeared: its controls are off (disabled, and no line that would move them), and nothing is delivered.
    await expect(app.press("id:approve:pay-st1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await expect(app.press("id:decline:pay-st1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await app.keyboard.press("enter");
    await app.keyboard.press("space");
    expect(delivery(app)).toBe("");
    await app.wait(2000);
    expect(app.enabled("id:approve:pay-st1")).toBe(true);
    await app.press("id:approve:pay-st1");
    await app.waitFor("text:/^approve_once itm_ap_0 bind_0/");
  });

  test(`${name}: an approval re-written a moment before a press is not answered by that press, and the new one is what is signed after the dwell`, async () => {
    const app = await start({}, phone);
    await app.waitFor("id:approve:pay-st1");
    await app.wait(2000);
    await app.keyboard.press("mod+alt+1");
    await app.waitFor("text:/revision|# 1/");
    await expect(app.press("id:approve:pay-st1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    expect(delivery(app)).toBe("");
    await app.wait(2000);
    await app.press("id:approve:pay-st1");
    await app.waitFor("text:/^approve_once itm_ap_1 bind_1/");
  });

  test(`${name}: decline with words in the window is refused, and after the dwell it declines the reviewed plan`, async () => {
    const app = await start({ kind: "plan" }, phone);
    await app.waitFor("id:task-plan:pay-st1");
    await app.wait(2000);
    await app.type("id:task-plan-feedback:pay-st1", "Add a test");
    await app.keyboard.press("mod+alt+1");
    await app.waitFor("text:Inspect the callback, revision 1.");
    // Inside the window after the rewrite, in the real field, with ⏎: nothing is delivered.
    await app.submit("id:task-plan-feedback:pay-st1").catch(() => {});
    await expect(app.press("id:task-plan-decline:pay-st1")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    expect(delivery(app)).toBe("");
    await app.wait(2000);
    await app.submit("id:task-plan-feedback:pay-st1");
    await app.waitFor("text:/^decline itm_plan_1 bind_1/");
  });
}

for (const phone of [false, true]) {
  const name = phone ? "iPhone" : "desktop";
  for (const kind of ["tool", "plan"]) {
    test(`${name}: the ${kind} approval of a subtask moves under the pointer, and the press 1 ms later decides nothing; after the delay it decides`, async () => {
      const app = await start(kind === "plan" ? { kind: "plan" } : {}, phone);
      const button = kind === "plan" ? "id:task-plan-decline:pay-st1" : "id:approve:pay-st1";
      await app.waitFor(button);
      await app.wait(2000);
      await app.keyboard.press("mod+alt+2");
      // The move is not yet known to the poll: the press measures once more and stops.
      await app.press(button).catch(() => {});
      await app.wait(50);
      expect(delivery(app)).toBe("");
      await app.wait(2000);
      await app.press(button);
      await app.waitFor(kind === "plan" ? "text:/^decline itm_plan_0 bind_0/" : "text:/^approve_once itm_ap_0 bind_0/");
    });
  }
}
