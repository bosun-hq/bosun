// Code blocks in message Markdown (#578): the header, copy, wrap, syntax colours, and a reply
// streamed in chunks. Headless: `nsh test CodeBlock.test.tsx`. The app is testing/CodeBlockApp.tsx
// (SafeMarkdown on a chunked fixture reply, with the renderer counting how often each block is made).
import { expect, open, test } from "nsh/test";
import theme from "./theme.json";
import { LONG_LINE, TS } from "./testing/codeBlockFixtures";

const TS_BLOCK = "id:code-block:reply-1#0";
const PLAIN_BLOCK = "id:code-block:reply-1#1";
const LONG_BLOCK = "id:code-block:reply-1#2";
const start = () => open("./testing/CodeBlockApp.tsx", { platform: "macos", width: 760, height: 900, clock: {} });
const chunks = async (app: Awaited<ReturnType<typeof start>>, n: number) => {
  for (let i = 0; i < n; i++) await app.press("id:chunk");
};
const stats = (app: Awaited<ReturnType<typeof start>>) =>
  JSON.parse(app.texts().find((t) => t.startsWith('{"mounts"'))!) as { mounts: Record<string, number>; mentions: { mounts: number } };
const ink = (scheme: "light" | "dark", name: string) => `${(theme.cssVars[scheme] as Record<string, string>)[name]}ff`;

test("a light-only syntax token inherits readable code ink in dark mode", async () => {
  const app = await start();
  const token = "id:light-only-code-token >> text:light-only token";
  expect(app.spanStyle(token).color).toBe("#161616ff");
  await app.setColorScheme("dark");
  expect(app.spanStyle(token).color).toBe(ink("dark", "code-fg"));
});

test("a block with a language has a header: the language as people write it, wrap and copy", async () => {
  const app = await start();
  await chunks(app, 7);
  expect(app.shows(`${TS_BLOCK}:language`)).toBe(true);
  expect(app.texts()).toContain("TypeScript");
  expect(app.shows(`${TS_BLOCK}:wrap`)).toBe(true);
  expect(app.shows(`${TS_BLOCK}:copy`)).toBe(true);
  // A fence with no language has no header. Its buttons stay in the tree (the keyboard and screen readers
  // reach them) and are drawn only while the pointer is on the block.
  expect(app.shows(`${PLAIN_BLOCK}:language`)).toBe(false);
  expect(app.shows(`${PLAIN_BLOCK}:copy`)).toBe(true);
  expect(app.viewStyle(`${PLAIN_BLOCK}:floating`)?.effectiveOpacity).toBe(0);
  await app.hover(PLAIN_BLOCK);
  expect(app.viewStyle(`${PLAIN_BLOCK}:floating`)?.effectiveOpacity).toBe(1);
  expect(app.shows(`${PLAIN_BLOCK}:wrap`)).toBe(true);
});

test("copy shows a check that survives the block being made again, and says when it could not copy", async () => {
  const app = await start();
  await chunks(app, 4);
  const before = stats(app).mounts["reply-1#0"];
  await app.press(`${TS_BLOCK}:copy`);
  await app.waitFor("label:已复制");
  // The next chunk makes the block being written again: the check is still there.
  await chunks(app, 1);
  expect(stats(app).mounts["reply-1#0"]).toBeGreaterThan(before!);
  expect(app.shows("label:已复制")).toBe(true);
  const failing = await open("./testing/CodeBlockApp.tsx", {
    platform: "macos", width: 760, height: 900, clock: {},
    modules: { nsh: { "Clipboard.writeText": () => { throw new Error("denied"); } } },
  });
  for (let i = 0; i < 7; i++) await failing.press("id:chunk");
  await failing.press(`${TS_BLOCK}:copy`);
  await failing.waitFor("label:无法复制");
  await failing.wait(1700);
  expect(failing.shows("label:复制代码")).toBe(true);
});

test("a finished code block before a chart fence still being written is not treated as the block being written", async () => {
  const app = await start();
  await app.press("id:custom");
  await app.waitFor(TS_BLOCK);
  // `return a` is the block's last line without a line break after it: plain only while its fence is open.
  expect(app.spanStyle(`${TS_BLOCK}:code >> text:return`).color).toBe(ink("light", "syntax-keyword"));
});

test("copy puts the block's code on the clipboard and shows a check for a moment", async () => {
  const app = await start();
  await chunks(app, 7);
  await app.press(`${TS_BLOCK}:copy`);
  await app.waitFor(`label:已复制`);
  expect(app.clipboard()).toBe(TS);
  await app.press(`${LONG_BLOCK}:copy`);
  expect(app.clipboard()).toBe(LONG_LINE);
  await app.wait(1700);
  expect(app.shows("label:已复制")).toBe(false);
  expect(app.shows(`${TS_BLOCK}:copy`)).toBe(true);
});

