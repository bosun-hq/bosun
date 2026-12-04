// The accessibility tree of the cards and rows that hid their contents behind a label (ui/a11y.ts): what a screen reader
// reaches inside each, by role and by name. Headless, `nsh test A11yTree.test.tsx`.
//
// The headless engine finds a child that the native tree drops (it does not model a label standing in for the texts
// inside), so these pin the structure that keeps the native tree whole: each card is a named group, its facts are
// texts or one-reading rows inside it, its buttons are buttons inside it, and the usage page is a group whose rows read
// as one sentence. `tests/client-a11y/labelled-views.test.ts` reads the source for the same rule everywhere else.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { show } from "./testing/approvalQueue";

const desktop = async (): Promise<App> => {
  const app = await open("./testing/ApprovalRowsApp.tsx", { platform: "macos", width: 900, height: 2400, clock: {} });
  await app.waitFor("id:approval:itm_ap1");
  await app.wait(2000);
  return app;
};
const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const cards = async (params: Record<string, string>): Promise<App> => {
  const app = await open("./testing/MobileCardsApp.tsx", { ...phone, host: { params } });
  await app.waitFor("id:cards");
  await app.wait(2000);
  return app;
};

test("the desktop approval card is a named group: machine, tool, target, arguments and both buttons are inside it", async () => {
  const app = await desktop();
  expect(app.count("role:group[需要你批准：读取 README.md]")).toBe(1);
  const card = "role:group[需要你批准：读取 README.md]";
  expect(app.shows(`${card} >> text:/需要批准 · Mac mini/`)).toBe(true);
  expect(app.shows(`${card} >> text:读取 README.md`)).toBe(true);
  // An argument is one item: its name and value read together.
  expect(app.shows(`${card} >> label:文件：/work/demo/README.md`)).toBe(true);
  expect(app.shows(`${card} >> role:button[批准一次]`)).toBe(true);
  expect(app.shows(`${card} >> role:button[拒绝]`)).toBe(true);
  await show(app, "itm_ap3");
  const command = "role:group[需要你批准：运行 git log --oneline]";
  expect(app.shows(`${command} >> text:想在 pay-gateway 执行`)).toBe(true);
  expect(app.shows(`${command} >> text:git log --oneline`)).toBe(true);
  expect(app.shows(`${command} >> role:button[批准一次]`)).toBe(true);
  await show(app, "itm_ap4");
  const fileCard = "role:group[需要你批准：编辑 math.ts +2 −1]";
  expect(app.shows(`${fileCard} >> role:group[math.ts 差异]`)).toBe(true);
  expect(app.shows(`${fileCard} >> label:删除：b`)).toBe(true);
  expect(app.shows(`${fileCard} >> label:新增：c`)).toBe(true);
  expect(app.shows(`${fileCard} >> label:新增：d`)).toBe(true);
});

test("expanded raw parameters are a group of one text an item", async () => {
  const app = await desktop();
  expect(app.shows("role:group[原始参数]")).toBe(false);
  await app.press("id:raw:itm_ap1");
  expect(app.count("role:group[需要你批准：读取 README.md] >> role:group[原始参数]")).toBe(1);
  // JSON.stringify(input, null, 2): an opening brace, the one argument, a closing brace.
  expect(app.count("role:group[原始参数] >> text:/./")).toBe(3);
  expect(app.shows("role:group[原始参数] >> text:/\"file_path\": \"\\/work\\/demo\\/README.md\"/")).toBe(true);
});

test("a waiting request folded to a row is a group with its 显示 button inside", async () => {
  const app = await desktop();
  expect(app.shows("role:group[等你批准：读取 math.ts] >> role:button[显示]")).toBe(true);
});

test("a decided approval is a group whose opened details name the arguments", async () => {
  const app = await desktop();
  const row = "id:approval:itm_ap6";
  expect(app.shows(`${row} >> role:button[展开详情]`)).toBe(true);
  await app.press("id:receipt-toggle:itm_ap6");
  expect(app.shows(`${row} >> role:button[收起详情]`)).toBe(true);
  expect(app.shows("id:receipt-details:itm_ap6 >> label:文件：/work/demo/README.md")).toBe(true);
  expect(app.shows("id:receipt-details:itm_ap6 >> text:/由另一台设备批准/")).toBe(true);
});

test("the iPhone subtask card is a group; 批准一次 and 拒绝 are buttons inside it", async () => {
  const app = await cards({ only: "pay-st1" });
  await app.waitFor("id:subtask:pay-st1");
  expect(app.count("role:group[/^子任务：/]")).toBe(1);
  expect(app.shows("role:group[/^子任务：/] >> role:button[批准一次]")).toBe(true);
  expect(app.shows("role:group[/^子任务：/] >> role:button[拒绝]")).toBe(true);
  expect(app.shows("role:group[/^子任务：/] >> text:想在 ~/src/pay-core 执行：")).toBe(true);
  expect(app.shows("role:group[/^子任务：/] >> role:link[打开子会话]")).toBe(true);
});

test("the iPhone approval card is a group with its facts, its arguments as items and 批准一次 / 拒绝 inside it", async () => {
  const app = await cards({ thread: "t-deploy", only: "dep-ap3" });
  await app.waitFor("id:approval:dep-ap3");
  expect(app.count("role:group[/^需要你批准：/]")).toBe(1);
  expect(app.shows("role:group[/^需要你批准：/] >> role:button[批准一次]")).toBe(true);
  expect(app.shows("role:group[/^需要你批准：/] >> role:button[拒绝]")).toBe(true);
  expect(app.count("id:tool-args:dep-ap3 >> label:/：/")).toBeGreaterThan(0);
  await app.press("id:raw:dep-ap3");
  expect(app.shows("role:group[/^需要你批准：/] >> role:group[原始参数]")).toBe(true);
});

const usage = async (): Promise<App> => {
  const app = await open("./testing/MobileUsageApp.tsx", { ...phone, host: { params: {} } });
  await app.waitFor("id:tab:usage");
  await app.press("id:tab:usage");
  await app.waitFor("id:usage-screen");
  return app;
};

test("the iPhone usage page: the views are a radio group, the page a group, the total and each row one reading", async () => {
  const app = await usage();
  expect(app.shows("role:radiogroup[视图]")).toBe(true);
  for (const title of ["费用", "token", "限制"]) expect(app.shows(`role:radiogroup[视图] >> role:radio[${title}]`)).toBe(true);
  await app.press("id:usage-tab:0");
  await app.waitFor("id:usage-cost");
  const page = "role:group[用量]";
  expect(app.count(page)).toBe(1);
  // 总费用 with its figure and note as one reading, not three loose texts.
  expect(app.shows(`${page} >> label:/^总费用，/`)).toBe(true);
  // Each runtime and each detail row: name, value and facts together.
  expect(app.count(`id:by-runtime >> label:/，/`)).toBeGreaterThan(0);
  expect(app.count(`id:usage-detail >> label:/，/`)).toBeGreaterThan(0);
  await app.press("id:usage-tab:1");
  await app.waitFor("id:usage-tokens");
  expect(app.shows(`${page} >> label:/^处理的 token，/`)).toBe(true);
});
