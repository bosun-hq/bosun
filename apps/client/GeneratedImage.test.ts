// A Codex image generation is an image block in the thread: its row carries `generatedImage`, never the raw
// `codex.imageGeneration` name, and it is not folded into a run of tool rows.
import { expect, test } from "nsh/test";
import type { RecordBody } from "@bosun/protocol";
import { toolCallRow } from "./src/data/record-rows";
import { toolLabel } from "./src/data/tool-labels";

const attachment = {
  id: "att_1", name: "image.png", mime: "image/png", size: 1024, width: 1024, height: 1536, blob: "", fileKey: "",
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

test("a completed generation with an image is an image block; without one it stays a plain row", () => {
  const withImage = toolCallRow(record("completed", [attachment]));
  expect(withImage.call?.generatedImage).toBeDefined();
  expect(withImage.call?.attachments?.length).toBe(1);
  expect(toolCallRow(record("completed")).call?.generatedImage).toBeUndefined();
  expect(toolCallRow(record("failed")).call?.generatedImage).toBeUndefined();
});

test("other tools do not become image blocks", () => {
  const body = { item: "itm_x", ts: 1, kind: "tool_call", status: "completed", data: { server: "codex", name: "imageView", input: { path: "a.png" } } } as unknown as RecordBody;
  expect(toolCallRow(body).call?.generatedImage).toBeUndefined();
});
