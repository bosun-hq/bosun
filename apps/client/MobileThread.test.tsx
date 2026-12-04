// Mobile-Thread at 390x844 on the fake source. Headless: `nsh test MobileThread.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { touchTargets, undersized } from "./testing/touch";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const start = async (params: Record<string, string> = {}, thread = "t-pay"): Promise<App> => {
  const app = await open("./testing/MobileThreadApp.tsx", { ...phone, host: { params } });
  await app.waitFor("id:thread-search");
  await app.press(`id:thread:${thread}`);
  await app.waitFor("id:thread-title");
  return app;
};
const text = (app: App) => app.texts().join("\n");
/** A 1x1 PNG. */
const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

test("the header names the thread, its machine and project, and offers 子任务 and 文件", async () => {
  const app = await start();
  expect(app.shows("id:thread-title")).toBe(true);
  expect(app.shows("id:thread-presence >> text:Mac mini · pay-gateway")).toBe(true);
  expect(app.shows("id:mobile-back")).toBe(true);
  expect(app.shows("id:thread-subtasks")).toBe(true);
  expect(app.shows("id:thread-files")).toBe(true);
  expect(app.shows("id:mobile-tabbar")).toBe(false);
});

test("the conversation reads as the board: my bubble and chips, the reply as plain text, the 工作记录 row", async () => {
  const app = await start();
  await app.waitFor("text:线上偶发 500，看下截图和日志，可能是回调签名那块。");
  expect(app.shows("text:IMG_2231.png")).toBe(true);
  expect(app.shows("text:pay-callback.log")).toBe(true);
  expect(text(app)).toContain("已加密送达 Mac mini · 10:02");
  expect(text(app)).toContain("SignatureMismatch");
  // The row says how many steps, not which; the steps are in the opened row.
  expect(app.shows("id:worklog:pay-w1 >> text:工作记录 · 3 步")).toBe(true);
  expect(text(app)).not.toContain("（读取日志、grep、创建子任务）");
  expect(app.shows("text:读取 pay-callback.log")).toBe(false);
  await app.press("id:worklog:pay-w1");
  await app.waitFor("text:读取 pay-callback.log");
  expect(app.shows("text:grep SignatureMismatch")).toBe(true);
});

test("cards without a phone card fall back to the desktop rows at the phone's width", async () => {
  const app = await start();
  // The subtask card and its 批准一次 are the desktop's until the cards registry draws them.
  expect(app.shows("text:子任务 · dev-vm · Codex")).toBe(true);
  expect(app.count("text:批准一次") > 0).toBe(true);
});

test("no reply, no run: the field says 回复, there is no stop button and the send arrow is dimmed until there is text", async () => {
  const app = await start();
  expect(app.shows("id:composer-bar")).toBe(true);
  expect(app.shows("id:attach")).toBe(true);
  expect(app.shows("id:interrupt")).toBe(false);
  expect(app.shows("id:send")).toBe(true);
  expect(app.enabled("id:send")).toBe(false);
  await app.type("id:composer", "再确认一下签名");
  await app.waitUntil(() => app.enabled("id:send"));
});

test("sending clears the field, echoes my message, and the reply streams in with a stop button", async () => {
  const app = await start({ tokens: "6" });
  await app.type("id:composer", "再确认一下签名");
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  expect(app.value("id:composer") ?? "").toBe("");
  await app.waitFor("text:再确认一下签名");
  // The reply is arriving: some of it is there, not all of it.
  await app.waitFor("text:/^收到/");
  expect(text(app)).not.toContain("测试全部通过，暂时没有发现回归。");
  expect(app.shows("id:send")).toBe(false);
  await app.press("id:interrupt");
  await app.waitUntil(() => !app.shows("id:interrupt"), { timeout: 8000 });
  expect(app.shows("id:composer")).toBe(true);
});

test("a message typed during a run is sent as it (steered or queued), never lost", async () => {
  const app = await start({ tokens: "6" });
  await app.type("id:composer", "先看日志");
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  await app.type("id:composer", "再看签名");
  await app.waitFor("id:send");
  expect(app.shows("id:interrupt")).toBe(false);
  await app.press("id:send");
  expect(app.value("id:composer") ?? "").toBe("");
  await app.waitUntil(() => text(app).includes("再看签名"), { timeout: 5000 });
});

test("with the account set to queue, a message sent during a run waits in the queue and can be taken out", async () => {
  const app = await start({ tokens: "6", queue: "1" });
  await app.type("id:composer", "先看日志");
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  await app.type("id:composer", "再看签名");
  await app.press("id:send");
  await app.waitFor("id:queued");
  expect(text(app)).toContain("再看签名");
  const targets = await touchTargets(app);
  expect(undersized(targets)).toEqual([]);
  await app.waitFor("id:queued-remove:0");
  await app.press("id:queued-remove:0");
  await app.waitUntil(() => !app.shows("id:queued"), { timeout: 5000 });
});

