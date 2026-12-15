// Between Send and the first token (Desktop-Thread): the message is in the timeline at once, a quiet
// 思考中 line follows it, and the composer already shows stop and the 生成中 hint.
// Headless: `nsh test WorkingIndicator.test.tsx`.
import { expect, open, test } from "nsh/test";

const start = async () => {
  const app = await open("./testing/WorkingApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:composer");
  return app;
};

test("queue echoes show passive media and references, then the verified item opens the attachment", async () => {
  const app = await start();
  await app.press("id:probe-queue-payload");
  await app.waitFor("id:queued-sending:0");
  for (const label of ["queue-note.txt", "queue-image.png", "Queue reference"]) {
    expect(app.shows(`id:queued >> text:/${label}/`)).toBe(true);
  }
  expect(app.shows("id:attachment:queue-note")).toBe(false);
  expect(app.shows("id:attachment:queue-image")).toBe(false);
  expect(app.shows("id:att-thumb:queue-image")).toBe(false);
  expect(app.shows("id:att-thumb:queue-image.png")).toBe(false);
  expect(app.texts()).toContain("queue-image-reads:0");
  await app.press("id:reference:ref_queue_fixture").catch(() => {});
  expect(app.shows("id:reference-preview")).toBe(false);
  await app.press("id:probe-queue-confirm");
  await app.waitFor("id:attachment:queue-note");
  expect(app.shows("id:queued-sending:0")).toBe(false);
  await app.waitFor("id:queued >> id:att-thumb-ready:queue-image");
  expect(app.shows("id:queued >> id:reference:ref_queue_fixture")).toBe(true);
  await app.press("id:att-thumb-ready:queue-image");
  await app.waitFor("id:lightbox");
  expect(app.texts().join("\n")).toContain("queue-image.png");
  await app.press("id:lightbox-close");
  await app.waitFor("id:lightbox", { state: "gone" });
  // store.openAttachment resolves queued item metadata via findItemAttachments and reuses the cached raster resource.
  await app.press("id:probe-queue-open-image");
  await app.waitFor("id:lightbox");
  expect(app.texts()).toContain("queue-image-reads:1");
  await app.press("id:lightbox-close");
  await app.waitFor("id:lightbox", { state: "gone" });
  await app.press("id:attachment:queue-note");
  await app.waitFor("text:/Verified queue text/");
});

test("the phone describes media-only pending and confirmed queue rows", async () => {
  const app = await open("./testing/WorkingApp.tsx", { platform: "ios", width: 320, height: 760, clock: {} });
  await app.waitFor("id:thread:t-sync");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:composer");
  await app.press("id:probe-queue-payload");
  await app.waitFor("id:queued-sending:0 >> text:2 个附件 · 1 条引用");
  await app.press("id:probe-queue-confirm");
  await app.waitFor("id:queued >> text:2 个附件 · 1 条引用");
  expect(app.shows("id:queued-remove:0")).toBe(true);
  expect(app.shows("id:queued-sending:0")).toBe(false);
});

test("after Send, before any token: the echo, the working line and stop; after the first token the line is gone", async () => {
  const app = await start();
  expect(app.shows("id:interrupt")).toBe(false);
  expect(app.shows("id:working")).toBe(false);
  await app.type("id:composer", "你的模型 ID 是");
  await app.submit("id:composer");
  // The same instant, with nothing from the machine yet.
  await app.waitFor("text:你的模型 ID 是");
  await app.waitFor("id:working");
  const texts = app.texts().join("\n");
  expect(texts).not.toContain("正在发送…");
  expect(texts).toContain("思考中");
  expect(texts).not.toContain("生成中 · ↵ 插话 · ⌘↵ 排队"); // the keys are stated in Settings now
  expect(app.shows("id:interrupt")).toBe(true);
  expect(app.shows("id:send")).toBe(false);
  expect(app.value("id:composer")).toBe("");
  // The machine accepts: one row, no duplicate, still waiting for the first token.
  await app.press("id:probe-accept");
  await app.waitFor("text:来自这台 Mac · 10:02");
  expect(app.texts().filter((t) => t === "你的模型 ID 是")).toHaveLength(1);
  expect(app.texts().join("\n")).not.toContain("正在发送…");
  expect(app.shows("id:working")).toBe(true);
  expect(app.shows("id:interrupt")).toBe(true);
  // The first token: the line is gone, the reply is streaming.
  await app.press("id:probe-token");
  await app.waitFor("id:streaming");
  expect(app.shows("id:working")).toBe(false);
  expect(app.texts().join("\n")).toContain("我看一下");
  expect(app.shows("id:interrupt")).toBe(true);
  await app.press("id:probe-end");
  await app.waitFor("id:interrupt", { state: "gone" });
  expect(app.shows("id:working")).toBe(false);
});

