// The opened 配置警告 group (data/warning-blocks.ts, ui/cards/WarningGroup.tsx) through the real hosts: the timeline's row on the desktop
// and on the phone (ThreadRowsApp), the desktop's thread view with its List (MainWindowApp) and the iPhone's thread screen with its List
// (MobileThreadApp). Headless: `nsh test WarningGroup.test.tsx`. The records are a Codex writer's configuration warnings
// (testing/warnings.ts); the fake Mac mini that writes them reports its home directory as /Users/demo.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const desktop = { platform: "macos", width: 900, height: 2400, clock: {} } as const;
const phone = { platform: "ios", width: 390, height: 2400, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const GROUP = "warnings:itm_cw1";
// A block's id is its first record's: the lines are KEY_IGNORED (twice), UNSTABLE, SEVERAL_KEYS and LONG.
const BLOCKS = ["itm_cw1", "itm_cw3", "itm_cw4", "itm_cw5"];

const rows = async (options: NonNullable<Parameters<typeof open>[1]>, params: Record<string, string> = {}) => {
  const app = await open("./testing/ThreadRowsApp.tsx", { ...options, host: { params } });
  await app.waitFor(`id:${GROUP}`);
  await app.press(`id:${GROUP}`);
  await app.waitFor("id:warning-line:itm_cw1");
  return app;
};
const texts = (app: App) => app.texts();
const count = (app: App, text: string) => texts(app).filter((t) => t === text).length;

/** "frame:<name>=<w>x<h>" of every warning row and block. */
const frames = async (app: App) => {
  await app.press("id:probe-frames");
  await app.waitFor("text:/^frame:/");
  const out: Record<string, { width: number; height: number }> = {};
  for (const line of texts(app)) {
    const m = /^frame:(.+)=(\d+)x(\d+)$/.exec(line);
    if (m) out[m[1]!] = { width: +m[2]!, height: +m[3]! };
  }
  return out;
};

for (const [name, options, params] of [["desktop", desktop, {}], ["phone", phone, { phone: "1" }]] as const) {
  test(`${name}: opened, the group is one card with a block per warning, the count a chip and the text the runtime's own`, async () => {
    const app = await rows(options, params);
    // One card, a block for each distinct warning.
    expect(app.shows(`id:${GROUP}:lines`)).toBe(true);
    for (const id of BLOCKS) expect(app.shows(`id:warning-line:${id}`)).toBe(true);
    expect(app.viewStyle(`id:${GROUP}:lines`)?.backgroundColor).toBeDefined();
    // The repeated warning is one block with its count as a chip; the others have none.
    expect(app.shows("id:warning-count:itm_cw1")).toBe(true);
    expect(count(app, "2 次")).toBe(1);
    expect(app.shows("id:warning-count:itm_cw3")).toBe(false);
    // The line of the shape "scope (path): `key` is ignored." reads with its key in mono and no backticks, and its file once, under it.
    expect(texts(app)).toContain("features.legacy_flag is ignored.");
    expect(texts(app).join("\n")).not.toContain("`");
    // A warning that lists keys per file: the first sentence is the title, the next the description, each key once, the file once.
    expect(texts(app)).toContain("Codex is ignoring 2 unrecognized configuration settings.");
    expect(texts(app)).toContain("Check for typos or deprecated settings.");
    expect(count(app, "features.experimental_use_rmcp_client is ignored.")).toBe(1);
    expect(count(app, "features.suppress_unstable_features_warning is ignored.")).toBe(1);
    // The writer reported /Users/demo as its home: the path is ~/…, in a file line (under its scope) and inside a sentence.
    expect(count(app, "user · ~/.codex/config.toml")).toBe(2);
    expect(texts(app).join("\n")).not.toContain("/Users/demo");
    // The inline code of a description is mono without its backticks; the sentence around it is the runtime's own English.
    expect(texts(app)).toContain("Under-development features enabled: chronicle.");
    expect(texts(app).some((t) => t.includes("set suppress_unstable_features_warning = true in ~/.codex/config.toml."))).toBe(true);
    // It is the group's own row, not a card, that opens and closes it.
    await app.press(`id:${GROUP}`);
    expect(app.shows("id:warning-line:itm_cw1")).toBe(false);
  });
}

test("a block longer than eight lines starts cut with 展开全文; opened, it shows whole and can be cut again", async () => {
  // The phone's rows at the phone's width. Only a real window lays text out (headless reports one line a text, so no block is long
  // there): run it with `nsh test WarningGroup.test.tsx --target macos`; the cut itself is tests/client-threads/warning-blocks.test.ts.
  const app = await rows({ platform: "macos", width: 390, height: 2400 }, { phone: "1" });
  await app.wait(300);
  const real = (await app.screenshot().catch(() => new Uint8Array())).length > 0;
  if (!real) {
    expect(count(app, "展开全文")).toBe(0);
    return;
  }
  await app.waitFor("id:warning-full:itm_cw5");
  expect(count(app, "展开全文")).toBe(1);
  for (const id of ["itm_cw1", "itm_cw3", "itm_cw4"]) expect(app.shows(`id:warning-full:${id}`)).toBe(false);
  const cut = (await frames(app))["block:itm_cw5"]!;
  // Eight lines of 19 to 22pt at most.
  expect(cut.height).toBeLessThanOrEqual(8 * 22);
  await app.press("id:warning-full:itm_cw5");
  await app.waitUntil(() => count(app, "收起") === 1);
  const whole = (await frames(app))["block:itm_cw5"]!;
  expect(whole.height).toBeGreaterThan(cut.height);
  expect(count(app, "展开全文")).toBe(0);
  await app.press("id:warning-full:itm_cw5");
  await app.waitUntil(() => count(app, "展开全文") === 1);
  expect((await frames(app))["block:itm_cw5"]!.height).toBe(cut.height);
});

test("a long path or key wraps inside the card on the phone, with no sideways scroll", async () => {
  const app = await rows(phone, { phone: "1" });
  const sizes = await frames(app);
  for (const id of BLOCKS) expect(sizes[`block:${id}`]!.width).toBeLessThanOrEqual(390 - 40);
});

/** A view's place once the list has stopped moving (rows are measured as they come into view). */
const settled = async (app: App, name: string) => {
  let last = -1;
  let same = 0;
  for (let i = 0; i < 60 && same < 4; i++) {
    const y = (await rects(app))[name]?.y ?? -1;
    same = y === last ? same + 1 : 0;
    last = y;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return (await rects(app))[name]!;
};

type Rect = { x: number; y: number; w: number; h: number };
const rects = async (app: App) => {
  await app.press("id:probe-rects");
  await app.waitFor("text:/^rect:/");
  const out: Record<string, Rect> = {};
  for (const line of texts(app)) {
    const m = /^rect:(.+)=(-?\d+),(-?\d+),(\d+),(\d+)$/.exec(line);
    if (m) out[m[1]!] = { x: +m[2]!, y: +m[3]!, w: +m[4]!, h: +m[5]! };
  }
  return out;
};

test("phone thread screen: opening the group at the end of the thread keeps its row where it is, to tap again", async () => {
  const app = await open("./testing/MobileThreadApp.tsx", { ...phone, height: 844, host: { params: { warnings: "1" } } });
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:thread-title");
  await app.waitFor(`id:${GROUP}`);
  const before = await settled(app, "warning:itm_cw1");
  const list = (await rects(app))["thread:timeline"]!;
  expect(before.y).toBeGreaterThanOrEqual(list.y);
  expect(before.y + before.h).toBeLessThanOrEqual(list.y + list.h);
  await app.press(`id:${GROUP}`);
  await app.waitFor("id:warning-line:itm_cw1");
  const after = await settled(app, "warning:itm_cw1");
  console.log(`MEASURED phone row y before=${before.y} after=${after.y}`);
  // The row the user pressed does not move (headless never follows the end; the real-window run below is the proof for a List that does).
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(2);
  expect(after.y).toBeGreaterThanOrEqual(list.y);
  expect(after.y + after.h).toBeLessThanOrEqual(list.y + list.h);
  // The row closes it again.
  await app.press(`id:${GROUP}`);
  expect(app.shows("id:warning-line:itm_cw1")).toBe(false);
});

test("desktop thread view: opening the group at the end of the thread keeps its row where it is, to tap again", async () => {
  const app = await open("./testing/MainWindowApp.tsx", { platform: "macos", width: 1312, height: 700, host: { params: { warnings: "1" } } });
  await app.waitFor(`id:${GROUP}`);
  const key = `warning-row:${GROUP}`;
  const before = await settled(app, key);
  expect(before.y + before.h).toBeLessThanOrEqual(700);
  await app.press(`id:${GROUP}`);
  await app.waitFor("id:warning-line:itm_cw1");
  const after = await settled(app, key);
  console.log(`MEASURED desktop row y before=${before.y} after=${after.y}`);
  // The row the user pressed does not move. A real window (`--target macos`) follows the list's end and would carry it to the top
  // edge for a card this tall; the group puts it back. Headless never follows the end.
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(2);
  expect(after.y + after.h).toBeLessThanOrEqual(700);
  expect(app.shows("id:warning-line:itm_cw1")).toBe(true);
  await app.press(`id:${GROUP}`);
  expect(app.shows("id:warning-line:itm_cw1")).toBe(false);
});

test("⌘C goes to the field that has the keyboard, never to a warning", async () => {
  // A native text selection cannot be made headless, so no block holds one here: this checks that an opened group does not take
  // the copy of what is typed in the composer. The rule for a block's own selection (last writer, notEditing) is selectionAfter's
  // test in tests/client-threads/warning-blocks.test.ts and the `when: "notEditing"` of its binding.
  const app = await open("./testing/MainWindowApp.tsx", { platform: "macos", width: 1312, height: 700, host: { params: { warnings: "1" } } });
  await app.waitFor(`id:${GROUP}`);
  await app.press(`id:${GROUP}`);
  await app.waitFor("id:warning-line:itm_cw1");
  await app.type("id:composer", "reply text");
  await app.keyboard.press("mod+a");
  await app.keyboard.press("mod+c");
  expect(app.clipboard() ?? "").not.toContain("legacy_flag");
});