test("a draft stays with its thread when the page is left and opened again", async () => {
  const app = await start();
  await app.type("id:composer", "还没发的话");
  await app.press("id:mobile-back");
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:composer");
  expect(app.value("id:composer")).toBe("还没发的话");
});

test("+ offers photos and files; a picked photo becomes an attachment that sends", async () => {
  const app = await start();
  app.onPick(() => [{ name: "shot.png", type: "image/png", data: png }]);
  await app.press("id:attach");
  await app.waitFor("id:choice:photos");
  expect(app.shows("id:choice:files")).toBe(true);
  await app.press("id:choice:photos");
  await app.waitFor("id:composer-attachments");
  expect(app.picks().map((pick) => pick.kind)).toEqual(["images"]);
  expect(app.shows("text:shot.png")).toBe(true);
  // An attachment alone is a message.
  await app.waitFor("id:send");
});

test("an image pasted into the field is attached", async () => {
  const app = await start();
  await app.paste("id:composer", { files: ["./testing/fixtures/callback-checklist.png"] });
  await app.waitFor("id:composer-attachments");
  expect(app.shows("text:callback-checklist.png")).toBe(true);
});

test("the title opens the mode sheet: the machine's modes, the thread's checked", async () => {
  const app = await start();
  await app.press("id:thread-title");
  await app.waitFor("id:mode-sheet");
  for (const mode of ["read_only", "approval_required", "auto_edit", "full_access"]) expect(app.shows(`id:mode-option:${mode}`)).toBe(true);
  expect(app.shows("id:mode-option:approval_required >> label:当前")).toBe(true);
  expect(app.shows("id:mode-option:read_only >> label:当前")).toBe(false);
});

test("a stricter mode takes effect at once", async () => {
  const app = await start();
  await app.press("id:thread-title");
  await app.waitFor("id:mode-option:read_only");
  await app.press("id:mode-option:read_only");
  await app.waitUntil(() => !app.shows("id:mode-sheet"));
  await app.press("id:thread-title");
  await app.waitFor("id:mode-option:read_only");
  expect(app.shows("id:mode-option:read_only >> label:当前")).toBe(true);
});

test("a wider mode never applies silently: it asks, cancel changes nothing, confirm applies", async () => {
  const app = await start();
  await app.press("id:thread-title");
  await app.waitFor("id:mode-option:auto_edit");
  await app.press("id:mode-option:auto_edit");
  await app.waitFor("id:mode-confirm");
  expect(app.shows("id:mode-sheet")).toBe(true);
  await app.press("id:mode-cancel");
  await app.waitFor("id:mode-option:auto_edit");
  expect(app.shows("id:mode-option:approval_required >> label:当前")).toBe(true);
  await app.press("id:mode-option:full_access");
  await app.waitFor("id:mode-confirm");
  expect(text(app)).toContain("智能体会直接运行命令、修改文件，不再逐条询问。");
  await app.press("id:mode-confirm-apply");
  await app.waitUntil(() => !app.shows("id:mode-sheet"));
  await app.press("id:thread-title");
  await app.waitFor("id:mode-option:full_access");
  expect(app.shows("id:mode-option:full_access >> label:当前")).toBe(true);
});

test("the machine's cap bounds the list: nothing above it is offered", async () => {
  const app = await start({ cap: "approval_required" });
  await app.press("id:thread-title");
  await app.waitFor("id:mode-sheet");
  expect(app.shows("id:mode-option:read_only")).toBe(true);
  expect(app.shows("id:mode-option:approval_required")).toBe(true);
  expect(app.shows("id:mode-option:auto_edit")).toBe(false);
  expect(app.shows("id:mode-option:full_access")).toBe(false);
});

test("the 子任务 button lists the thread's child sessions and shows the card of one", async () => {
  const app = await start();
  await app.press("id:thread-subtasks");
  await app.waitFor("id:relationships-sheet");
  expect(app.shows("id:relationships-sheet >> text:定位 SignatureMismatch 的根因，给出最小修复 diff，并跑签名相关测试")).toBe(true);
  await app.press("id:relationships-close");
  await app.waitUntil(() => !app.shows("id:relationships-sheet"));
});

test("the 文件 button opens the project's files", async () => {
  const app = await start();
  await app.press("id:thread-files");
  await app.waitFor("id:files-sheet");
  await app.waitFor("id:files-panel");
  await app.press("id:files-close");
  await app.waitUntil(() => !app.shows("id:files-sheet"));
});

test("a thread on an offline machine says its message waits for it", async () => {
  const app = await start({}, "t-web");
  expect(app.shows("id:thread-banner >> text:MacBook Pro 离线 · 消息会在它上线后送达")).toBe(true);
  expect(app.shows("id:composer")).toBe(true);
  const online = await start();
  expect(online.shows("id:thread-banner")).toBe(false);
});

test("an imported thread is read-only: no composer, where it came from instead", async () => {
  const app = await start({}, "t-imp-retry");
  await app.waitFor("id:imported-history");
  expect(app.shows("id:composer")).toBe(false);
  expect(app.shows("id:attach")).toBe(false);
  expect(app.shows("id:thread-files")).toBe(false);
});

