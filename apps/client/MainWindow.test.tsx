import { expect, open, test } from "nsh/test";

const empty = { platform: "macos", width: 1312, height: 700, host: { params: { empty: "1" } } } as const;

test("a registered project without threads is listed and the home page shows the new thread", async () => {
  const app = await open("./testing/MainWindowApp.tsx", empty);
  await app.waitFor("id:group:demo-project@mac-mini");
  expect(app.shows("id:sidebar >> text:demo-project")).toBe(true);
  await app.waitFor("id:new-thread-view");
  expect(app.shows("id:timeline")).toBe(false);
  expect(app.shows("id:topbar >> text:无项目")).toBe(true);
  expect(app.shows("id:topbar >> text:新线程")).toBe(true);
  expect(app.shows("id:statusbar >> text:2/3 台")).toBe(true);
});

test("pages other than threads carry only their own name in the top bar", async () => {
  const app = await open("./testing/MainWindowApp.tsx", empty);
  await app.waitFor("id:new-thread-view");
  await app.press("id:nav-usage");
  await app.waitFor("id:page-title");
  expect(app.shows("id:topbar >> text:用量")).toBe(true);
  expect(app.shows("id:topbar >> id:breadcrumb-project")).toBe(false);
});

test("the sidebar footer is one row: connection, machines, usage, settings", async () => {
  const app = await open("./testing/MainWindowApp.tsx", empty);
  await app.waitFor("id:sidebar-footer >> text:端到端加密");
  for (const id of ["connection", "nav-machines", "nav-usage", "settings"]) {
    expect(app.shows(`id:sidebar-footer >> id:${id}`)).toBe(true);
  }
});

test("projects with threads keep their threads below the label", async () => {
  const app = await open("./testing/MainWindowApp.tsx", { platform: "macos", width: 1312, height: 700, host: { params: {} } });
  await app.waitFor("id:timeline");
  expect(app.shows("id:topbar >> id:thread-title")).toBe(true);
  expect(app.shows("id:group:demo-project@mac-mini")).toBe(true);
});
