// The thread's 思考 row (Desktop-Thread, demo-v9 feedback): one quiet line, `思考了 12 秒` that opens to the thinking text,
// `思考中` while it streams, plain `已思考 5 秒` when there is no text to open, and no row at all when there is neither text
// nor a duration (what the real Claude and Codex recordings carry). No gradient or fade, no overlap with the line above.
// Headless: `nsh test ThoughtRows.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async () => {
  const app = await open("./testing/ThoughtRowsApp.tsx", { platform: "macos", width: 900, height: 1400, clock: {} });
  await app.waitFor("id:worklog:th_text");
  return app;
};
const text = (app: App) => app.texts().join("\n");

type Frame = { x: number; y: number; width: number; height: number };
const frames = async (app: App) => {
  await app.press("id:probe-frames");
  // The report is written after every row is measured: wait for it, or the lines of the last report are read.
  await app.wait(500);
  await app.waitFor("text:/^frame:/");
  const out: Record<string, Frame> = {};
  for (const line of app.texts()) {
    const m = /^frame:(.+)=(-?\d+),(-?\d+),(\d+),(\d+)$/.exec(line);
    if (m) out[m[1]!] = { x: +m[2]!, y: +m[3]!, width: +m[4]!, height: +m[5]! };
  }
  return out;
};

test("a thought with text is one collapsed line with its duration; it opens to the text and shuts again", async () => {
  const app = await start();
  expect(text(app)).toContain("思考了 12 秒");
  expect(text(app)).not.toContain("先看日志，再看签名。");
  expect(app.shows("id:reasoning:th_text")).toBe(false);
  await app.press("id:worklog:th_text");
  await app.waitFor("id:reasoning:th_text");
  expect(text(app)).toContain("先看日志，再看签名。");
  await app.press("id:worklog:th_text");
  expect(app.shows("id:reasoning:th_text")).toBe(false);
});

test("a thought with a duration and no text is plain text, not a button; one with neither is no row", async () => {
  const app = await start();
  expect(text(app)).toContain("已思考 5 秒");
  expect(app.shows("id:thought:th_plain")).toBe(true);
  expect(app.shows("id:worklog:th_plain")).toBe(false);
  // What the real runtimes write (null text, an empty array, redacted): nothing, not even a placeholder row.
  for (const id of ["th_null", "th_array", "th_redacted"]) {
    expect(app.shows(`id:worklog:${id}`)).toBe(false);
    expect(app.shows(`id:thought:${id}`)).toBe(false);
  }
});

test("inside a run, a thought with text is a row that opens, one with no text is plain, and nothing is grey or faded", async () => {
  const app = await start();
  await app.press("id:worklog:th_cmd");
  await app.waitFor("id:call:th_cmd:th_run_text");
  expect(text(app)).toContain("思考了 3 秒");
  expect(text(app)).toContain("已思考 2 秒");
  await app.press("id:call:th_cmd:th_run_text");
  await app.waitFor("id:reasoning:th_run_text");
  expect(text(app)).toContain("命令正常，继续。");
  // A plain one is not a button: it cannot be pressed open, and has nothing to open to.
  expect(app.shows("id:call:th_cmd:th_run_plain")).toBe(true);
  await expect(app.press("id:call:th_cmd:th_run_plain")).rejects.toThrow();
  expect(app.shows("id:reasoning:th_run_plain")).toBe(false);
  expect(app.shows("id:fade-top:th_cmd")).toBe(false);
  expect(app.shows("id:fade-bottom:th_cmd")).toBe(false);
});

test("a thought that streams has no row until it has text, then is 思考中 and opens to it, then reads 思考了 N 秒; no gradient anywhere", async () => {
  const app = await start();
  // No empty live placeholder: nothing is drawn before the first text.
  await app.press("id:probe-live");
  await app.wait(200);
  expect(app.shows("id:thought:th_live")).toBe(false);
  expect(app.shows("id:worklog:th_live")).toBe(false);
  expect(text(app)).not.toContain("思考中");
  await app.press("id:probe-live-text");
  await app.waitFor("id:worklog:th_live");
  expect(text(app)).toContain("思考中");
  expect(text(app)).toContain("先对一下签名规则。");
  await app.press("id:worklog:th_live");
  await app.waitFor("id:reasoning:th_live");
  expect(text(app)).toContain("先对一下签名规则。");
  await app.wait(2000);
  await app.press("id:probe-live-done");
  // The frame that ends it carries the measured time (the client never measures one itself).
  await app.waitFor("text:思考了 9 秒");
  expect(text(app)).not.toContain("思考中");
  expect(app.shows("id:fade-top:th_live")).toBe(false);
  expect(app.shows("id:fade-bottom:th_live")).toBe(false);
  await app.press("id:probe-record");
  await app.waitFor("text:思考了 4 秒");
  await app.press("id:worklog:th_live");
  expect(app.shows("id:reasoning:th_live")).toBe(false);
  await app.press("id:worklog:th_live");
  await app.waitFor("id:reasoning:th_live");
  expect(text(app)).toContain("先对一下签名规则。");
});

