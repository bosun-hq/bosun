// Native subagents as data: how Claude and Codex `subagent` records become cards, how a subagent's own
// records are tagged and kept out of the thread's derivations, and the store view of them (fake source).
//   nsh test SubagentModel.test.ts
import { expect, test } from "nsh/test";
import type { RecordBody } from "@bosun/protocol";
import { FakeDataSource } from "./testing/fixtures/fake";
import { pendingQueue, searchable, summarize, timelineItem } from "./src/data/record-view";
import {
  canReplaceSubagentState, elapsedLabel, formatElapsed, RESULT_LIMIT, subagentElapsed, subagentItem,
} from "./src/data/subagent";
import {
  activityLine, formatTokens, resultNeedsClamp, sortSubagents, subagentFacts, subagentGrouper, summarizeSubagents,
} from "./src/data/subagentGroup";
import { RETRY_AGENT, SIGN_AGENT, SUBAGENT_RUN, SUBAGENT_THREAD_ID } from "./src/data/subagentFixtures";
import { threadRelationships } from "./src/data/threadRelationships";
import type { SubagentItem, TimelineItem } from "./src/data/types";
import { createStore } from "./src/store";

const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const record = (kind: RecordBody["kind"], item: string, data: RecordBody["data"], status: RecordBody["status"] = "completed",
  native?: RecordBody["native"]): RecordBody => ({ item, kind, data, status, ts: 100, ...(native && { native }) });
const subagent = (status: RecordBody["status"], data: RecordBody["data"] = {}, native?: RecordBody["native"]) =>
  record("subagent", "itm_sub", { origin: "native", ...data }, status, native);
const card = (body: RecordBody) => {
  const item = timelineItem(body);
  if (item?.kind !== "subagent") throw new Error("not a subagent card");
  return item;
};

test("a Claude subagent record becomes a card in every state", () => {
  const running = card(subagent("running", {
    title: "Explore the repo", subagentType: "Explore", nativeChild: "agent_1", lastActivity: "Read 12 files",
    result: null, startedAt: 1_000, prompt: "Find where the signature is checked.",
  }));
  expect(running).toEqual({
    kind: "subagent", id: "itm_sub", state: "running", title: "Explore the repo", body: "Read 12 files", role: "Explore",
    prompt: "Find where the signature is checked.", startedAt: 1_000,
  });

  const done = card(subagent("completed", {
    title: "Explore the repo", lastActivity: "Read 12 files", result: "The check lives in `sign.py`.",
    startedAt: 1_000, endedAt: 135_000, usage: { total_tokens: 900, tool_uses: 4, duration_ms: 134_000 },
  }));
  expect(done).toMatchObject({ state: "done", body: "The check lives in `sign.py`.", startedAt: 1_000, endedAt: 135_000, durationMs: 134_000, tokens: 900 });

  expect(card(subagent("failed", { title: "Explore", lastActivity: "Grep" }))).toMatchObject({ state: "failed", body: "Grep" });
  for (const status of ["cancelled", "interrupted", "declined"] as const) {
    expect(card(subagent(status, { title: "Explore" })).state).toBe("cancelled");
  }
  for (const status of ["pending", "running", "waiting"] as const) {
    expect(card(subagent(status, { title: "Explore" })).state).toBe("running");
  }
});

test("a record with missing fields still draws a sensible card", () => {
  // The oldest records carry nothing but the origin.
  const bare = card(subagent("running"));
  expect(bare).toEqual({ kind: "subagent", id: "itm_sub", state: "running", title: "子智能体", body: "" });
  expect("startedAt" in bare || "prompt" in bare || "durationMs" in bare).toBe(false);
  // The type names it when the title does not.
  expect(card(subagent("running", { subagentType: "general-purpose" })).title).toBe("general-purpose");
  // A result may be an object holding its summary; a long one is cut for the card.
  expect(card(subagent("completed", { title: "T", result: { summary: "Short summary" } })).body).toBe("Short summary");
  // The card keeps a few thousand characters (the daemon records up to 16 KiB); the card clamps what it shows.
  expect(card(subagent("completed", { title: "T", result: "x".repeat(900) })).body).toBe("x".repeat(900));
  const long = card(subagent("completed", { title: "T", result: "x".repeat(9_000) }));
  expect(long.body.length).toBe(RESULT_LIMIT);
  expect(long.body.endsWith("…")).toBe(true);
  // With no result the last activity is what is left to say.
  expect(card(subagent("completed", { title: "T", lastActivity: "Wrote the report" })).body).toBe("Wrote the report");
  // Times that are not numbers are not times; an end without a start is no duration.
  const odd = card(subagent("completed", { title: "T", startedAt: "yesterday", endedAt: 5, usage: { duration_ms: -1 } }));
  expect("startedAt" in odd || "endedAt" in odd || "durationMs" in odd).toBe(false);
});

