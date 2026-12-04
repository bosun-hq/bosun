// P2: Message action bar (desktop hover/focus/last, zero layout jump, hidden while streaming,
// copy -> checkmark, quote -> composer quotes, failed retry idempotency, mobile long-press menu).
import { expect, open, test } from "nsh/test";
import { A1_MD, U1_MD } from "./testing/MessageActionsApp";

const desktop = (params?: Record<string, string>, clipboard?: (text: string) => unknown) =>
  open("./testing/MessageActionsApp.tsx", {
    platform: "macos",
    width: 960,
    height: 820,
    clock: {},
    host: params ? { params } : undefined,
    modules: clipboard ? { nsh: { "Clipboard.writeText": clipboard } } : undefined,
  });

const phone = (params?: Record<string, string>, clipboard?: (text: string) => unknown) =>
  open("./testing/MessageActionsApp.tsx", {
    platform: "ios",
    width: 390,
    height: 844,
    clock: {},
    host: { params: { phone: "1", ...params } },
    modules: clipboard ? { nsh: { "Clipboard.writeText": clipboard } } : undefined,
  });

const heightsOf = async (app: Awaited<ReturnType<typeof desktop>>) => {
  await app.press("id:measure-rows");
  await app.wait(50);
  const raw = app.texts().find((t) => t.startsWith("{")) ?? "{}";
  return JSON.parse(raw) as Record<string, number>;
};

test("desktop: non-last messages show actions on hover, last message stays visible, zero height jump, and missing timestamp is omitted", async () => {
  const copied: string[] = [];
  const app = await desktop(undefined, (text) => { copied.push(text); });
  await app.waitFor("id:msg-actions:msg-u1");

  // No Fork or Undo buttons exist anywhere.
  expect(app.texts().some((t) => /分叉|撤回/.test(t))).toBe(false);

  // Non-last rows are hidden at rest; last message (msg-a2) is always visible.
  expect(app.viewStyle("id:msg-actions:msg-u1")?.effectiveOpacity).toBe(0);
  expect(app.viewStyle("id:msg-actions:msg-a1")?.effectiveOpacity).toBe(0);
  expect(app.viewStyle("id:msg-actions:msg-a2")?.effectiveOpacity).toBe(1);

  // Messages with timestamps show time; message without timestamp omits time entirely.
  expect(app.shows("id:msg-time:msg-u1")).toBe(true);
  expect(app.shows("id:msg-time:msg-a1")).toBe(true);
  expect(app.shows("id:msg-time:msg-a2")).toBe(false);

  const restHeights = await heightsOf(app);

  // Hovering an earlier row reveals its action bar without shifting row heights.
  await app.hover("id:row:msg-u1");
  expect(app.viewStyle("id:msg-actions:msg-u1")?.effectiveOpacity).toBe(1);
  const hoverHeights = await heightsOf(app);
  expect(hoverHeights).toEqual(restHeights);

  // Copy copies raw Markdown and temporarily turns into a checkmark (已复制).
  await app.press("id:msg-copy:msg-u1");
  await app.waitFor("label:已复制");
  expect(copied).toEqual([U1_MD]);
  await app.wait(1700);
  expect(app.shows("label:已复制")).toBe(false);

  // Quote reuses composer quotes chip (deduplicated).
  await app.hover("id:row:msg-a1");
  await app.press("id:msg-quote:msg-a1");
  await app.waitFor("id:quote:msg:msg-a1");
  await app.press("id:msg-quote:msg-a1");
  expect(app.shows("id:quote:msg:msg-a1")).toBe(true);

  // Copy assistant message copies raw Markdown.
  await app.press("id:msg-copy:msg-a1");
  await app.waitFor("label:已复制");
  expect(copied.at(-1)).toBe(A1_MD);
  app.dispose();
});

test("desktop: action bar is hidden while assistant message is streaming and keeps exact height when streaming ends", async () => {
  const app = await desktop();
  await app.waitFor("id:msg-actions:msg-a2");
  const settledBefore = await heightsOf(app);

  await app.press("id:start-stream");
  await app.wait(50);
  expect(app.shows("id:msg-actions:msg-a2")).toBe(false);
  expect(app.shows("id:msg-copy:msg-a2")).toBe(false);

  const duringStream = await heightsOf(app);
  expect(duringStream["timeline-row:msg-a2"]).toBe(settledBefore["timeline-row:msg-a2"]);

  await app.press("id:end-stream");
  await app.waitFor("id:msg-actions:msg-a2");
  const settledAfter = await heightsOf(app);
  expect(settledAfter["timeline-row:msg-a2"]).toBe(duringStream["timeline-row:msg-a2"]);
  app.dispose();
});

