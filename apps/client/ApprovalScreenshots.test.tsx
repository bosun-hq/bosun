// Captures of the approval states (Desktop-Interactions · 审批, Desktop-MCP) into screenshots/578-approvals/<label>/*.png.
// `<label>` is "after" on this branch; on origin/main it runs with `label` set to "before" (the app only uses what the old card
// draws too). Light and dark, at 880pt. They need a real window; headless runs the steps as a smoke test and writes nothing:
//   nsh test ApprovalScreenshots.test.tsx --target macos
// The records are test fixtures (testing/ApprovalScreensApp.tsx), not a real conversation.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// "after" on this branch; the "before" captures were made by running this file on origin/main with this set to "before".
const label: "after" | "before" = "after";

const start = async (theme: "light" | "dark", scene: string, height: number, first: string): Promise<App> => {
  const app = await open("./testing/ApprovalScreensApp.tsx", { platform: "macos", width: 880, height, colorScheme: theme, storage: { scene } });
  await app.waitFor(first);
  return app;
};
const shot = async (app: App, theme: string, name: string) => {
  await app.wait(250);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/578-approvals/${label}/${theme}-${name}.png`);
};

for (const theme of ["light", "dark"] as const) {
  test(`pending cards ${theme}`, async () => {
    for (const [name, first, height] of [
      ["command", "id:approve:s_cmd", 330], ["long", "id:approve:s_long", 330], ["file", "id:approve:s_file", 420],
      ["network", "id:approve:s_net", 300], ["mcp", "id:approve:s_mcp", 400],
    ] as const) {
      const app = await start(theme, name, height, first);
      await shot(app, theme, name);
    }
  });

  // Only a real window lays text out: a command of three short lines wraps past three lines in a narrow window, and the
  // measured layout (not a count of characters) is what shows 展开. Headless layout reports one line, so it only runs there.
  test(`a command that wraps past three lines gets 展开 from the measured layout ${theme}`, async () => {
    if (label !== "after") return;
    const app = await open("./testing/ApprovalScreensApp.tsx", { platform: "macos", width: 480, height: 420, colorScheme: theme, storage: { scene: "wrap" } });
    await app.waitFor("id:approve:s_wrap");
    await app.wait(300);
    const real = (await app.screenshot().catch(() => new Uint8Array())).length > 0;
    if (!real) return;
    expect(app.count("id:command-toggle:s_wrap")).toBe(1);
    await shot(app, theme, "wrapped");
    await app.setViewport(1100, 420);
    await app.wait(300);
    expect(app.count("id:command-toggle:s_wrap")).toBe(0);
  });

  test(`locked card ${theme}`, async () => {
    const app = await start(theme, "command", 330, "id:approve:s_cmd");
    await app.keyboard.press("mod+alt+1");
    await app.wait(2000);
    await app.press("id:approve:s_cmd");
    await app.wait(300);
    await shot(app, theme, "pending-lock");
    await app.keyboard.press("mod+alt+2");
  });

  test(`receipts ${theme}`, async () => {
    const app = await start(theme, "receipts", 330, "id:approval:r_once");
    await shot(app, theme, "receipts-collapsed");
    // After the rebuild each row opens with its chevron; on origin/main the row is already one line, nothing to press.
    if (app.count("id:receipt-toggle:r_once") > 0) {
      await app.setViewport(880, 900);
      for (const id of ["r_once", "r_session", "r_deny", "r_cancel"]) await app.press(`id:receipt-toggle:${id}`);
      await shot(app, theme, "receipts-expanded");
    }
    expect(app.count("id:approve:r_once")).toBe(0);
  });

  test(`queue of three ${theme}`, async () => {
    const app = await start(theme, "queue", 640, "id:approval:s_cmd");
    await shot(app, theme, "queue");
  });
}