test("a thought that streamed and ended with no text is plain 已思考 N 秒, never an empty row that opens to nothing", async () => {
  const app = await start();
  await app.press("id:probe-empty-start");
  await app.wait(300);
  // Still streaming with no text: not drawn.
  expect(app.shows("id:thought:th_empty")).toBe(false);
  await app.wait(1500);
  await app.press("id:probe-empty-done");
  await app.waitFor("text:已思考 6 秒");
  expect(text(app)).not.toContain("思考中");
  expect(app.shows("id:thought:th_empty")).toBe(true);
  expect(app.shows("id:worklog:th_empty")).toBe(false);
});

test("a thought that ends with no measured time is just 思考过程, and a record's time wins over the frame's", async () => {
  const app = await start();
  await app.press("id:probe-live-done-unmeasured");
  await app.waitFor("id:worklog:th_nomeasure");
  expect(text(app)).toContain("思考过程");
  expect(text(app)).not.toContain("思考了 9 秒");
  // The frame said 9 秒; the record that arrives says 4 秒, and the record is what shows (a second app: a thought next to
  // another one with no measured time would be one row, which has no seconds).
  const second = await start();
  await second.press("id:probe-live-text");
  await second.press("id:probe-live-done");
  await second.waitFor("text:思考了 9 秒");
  await second.press("id:probe-record");
  await second.waitFor("text:思考了 4 秒");
  expect(text(second)).not.toContain("思考了 9 秒");
});

test("recorded durations read in minutes and hours; an invalid one shows nothing extra", async () => {
  const app = await start();
  expect(text(app)).toContain("思考了 1 小时 2 分");
  // A negative or over-the-cap duration is no duration: the line stays 思考过程 and still opens to its text.
  expect(app.shows("id:worklog:th_bad")).toBe(true);
  expect(app.shows("id:worklog:th_huge")).toBe(true);
  expect(text(app)).not.toContain("过大的计时。");
  await app.press("id:worklog:th_huge");
  await app.waitFor("id:reasoning:th_huge");
  expect(text(app)).toContain("过大的计时。");
  expect(text(app)).toContain("思考过程");
  // Inside a run: with text it opens, textless is plain; both read in minutes.
  await app.press("id:worklog:th_cmd");
  await app.waitFor("id:call:th_cmd:th_run_long");
  expect(text(app)).toContain("思考了 1 分 5 秒");
  expect(text(app)).toContain("已思考 1 分");
  await expect(app.press("id:call:th_cmd:th_run_exact")).rejects.toThrow();
});

test("in a plain column, every row is one line tall and none overlaps the line above it, closed and open", async () => {
  const app = await start();
  const check = async () => {
    const all = await frames(app);
    const list = ["th-a1", "th_text", "th-a2", "th_plain", "th-a3", "th_cmd", "th-a4"].map(id => ({ id, ...all[id]! }));
    for (const row of list) expect(row.height).toBeGreaterThan(0);
    for (let i = 1; i < list.length; i++) expect(list[i]!.y).toBeGreaterThanOrEqual(list[i - 1]!.y + list[i - 1]!.height - 1);
    return all;
  };
  const closed = await check();
  // The thought lines are one 24pt line.
  // A row is its 24pt line and 10pt above and below.
  expect(closed["th_text"]!.height).toBeLessThanOrEqual(44);
  expect(closed["th_plain"]!.height).toBeLessThanOrEqual(44);
  await app.press("id:worklog:th_text");
  await app.waitFor("id:reasoning:th_text");
  const open = await check();
  expect(open["th_text"]!.height).toBeGreaterThan(closed["th_text"]!.height);
  await app.press("id:worklog:th_cmd");
  await app.waitFor("id:call:th_cmd:th_run_text");
  await check();
});

