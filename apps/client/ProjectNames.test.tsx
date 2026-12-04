// A project is shown by its name everywhere, never by the daemon's id or an absolute path (#302).
//   nsh test ProjectNames.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { disambiguatedName, projectLabel, shortPath } from "./src/projects/label";

const start = async (params: Record<string, string>) => {
  const app = await open("./testing/ProjectNamesApp.tsx", { platform: "macos", width: 1312, height: 800, host: { params } });
  await app.waitFor("id:timeline");
  return app;
};

const text = (app: App) => app.texts().join("\n");

function expectNamed(app: App, name: string) {
  const t = text(app);
  expect(t).not.toContain("prj_");
  expect(t).not.toContain("/Users/");
  expect(app.shows(`id:group-name:${name}@mac-mini >> text:${name}`)).toBe(true);
  // The machine is the group's second line, never part of the name.
  expect(app.shows(`id:group-machine:${name}@mac-mini >> text:Mac mini`)).toBe(true);
  expect(app.shows(`id:topbar >> text:${name}`)).toBe(true);
  expect(app.shows(`id:composer-meta >> text:${name}`)).toBe(true);
}

test("a live summary naming the project by id shows the registered name", async () => {
  const app = await start({});
  await app.waitFor("id:group:demo-project@mac-mini");
  expectNamed(app, "demo-project");
  expect(app.shows("id:composer-meta >> text:Mac mini")).toBe(true);
});

test("an unregistered project is named by the last segment of the working directory", async () => {
  const app = await start({ unregistered: "1" });
  await app.waitFor("id:group:demo-project@mac-mini");
  expectNamed(app, "demo-project");
});

test("with no registry and no directory the id is shown without its prefix", async () => {
  const app = await start({ bare: "1" });
  await app.waitFor("id:group:demo-project@mac-mini");
  expectNamed(app, "demo-project");
});

test("the new-thread page names the machine and the project", async () => {
  const app = await start({});
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-view");
  expect(text(app)).not.toContain("prj_");
  expect(text(app)).not.toContain("/Users/");
});

test("labels never carry an id or an absolute path", () => {
  const registered = [{ id: "prj_a", machineId: "m1", name: "Alpha" }, { id: "prj_a", machineId: "m2", name: "Alpha 2" }, { id: "prj_solo", machineId: "m2", name: "Solo" }];
  const at = (project: string, path = "", machineId = "m1") => projectLabel({ machineId, project, path }, registered);
  expect(at("prj_a")).toBe("Alpha");
  expect(at("prj_a", "", "m2")).toBe("Alpha 2");
  expect(at("prj_solo")).toBe("Solo");
  expect(at("prj_missing", "/Users/x/some-repo/")).toBe("some-repo");
  expect(at("prj_missing")).toBe("missing");
  expect(at("", "/home/dev/pay-core")).toBe("pay-core");
  expect(at("pay-gateway", "/Users/x/other")).toBe("pay-gateway");
  expect(shortPath("/Users/x/work/pay-core", "/Users/x")).toBe("~/work/pay-core");
  expect(shortPath("/srv/agents/pay-ops", "/Users/x")).toBe("pay-ops");
  expect(shortPath("~/src/pay-core")).toBe("~/src/pay-core");
  expect(disambiguatedName({ id: "prj_shared", name: "Shared" })).toBe("Shared (shared)");
  expect(disambiguatedName({ id: "prj_shared", name: "Shared", path: "/a/shared-two" })).toBe("Shared (shared-two)");
});