test("a Codex subagent record maps its own fields", () => {
  const body = record("subagent", "itm_codex", {
    origin: "native", title: "Review the migration for data loss", model: "gpt-5.1-codex",
    nativeChildren: ["thr_a", "thr_b"], agentsStates: { thr_a: { status: "running" } },
    parent: { thread: "thr_parent" }, lastActivity: "Reading migrations",
  }, "running", { provider: "codex", thread: "thr_parent" });
  expect(card(body)).toEqual({
    kind: "subagent", id: "itm_codex", state: "running", title: "Review the migration for data loss",
    runtime: "Codex", model: "gpt-5.1-codex", body: "Reading migrations",
  });
  // The prompt is only what the record says it is: Codex's title is not copied into it.
  expect("prompt" in card(body)).toBe(false);
  // A long prompt as the title is cut.
  expect(card(record("subagent", "itm_long", { title: "y".repeat(500) }, "running")).title.length).toBeLessThanOrEqual(120);
  expect(card(subagent("running", {}, { provider: "claude", thread: "t" })).runtime).toBe("Claude Code");
});

test("the projection hides an old receiverless Codex wait without hiding the worker", () => {
  const native = { provider: "codex", thread: "native-parent" };
  const wait = { tool: "wait", nativeChild: null, nativeChildren: [] };
  expect(timelineItem(subagent("completed", wait, native))).toBeUndefined();
  expect(card(subagent("completed", { ...wait, nativeChild: "worker", nativeChildren: ["worker"] }, native)).state).toBe("done");
  expect(card(subagent("completed", { nativeChild: "worker" }, native)).state).toBe("done");
});

test("the duration ticks while it runs and otherwise comes from the record", () => {
  const base: SubagentItem = { kind: "subagent", id: "s", state: "running", title: "T", body: "" };
  const running = { ...base, startedAt: 10_000 };
  expect(subagentElapsed(running, 10_000 + 134_000)).toBe(134_000);
  expect(elapsedLabel(running, 10_000 + 134_000)).toBe("运行 2:14");
  expect(elapsedLabel(running, 10_000 + 135_000)).toBe("运行 2:15");
  // A clock behind the start never shows a negative time.
  expect(elapsedLabel(running, 0)).toBe("运行 0:00");
  // Ended: start to end; the time stops.
  const done = { ...base, state: "done" as const, startedAt: 10_000, endedAt: 151_000 };
  expect(elapsedLabel(done, 999_999_999)).toBe("2:21");
  // No times: usage.duration_ms, else nothing at all.
  expect(elapsedLabel({ ...base, state: "done", durationMs: 61_000 }, 0)).toBe("1:01");
  expect(elapsedLabel(base, 123)).toBeUndefined();
  expect(elapsedLabel({ ...base, state: "failed" }, 123)).toBeUndefined();
  expect(formatElapsed(3_723_000)).toBe("1:02:03");
  expect(formatElapsed(59_999)).toBe("0:59");
  expect(subagentItem(subagent("completed", { title: "T", usage: { duration_ms: 5_000 } })).durationMs).toBe(5_000);
});