test("media and chart threads render at the phone's width", async () => {
  const media = await start({}, "t-media");
  await media.wait(600);
  expect(text(media)).toContain("支付网关接入规范 v3.pdf");
  expect(text(media)).toContain("8 张图片");
  expect(media.shows("id:composer")).toBe(true);
  const charts = await start({}, "t-charts");
  await charts.wait(600);
  expect(text(charts)).toContain("午后转弱：跌停 2 → 12 家，炸板率 18.9% → 41.0%");
  expect(text(charts)).toContain("三个运行时的能力对比：");
  expect(charts.shows("id:composer")).toBe(true);
});

test("a thread held by the usage limit keeps its paused rows and its strip above the bar", async () => {
  const app = await start({}, "t-lim-sign");
  await app.waitFor("text:/因 Claude 用量上限暂停/");
  expect(text(app)).toContain("已达到 Claude 用量上限 · 18:00 重置");
  expect(text(app)).toContain("重置后自动继续");
  expect(app.shows("id:composer-bar")).toBe(true);
});

test("reasoning streams as one quiet 思考中 row, its text only when opened", async () => {
  const app = await start({ tokens: "6", reasoning: "先对一下签名规则，再看日志。" });
  await app.type("id:composer", "查一下");
  await app.press("id:send");
  await app.waitFor("text:思考中");
  expect(text(app)).not.toContain("先对一下签名规则");
  await app.press("id:interrupt");
  await app.waitUntil(() => !app.shows("id:interrupt"), { timeout: 8000 });
});

test("every control of the page is at least 44pt", async () => {
  const app = await start();
  await app.waitFor("id:thread-subtasks");
  await app.type("id:composer", "x");
  await app.waitFor("id:send");
  const targets = await touchTargets(app);
  for (const id of ["mobile-back", "thread-title", "thread-subtasks", "thread-files", "attach", "send"]) expect(targets[id]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
});

test("the stop button and the sheets' controls are 44pt too", async () => {
  const app = await start({ tokens: "6" });
  await app.type("id:composer", "go");
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  await app.press("id:thread-title");
  await app.waitFor("id:mode-sheet");
  const targets = await touchTargets(app);
  for (const id of ["interrupt", "mode-close", "mode-option:read_only", "mode-option:full_access"]) expect(targets[id]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
});

test("dark mode draws the page, the composer and the sheet", async () => {
  const app = await start();
  await app.setColorScheme("dark");
  await app.wait(200);
  expect(app.shows("id:composer-bar")).toBe(true);
  await app.press("id:thread-title");
  await app.waitFor("id:mode-sheet");
  expect(app.shows("id:mode-option:read_only")).toBe(true);
});

test("the thread page draws the phone cards: the subtask card's pills, and 打开子会话 pushes the child thread", async () => {
  const app = await start();
  await app.waitFor("id:approve:pay-st1");
  expect(app.shows("id:approve:pay-st1 >> text:批准一次")).toBe(true);
  expect(app.shows("id:open:pay-st1 >> text:打开子会话")).toBe(true);
  expect(app.shows("text:想在")).toBe(false);
});

test("a stop request is the quiet line 已请求停止 on the phone too, not a card and not English", async () => {
  const app = await open("./testing/ThreadRowsApp.tsx", { ...phone, height: 2400, host: { params: { phone: "1" } } });
  await app.waitFor("id:notice-line:itm_i");
  expect(text(app)).toContain("已请求停止");
  expect(text(app)).not.toContain("Interrupt requested");
  expect(app.shows("id:notice:itm_i")).toBe(false);
  expect(app.viewStyle("id:notice-line:itm_i")?.backgroundColor).toBeUndefined();
  // The cards around it are unchanged.
  expect(app.shows("id:notice:itm_n")).toBe(true);
});

test("config warnings fold into the same quiet row on the phone, opened by a tap", async () => {
  const app = await open("./testing/ThreadRowsApp.tsx", { ...phone, height: 2400, host: { params: { phone: "1" } } });
  await app.waitFor("id:warnings:itm_w1");
  expect(app.texts().join("\n")).toContain("2 条配置警告");
  expect(app.shows("id:notice:itm_w1")).toBe(false);
  expect(app.shows("id:warning-line:itm_w1")).toBe(false);
  // Both warning rows are 44pt touch targets; an actionable warning (plan_changed) keeps its card.
  const targets = await touchTargets(app);
  for (const id of ["warnings:itm_w1", "warnings:itm_w5"]) expect(targets[id]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
  expect(app.shows("id:notice:itm_wa")).toBe(true);
  await app.press("id:warnings:itm_w1");
  await app.waitFor("id:warning-line:itm_w1");
  expect(app.texts()).toContain("2 次");
  expect(app.texts().join("\n")).not.toContain("×2");
  expect(app.shows("id:notice:itm_e")).toBe(true);
});