test("desktop: failed message shows Retry and double-triggering Retry sends only once", async () => {
  const app = await desktop({ slowRetry: "1" });
  await app.waitFor("id:msg-actions:msg-a2");

  await app.press("id:send-failing");
  await app.waitFor("id:msg-retry:local:echo:1");
  expect(app.texts()).toContain("calls:1");

  // Two synchronous retry invocations on the same failed message must send only once (total 2).
  await app.press("id:double-retry");
  await app.wait(30);
  expect(app.texts()).toContain("calls:2");
  expect(app.shows("id:msg-retry:local:echo:1")).toBe(false);

  await app.press("id:finish-slow");
  await app.wait(80);
  expect(app.texts()).toContain("calls:2");
  expect(app.shows("id:msg-retry:local:echo:1")).toBe(false);
  app.dispose();
});

test("mobile: long-press opens action sheet for Copy, Quote, and Retry (when failed) without Fork/Undo", async () => {
  const copied: string[] = [];
  const app = await phone(undefined, (text) => { copied.push(text); });
  await app.waitFor("id:msg-body:msg-a1");

  await app.longPress("id:msg-body:msg-a1");
  await app.waitFor("id:message-actions-sheet");
  expect(app.shows("id:choice:copy")).toBe(true);
  expect(app.shows("id:choice:quote")).toBe(true);
  expect(app.shows("id:choice:retry")).toBe(false);
  expect(app.texts().some((t) => /分叉|撤回/.test(t))).toBe(false);

  await app.press("id:choice:copy");
  await app.wait(50);
  expect(copied).toEqual([A1_MD]);

  await app.longPress("id:msg-body:msg-u1");
  await app.waitFor("id:message-actions-sheet");
  await app.press("id:choice:quote");
  await app.waitFor("id:quote:msg:msg-u1");

  // Failed message exposes Retry in both inline button and long-press sheet.
  await app.press("id:send-failing");
  await app.waitFor("id:msg-retry:local:echo:1");
  await app.longPress("id:msg-body:local:echo:1");
  await app.waitFor("id:message-actions-sheet");
  expect(app.shows("id:choice:retry")).toBe(true);
  await app.press("id:choice:retry");
  await app.wait(80);
  expect(app.texts()).toContain("calls:2");
  app.dispose();
});

test("R5-H7 & R5-M6 mobile: attachment-only failed message supports long-press retry, active selection suppresses sheet, and open sheet blocks mod+enter", async () => {
  const app = await phone();
  await app.waitFor("id:msg-body:msg-a1");

  // R5-M6: While message-actions-sheet is open, mod+enter is blocked by coverWhile(nav, ...) and does NOT send!
  await app.type("id:composer", "不要在弹窗后发出");
  await app.longPress("id:msg-body:msg-a1");
  await app.waitFor("id:message-actions-sheet");
  await app.keyboard.press("mod+enter");
  await app.wait(50);
  expect(app.texts()).toContain("calls:0");
  expect(app.value("id:composer")).toBe("不要在弹窗后发出");
  await app.back();
  await app.waitFor("id:message-actions-sheet", { state: "gone" });
  await app.clear("id:composer");

  // R5-H7: Active text selection on a message prevents long-press from stomping selection with action sheet.
  await app.press("id:select-msg-a1");
  await app.longPress("id:msg-body:msg-a1");
  await app.wait(50);
  expect(app.shows("id:message-actions-sheet")).toBe(false);
  await app.press("id:clear-selection");

  // R5-H7: Attachment-only failed user message (md === "") exposes outer msg-body wrapper with long-press Retry!
  await app.press("id:send-failing-att");
  await app.waitFor("id:msg-retry:local:echo:1");
  expect(app.shows("id:msg-body:local:echo:1")).toBe(true);
  await app.longPress("id:msg-body:local:echo:1");
  await app.waitFor("id:message-actions-sheet");
  expect(app.shows("id:choice:retry")).toBe(true);
  expect(app.shows("id:choice:copy")).toBe(false);
  expect(app.shows("id:choice:quote")).toBe(false);
  await app.press("id:choice:retry");
  await app.wait(80);
  expect(app.texts()).toContain("calls:2");
  app.dispose();
});
