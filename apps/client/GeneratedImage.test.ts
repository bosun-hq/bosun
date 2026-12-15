// A Codex image generation is an image block in the thread: its row carries `generatedImage`, never the raw
// `codex.imageGeneration` name, and it is not folded into a run of tool rows.
import { expect, open, test } from "nsh/test";
import type { RecordBody } from "@bosun/protocol";
import { toolCallRow } from "./src/data/record-rows";
import { toolLabel } from "./src/data/tool-labels";

const attachment = {
  id: "att_1", name: "image.png", mime: "image/png", size: 1024, width: 1024, height: 1536, blob: "A".repeat(43), fileKey: "A".repeat(43),
};

function record(status: string, attachments: unknown[] = []): RecordBody {
  return {
    item: "itm_img", ts: 1, kind: "tool_call", status,
    data: { server: "codex", name: "imageGeneration", input: { prompt: "Generate exactly one portrait 2:3 poster" }, output: "[image]", attachments },
  } as unknown as RecordBody;
}

test("imageGeneration never shows its raw identifier", () => {
  expect(toolLabel("codex", "imageGeneration", { prompt: "x" })).toBe("生成图片");
  const row = toolCallRow(record("completed"));
  expect(row.summary).toBe("生成图片");
  expect(JSON.stringify(row)).not.toContain("codex.imageGeneration");
});

test("a running generation is an image block placeholder, with its prompt kept for the details", () => {
  const row = toolCallRow(record("running"));
  expect(row.call?.generatedImage).toEqual({ prompt: "Generate exactly one portrait 2:3 poster" });
  expect(row.call?.status).toBe("running");
});

test("completed and failed generations stay outside collapsed tool groups even without an attachment", () => {
  const withImage = toolCallRow(record("completed", [attachment]));
  expect(withImage.call?.generatedImage).toBeDefined();
  expect(withImage.call?.attachments?.[0]?.attachmentId).toBe("att_1");
  expect(toolCallRow(record("completed")).call?.generatedImage).toBeDefined();
  expect(toolCallRow(record("failed")).call?.generatedImage).toBeDefined();
});

test("other tools do not become image blocks", () => {
  const body = { item: "itm_x", ts: 1, kind: "tool_call", status: "completed", data: { server: "codex", name: "imageView", input: { path: "a.png" } } } as unknown as RecordBody;
  expect(toolCallRow(body).call?.generatedImage).toBeUndefined();
});


async function openPortrait(params: Record<string, string> = {}) {
  const app = await open("./testing/GeneratedImageScrollApp.tsx", { platform: "macos", width: 1080, height: 540, host: { params } });
  await app.waitFor("id:timeline");
  await app.press("id:thread:t-media");
  await app.waitFor("text:Last row in viewport");
  await app.scroll("id:timeline", -6000);
  await app.waitFor("text:Last row outside viewport");
  return app;
}

test("a tall generated portrait scrolls with the conversation and reopening details reuses its preview", async () => {
  const app = await openPortrait();
  const preview = "id:att-thumb-ready:att-portrait";
  const caption = "id:generated-image-caption:itm_portrait";
  const details = "id:generated-image-details:itm_portrait";
  await app.waitFor(preview);
  await app.press(preview);
  await app.waitFor("id:lightbox");
  await app.press("id:lightbox-close");
  await app.waitFor("id:lightbox", { state: "gone" });

  // Dispatch scroll while the pointer is over the image, then use its details and keep moving down.
  await app.scroll(preview, 260);
  await app.waitFor(caption);
  await app.press(caption);
  await app.waitFor(details);
  await app.press(caption);
  await app.waitFor(details, { state: "gone" });
  await app.press(caption);
  await app.waitFor("text:提示词：Portrait preview fixture");
  await app.waitFor("text:Attachment reads: 1");
  await app.scroll("id:timeline", 6000);
  await app.waitFor("text:Last row in viewport");
  await app.waitFor("text:Below the portrait 16.");

  // When the list mounts the preview again, its verified bytes are still cached.
  await app.scroll("id:timeline", -6000);
  await app.waitFor(preview);
  await app.waitFor("text:Attachment reads: 1");
});