test("in the thread's own virtualized list, no row overlaps the one above through stream, record and fold, closed and open", async () => {
  const app = await open("./testing/ThoughtRowsApp.tsx", { platform: "macos", width: 900, height: 1400, clock: {}, host: { params: { list: "1" } } });
  await app.waitFor("id:list-host");
  await app.wait(800);
  const check = async () => {
    await app.press("id:probe-rects");
    await app.wait(500);
    await app.waitFor("text:/^frame:/");
    const list:{ id: string; y: number; height: number }[] = [];
    for (const line of app.texts()) {
      const m = /^frame:(.+)=(-?\d+),(-?\d+),(\d+),(\d+)$/.exec(line);
      if (m) list.push({ id: m[1]!, y: +m[3]!, height: +m[5]! });
    }
    list.sort((a, b) => a.y - b.y);
    for (let i = 1; i < list.length; i++) expect(list[i]!.y).toBeGreaterThanOrEqual(list[i - 1]!.y + list[i - 1]!.height - 1);
    return list;
  };
  await check();
  // A thought starts to stream: nothing is drawn until it has text.
  await app.press("id:probe-live");
  await app.wait(200);
  expect((await check()).some(row => row.id === "th_live")).toBe(false);
  // It has text: a 思考中 row appears at the end of the thread (a new row, no overlap); opened, it grows and pushes what is below it.
  await app.press("id:probe-live-text");
  await app.waitFor("id:worklog:th_live");
  // The list scrolls the new row into view on a frame of its own.
  await app.wait(800);
  expect((await check()).some(row => row.id === "th_live")).toBe(true);
  await app.press("id:worklog:th_live");
  await app.waitFor("id:reasoning:th_live");
  await check();
  // It ends, and then its record arrives under the same id.
  await app.press("id:probe-live-done");
  await app.waitUntil(() => /思考了 \d+ 秒/.test(app.texts().join("\n")));
  await check();
  await app.press("id:probe-record");
  await app.wait(200);
  await check();
  // A command after it folds both into one run that keeps the id; shut, then open.
  await app.press("id:probe-command");
  await app.waitFor("id:run-sentence:th_live");
  await check();
  await app.press("id:worklog:th_live");
  await app.waitFor("id:call:th_live:th_live_cmd");
  await check();
  await app.press("id:worklog:th_live");
  await check();
});

// --- consecutive thoughts are one row -------------------------------------------------------------------------------------

const count = (app: App, needle: string) => text(app).split(needle).length - 1;

test("four textless parts are one plain line with the seconds summed, under the first part's id; a group with a part that has no duration draws nothing", async () => {
  const app = await start();
  expect(count(app, "已思考 32 秒")).toBe(1);
  expect(app.shows("id:thought:th_m1")).toBe(true);
  expect(app.shows("id:worklog:th_m1")).toBe(false);
  for (const id of ["th_m2", "th_m3", "th_m4"]) {
    expect(app.shows(`id:thought:${id}`)).toBe(false);
    expect(app.shows(`id:worklog:${id}`)).toBe(false);
  }
  // 5 秒 + a measured zero + 5 秒: no duration to trust and no text, so not a line, not even an empty one.
  for (const id of ["th_z1", "th_z2", "th_z3"]) {
    expect(app.shows(`id:thought:${id}`)).toBe(false);
    expect(app.shows(`id:worklog:${id}`)).toBe(false);
  }
  expect(text(app)).not.toContain("已思考 10 秒");
});

test("mixed text and textless parts are one row: the texts open together in order, the textless part adds only its seconds", async () => {
  const app = await start();
  expect(text(app)).toContain("思考了 10 秒");
  expect(app.shows("id:worklog:th_x1")).toBe(true);
  for (const id of ["th_x2", "th_x3"]) {
    expect(app.shows(`id:worklog:${id}`)).toBe(false);
    expect(app.shows(`id:thought:${id}`)).toBe(false);
  }
  expect(text(app)).not.toContain("第一段想法。");
  await app.press("id:worklog:th_x1");
  await app.waitFor("id:reasoning:th_x1");
  const shown = text(app);
  expect(shown).toContain("第一段想法。");
  expect(shown).toContain("第三段想法。");
  expect(shown.indexOf("第一段想法。")).toBeLessThan(shown.indexOf("第三段想法。"));
  await app.press("id:worklog:th_x1");
  expect(app.shows("id:reasoning:th_x1")).toBe(false);
});

test("a part that joins an open row keeps it open and in place; the row reads 思考中 only while the last part streams, then sums the seconds", async () => {
  const app = await start();
  await app.press("id:probe-live-text");
  await app.waitFor("id:worklog:th_live");
  await app.press("id:worklog:th_live");
  await app.waitFor("id:reasoning:th_live");
  await app.press("id:probe-live-done");
  await app.waitFor("text:思考了 9 秒");
  await app.press("id:probe-part2");
  await app.waitFor("text:思考中");
  // One row: no second line for the part; the row stayed open and now holds both texts.
  expect(app.shows("id:worklog:th_part2")).toBe(false);
  expect(app.shows("id:thought:th_part2")).toBe(false);
  expect(app.shows("id:reasoning:th_live")).toBe(true);
  expect(app.shows("id:reasoning:th_part2")).toBe(false);
  expect(text(app)).toContain("先对一下签名规则。");
  expect(text(app)).toContain("再核对一次。");
  expect(text(app)).not.toContain("思考了 9 秒");
  await app.press("id:probe-part2-done");
  await app.waitFor("text:思考了 15 秒");
  expect(text(app)).not.toContain("思考中");
  expect(app.shows("id:reasoning:th_live")).toBe(true);
  expect(count(app, "再核对一次。")).toBe(1);
  // It shuts by the first part's id.
  await app.press("id:worklog:th_live");
  expect(app.shows("id:reasoning:th_live")).toBe(false);
});

