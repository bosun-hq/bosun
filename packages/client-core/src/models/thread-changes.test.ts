import { expect, test } from "bun:test";
import type { NoticeItem, TimelineItem } from "../types.ts";
import { noticeItem } from "./notices.ts";
import { changeNote, changeSummary, placeChanges } from "./thread-changes.ts";

const user = (id: string, steer = false) => ({ kind: "user", id, md: id, ts: 1, ...(steer && { steer }) }) as TimelineItem;
const answer = (id: string) => ({ kind: "assistant", id, md: id, ts: 1, streaming: false }) as TimelineItem;
const settings = (id: string, from: object, to: object, running = false) =>
  noticeItem("notice", id, { code: "settings_changed", model: "opus", effort: null, fast: false, ...to, from: { model: "opus", effort: null, fast: false, ...from }, running }, 1);
const switched = (id: string, epoch: number, from: string, to: string) =>
  noticeItem("notice", id, { code: "runtime_switched", runtimeEpoch: epoch, from: { runtime: from, model: "gpt-6.3-astra", effort: "max", mode: "auto_edit" }, to: { runtime: to, model: "gemini-4-carbon", effort: null, mode: "auto_edit" } }, 1)!;
const receipt = (id: string, epoch: number, workspace = "same") =>
  noticeItem("notice", id, { code: "runtime_handoff", level: workspace === "same" ? "info" : "warning", runtimeEpoch: epoch, workspace }, 1)!;
const ids = (items: readonly TimelineItem[]) => items.map(item => item.id);

test("a switch stands between the turns at once, and its receipt only confirms it", () => {
  const before = placeChanges([user("402"), answer("a"), switched("403", 1, "codex", "agy"), user("404")], true);
  expect(ids(before.items)).toEqual(["402", "a", "403", "404"]);
  const card = before.items[2] as NoticeItem;
  expect(card.change).toMatchObject({ kind: "runtime", epoch: 1, from: { runtime: "Codex" }, to: { runtime: "Antigravity", model: "gemini-4-carbon" } });
  expect(card.title).toBe("换到 Antigravity");
  expect(changeNote(card.change!)).toStartWith("从下一条消息接手");
  // A level that nobody picked is not said to be off.
  expect(changeSummary(card.change!)).not.toContain("思考强度");

  const after = placeChanges([user("402"), answer("a"), switched("403", 1, "codex", "agy"), user("404"), answer("485"), receipt("486", 1)], false);
  expect(ids(after.items)).toEqual(["402", "a", "403", "404", "485"]);
  expect(changeNote((after.items[2] as NoticeItem).change!)).toStartWith("已接手");
});

test("a receipt that warns stays, and one of another switch confirms nothing", () => {
  const warned = placeChanges([user("1"), switched("s", 1, "codex", "agy"), user("2"), answer("b"), receipt("r", 1, "missing")], false);
  expect(ids(warned.items)).toEqual(["1", "s", "r", "2", "b"]);
  const other = placeChanges([user("1"), switched("s", 2, "codex", "agy"), user("2"), answer("b"), receipt("r", 1)], false);
  expect(ids(other.items)).toEqual(["1", "s", "r", "2", "b"]);
  expect((other.items[1] as NoticeItem).change!.delivered).toBeUndefined();
});

test("a receipt without its card goes above the turn that the new runtime answered", () => {
  const order = (items: TimelineItem[]) => ids(placeChanges(items, false).items);
  expect(order([user("1"), answer("a"), user("2"), user("more", true), answer("b"), receipt("c", 1), user("3"), answer("d")]))
    .toEqual(["1", "a", "c", "2", "more", "b", "3", "d"]);
  expect(order([answer("a"), receipt("c", 1)])).toEqual(["a", "c"]);
});

test("each switch in a row has its card", () => {
  const items = placeChanges([user("1"), switched("s1", 1, "codex", "agy"), switched("s2", 2, "agy", "codex"), user("2")], false).items;
  expect(ids(items)).toEqual(["1", "s1", "s2", "2"]);
});

test("changes of settings that follow each other are one, and none when they are taken back", () => {
  const joined = placeChanges([user("1"),
    settings("a", {}, { effort: "low" })!, settings("b", { effort: "low" }, { effort: "high" })!, settings("c", { effort: "high" }, { effort: "high", model: "sonnet" })!, user("2")], false).items;
  expect(ids(joined)).toEqual(["1", "a", "2"]);
  expect((joined[1] as NoticeItem).change).toMatchObject({ from: { effort: null, model: "opus" }, to: { effort: "high", model: "sonnet" } });
  expect((joined[1] as NoticeItem).title).toBe("设置已更新");
  const back = [user("1"), settings("a", {}, { model: "sonnet" })!, settings("b", { model: "sonnet" }, {})!];
  expect(ids(placeChanges(back, false).items)).toEqual(["1"]);
  // Taken back and then changed again.
  expect(ids(placeChanges([...back, settings("c", {}, { fast: true })!], false).items)).toEqual(["1", "a"]);
});

test("a change made while a turn goes on waits under it", () => {
  const change = settings("s", { mode: "auto_edit" }, { effort: "high", mode: "full_access" }, true)!;
  const running = placeChanges([user("1"), change, answer("a")], true);
  expect([ids(running.items), ids(running.waiting)]).toEqual([["1", "a"], ["s"]]);
  expect(changeNote(change.change!)).toBe("权限立即生效，其余从下一条消息开始");
  const over = placeChanges([user("1"), change, answer("a"), user("2")], true);
  expect([ids(over.items), over.waiting]).toEqual([["1", "a", "s", "2"], []]);
});

test("what changed nothing, or does not say what was there before, shows nothing", () => {
  expect(settings("s", {}, {})).toBeNull();
  expect(noticeItem("notice", "s", { code: "settings_changed", model: "opus", effort: "high", fast: false }, 1)).toBeNull();
  expect(noticeItem("notice", "s", { code: "runtime_switched", runtimeEpoch: 1, from: { runtime: "agy" }, to: { runtime: "agy" } }, 1)).toBeNull();
  expect(noticeItem("notice", "s", { code: "runtime_switched", from: { runtime: "constructor" }, to: { runtime: "agy" } }, 1)).toBeNull();
});
