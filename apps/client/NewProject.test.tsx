// The sidebar's 新建项目 (#302, MBP acceptance of demo-v6): never a dead control; lists what the machines found and
// adds it through the real project source. Headless: `nsh test NewProject.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/NewProjectApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, host: { params } });
  await app.waitFor("id:new-project");
  return app;
};
const text = (app: App) => app.texts().join("\n");
const fish = "found:mini:~/Desktop/project/fish";
const honk = "found:mini:~/Desktop/project/honk";

test("the button is enabled and opens the dialog with the machine's discovered projects", async () => {
  const app = await start();
  await app.press("id:new-project");
  await app.waitFor("id:new-project-dialog");
  const t = text(app);
  for (const s of ["新建项目", "Mac mini", "fish", "honk", "添加"]) expect(t).toContain(s);
  expect(app.shows(`id:new-project-add:${fish}`)).toBe(true);
  expect(app.shows(`id:new-project-add:${honk}`)).toBe(true);
  // One machine has nothing to filter by.
  expect(app.shows("id:machine-filter:all")).toBe(false);
  // Without a native picker integration there is no folder control and no path field.
  expect(t).not.toContain("选择文件夹");
  expect(app.shows("id:add-path")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("id:new-project-dialog", { state: "gone" });
});

test("adding a directory registers it, marks the row and lists the project in the sidebar", async () => {
  const app = await start();
  await app.keyboard.press("alt+h");
  await app.press("id:new-project");
  await app.waitFor("id:new-project-dialog");
  await app.press(`id:new-project-row:${fish} >> text:fish`);
  await app.waitFor(`id:new-project-add:${fish} >> text:已添加`);
  expect(app.enabled(`id:new-project-add:${fish}`)).toBe(false);
  // The other row is untouched and the dialog stays for another one.
  expect(app.shows(`id:new-project-add:${honk} >> text:添加`)).toBe(true);
  expect(app.shows(`id:new-project-add:${honk} >> text:已添加`)).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("id:new-project-dialog", { state: "gone" });
  expect(app.shows("id:sidebar >> text:fish")).toBe(true);
  // Reopened, the directory the machine no longer proposes is not offered again.
  await app.keyboard.press("alt+r");
  await app.press("id:new-project");
  await app.waitFor("id:new-project-dialog");
  expect(app.shows(`id:new-project-row:${fish}`)).toBe(false);
  expect(app.shows(`id:new-project-add:${honk}`)).toBe(true);
});

test("a refusal is said on its row and the row can be tried again", async () => {
  const app = await start({ fail: "not_readable" });
  await app.press("id:new-project");
  await app.waitFor("id:new-project-dialog");
  await app.press(`id:new-project-add:${fish}`);
  await app.waitFor("id:new-project-error");
  expect(app.shows("text:bosund 没有读取这个目录的权限")).toBe(true);
  expect(app.shows(`id:new-project-add:${fish}`)).toBe(true);
  const old = await start({ fail: "unsupported" });
  await old.press("id:new-project");
  await old.press(`id:new-project-add:${fish}`);
  await old.waitFor("text:/不支持添加项目/");
  const gone = await start({ fail: "machine_offline" });
  await gone.press("id:new-project");
  await gone.press(`id:new-project-add:${honk}`);
  await gone.waitFor("text:机器离线，上线后再添加");
});

test("with several machines the list is grouped by machine and filtered", async () => {
  const app = await start({ two: "1" });
  await app.press("id:new-project");
  await app.waitFor("id:new-project-dialog");
  expect(app.shows("id:new-project-machine:mini >> text:fish")).toBe(true);
  expect(app.shows("id:new-project-machine:dock >> text:pay-core")).toBe(true);
  await app.press("id:machine-filter:dock");
  expect(app.shows("id:new-project-machine:mini")).toBe(false);
  expect(app.shows("id:new-project-machine:dock")).toBe(true);
  await app.press("id:machine-filter:all");
  await app.type("id:new-project-search", "honk");
  expect(app.shows("id:new-project-machine:dock")).toBe(false);
  expect(app.shows(`id:new-project-row:${honk}`)).toBe(true);
  await app.type("id:new-project-search", "zzz");
  await app.waitFor("id:new-project-empty");
  await app.press("text:清除搜索");
  expect(app.shows(`id:new-project-row:${honk}`)).toBe(true);
});

test("an empty dialog says why: nothing found, an unreadable inventory, only offline machines", async () => {
  const app = await start();
  await app.keyboard.press("alt+e");
  await app.press("id:new-project");
  await app.waitFor("id:new-project-none");
  expect(app.shows("text:没有发现新的项目")).toBe(true);
  await app.keyboard.press("alt+f");
  await app.waitFor("id:new-project-failed");
  expect(app.shows("id:new-project-none")).toBe(false);
  const offline = await start({ offline: "1" });
  await offline.keyboard.press("alt+e");
  await offline.press("id:new-project");
  await offline.waitFor("id:new-project-offline");
  expect(offline.shows("text:没有在线的机器，上线后再添加")).toBe(true);
});

test("while the inventory has not arrived the dialog says it is reading, then that the machine has not published one", async () => {
  const app = await start();
  await app.keyboard.press("alt+i");
  await app.press("id:new-project");
  await app.waitFor("id:new-project-reading");
  expect(app.shows("id:new-project-failed")).toBe(false);
  expect(app.shows("id:new-project-none")).toBe(false);
  await app.wait(9_000);
  await app.waitFor("id:new-project-stalled");
  expect(app.shows("text:机器还没有发布项目清单")).toBe(true);
  // It arrives later: the list replaces the note.
  await app.keyboard.press("alt+r");
  await app.waitFor(`id:new-project-row:${fish}`);
  expect(app.shows("id:new-project-stalled")).toBe(false);
});

test("a machine known to be offline lists its directories but cannot add them; unknown presence can", async () => {
  const offline = await start({ offline: "1" });
  await offline.press("id:new-project");
  await offline.waitFor(`id:new-project-row:${fish}`);
  expect(offline.shows("id:new-project-machine:mini >> text:Mac mini · 离线")).toBe(true);
  await expect(offline.press(`id:new-project-add:${fish}`)).rejects.toThrow("disabled");
  const unknown = await start({ unknown: "1" });
  await unknown.press("id:new-project");
  await unknown.waitFor(`id:new-project-row:${fish}`);
  expect(unknown.shows("id:new-project-machine:mini >> text:Mac mini · 在线状态未知")).toBe(true);
  expect(unknown.shows("text:没有在线的机器，上线后再添加")).toBe(false);
  await unknown.press(`id:new-project-add:${fish}`);
  await unknown.waitFor(`id:new-project-add:${fish} >> text:已添加`);
});

test("arrow keys move the highlight and Enter adds the highlighted row", async () => {
  const app = await start();
  await app.press("id:new-project");
  await app.waitFor("id:new-project-dialog");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor(`id:new-project-add:${honk} >> text:已添加`);
  expect(app.shows(`id:new-project-add:${fish} >> text:已添加`)).toBe(false);
});

test("from Settings > 项目 the dialog is layered over the page, which stays open and says when there are no projects", async () => {
  const app = await start();
  await app.keyboard.press("mod+,");
  await app.press("id:settings-nav:projects");
  await app.waitFor("id:settings-projects-page");
  // A live source with nothing registered: the empty line and the add action both show.
  await app.waitFor("id:settings-projects-empty");
  expect(app.shows("text:还没有项目")).toBe(true);
  await app.press("id:settings-add-project");
  await app.waitFor("id:new-project-dialog");
  expect(app.shows("id:settings-projects-page")).toBe(true);
  await app.press(`id:new-project-add:${fish}`);
  await app.waitFor(`id:new-project-add:${fish} >> text:已添加`);
  // Esc closes the dialog and leaves Settings where it was; a second Esc closes Settings.
  await app.keyboard.press("escape");
  await app.waitFor("id:new-project-dialog", { state: "gone" });
  expect(app.shows("id:settings-projects-page")).toBe(true);
  await app.waitFor("id:settings-projects-page >> text:fish");
  await app.wait(150);
  await app.keyboard.press("escape");
  await app.waitFor("id:settings-projects-page", { state: "gone" });
});

// 选择文件夹 (#738): the desktop's trusted picker, offered only for a verified local daemon. The fake port stands in
// for the native integration (private socket, system chooser, signed proof); its protocol side is tested in tests/.
const folder = "id:new-project-folder";
const openDialog = async (params: Record<string, string>) => {
  const app = await start(params);
  await app.press("id:new-project");
  await app.waitFor("id:new-project-dialog");
  return app;
};

test("without a verified local daemon the picker is not offered and the discovered list is unchanged", async () => {
  // No port at all (mobile, an unsupported client), a port whose signed challenge never verified, and a local
  // machine this account does not list.
  for (const params of [{}, { folder: "none" }, { folder: "ghost" }] as Record<string, string>[]) {
    const app = await openDialog(params);
    await app.waitFor(`id:new-project-row:${fish}`);
    await app.wait(200);
    expect(app.shows(folder)).toBe(false);
    expect(text(app)).not.toContain("选择文件夹");
    expect(app.shows(`id:new-project-add:${fish}`)).toBe(true);
  }
});

test("a verified local daemon offers 选择文件夹 beside the discovered list; a new folder is merged into the sidebar", async () => {
  const app = await openDialog({ folder: "mini" });
  await app.waitFor(folder);
  expect(app.shows(`id:new-project-add:${fish}`)).toBe(true);
  await app.press(folder);
  await app.waitFor("id:new-project-folder-result");
  expect(app.shows("text:已添加 picked")).toBe(true);
  expect(text(app)).toContain("picked-on:mini");
  await app.keyboard.press("escape");
  await app.waitFor("id:new-project-dialog", { state: "gone" });
  await app.waitFor("id:sidebar >> text:picked");
});

test("a folder the view already lists is a success, not an error", async () => {
  const app = await openDialog({ folder: "mini", pick: "duplicate", existing: "1" });
  await app.press(folder);
  await app.waitFor("id:new-project-folder-result");
  expect(app.shows("text:picked 已在项目中")).toBe(true);
  expect(app.shows("id:new-project-folder-error")).toBe(false);
});

test("cancelling the chooser says nothing and leaves the button usable", async () => {
  const app = await openDialog({ folder: "mini", pick: "cancel" });
  await app.press(folder);
  await app.waitFor("text:/picked-on:mini/");
  await app.wait(200);
  expect(app.shows("id:new-project-folder-error")).toBe(false);
  expect(app.shows("id:new-project-folder-result")).toBe(false);
  await app.press(folder);
  await app.waitFor("text:/picked-on:mini,mini/");
});

for (const [pick, message] of [
  ["not_absolute", "选中的位置不是有效的文件夹"],
  ["not_found", "这个文件夹已不存在或被替换，请重新选择"],
  ["not_directory", "选中的不是文件夹"],
  ["not_readable", "bosund 无法读取这个文件夹，或它不能作为项目"],
  ["inside_bosun_home", "项目不能与 Bosun 的状态目录重叠"],
  ["too_broad", "根目录和主目录不能作为项目"],
  ["unavailable", "没能确认是否已添加，稍后在项目列表里查看，或重试"],
  ["throws", "没能确认是否已添加，稍后在项目列表里查看，或重试"],
] as const) {
  test(`a refusal (${pick}) is said in the dialog and nothing is added`, async () => {
    const app = await openDialog({ folder: "mini", pick });
    await app.press(folder);
    await app.waitFor("id:new-project-folder-error");
    expect(app.shows(`text:${message}`)).toBe(true);
    await app.keyboard.press("escape");
    await app.waitFor("id:new-project-dialog", { state: "gone" });
    expect(app.shows("id:sidebar >> text:picked")).toBe(false);
  });
}

test("a machine other than the local one selected in the filter hides the picker", async () => {
  const app = await openDialog({ two: "1", folder: "mini" });
  await app.waitFor(folder);
  await app.press("id:machine-filter:dock");
  await app.waitFor(folder, { state: "gone" });
  await app.press("id:machine-filter:mini");
  await app.waitFor(folder);
  await app.press(folder);
  await app.waitFor("id:new-project-folder-result");
  expect(text(app)).toContain("picked-on:mini");
});

test("while a pick is in flight Escape keeps the dialog, Enter adds nothing and a second press does not start another", async () => {
  const app = await openDialog({ folder: "mini", pick: "slow" });
  await app.press(folder);
  await app.waitFor("text:/picked-on:mini/");
  await expect(app.press(folder)).rejects.toThrow("disabled");
  await app.keyboard.press("enter");
  await app.keyboard.press("escape");
  await app.wait(300);
  expect(app.shows("id:new-project-dialog")).toBe(true);
  expect(app.shows(`id:new-project-add:${fish} >> text:添加中`)).toBe(false);
  expect(app.shows(`id:new-project-add:${fish} >> text:已添加`)).toBe(false);
  expect(text(app)).not.toContain("picked-on:mini,mini");
  // The chooser returns: the result is read in the dialog, and Escape closes it again.
  await app.keyboard.press("alt+g");
  await app.waitFor("id:new-project-folder-result");
  await app.keyboard.press("escape");
  await app.waitFor("id:new-project-dialog", { state: "gone" });
});

test("the result line goes when the machine filter changes", async () => {
  const app = await openDialog({ two: "1", folder: "mini" });
  await app.press(folder);
  await app.waitFor("id:new-project-folder-result");
  await app.press("id:machine-filter:mini");
  await app.waitFor("id:new-project-folder-result", { state: "gone" });
});