test("every record of a subagent's transcript is tagged with its subagent's item", () => {
  const tagged = (kind: RecordBody["kind"], data: RecordBody["data"], status: RecordBody["status"] = "completed") =>
    record(kind, `itm_${kind}`, { ...data, subagent: "itm_sub" }, status);
  const rows = [
    timelineItem(tagged("assistant_message", { text: "Looking at it" })),
    timelineItem(tagged("reasoning", { text: "Think" })),
    timelineItem(tagged("command", { command: ["ls"] })),
    timelineItem(tagged("tool_call", { server: "berth", name: "logs" })),
    timelineItem(tagged("file_change", { summary: "edit" })),
    timelineItem(tagged("approval_request", { type: "command", command: ["pytest"], cwd: "/w", reason: "test" }, "waiting")),
  ];
  expect(rows.map(row => row?.kind)).toEqual(["assistant", "worklog", "worklog", "worklog", "worklog", "approval"]);
  for (const row of rows) expect(row?.subagent).toBe("itm_sub");
  expect(rows[5]).toMatchObject({ kind: "approval", state: "pending", command: "pytest" });
  // Untagged records, and the card itself, carry no tag.
  expect(timelineItem(record("assistant_message", "a", { text: "hi" }))?.subagent).toBeUndefined();
  expect("subagent" in timelineItem(record("assistant_message", "a", { text: "hi" }))!).toBe(false);
  expect(timelineItem(subagent("running", { title: "T" }))?.subagent).toBeUndefined();
  // A malformed tag is no tag.
  expect(timelineItem(record("assistant_message", "a", { text: "hi", subagent: 7 }))?.subagent).toBeUndefined();
  expect(timelineItem(record("assistant_message", "a", { text: "hi", subagent: "" }))?.subagent).toBeUndefined();
});

const thread = record("thread", "itm_thread", { title: "Release", runtime: "claude", project: { name: "berth", path: "/w" }, model: "opus" });
const talk = [
  thread,
  record("user_message", "u1", { text: "Check the callback" }),
  record("assistant_message", "a1", { text: "On it" }),
  subagent("running", { title: "Explore", startedAt: 1 }),
];
const inner = (kind: RecordBody["kind"], item: string, data: RecordBody["data"], status: RecordBody["status"] = "completed") =>
  record(kind, item, { ...data, subagent: "itm_sub" }, status);

test("a subagent's records do not change the thread's message count, title or search index", () => {
  const before = summarize("thr", "mac", talk);
  const withInner = summarize("thr", "mac", [
    ...talk,
    inner("user_message", "su1", { text: "The task text" }),
    inner("assistant_message", "sa1", { text: "I read the files" }),
    inner("assistant_message", "sa2", { text: "Done reading" }),
  ]);
  expect(before.messageCount).toBe(2);
  expect(withInner.messageCount).toBe(2);
  expect(withInner.title).toBe("Release");
  // With no title of its own the thread is named by its first message, never by a subagent's.
  const untitled = summarize("thr", "mac", [
    record("thread", "itm_thread", { runtime: "claude" }),
    inner("user_message", "su0", { text: "Subagent prompt" }),
    record("user_message", "u1", { text: "The real first message" }),
  ]);
  expect(untitled.title).toBe("The real first message");
  expect(searchable(inner("assistant_message", "sa1", { text: "secret words" }))).toBe("");
  expect(searchable(record("assistant_message", "a1", { text: "public words" }))).toBe("public words");
  expect(searchable(inner("approval_request", "sap", { command: ["pytest"], reason: "r" }, "waiting"))).toBe("");
  expect(searchable(subagent("running", { title: "Explore the repo", lastActivity: "Read 12 files" }))).toBe("Explore the repo\nRead 12 files");
});

test("a subagent's message never joins the queue", () => {
  const queued = record("user_message", "q1", { text: "next", queue: { position: 1 } }, "pending");
  const stray = inner("user_message", "q2", { text: "from a subagent", queue: { position: 0 } }, "pending");
  expect(pendingQueue([stray, queued]).map(entry => entry.id)).toEqual(["q1"]);
});