test("a part that ends with no measured time leaves the group without seconds: 思考过程", async () => {
  const app = await start();
  await app.press("id:probe-live-text");
  await app.press("id:probe-live-done");
  await app.waitFor("text:思考了 9 秒");
  await app.press("id:probe-part2");
  await app.press("id:probe-part2-done-unmeasured");
  await app.waitUntil(() => !/思考了 9 秒/.test(text(app)));
  expect(text(app)).toContain("思考过程");
  expect(app.shows("id:worklog:th_part2")).toBe(false);
});

test("on the phone the merged row is the same one row, and an open row stays open while a part joins", async () => {
  const app = await open("./testing/ThoughtRowsApp.tsx", { platform: "macos", width: 390, height: 1400, clock: {}, host: { params: { phone: "1" } } });
  await app.waitFor("id:worklog:th_x1");
  expect(count(app, "已思考 32 秒")).toBe(1);
  expect(app.shows("id:worklog:th_x2")).toBe(false);
  await app.press("id:worklog:th_x1");
  await app.waitFor("id:reasoning:th_x1");
  expect(text(app)).toContain("第三段想法。");
  await app.press("id:probe-live-text");
  await app.waitFor("id:worklog:th_live");
  await app.press("id:worklog:th_live");
  await app.waitFor("id:reasoning:th_live");
  await app.press("id:probe-part2");
  await app.waitFor("text:思考中");
  expect(app.shows("id:worklog:th_part2")).toBe(false);
  expect(app.shows("id:reasoning:th_live")).toBe(true);
  expect(text(app)).toContain("再核对一次。");
});

test("in the thread's own virtualized list, a part joining an open row grows it at the end: no new row, no overlap", async () => {
  const app = await open("./testing/ThoughtRowsApp.tsx", { platform: "macos", width: 900, height: 1400, clock: {}, host: { params: { list: "1" } } });
  await app.waitFor("id:list-host");
  await app.wait(800);
  const rects = async () => {
    await app.press("id:probe-rects");
    await app.wait(500);
    await app.waitFor("text:/^frame:/");
    const out = new Map<string, { y: number; height: number }>();
    for (const line of app.texts()) {
      const m = /^frame:(.+)=(-?\d+),(-?\d+),(\d+),(\d+)$/.exec(line);
      if (m) out.set(m[1]!, { y: +m[3]!, height: +m[5]! });
    }
    const sorted = [...out.values()].sort((a, b) => a.y - b.y);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]!.y).toBeGreaterThanOrEqual(sorted[i - 1]!.y + sorted[i - 1]!.height - 1);
    return out;
  };
  // The list lays a changed row out on a frame of its own: read the rows until the one asked about has settled.
  const settled = async (done: (rows: Map<string, { y: number; height: number }>) => boolean) => {
    let rows = await rects();
    for (let tries = 0; tries < 8 && !done(rows); tries++) {
      await app.wait(400);
      rows = await rects();
    }
    return rows;
  };
  await app.press("id:probe-live-text");
  await app.waitFor("id:worklog:th_live");
  await app.press("id:worklog:th_live");
  await app.waitFor("id:reasoning:th_live");
  await app.press("id:probe-live-done");
  await app.waitFor("text:思考了 9 秒");
  const before = await settled(rows => rows.has("th_live") && rows.get("th_live")!.height > 44);
  expect(before.has("th_live")).toBe(true);
  // The part streams: still one row (no row for the part), it keeps its key and grows.
  await app.press("id:probe-part2");
  await app.waitFor("text:思考中");
  const during = await settled(rows => (rows.get("th_live")?.height ?? 0) > before.get("th_live")!.height);
  expect(during.has("th_part2")).toBe(false);
  expect(during.has("th_live")).toBe(true);
  expect(app.shows("id:reasoning:th_live")).toBe(true);
  expect(during.get("th_live")!.height).toBeGreaterThan(before.get("th_live")!.height);
  // The second part ends and a third joins: the row grows again, never shrinks back, and no row appears for either.
  await app.press("id:probe-part2-done");
  await app.waitFor("text:思考了 15 秒");
  await app.press("id:probe-part3");
  const last = await settled(rows => (rows.get("th_live")?.height ?? 0) > during.get("th_live")!.height);
  expect(last.has("th_part2")).toBe(false);
  expect(last.has("th_part3")).toBe(false);
  expect(last.get("th_live")!.height).toBeGreaterThan(during.get("th_live")!.height);
  expect(app.shows("id:reasoning:th_live")).toBe(true);
});
