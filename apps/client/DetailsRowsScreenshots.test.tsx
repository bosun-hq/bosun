// Captures of the details popover's server, PR and 会话关系 rows (Desktop-Thread aside, Desktop-Panels figure 1) into
// screenshots/302-details-rows/<theme>-<width>.png, light and dark, at 1440 x 900 and the 960 minimum. They need a real window:
//   nsh test DetailsRowsScreenshots.test.tsx --target macos
// Headless runs only run the steps and write nothing. The data is DemoApp's invented t-pay thread. The PNGs are local
// review material and are not committed.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const shot = async (app: App, name: string) => {
  await app.wait(2000);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/302-details-rows/${name}.png`);
};

for (const theme of ["light", "dark"] as const) {
  for (const [width, height] of [[1440, 900], [960, 700]] as const) {
    test(`details rows ${theme} ${width}`, async () => {
      const app = await open("./DemoApp.tsx", { platform: "macos", width, height, colorScheme: theme, clock: {} });
      await app.waitFor("id:timeline");
      await app.waitFor("text:端到端加密");
      await app.press("id:toggle-details");
      await app.waitFor("id:details-servers");
      await shot(app, `${theme}-${width}`);
    });
  }
  // The board's Desktop-Thread width: the sidebar collapsed, so the card sits in a 1440 pt main area.
  test(`details rows ${theme} sidebar collapsed`, async () => {
    const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, colorScheme: theme, clock: {} });
    await app.waitFor("id:timeline");
    await app.waitFor("text:端到端加密");
    await app.press("id:toggle-sidebar");
    await app.press("id:toggle-details");
    await app.waitFor("id:details-servers");
    await shot(app, `${theme}-1440-collapsed`);
  });
}