test("a subagent's pending approval still makes the thread wait for the user", () => {
  const waiting = summarize("thr", "mac", [...talk, inner("approval_request", "sap1", { command: ["pytest"], reason: "r" }, "waiting")]);
  expect(waiting.badge).toBe("waiting_approval");
  expect(waiting.waiting).toEqual(["approval"]);
  expect(waiting.messageCount).toBe(2);
  // Decided, it no longer does; the thread is running again if its run is.
  const decided = summarize("thr", "mac", [...talk, inner("approval_request", "sap1", { command: ["pytest"], reason: "r" }, "completed"),
    record("run", "run_1", {}, "running")]);
  expect(decided.badge).toBe("running");
  expect(decided.waiting).toEqual([]);
});

test("a Codex subagent still lists as a native relationship with its state", () => {
  const codex = record("subagent", "itm_codex", { origin: "native", title: "Review", nativeChildren: ["thr_a"],
    agentsStates: { thr_a: { status: "running" } } }, "running", { provider: "codex", thread: "thr_p" });
  const summary = summarize("thr", "mac", [thread, codex]);
  expect(summary.childRelationships).toMatchObject([{ kind: "native", title: "Review", state: "running", runtime: "Codex" }]);
});

const start = async () => {
  const store = createStore(new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 400, subagents: true, subtaskRunMs: 30 }));
  await store.load();
  await store.select(SUBAGENT_THREAD_ID);
  await until(() => store.settled());
  return store;
};

test("the store keeps a subagent's items for its card and leaves them out of the rows", async () => {
  const store = await start();
  const ids = (list: readonly { id: string }[]) => list.map(item => item.id);
  expect(ids(store.items()).filter(id => id.startsWith("sub-sign-") || id.startsWith("sub-retry-")).length).toBe(10);
  // The two subagents one run started are one group row at the first sibling's place.
  expect(ids(store.displayItems())).toEqual(["sub-u1", "sub-a1", `agents:${SIGN_AGENT}`]);
  expect(store.displayItems().at(-1)).toMatchObject({ kind: "subagent_group", members: [SIGN_AGENT, RETRY_AGENT], run: SUBAGENT_RUN });
  expect(ids(store.subagentItems(SIGN_AGENT))).toEqual(["sub-sign-a1", "sub-sign-c1", "sub-sign-t1", "sub-sign-ap1", "sub-sign-q1"]);
  expect(ids(store.subagentItems(RETRY_AGENT))).toEqual(["sub-retry-a1", "sub-retry-c1", "sub-retry-ap1", "sub-retry-t1", "sub-retry-a2"]);
  expect(store.subagentItems("nothing")).toEqual([]);
  expect(store.subagent(SIGN_AGENT)).toMatchObject({ kind: "subagent", title: "查签名校验", state: "running" });
  // Only a card answers `subagent`; a transcript item and an unknown id do not.
  expect(store.subagent("sub-sign-a1")).toBeUndefined();
  expect(store.subagent("nothing")).toBeUndefined();
  // Tool-call rows of its transcript do not fold into the thread's own 工作记录.
  expect(store.displayItems().some(item => item.kind === "worklog")).toBe(false);
});

test("the thread's summary ignores a subagent's messages but waits for its approval", async () => {
  const store = await start();
  // The user's message, the reply and the two cards; not the ten records of the subagents.
  expect(store.summary()?.messageCount).toBe(4);
  expect(store.summary()?.badge).toBe("waiting_approval");
  // The subagent's approval and its question both wait for the user.
  expect(store.summary()?.waiting).toEqual(["approval", "question"]);
  expect(store.waiting().map(row => row.key)).toContain(SUBAGENT_THREAD_ID);
  // Search finds the card's words and not the subagent's own ("积压" is in its card and in its last message).
  expect((await store.source.searchMessages("积压", SUBAGENT_THREAD_ID, 10)).map(hit => hit.itemId)).toEqual([RETRY_AGENT]);
  expect((await store.source.searchMessages("verify_signature", SUBAGENT_THREAD_ID, 10)).map(hit => hit.itemId)).toEqual([]);
  // The status bar's waiting entry jumps to the subagent's card.
  expect(store.source.status?.().waiting.find(task => task.threadId === SUBAGENT_THREAD_ID)?.itemId).toBe(SIGN_AGENT);
});

