import { expect, test } from "bun:test";
import { pendingQueue } from "../../apps/client/src/data/record-view";
import { queueRowText } from "../../apps/client/src/ui/mobile/composerModel";
import { b64u, type RecordBody } from "@bosun/protocol";

const row = (item: string, data: Record<string, unknown>, position: number) =>
  ({ item, kind: "user_message", status: "pending", ts: 1, data: { ...data, queue: { position } } }) as unknown as RecordBody;

test("a queued message carries its files and images, as a sent message shows them (they were dropped: only id and text survived)", () => {
  const blob = b64u(new Uint8Array(32).fill(1));
  const fileKey = b64u(new Uint8Array(32).fill(2));
  const queued = pendingQueue([
    row("itm_b", { text: "second" }, 2),
    row("itm_a", { text: "with files", attachments: [
      { id: "att_1", name: "shot.png", size: 1200, blob, fileKey, mime: "image/png" },
      { id: "att_2", name: "notes.txt", size: 40 },
      { id: "att_3", name: "unverified.png", size: 1200, blob, mime: "image/png" },
    ], refs: [{ ref: "ref_fixture", label: "Fixture reference" }] }, 1),
  ]);
  expect(queued.map((q) => q.id)).toEqual(["itm_a", "itm_b"]);
  expect(queued[0]!.files).toEqual([
    { name: "shot.png", size: "1200 B", bytes: 1200, attachmentId: "att_1", mime: "image/png" },
    { name: "notes.txt", size: "40 B", bytes: 40 },
    { name: "unverified.png", size: "1200 B", bytes: 1200 },
  ]);
  expect(queued[0]!.refs).toEqual([{ ref: "ref_fixture", label: "引用" }]);
  expect(queued[1]!.files).toBeUndefined();
});

test("phone queue summaries describe attachments and references when the text is empty", () => {
  expect(queueRowText("", 2)).toBe("2 个附件");
  expect(queueRowText("  ", 0, 1)).toBe("1 条引用");
  expect(queueRowText("", 2, 1)).toBe("2 个附件 · 1 条引用");
  expect(queueRowText("  with text", 2, 1)).toBe("  with text");
});
