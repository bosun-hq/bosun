import { expect, test } from "nsh/test";
import { signal } from "nsh";
import { handleComposerPaste, PASTE_TEXT_LIMIT } from "./src/data/composer-paste";
import { ATTACHMENT_MAX_FILE_BYTES, MAX_ATTACHMENTS } from "./src/data/attachment-storage";
import type { PendingAttachment } from "./src/data/types";

function setup() {
  const attachments: PendingAttachment[] = [];
  const home: PendingAttachment[] = [];
  const store = {
    checkAttachmentStorage: async () => ({ available: true, backend: "local" } as const),
    selectedId: signal<string | null>("thread"), attachments: signal(attachments), newThreadAttachments: signal(home),
    storageWarning: signal<{ message: string; settingsAction?: boolean } | null>(null),
    addAttachments: async (list: PendingAttachment[]) => { attachments.push(...list); },
    addNewThreadAttachments: async (list: PendingAttachment[]) => { home.push(...list); },
  };
  let inserted = "";
  const input = { insertText(value: string) { inserted += value; } };
  const paste = (text: string, files: File[] = [], newThread = false, uris: string[] = []) =>
    handleComposerPaste({ text, files, uris }, input, store, newThread ? () => "machine" : undefined);
  return { paste, attachments, home, inserted: () => inserted };
}

test("native text insertion through 400 KiB, then one UTF-8 attachment with the original bytes", async () => {
  const thread = setup();
  const text = "中".repeat(136533) + "x";
  await thread.paste(text);
  expect(thread.inserted() === text).toBe(true);
  await thread.paste(text + "!");
  expect(thread.inserted() === text).toBe(true);
  expect(thread.attachments.length).toBe(1);
  const item = thread.attachments[0]!;
  expect(/^pasted-text-\d{8}-\d{6}\.txt$/.test(item.name)).toBe(true);
  expect(item.bytes).toBe(PASTE_TEXT_LIMIT + 1);
  expect(item.mime).toBe("text/plain");
  expect(item.pastedText).toBe(true);
  expect((await item.picked?.text()) === text + "!").toBe(true);
});

test("ASCII exceeding the command character limit is attached even below the paste byte budget", async () => {
  const thread = setup();
  const boundary = "x".repeat(256 * 1024);
  await thread.paste(boundary);
  expect(thread.inserted() === boundary).toBe(true);
  const over = "x".repeat(300 * 1024);
  await thread.paste(over);
  expect(thread.inserted() === boundary).toBe(true);
  expect(thread.attachments.length).toBe(1);
  expect(thread.attachments[0]?.pastedText).toBe(true);
  expect(await thread.attachments[0]?.picked?.text() === over).toBe(true);
});

test("one new thread paste accepts images and local files without inserting their clipboard titles", async () => {
  const example = setup();
  await example.paste("image.png", [
    new File(["PNG"], "image.png", { type: "image/png" }),
    new File(["data"], "note.txt", { type: "text/plain" }),
  ], true);
  expect(example.home.map(a => a.kind)).toEqual(["image", "file"]);
  expect(example.inserted()).toBe("");
  expect(example.attachments.length).toBe(0);
});

test("file and URL clipboard formats share one attachment slot, before enforcing the cap", async () => {
  const example = setup();
  const files = Array.from({ length: MAX_ATTACHMENTS }, (_, i) => new File(["note"], `note ${i}.txt`));
  await example.paste("note", files, false, files.map(file => `file:///tmp/${encodeURIComponent(file.name)}`));
  expect(example.attachments.length).toBe(MAX_ATTACHMENTS);
  expect(example.attachments.every(item => !!item.picked)).toBe(true);
  expect(example.inserted()).toBe("");
});

test("oversize plain text is a failed attachment without pasted-text affordances", async () => {
  const example = setup();
  await example.paste("a".repeat(ATTACHMENT_MAX_FILE_BYTES + 1));
  expect(example.attachments[0]?.status).toBe("failed");
  expect(!!example.attachments[0]?.pastedText).toBe(false);
  expect(example.inserted()).toBe("");
});

test("macOS controlled paste inserts bilingual multiline text via read.insertText without calling native insertText", async () => {
  const store = {
    checkAttachmentStorage: async () => ({ available: true, backend: "local" } as const),
    selectedId: signal<string | null>("thread"),
    attachments: signal<PendingAttachment[]>([]),
    newThreadAttachments: signal<PendingAttachment[]>([]),
    storageWarning: signal<{ message: string; settingsAction?: boolean } | null>(null),
    addAttachments: async () => {},
    addNewThreadAttachments: async () => {},
  };
  let nativeCalled = false;
  let controlled = "";
  const input = { insertText(_v: string) { nativeCalled = true; } };
  const bilingual = "第一行：清理只读盘点\nSecond line: build a webpage with GPT-6.3 Astra";
  await handleComposerPaste(
    { text: bilingual, files: [], uris: [] },
    input,
    store,
    () => "machine",
    { current: () => true, draft: "", begin: () => () => {}, insertText: (v) => { controlled += v; } },
  );
  expect(controlled).toBe(bilingual);
  expect(nativeCalled).toBe(false);
});