test("revealing a subagent's own item reveals its card", async () => {
  const store = await start();
  store.reveal("sub-sign-ap1");
  expect(store.highlight()).toBe(SIGN_AGENT);
  store.highlight.set(null);
  store.reveal("sub-u1");
  expect(store.highlight()).toBe("sub-u1");
  store.highlight.set(null);
  store.revealMatch({ threadId: SUBAGENT_THREAD_ID, itemId: "sub-sign-ap1", snippet: "" });
  await until(() => store.match()?.itemId === SIGN_AGENT);
});

test("deciding a subagent's approval does not start a turn in the thread and the card finishes", async () => {
  const store = await start();
  await store.approveWith("sub-sign-ap1", "approve_once");
  await until(() => store.items().some(item => item.kind === "approval" && item.id === "sub-sign-ap1" && item.state === "approved"));
  expect(store.generating()).toBe(false);
  expect(store.items().filter(item => item.kind === "user").length).toBe(1);
  await until(() => store.subagent(SIGN_AGENT)?.state === "done");
  // Its last words are its own: appended to its transcript, not to the thread.
  expect(store.subagentItems(SIGN_AGENT).at(-1)).toMatchObject({ kind: "assistant", subagent: SIGN_AGENT });
  expect(store.displayItems().map(item => item.id)).toEqual(["sub-u1", "sub-a1", `agents:${SIGN_AGENT}`]);
  // Only the question the fixture left open still waits.
  expect(store.summary()?.waiting).toEqual(["question"]);
  expect(store.summary()?.messageCount).toBe(4);
});

test("a native subagent's row names the item of its card so the row can open it", () => {
  const claude = subagent("running", { title: "Explore", nativeChild: "agent_1" }, { provider: "claude" });
  const sibling = record("subagent", "itm_other", { origin: "native", title: "Plan", nativeChild: "agent_2" }, "completed", { provider: "claude" });
  const bare = record("subagent", "itm_bare", { origin: "native", title: "Old record" }, "running");
  const codex = record("subagent", "itm_codex", { origin: "native", title: "Review", nativeChildren: ["thr_a", "thr_b"] },
    "running", { provider: "codex" });
  const parent = summarize("thr", "mac", [thread, claude, sibling, bare, codex]);
  const rows = threadRelationships(parent, [], []);
  expect(rows.map(row => [row.title, row.kind, row.subagentItem])).toEqual([
    ["Explore", "native", "itm_sub"], ["Plan", "native", "itm_other"], ["Old record", "native", "itm_bare"],
    ["Review", "native", "itm_codex"], ["Review", "native", "itm_codex"],
  ]);
  expect(rows.map(row => row.state)).toEqual(["running", "done", "running", "状态未知", "状态未知"]);
  // Remote subtasks are rows of their own kind and never name a subagent.
  const task = record("task", "itm_task", { task: "tsk_a", attempt: "tsk_a.a1", title: "Remote", state: "running",
    target: { machine: "dev-vm", runtime: "codex" } });
  expect(threadRelationships(summarize("thr", "mac", [thread, task]), [], []).every(row => row.subagentItem === undefined)).toBe(true);
});

test("openSubagent opens a tab for a known card only, once, and closing it hides the panel", async () => {
  const store = await start();
  // Nothing opens for an unknown item or for a record of a subagent's own transcript.
  store.openSubagent("nothing");
  store.openSubagent("sub-sign-a1");
  expect(store.split.layout().tabs).toEqual([]);
  expect(store.split.layout().open).toBe(false);

  store.openSubagent(SIGN_AGENT);
  const tab = { kind: "subagent", threadId: SUBAGENT_THREAD_ID, item: SIGN_AGENT };
  expect(store.split.layout().tabs).toEqual([tab]);
  expect(store.split.layout().open).toBe(true);
  expect(store.split.active()).toEqual(tab);
  expect(store.split.activeSubagent()).toEqual(tab);
  // The main thread and the thread tabs are untouched.
  expect(store.selectedId()).toBe(SUBAGENT_THREAD_ID);
  expect(store.split.activeThread()).toBe(null);
  store.openSubagent(SIGN_AGENT);
  expect(store.split.layout().tabs.length).toBe(1);

  store.openSubagent(RETRY_AGENT);
  expect(store.split.layout().tabs.length).toBe(2);
  expect(store.split.activeSubagent()).toEqual({ kind: "subagent", threadId: SUBAGENT_THREAD_ID, item: RETRY_AGENT });
  store.split.focus(`subagent:${SUBAGENT_THREAD_ID}:${SIGN_AGENT}`);
  expect(store.split.activeSubagent()).toEqual(tab);
  store.split.close();
  store.split.close();
  expect(store.split.layout().tabs).toEqual([]);
  expect(store.split.layout().open).toBe(false);
  expect(store.split.activeSubagent()).toBe(null);
});