test("lines scroll sideways until wrap is on, and the choice survives streaming and unmounting", async () => {
  const app = await start();
  await chunks(app, 4);
  expect(app.shows(`${TS_BLOCK}:scroll`)).toBe(true);
  expect(app.shows("label:取消自动换行")).toBe(false);
  await app.press(`${TS_BLOCK}:wrap`);
  expect(app.shows(`${TS_BLOCK}:scroll`)).toBe(false);
  expect(app.shows("label:取消自动换行")).toBe(true);
  // The block is still being written: every chunk makes it again, and it stays wrapped.
  await chunks(app, 3);
  expect(app.shows(`${TS_BLOCK}:scroll`)).toBe(false);
  await app.press("id:finish");
  expect(app.shows(`${TS_BLOCK}:scroll`)).toBe(false);
  // The other blocks are not touched by it.
  expect(app.shows(`${LONG_BLOCK}:scroll`)).toBe(true);
  // A row that leaves the virtual list and comes back is made again, and still wrapped.
  await app.press("id:toggle");
  await app.waitFor(TS_BLOCK, { state: "gone" });
  await app.press("id:toggle");
  await app.waitFor(TS_BLOCK);
  expect(app.shows(`${TS_BLOCK}:scroll`)).toBe(false);
  expect(app.shows("label:取消自动换行")).toBe(true);
  // And it can be turned off again.
  await app.press(`${TS_BLOCK}:wrap`);
  expect(app.shows(`${TS_BLOCK}:scroll`)).toBe(true);
});

test("tokens are coloured with the theme's syntax tokens in light and dark", async () => {
  const app = await start();
  await app.press("id:finish");
  const style = (selector: string) => app.spanStyle(`${TS_BLOCK}:code >> ${selector}`);
  expect(style("text:export").color).toBe(ink("light", "syntax-keyword"));
  expect(style('text:"utf8"').color).toBe(ink("light", "syntax-string"));
  expect(style("text:bytes, not").color).toBe(ink("light", "syntax-comment"));
  expect(style("text:bytes, not").italic).toBe(true);
  expect(style("text:the signature check").color).toBe(ink("light", "syntax-comment"));
  // The code's own ink stays on what is not a token; a block without a language is all plain.
  expect(app.spanStyle(`${TS_BLOCK}:code >> text:sig =`).color).toBe(ink("light", "code-fg"));
  expect(app.spanStyle(`${PLAIN_BLOCK}:code >> text:bun`).color).toBe(ink("light", "code-fg"));
  await app.setColorScheme("dark");
  expect(style("text:export").color).toBe(ink("dark", "syntax-keyword"));
  expect(style('text:"utf8"').color).toBe(ink("dark", "syntax-string"));
});

test("a block still being written leaves its last line plain and colours it when the stream ends", async () => {
  const app = await start();
  await chunks(app, 4);
  // The text so far ends in "  return tim": its finished lines are coloured, that one is not.
  expect(app.spanStyle(`${TS_BLOCK}:code >> text:export`).color).toBe(ink("light", "syntax-keyword"));
  expect(app.spanStyle(`${TS_BLOCK}:code >> text:const sig`).color).toBe(ink("light", "syntax-keyword"));
  expect(app.spanStyle(`${TS_BLOCK}:code >> text:return tim`).color).toBe(ink("light", "code-fg"));
  await app.press("id:finish");
  expect(app.spanStyle(`${TS_BLOCK}:code >> text:return`).color).toBe(ink("light", "syntax-keyword"));
});

test("earlier blocks are not made again while a reply streams, and ending the stream makes none again", async () => {
  const app = await start();
  await chunks(app, 4);
  expect(stats(app).mounts["reply-1#0"]).toBe(2);
  await chunks(app, 1);
  const closed = stats(app).mounts["reply-1#0"];
  // The first block closed with chunk 5: from here on nothing about it changes.
  const before = stats(app);
  await chunks(app, 2);
  const after = stats(app);
  expect(after.mounts["reply-1#0"]).toBe(closed);
  expect(after.mounts["reply-1#1"]).toBe(before.mounts["reply-1#1"] ?? 1);
  expect(after.mentions.mounts).toBe(1);
  await app.press("id:finish");
  expect(stats(app).mounts).toEqual(after.mounts);
  expect(stats(app).mentions.mounts).toBe(1);
});

