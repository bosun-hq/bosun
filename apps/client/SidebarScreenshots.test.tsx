// Native captures of the sidebar into screenshots/302-sidebar-machines/after/ (nothing under screenshots/ is committed; before/ is this
// same test run on origin/main and moved by hand). They need a real window:
//   nsh test SidebarScreenshots.test.tsx --target macos
// Headless runs draw nothing, so there the steps run as a smoke test and no file is written. The board is Main.png
// (the list of the sidebar: 等你处理, groups with their machine line, threads with tiles); the top (header, search row)
// and the bottom (footer) are unchanged. Pairs with the board's list crop:
// `uv run --with pillow python testing/sidebar-pairs.py`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const open1 = (params: Record<string, string>) =>
  open("./testing/SidebarMachinesApp.tsx", { platform: "macos", width: 1440, height: 900, colorScheme: "light", host: { params } });

const start = async (params: Record<string, string>): Promise<App> => {
  const app = await open1(params);
  await app.waitFor("id:sidebar");
  await app.waitFor("id:sidebar-footer");
  return app;
};

const shot = async (app: App, name: string) => {
  await app.wait(300);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length > 0) await app.screenshot(`screenshots/302-sidebar-machines/after/${name}.png`);
};

test("the content of Main.png's list on the demo's own threads", async () => {
  const app = await start({ scenario: "board" });
  await app.waitFor("id:group:platform-web@mbp");
  await shot(app, "1-main-board");
});

test("the whole demo sidebar: unchanged top and footer around the list", async () => {
  const app = await start({ scenario: "demo" });
  await app.waitFor("id:group:platform-web@mbp");
  await shot(app, "2-demo-full-sidebar");
});

test("the reported case: long project names on one offline machine with a long name", async () => {
  const app = await start({ scenario: "staging" });
  await app.waitFor("id:group:todo-agent-demo@qa");
  await shot(app, "3-offline-long-machine");
});

test("long project names are cut only by the sidebar width", async () => {
  const app = await start({ scenario: "long" });
  await app.waitFor("id:group:platform-web@lab");
  await shot(app, "4-long-names");
});

test("one project on two machines shares a group with both machine names", async () => {
  const app = await start({ scenario: "twins" });
  await app.waitFor("id:group:project:pay-gateway");
  expect(app.shows("id:group-machine:project:pay-gateway >> text:/Mac mini.*dev-vm|dev-vm.*Mac mini/")).toBe(true);
  await shot(app, "5-same-project-two-machines");
});

test("presence unknown and a machine the inventory does not list", async () => {
  const app = await start({ scenario: "unknown" });
  await app.waitFor("id:group:orphan-project@gone-machine");
  await shot(app, "6-unknown-presence");
});

test("the collapsed sidebar", async () => {
  // A collapsed sidebar has no `id:sidebar`: wait for the main area instead.
  const app = await open1({ scenario: "demo", collapsed: "1" });
  await app.waitFor("id:topbar");
  expect(app.shows("id:sidebar")).toBe(false);
  await shot(app, "7-collapsed");
});