test("a child store has no panel to open a subagent in", async () => {
  const store = await start();
  const right = createStore(store.source, undefined, store);
  await right.select("t-sync");
  await until(() => right.settled());
  right.openSubagent(SIGN_AGENT);
  expect(store.split.layout().tabs).toEqual([]);
  right.dispose();
});

test("the panel's rows are what the subagent was told, then its own items folded as the thread's are", async () => {
  const store = await start();
  const sign = store.subagentRows(SIGN_AGENT);
  expect(sign.map(row => row.kind)).toEqual(["brief", "assistant", "worklog", "approval", "question"]);
  expect(sign[0]).toMatchObject({ id: `${SIGN_AGENT}:brief`, source: SUBAGENT_THREAD_ID });
  expect((sign[0] as { md: string; at: string }).md).toContain("找出带中文商品名的回调");
  expect((sign[0] as { at: string }).at).toMatch(/^\d\d:\d\d$/);
  // Its command and tool call are one folded 工作记录 line, as in the thread.
  expect(sign[2]).toMatchObject({ toolCall: true, members: ["sub-sign-c1", "sub-sign-t1"] });
  expect((sign[2] as { summary: string }).summary).toContain("工作记录 · 2 步");
  expect(store.subagentRows(RETRY_AGENT).map(row => row.kind)).toEqual(["brief", "assistant", "worklog", "approval", "worklog", "assistant"]);
  // Not a subagent: nothing.
  expect(store.subagentRows("nothing")).toEqual([]);
  expect(store.subagentRows("sub-u1")).toEqual([]);
});

test("the store shows a finished subagent as finished when a stale running update arrives, and takes a later outcome", async () => {
  const store = await start();
  const source = store.source as FakeDataSource;
  const retry = store.subagent(RETRY_AGENT)!;
  expect(retry.state).toBe("done");
  source.deliver(SUBAGENT_THREAD_ID, { ...retry, state: "running", body: "Grep" });
  await new Promise((r) => setTimeout(r, 60));
  expect(store.subagent(RETRY_AGENT)).toMatchObject({ state: "done", body: retry.body });
  expect(store.summary()?.childRelationships?.find(row => row.item === RETRY_AGENT)?.state).toBeDefined();
  // Another outcome is not a revival.
  source.deliver(SUBAGENT_THREAD_ID, { ...retry, state: "cancelled", body: "stopped" });
  await until(() => store.subagent(RETRY_AGENT)?.state === "cancelled");
});

test("a group's open state is the store's card state, and revealing a child opens its group", async () => {
  const store = await start();
  const group = `agents:${SIGN_AGENT}`;
  // Nothing chosen yet: the store holds no state for the row, so a closed group is the default.
  expect(store.card<boolean | undefined>(group, "open", undefined)).toBeUndefined();
  store.setCard(group, { open: false });
  expect(store.card<boolean | undefined>(group, "open", undefined)).toBe(false);
  // The state is by the group's id, which a new sibling does not change; a recycled row reads it back.
  expect(store.displayItems().at(-1)?.id).toBe(group);
  // The status bar and search jump to the card: its group opens so the card is on screen.
  store.reveal(RETRY_AGENT);
  expect(store.card<boolean | undefined>(group, "open", undefined)).toBe(true);
  expect(store.highlight()).toBe(RETRY_AGENT);
  // The group row stands for its children in find and highlight.
  expect(store.subagent(RETRY_AGENT)).toMatchObject({ kind: "subagent", state: "done" });
});
