// One agent turn is one assistant message (data/turn-footer.ts): the footer sits under the turn's last message only.
//   nsh test TurnFooter.test.ts
import { expect, test } from "nsh/test";
import type { RecordBody } from "@bosun/protocol";
import { timelineItem } from "./src/data/record-view";
import { turnFooters } from "./src/data/turn-footer";
import type { AssistantItem, TimelineItem, UserItem } from "./src/data/types";

const user = (id: string, over: Partial<UserItem> = {}): UserItem => ({ kind: "user", id, md: id, ...over });
const reply = (id: string, run?: string, over: Partial<AssistantItem> = {}): AssistantItem =>
  ({ kind: "assistant", id, md: id, streaming: false, ...(run && { run }), ...over });
const tool = (id: string): TimelineItem => ({ kind: "worklog", id, steps: [], summary: id });
const owners = (items: TimelineItem[]) => [...turnFooters(items).owners];

test("commentary between tool calls has no footer; the final answer has the only one", () => {
  const items = [user("u1"), reply("a1", "run_1"), tool("t1"), tool("t2"), reply("a2", "run_1")];
  expect(owners(items)).toEqual(["a2"]);
});

test("each user message starts a new turn, each turn has one footer", () => {
  const items = [user("u1"), reply("a1", "r1"), tool("t"), reply("a2", "r1"), user("u2"), reply("a3", "r2")];
  expect(owners(items)).toEqual(["a2", "a3"]);
});

test("a steer stays in the running turn; a queued or post-interrupt message starts a new one", () => {
  const steered = [user("u1"), reply("a1", "r1"), user("u2", { steer: true, run: "r1" }), reply("a2", "r1")];
  expect(owners(steered)).toEqual(["a2"]);
  const interrupted = [user("u1"), reply("a1", "r1", { interrupted: true }), user("u2"), reply("a2", "r2")];
  expect(owners(interrupted)).toEqual(["a1", "a2"]);
});

test("different runs are different turns even with no user message between them", () => {
  expect(owners([reply("a1", "r1"), reply("a2", "r2")])).toEqual(["a1", "a2"]);
});

test("a message with no run (a live frame) joins the turn it sits in", () => {
  expect(owners([user("u1"), reply("a1", "r1"), reply("a2")])).toEqual(["a2"]);
  expect(owners([user("u1"), reply("a1", "r1"), reply("a2"), reply("a3", "r1")])).toEqual(["a3"]);
});

test("the tail is the last turn's owner, and a thread ending in a user message has none", () => {
  expect(turnFooters([user("u1"), reply("a1", "r1"), tool("t"), reply("a2", "r1")]).tail).toBe("a2");
  expect(turnFooters([user("u1"), reply("a1", "r1"), tool("t"), reply("a2", "r1")]).tailIsLast).toBe(true);
  expect(turnFooters([user("u1"), reply("a1", "r1"), tool("t")]).tail).toBe("a1");
  expect(turnFooters([user("u1"), reply("a1", "r1"), tool("t")]).tailIsLast).toBe(false);
  expect(turnFooters([user("u1"), reply("a1", "r1"), { kind: "working", id: "working" }]).tailIsLast).toBe(false);
  expect(turnFooters([user("u1"), reply("a1", "r1"), user("u2")]).tail).toBeUndefined();
});

test("a subagent's messages are not the thread's turns", () => {
  const items: TimelineItem[] = [user("u1"), reply("a1", "r1"), { ...reply("s1", "r1"), subagent: "ag" }, tool("t")];
  expect(owners(items)).toEqual(["a1"]);
});

test("records carry their run into the items", () => {
  const body = (kind: RecordBody["kind"], item: string, data: RecordBody["data"]): RecordBody =>
    ({ item, kind, run: "run_9", ts: 1, status: "completed", data });
  expect(timelineItem(body("assistant_message", "a", { text: "x" }))).toMatchObject({ kind: "assistant", run: "run_9" });
  expect(timelineItem(body("user_message", "u", { text: "x", delivery: "steer" }))).toMatchObject({ kind: "user", run: "run_9", steer: true });
});
