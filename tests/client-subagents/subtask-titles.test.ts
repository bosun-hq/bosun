// What a subtask is called in the sidebar, on its card, in the relationship list and in a notification: its title or the first
// line of its instruction, else 新线程, and never a task or attempt id (issue: untitled subtasks showed `tsk_…` or a bare 子任务).
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { summarize, taskItem } from "../../apps/client/src/data/record-view";
import { taskRelationship } from "../../apps/client/src/data/threadRelationships";
import { subtaskTitle, SUBTASK_TITLE_MAX } from "../../apps/client/src/data/subtask-title";
import { SignalTracker } from "../../apps/client/src/notify/signals";
import { looksLikeId, UNTITLED_THREAD } from "../../apps/client/src/data/threadTitle";

const UUID = "0b7f3c9e-1a2b-4c3d-8e4f-5a6b7c8d9e0f";
const TASK = `tsk_${UUID}`;
const record = (data: Record<string, unknown> = {}): RecordBody => ({
  item: TASK, kind: "task", run: "run_1", ts: 1, status: "running",
  data: { task: TASK, attempt: `${TASK}.a1`, target: { machine: "dev_vm", runtime: "codex", project: "prj_pay" }, state: "running", ...data },
});

describe("subtaskTitle", () => {
  test("an id is not a name: tsk_ UUIDs, attempts and bare numbers", () => {
    for (const id of [TASK, `${TASK}.a1`, "tsk_3", "tsk_3.a12"]) expect(looksLikeId(id)).toBe(true);
    for (const text of ["tsk_build", "tsk planning", "task_3"]) expect(looksLikeId(text)).toBe(false);
  });

  test("the title wins, its first non-empty line, whitespace collapsed", () => {
    expect(subtaskTitle({ title: "\n\n  Fix   the \t callback\nsecond line", instruction: "other" })).toBe("Fix the callback");
  });

  test("with no title, the first line of the instruction", () => {
    expect(subtaskTitle({ instruction: "\n   Find the root cause of SignatureMismatch.\nLook at src/pay_core." })).toBe("Find the root cause of SignatureMismatch.");
    expect(subtaskTitle({ title: "", instruction: "查一下签名校验为什么失败\n再看重试队列" })).toBe("查一下签名校验为什么失败");
  });

  test("the record's own title keeps its text: generics and comparisons survive, a secret word is still dropped", () => {
    expect(subtaskTitle({ title: "Add Result<T, E> type to parser" })).toBe("Add Result<T, E> type to parser");
    expect(subtaskTitle({ title: "Make x < y and y > z hold", instruction: "other" })).toBe("Make x < y and y > z hold");
    expect(subtaskTitle({ title: "Use `Vec<u8>` here" })).toBe("Use `Vec<u8>` here");
    expect(subtaskTitle({ title: "Deploy with sk-abcdefghijklmnopqrstuvwxyz0123 now" })).not.toContain("sk-abcdefghijklmnop");
    // A quoted reference or fence as the title is not a name: the instruction is read instead.
    expect(subtaskTitle({ title: "> ref chip", instruction: "Check the retry queue" })).toBe("Check the retry queue");
    // The instruction fallback is a prompt: markup is read as markup.
    expect(subtaskTitle({ instruction: "## Add `Result<T>` support" })).toBe("Add Result support");
  });

  test("a title that is only an id falls through to the instruction, then to 新线程", () => {
    expect(subtaskTitle({ title: TASK, task: TASK, instruction: "Check the retry queue" })).toBe("Check the retry queue");
    expect(subtaskTitle({ title: `${TASK}.a1`, task: TASK, attempt: `${TASK}.a1` })).toBe(UNTITLED_THREAD);
    // The task's own id as a title is no title even when it is not id-shaped.
    expect(subtaskTitle({ title: "tsk_dependent", task: "tsk_dependent" })).toBe(UNTITLED_THREAD);
    expect(subtaskTitle({ title: "tsk_dependent", task: "tsk_dependent", instruction: "tsk_dependent.a1", attempt: "tsk_dependent.a1" })).toBe(UNTITLED_THREAD);
  });

  test("nothing at all is 新线程, not a bare 子任务 and not an id", () => {
    for (const input of [{}, { title: "" }, { title: "   \n  " }, { title: 7, instruction: null }, { instruction: "```\ncode only\n```" }, { title: "> quoted" }]) {
      expect(subtaskTitle(input)).toBe(UNTITLED_THREAD);
    }
  });

  test("is cut at the limit with an ellipsis, never inside a character", () => {
    const long = subtaskTitle({ instruction: "修复回调签名校验失败的问题并补上重试队列的回归测试，然后检查所有相关的配置项和部署脚本是否一致，最后把结论和改动范围整理成一份给评审的说明文档" });
    expect(Array.from(long).length).toBeLessThanOrEqual(SUBTASK_TITLE_MAX);
    expect(long.endsWith("…")).toBe(true);
  });

  test("a credential in the instruction never reaches the name", () => {
    expect(subtaskTitle({ instruction: "Deploy with the key sk-abcdefghijklmnopqrstuvwxyz0123 now" })).not.toContain("sk-abcdefghijklmnop");
    expect(subtaskTitle({ instruction: "password: hunter2hunter2" })).toBe(UNTITLED_THREAD);
  });
});

describe("where the name shows", () => {
  const contextSent = { text: "Check the callback test\nand the retry queue", refs: [], attachments: [], parentHistory: false };

  test("the card and the sidebar summary take it from the sealed instruction when the record has no title", () => {
    const row = record({ contextSent });
    expect(taskItem(row).title).toBe("Check the callback test");
    expect(summarize("thr_a", "dev_mac", [row]).subtasks[0]!.title).toBe("Check the callback test");
  });

  test("a record with neither title nor instruction is 新线程, never its task id", () => {
    const row = record();
    expect(taskItem(row).title).toBe(UNTITLED_THREAD);
    expect(taskItem(record({ title: TASK })).title).toBe(UNTITLED_THREAD);
    expect(summarize("thr_a", "dev_mac", [row]).subtasks[0]!.title).toBe(UNTITLED_THREAD);
  });

  test("the relationship row names it the same way", () => {
    expect(taskRelationship(record({ contextSent }), "running").title).toBe("Check the callback test");
    expect(taskRelationship(record(), "running").title).toBe(UNTITLED_THREAD);
    expect(taskRelationship(record({ title: `${TASK}.a1` }), "running").title).toBe(UNTITLED_THREAD);
  });

  test("a notification names a subtask by a name only, else uses the plain words", () => {
    const tracker = new SignalTracker({ titleOf: () => "线程", machine: (id) => id, place: () => "" });
    const done = (item: string, title: unknown, task = TASK) => tracker.take({ type: "item", threadId: "thr_a", item: { kind: "subtask", id: item, state: "done", title, task } } as never);
    expect(done("a", "Fix the callback")[0]).toMatchObject({ kind: "subtask_done", subject: "Fix the callback" });
    expect(done("b", TASK)[0]!.subject).toBeUndefined();
    expect(done("c", UNTITLED_THREAD)[0]!.subject).toBeUndefined();
    expect(done("d", "tsk_dependent", "tsk_dependent")[0]!.subject).toBeUndefined();
    expect(done("e", "")[0]!.subject).toBeUndefined();
  });
});
