// Thread fork, the client's pure rules (apps/client/src/data/thread-fork.ts): eligibility, the cut's preview and draft,
// the modes offered, notice provenance, and how a client without the structured cards shows the notices.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { presentNotice } from "../../apps/client/src/data/notice-codes";
import { timelineItem } from "../../apps/client/src/data/record-view";
import { forkableMessages, forkCard, forkModes, forkNoticeOf, forkPreview, projectedFork } from "../../apps/client/src/data/thread-fork";
import type { TimelineItem } from "../../apps/client/src/data/types";

const record = (item: string, kind: string, data: Record<string, unknown> = {}, run?: string, status = "completed") =>
  ({ item, kind, status, ts: 1, data, ...(run && { run }) }) as RecordBody;
const said = (item: string, run: string, extra: Record<string, unknown> = {}) =>
  record(item, "user_message", { text: item + " text", origin: "user", delivery: "new", ...extra }, run);
const records = [
  record("itm_thread", "thread"),
  said("u1", "run_1"), record("a1", "assistant_message", { text: "one" }, "run_1"), record("run_1", "run", {}, "run_1"),
  said("u2", "run_2"), said("s2", "run_2", { delivery: "steer" }), record("run_2", "run", {}, "run_2", "failed"),
  said("u3", "run_3"), record("run_3", "run", {}, "run_3", "running"),
];

describe("the cut preview", () => {
  test("a reply keeps its turn; a first message keeps the turns before it and offers its text", () => {
    expect(forkPreview(records, "a1", () => [])).toMatchObject({ kept: 1, draft: "" });
    expect(forkPreview(records, "u1", () => [])).toMatchObject({ kept: 0, draft: "u1 text" });
    expect(forkPreview(records, "u2", () => ["sign.py"])).toEqual({ kept: 1, excerpt: "u2 text", draft: "u2 text", reattach: ["sign.py"] });
  });

  test("refuses what the writer refuses", () => {
    const extra = [...records, said("itm_task_result_1", "run_2"), said("art", "run_1", { via: { kind: "artifact" } })];
    for (const item of ["s2", "u3", "run_1", "itm_task_result_1", "art", "missing"]) expect(forkPreview(extra, item, () => [])).toBeUndefined();
  });
});

describe("message actions", () => {
  const rows: TimelineItem[] = [
    { kind: "user", id: "u1", md: "q", run: "run_1" },
    { kind: "assistant", id: "a1", md: "a", run: "run_1", streaming: false },
    { kind: "user", id: "s1", md: "steer", run: "run_1", steer: true },
    { kind: "task_result", id: "t2", md: "r", run: "run_2" },
    { kind: "user", id: "u2", md: "after a result", run: "run_2" },
    { kind: "user", id: "u3", md: "active", run: "run_3" },
    { kind: "assistant", id: "a3", md: "stopped", run: "run_4", streaming: false, interrupted: true },
    { kind: "user", id: "local", md: "sending", run: "run_5", deliveryStatus: "sending" },
  ];

  test("only the messages of ended turns, and only a turn's first typed message starts over", () => {
    expect(Object.fromEntries(forkableMessages(rows, "run_3"))).toEqual({ u1: "message", a1: "reply" });
  });
});

test("offers no mode wider than the source's or the cap", () => {
  const caps = { modes: ["read_only", "approval_required", "auto_edit", "full_access"], scopes: ["once"], rules: false, cap: "auto_edit" } as const;
  expect(forkModes(caps as never, "full_access")).toEqual(["read_only", "approval_required", "auto_edit"]);
  expect(forkModes(caps as never, "approval_required")).toEqual(["read_only", "approval_required"]);
  expect(forkModes(null, "full_access")).toEqual(["read_only", "approval_required"]);
  expect(forkModes(null, "read_only")).toEqual(["read_only"]);
});

describe("provenance", () => {
  const source = "thr_" + "a".repeat(26), fork = "thr_" + "b".repeat(26);
  const origin = { sourceThread: source, anchor: "a1", through: "run_1", method: "context" as const, seed: "excerpt" as const };
  const header = record("itm_thread", "thread", { machine: "dev_writer", forkedFrom: origin });
  const forked = { code: "thread_forked", level: "info", ...origin, workspace: "same", changesNotCopied: false, text: "此线程从另一线程分叉。" };

  test("lineage comes from the writer's own header", () => {
    expect(projectedFork(header, fork, "dev_writer")).toEqual({ forkedFrom: origin });
    expect(projectedFork(header, fork, "dev_other")).toEqual({});
  });

  test("a structured card needs the header, and a matching one for thread_forked", () => {
    expect(forkCard(forkNoticeOf(forked), origin)?.code).toBe("thread_forked");
    expect(forkCard(forkNoticeOf(forked), undefined)).toBeUndefined();
    expect(forkCard(forkNoticeOf({ ...forked, anchor: "u1" }), origin)).toBeUndefined();
    const uncertain = { code: "fork_seed_uncertain", attempt: "fsa_" + "a".repeat(26), item: "u1" };
    expect(forkCard(forkNoticeOf(uncertain), origin)?.code).toBe("fork_seed_uncertain");
    expect(forkNoticeOf({ ...uncertain, attempt: "fsa_short" })).toBeUndefined();
  });

  test("an older client shows a normal thread and bounded plain cards", () => {
    // What a client that does not know the codes does with them: the record's text, bounded, toned by level.
    for (const data of [
      { code: "thread_forked_later", level: "info", text: forked.text },
      { code: "fork_seed_uncertain_later", level: "warning", text: "无法确认第一轮是否已收到摘录。".repeat(100) },
    ]) {
      const shown = presentNotice(data);
      expect(shown.form).toBe("card");
      expect(Array.from(shown.title).length).toBeLessThanOrEqual(500);
    }
    // And this client, away from a fork's header, shows exactly that.
    expect(presentNotice(forked)).toMatchObject({ form: "card", title: forked.text });
    expect(timelineItem(record("itm_thread_forked", "notice", forked))).toMatchObject({ kind: "notice", title: forked.text });
    expect(timelineItem(record("itm_thread", "thread", header.data))).toBeUndefined();
  });
});