test("in the thread page a streamed reply keeps its block state until and after the record replaces the stream", async () => {
  const app = await open("./probe/MarkdownStreamProbe.tsx", { platform: "macos", width: 1100, height: 900 });
  await app.waitUntil(() => app.enabled("id:chunk"));
  for (let i = 0; i < 4; i++) await app.press("id:chunk");
  await app.waitFor("id:code-block:md-a#0");
  // The live row: coloured finished lines, the unterminated last line plain.
  expect(app.shows("id:streaming")).toBe(true);
  expect(app.spanStyle("id:code-block:md-a#0:code >> text:export").color).toBe(ink("light", "syntax-keyword"));
  expect(app.spanStyle("id:code-block:md-a#0:code >> text:return tim").color).toBe(ink("light", "code-fg"));
  await app.press("id:code-block:md-a#0:wrap");
  for (let i = 0; i < 3; i++) await app.press("id:chunk");
  await app.waitFor("id:code-block:md-a#2");
  expect(app.shows("id:code-block:md-a#0:scroll")).toBe(false);
  expect(app.shows("id:code-block:md-a#2:scroll")).toBe(true);
  // The durable record replaces the stream: same blocks, still wrapped, last line now coloured.
  await app.press("id:finish");
  await app.waitFor("id:streaming", { state: "gone" });
  expect(app.shows("id:code-block:md-a#0:scroll")).toBe(false);
  expect(app.spanStyle("id:code-block:md-a#0:code >> text:return").color).toBe(ink("light", "syntax-keyword"));
  expect(app.count("id:code-block:md-a#2")).toBe(1);
});

test("on a touch screen the buttons of a block without a language are always drawn", async () => {
  const app = await open("./testing/CodeBlockApp.tsx", { platform: "ios", width: 390, height: 844, clock: {} });
  for (let i = 0; i < 7; i++) await app.press("id:chunk");
  expect(app.viewStyle(`${PLAIN_BLOCK}:floating`)?.effectiveOpacity).toBe(1);
  expect(app.shows(`${TS_BLOCK}:wrap`)).toBe(true);
  expect(app.shows(`${TS_BLOCK}:copy`)).toBe(true);
});

const LONG = "id:code-block:reply-1#0";
const allLines = (n: number) => Array.from({ length: n }, (_, i) => `const v${i + 1} = ${i + 1};`).join("\n");

test("a block that arrives complete and is over 30 lines shows 20 and a control with the real line count; copy takes all of it", async () => {
  const app = await start();
  await app.press("id:long-static");
  await app.waitFor(`${LONG}:expand`);
  expect(app.shows("label:展开（40 行）")).toBe(true);
  const text = app.texts().join("\n");
  expect(text).toContain("const v20 = 20;");
  expect(text).not.toContain("const v21 = 21;");
  await app.press(`${LONG}:copy`);
  expect(app.clipboard()).toBe(allLines(40));
  // Open: everything, and the control offers 收起; a row that leaves the virtual list and comes back is still open.
  await app.press(`${LONG}:expand`);
  expect(app.shows("label:收起")).toBe(true);
  expect(app.texts().join("\n")).toContain("const v40 = 40;");
  await app.press("id:toggle");
  await app.waitFor(LONG, { state: "gone" });
  await app.press("id:toggle");
  await app.waitFor(LONG);
  expect(app.shows("label:收起")).toBe(true);
  await app.press(`${LONG}:expand`);
  expect(app.shows("label:展开（40 行）")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("const v21 = 21;");
});

test("a block that streams in front of the reader never collapses for it: no shrink at line 31, none at the end, open after a remount", async () => {
  const app = await start();
  for (let i = 0; i < 3; i++) await app.press("id:long-more");
  expect(app.shows(`${LONG}:expand`)).toBe(false);
  // The 32nd line: the block keeps every line, including the live tail, and only offers 收起.
  await app.press("id:long-more");
  await app.waitFor(`${LONG}:expand`);
  expect(app.shows("label:收起")).toBe(true);
  expect(app.shows("label:展开（32 行）")).toBe(false);
  expect(app.texts().join("\n")).toContain("const v32 = 32;");
  await app.press("id:long-more");
  expect(app.texts().join("\n")).toContain("const v40 = 40;");
  const before = stats(app).mounts["reply-1#0"];
  await app.press("id:long-close");
  expect(stats(app).mounts["reply-1#0"]).toBe(before);
  expect(app.texts().join("\n")).toContain("const v40 = 40;");
  expect(app.shows("label:收起")).toBe(true);
  // The row leaves the virtual list and comes back after the stream ended: still open.
  await app.press("id:toggle");
  await app.waitFor(LONG, { state: "gone" });
  await app.press("id:toggle");
  await app.waitFor(LONG);
  expect(app.texts().join("\n")).toContain("const v40 = 40;");
  // A person can still collapse it, and the copy takes all of it.
  await app.press(`${LONG}:expand`);
  expect(app.shows("label:展开（40 行）")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("const v21 = 21;");
  await app.press(`${LONG}:copy`);
  expect(app.clipboard()).toBe(allLines(40));
});