test("a run that shows nothing for five minutes says so in one quiet line, and the line goes with the next output", async () => {
  const app = await start();
  await app.type("id:composer", "跑一下全量测试");
  await app.submit("id:composer");
  await app.press("id:probe-accept");
  await app.waitFor("id:working");
  await app.wait(4 * 60_000 + 50_000);
  expect(app.shows("id:quiet-run")).toBe(false);
  await app.wait(10_000);
  await app.waitFor("id:quiet-run >> text:已 5 分钟没有新的输出");
  // It offers nothing: stop is the one it always was.
  expect(app.shows("id:interrupt")).toBe(true);
  await app.wait(60_000);
  await app.waitFor("id:quiet-run >> text:已 6 分钟没有新的输出");
  await app.press("id:probe-token");
  await app.waitFor("id:quiet-run", { state: "gone" });
  await app.press("id:probe-end");
  await app.waitFor("id:interrupt", { state: "gone" });
  await app.wait(6 * 60_000);
  expect(app.shows("id:quiet-run")).toBe(false);
});

test("the phone shows the same quiet line", async () => {
  const app = await open("./testing/WorkingApp.tsx", { platform: "ios", width: 390, height: 844, clock: {} });
  await app.waitFor("id:thread:t-sync");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:composer");
  await app.type("id:composer", "跑一下全量测试");
  await app.press("id:send");
  await app.press("id:probe-accept");
  await app.wait(5 * 60_000);
  await app.waitFor("id:quiet-run >> text:已 5 分钟没有新的输出");
  await app.press("id:probe-token");
  await app.waitFor("id:quiet-run", { state: "gone" });
});

test("one slot: send or stop, never both; typing during a run flips stop to send and clearing flips back", async () => {
  const app = await start();
  const only = (shown: "send" | "interrupt") => {
    expect(app.shows("id:send")).toBe(shown === "send");
    expect(app.shows("id:interrupt")).toBe(shown === "interrupt");
  };
  // Idle, empty: send, disabled.
  only("send");
  expect(app.enabled("id:send")).toBe(false);
  // Idle with text: send, enabled.
  await app.type("id:composer", "第一条");
  only("send");
  expect(app.enabled("id:send")).toBe(true);
  await app.submit("id:composer");
  // A run in progress and an empty input: stop.
  await app.waitFor("id:interrupt");
  only("interrupt");
  expect(app.enabled("id:interrupt")).toBe(true);
  // Text typed during the run: send (it steers or queues by the setting).
  await app.type("id:composer", "补充一句");
  await app.waitFor("id:send");
  only("send");
  expect(app.enabled("id:send")).toBe(true);
  // Cleared: back to stop.
  await app.clear("id:composer");
  await app.waitFor("id:interrupt");
  only("interrupt");
  // The run ends: send again, disabled with nothing to send.
  await app.press("id:probe-accept");
  await app.press("id:probe-end");
  await app.waitFor("id:send");
  only("send");
  expect(app.enabled("id:send")).toBe(false);
});

test("a send that fails ends the indicator, shows the error and keeps the text", async () => {
  const app = await start();
  await app.type("id:composer", "这条会失败");
  await app.submit("id:composer");
  await app.waitFor("id:working");
  await app.press("id:probe-fail");
  await app.waitFor("text:消息发送失败。");
  expect(app.shows("id:working")).toBe(false);
  expect(app.shows("id:interrupt")).toBe(false);
  expect(app.texts().join("\n")).toContain("未能发送 · 文字已放回输入框");
  expect(app.value("id:composer")).toBe("这条会失败");
});