test("historical completions with no attachment remain visible and explain why there is no preview", async () => {
  const app = await openPortrait({ missing: "1" });
  await app.waitFor("id:generated-image-unavailable:itm_portrait");
  await app.waitFor("text:图片已生成，附件未同步");
  await app.waitFor("text:Attachment reads: 0");
  await app.scroll("id:timeline", 6000);
  await app.waitFor("text:Last row in viewport");
  await app.waitFor("text:Below the portrait 16.");
});

test("missing generated image opens only a user-picked local original, without a server read", async () => {
  const app = await openPortrait({ missing: "1" });
  const pick = "id:generated-image-local-pick:itm_portrait";
  await app.waitFor(pick);
  expect(app.picks().length).toBe(0);
  app.onPick(() => null);
  await app.press(pick);
  expect(app.shows("id:lightbox")).toBe(false);
  app.onPick(() => [{ name: "poster.png", type: "image/png", data: new TextEncoder().encode("<html>no</html>") }]);
  await app.press(pick);
  await app.waitFor("text:文件扩展名与实际内容不符（实际为 HTML），已拒绝解码");
  expect(app.shows("id:lightbox")).toBe(false);
  const data = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAALAAAAIkAQAAAACWpJyPAAAAO0lEQVR4nO3IQREAAAwCIEvav4oFlmAHT9JTtNZaa6211lprrbXWWmuttdZaa6211lprrbXWWmutP/QAlYij2sDgaQAAAAAASUVORK5CYII="), c => c.charCodeAt(0));
  app.onPick(() => [{ name: "poster.png", type: "image/png", data }]);
  await app.press(pick);
  await app.waitFor("id:lightbox");
  await app.waitFor("text:本机所选");
  await app.waitFor("text:poster.png");
  await app.press("id:lightbox-close");
  await app.waitFor("id:lightbox", { state: "gone" });
  await app.press("id:generated-image-local-open:itm_portrait");
  await app.waitFor("id:lightbox");
  expect(app.picks().length).toBe(3);
  await app.press("id:lightbox-close");
  await app.waitFor("text:Attachment reads: 0");
});

test("the unfinished generation has a compact status and the conversation scrolls past it", async () => {
  const app = await openPortrait({ status: "running" });
  const pending = "id:generated-image-pending:itm_portrait";
  await app.waitFor(pending);
  await app.waitFor("text:正在生成图片…");
  expect(app.shows("id:generated-image-local-pick:itm_portrait")).toBe(false);
  await app.waitFor("text:Below the portrait 1.");
  await app.scroll(pending, 6000);
  await app.waitFor("text:Last row in viewport");
  await app.waitFor("text:Below the portrait 16.");
});


test("a generated image with a transient attachment error exposes a retry that restores the preview", async () => {
  const app = await openPortrait({ retry: "1" });
  const retry = "id:att-thumb-retry:att-portrait";
  await app.waitFor(retry);
  await app.press(retry);
  await app.waitFor("id:att-thumb-ready:att-portrait");
  await app.waitFor("text:Attachment reads: 2");
});


test("an image generation failure keeps the prompt and diagnostic available in details", async () => {
  const app = await openPortrait({ status: "failed" });
  await app.waitFor("text:图片生成失败");
  await app.press("id:generated-image-caption:itm_portrait");
  await app.waitFor("text:提示词：Portrait preview fixture");
  await app.waitFor("text:Image provider unavailable");
  await app.waitFor("text:Attachment reads: 0");
});


test("a mounted generated image resolves after cold-start local startup and account binding without reopening", async () => {
  const app = await openPortrait({ coldStart: "1" });
  const preview = "id:att-thumb-ready:att-portrait";
  const error = "id:att-thumb-error:att-portrait";
  await app.waitFor("text:Attachment reads: 1");
  expect(app.shows(preview)).toBe(false);
  expect(app.shows(error)).toBe(false);
  await app.press("id:open-local-session");
  await app.waitFor("text:Writer reads: 1");
  expect(app.shows(preview)).toBe(false);
  expect(app.shows(error)).toBe(false);
  await app.press("id:bind-local-account");
  await app.waitFor(preview);
  expect(app.shows("text:Attachment reads: 1")).toBe(true);
  expect(app.shows("text:Writer reads: 1")).toBe(true);
});
