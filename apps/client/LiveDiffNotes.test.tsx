import { expect, open, test } from "nsh/test";

async function start(holdSend = false) {
  const app = await open("./testing/LiveDiffNotesApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, colorScheme: "light", host: { params: { holdSend } } });
  await app.waitFor("id:file-row:itm_diff:0");
  // The row opens the diff in place; 在差异面板中查看 opens the review beside the thread.
  await app.press("id:file-open:itm_diff:0");
  await app.waitFor("id:diff-unified-lines");
  return app;
}

test("live diff review follows system appearance in unified and split layouts", async () => {
  const app = await start();
  for (const layout of ["unified", "split"] as const) {
    if (layout === "split") {
      await app.press("id:diff-split");
      await app.waitFor("id:diff-empty:old");
    }
    for (const dark of [false, true]) {
      await app.setColorScheme(dark ? "dark" : "light");
      expect(app.viewStyle("id:diff-review")?.backgroundColor).toBe(dark ? "#242321ff" : "#ffffffff");
      expect(app.spanStyle("text:new")).toMatchObject({
        color: dark ? "#d48cccff" : "#9a3b8fff", backgroundColor: "#00b48947", fontSize: 13,
      });
      expect(app.spanStyle("text:old")).toMatchObject({
        color: dark ? "#d48cccff" : "#9a3b8fff", backgroundColor: "#f54b453d",
      });
      expect(app.spanStyle("id:diff-line:new:14 >> text:14").color).toBe(dark ? "#2cc29dff" : "#13725cff");
      expect(app.spanStyle("id:diff-line:old:12 >> text:12").color).toBe(dark ? "#f76e66ff" : "#b9241cff");
      expect(app.spanStyle("id:diff-line:new:15 >> text:15").color).toBe(dark ? "#838b9fff" : "#7e899fff");
    }
  }
});

test("live diff review sends both exact notes from the current thread", async () => {
  const app = await start();
  expect(app.shows("id:diff-reply-target >> text:回复当前线程")).toBe(true);
  await app.press("id:diff-line:old:12");
  await app.type("id:diff-note-input", "旧行");
  await app.press("id:diff-save-note");
  await app.press("id:diff-split");
  await app.waitFor("id:diff-split-lines");
  await app.press("id:diff-line:new:14");
  await app.type("id:diff-note-input", "就改这里");
  await app.press("id:diff-send");
  await app.wait(110);
  await app.waitFor("id:diff-review", { state: "gone" });
  const result = app.texts().join("\n");
  expect(result).toContain("> old L12 - old\n> 旧行\n>\n> src/sign.ts\n> new L14 + new\n> 就改这里");
  expect(result).not.toContain("> new L15");
});

test("switching threads while sending invalidates the diff review context", async () => {
  // Hold the reply until the switch, independent of time spent on press feedback.
  const app = await start(true);
  await app.press("id:diff-line:new:14");
  await app.press("id:diff-send");
  await app.press("id:thread:t-web");
  await app.host.send("release-send");
  await app.waitFor("text:Stale");
  expect(app.shows("id:diff-review")).toBe(false);
});

test("reviewing a child patch defaults to its original attempt and can explicitly reply to the parent", async () => {
  const app = await open("./testing/LiveDiffNotesApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  for (const parent of [false, true]) {
    await app.press("id:review-subtask-diffs:itm_diff_task");
    await app.press("id:review-child-file:itm_diff:0");
    await app.waitFor("id:diff-unified-lines");
    expect(app.shows("id:diff-reply-target >> text:回复子任务 · dev-vm · Codex")).toBe(true);
    await app.press("id:diff-line:new:14");
    if (parent) {
      await app.press("id:diff-reply-target");
      await app.press("id:diff-target-main");
    }
    await app.press("id:diff-send");
    await app.wait(110);
    await app.waitFor("id:diff-review", { state: "gone" });
    expect(app.texts().join("\n")).toContain(`${parent ? "t-pay" : "thr_diff_child"}\n> src/sign.ts\n> new L14 + new`);
  }
});
