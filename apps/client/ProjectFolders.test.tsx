import { expect, open, test } from "nsh/test";
import { fixtureProjectRoute } from "./testing/project-route";

const desktop = (sidebar = "") => open("./testing/LiveProjectPickerApp.tsx", {
  platform: "macos", width: 1280, height: 800, host: { params: { folders: "yes", sidebar } },
});

test("the project picker browses the selected machine and sends the new project id", async () => {
  const app = await desktop();
  await app.waitFor("id:location-pill");
  await app.press("id:location-pill");
  await app.press("id:machine-filter:mini");
  await app.press("id:browse-folders");
  await app.waitFor("id:folders-row:Desktop");
  expect(app.enabled("id:folders-add")).toBe(false);
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("text:~/Documents");
  await app.keyboard.press("backspace");
  await app.waitFor("text:~/");
  await app.press("id:folders-row:Desktop");
  await app.type("id:folders-search", "bos");
  expect(app.shows("id:folders-row:测试项目")).toBe(false);
  await app.keyboard.press("enter");
  await app.waitFor("text:~/Desktop/bosun");
  await app.waitFor("id:folders-empty");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:project-picker", { state: "gone" });
  await app.type("id:new-thread-input", "folder task");
  await app.press("id:start-project-thread");
  expect(await fixtureProjectRoute(app)).toMatchObject({ machineId: "mini", projectId: "prj_browsed", text: "folder task" });
});

test("all machines offers a machine step, handles denied access and returns without adding", async () => {
  const app = await desktop();
  await app.waitFor("id:location-pill");
  await app.press("id:location-pill");
  await app.press("id:browse-folders");
  await app.waitFor("id:folders-machine:mini");
  expect(app.enabled("id:folders-machine:book")).toBe(false);
  await app.press("id:folders-machine:mini");
  await app.press("id:folders-row:Downloads");
  await app.waitFor("id:folders-error");
  expect(app.enabled("id:folders-add")).toBe(false);
  await app.press("id:folders-back");
  await app.waitFor("id:folders-row:Desktop");
  await app.press("id:folders-back");
  await app.waitFor("id:folders-machine:mini");
  await app.keyboard.press("escape");
  await app.waitFor("id:project-picker", { state: "gone" });
});

test("a discovered name adds the precise child on the chosen machine, independently of both search fields", async () => {
  const app = await desktop();
  await app.waitFor("id:location-pill");
  await app.press("id:location-pill");
  await app.press("id:machine-filter:mini");
  await app.type("id:project-search", "another");
  await app.press("id:browse-folders");
  await app.press("id:folders-row:Desktop");
  await app.type("id:folders-search", "bos");
  await app.press("id:folders-row:bosun >> text:bosun");
  await app.waitFor("id:project-picker", { state: "gone" });
  await app.type("id:new-thread-input", "clicked child");
  await app.press("id:start-project-thread");
  expect(await fixtureProjectRoute(app)).toMatchObject({ machineId: "mini", projectId: "prj_browsed", text: "clicked child" });
});

test("the arrow browses a candidate, and the current path adds it once in the new project dialog", async () => {
  const app = await desktop("yes");
  await app.waitFor("id:new-project");
  await app.press("id:new-project");
  await app.press("id:machine-filter:mini");
  await app.press("id:browse-folders");
  await app.press("id:folders-row:Desktop");
  await app.press("id:folders-open:bosun");
  await app.waitFor("text:~/Desktop/bosun");
  await app.press("id:folders-path");
  await app.waitFor("text:已添加「bosun」");
  const row = "id:new-project-add:found:mini:~/Desktop/bosun";
  await app.waitFor(row + " >> text:已添加");
  expect(app.enabled(row)).toBe(false);
});

test("a discovery hint cannot override a refused folder, or turn a same-name directory into a project", async () => {
  const app = await desktop();
  await app.waitFor("id:location-pill");
  await app.press("id:location-pill");
  await app.press("id:machine-filter:mini");
  await app.press("id:browse-folders");
  await app.press("id:folders-row:Documents");
  expect(app.shows("id:folders-open:bosun")).toBe(false);
  await app.press("id:folders-row:bosun");
  await app.waitFor("text:~/Documents/bosun");
  await app.press("id:folders-back");
  await app.press("id:folders-back");
  await app.press("id:folders-row:Desktop");
  await app.press("id:folders-row:restricted");
  await app.waitFor("text:~/Desktop/restricted");
  expect(app.enabled("id:folders-add")).toBe(false);
});

test("new project uses the same folder browser and confirms the added name", async () => {
  const app = await desktop("yes");
  await app.waitFor("id:new-project");
  await app.press("id:new-project");
  await app.press("id:machine-filter:mini");
  await app.press("id:browse-folders");
  await app.press("id:folders-row:Desktop");
  await app.press("id:folders-row:测试项目");
  await app.press("id:folders-add");
  await app.waitFor("text:已添加「测试项目」");
  await app.keyboard.press("escape");
  await app.waitFor("id:new-project-dialog", { state: "gone" });
});

test("phone project sheet opens normal directories and taps a discovered project to add it", async () => {
  const app = await open("./testing/MobileNewThreadApp.tsx", { platform: "ios", width: 390, height: 844, colorScheme: "dark",
    safeArea: { top: 47, right: 0, bottom: 34, left: 0 }, host: { params: { folders: "yes" } } });
  await app.waitFor("id:new-thread");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-project");
  await app.press("id:new-thread-project");
  await app.press("id:machine-chip:mac-mini");
  await app.press("id:browse-folders");
  await app.press("id:folders-row:Desktop");
  await app.press("id:folders-row:bosun >> text:bosun");
  await app.waitFor("id:project-sheet", { state: "gone" });
  await app.waitFor("text:bosun (browsed)");
  await app.type("id:new-thread-input", "phone folder");
  await app.press("id:send");
  expect(await fixtureProjectRoute(app)).toMatchObject({ machineId: "mac-mini", projectId: "prj_browsed", text: "phone folder" });
});
