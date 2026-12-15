// Notices are shown BY CODE (apps/client/src/data/notice-codes.ts): every code the daemon emits has Chinese copy or is
// deliberately raw, `interrupt_requested` is a quiet line `已请求停止`, and an unknown code keeps its text as bounded plain
// text. Pure TypeScript; the daemon's codes are read from its source (./emitted-codes.ts).
import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import {
  DOCUMENTED_ONLY_CODES, RAW_TEXT_CODES, RAW_TEXT_PREFIXES, isKnownNoticeCode, isRawTextNoticeCode, knownNoticeCodes,
  noticeLineText, plainNoticeText, presentNotice, settledNoticeCopy,
} from "../../apps/client/src/data/notice-codes";
import { timelineItem } from "../../apps/client/src/data/record-view";
import { DYNAMIC, emittedNoticeCodes, staleDynamicSites } from "./emitted-codes";

const notice = (item: string, data: Record<string, unknown>, kind: "notice" | "error" = "notice") =>
  timelineItem({ item, kind, status: kind === "error" ? "failed" : "completed", ts: 1, data } as unknown as RecordBody);
const cjk = /[一-鿿]/;

async function everyEmittedCode() {
  const { codes, prefixes } = await emittedNoticeCodes();
  const all = new Set(codes.keys());
  for (const entry of DYNAMIC) for (const code of entry.codes) all.add(code);
  return { all, prefixes: [...prefixes.keys()] };
}

test("the scan of the daemon's source finds the codes it is known to write (a broken scan must not pass the next test)", async () => {
  const { all } = await everyEmittedCode();
  for (const code of ["interrupt_requested", "native_secret_unsupported", "server_restarted", "session_restarted", "runtime_handoff",
    "worktree_cleaned", "worktree_missing", "task_dispatched", "dependency_failed", "unsupported_tool_input", "dsh_permission_unavailable",
    "mcp_elicitation_unsupported", "usage_limited", "snapshot_too_large", "thread_writer_conflict", "plan_changed", "configWarning"]) {
    expect(all.has(code)).toBe(true);
  }
  expect(await staleDynamicSites()).toEqual([]);
});

test("every code the daemon emits has a table entry or is on the explicit raw-text list", async () => {
  const { all, prefixes } = await everyEmittedCode();
  const missing = [...all].filter(code => !isKnownNoticeCode(code) && !isRawTextNoticeCode(code)).sort();
  // A new adapter code lands here: give it Chinese copy and a presentation in data/notice-codes.ts (or list it as raw on purpose).
  expect(missing).toEqual([]);
  for (const prefix of prefixes) expect(RAW_TEXT_PREFIXES).toContain(prefix);
});

test("the raw-text list and the table hold no code the daemon stopped emitting", async () => {
  const { all } = await everyEmittedCode();
  for (const code of RAW_TEXT_CODES) expect(all.has(code)).toBe(true);
  const unused = knownNoticeCodes().filter(code => !all.has(code) && !DOCUMENTED_ONLY_CODES.has(code)).sort();
  expect(unused).toEqual([]);
});

test("a known code never shows the record's own text: only fixed copy and structured fields", () => {
  for (const code of knownNoticeCodes()) {
    const shown = presentNotice({ code, level: "info", text: "UNTRUSTED-TEXT /Users/x/secret", reason: "UNTRUSTED-REASON", workspace: "UNTRUSTED-WS",
      freedBytes: "UNTRUSTED-BYTES", message: "UNTRUSTED-MESSAGE" });
    const all = `${shown.title}${shown.body}`;
    expect(all).not.toContain("UNTRUSTED");
    expect(all).not.toContain("/Users");
    // Chinese copy for what is shown; a hidden notice shows nothing.
    if (shown.form === "hidden") expect(all).toBe("");
    else expect(cjk.test(shown.title)).toBe(true);
    // A card names its trouble; a line is one sentence with no body of its own.
    if (shown.form === "line") expect(shown.body).toBe("");
  }
});

// Fields a hostile or confused writer can put in a record: names an object inherits, numbers, containers, null.
const hostile: unknown[] = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", 0, 7, -1, 1e300, NaN, null, undefined, true, {}, [], ["same"],
  { toString: 1 }, "x".repeat(10_000)];

test("a record's structured fields never reach the copy as anything but text, whatever they hold", () => {
  for (const code of knownNoticeCodes()) {
    for (const value of hostile) {
      const data = { code, level: "info", text: "t", reason: value, workspace: value, freedBytes: value, method: value, class: value, message: value };
      const shown = presentNotice(data);
      expect(typeof shown.title).toBe("string");
      expect(typeof shown.body).toBe("string");
      expect(() => noticeLineText(shown)).not.toThrow();
      // The same through the projection, as a notice and as a code-only error record.
      expect(() => notice("itm_h", data)).not.toThrow();
      expect(() => notice("itm_h", data, "error")).not.toThrow();
      const row = notice("itm_h", data);
      // (`limit_resumed` is the limit divider, which has its own fields.)
      if (row?.kind === "notice") { expect(typeof row.title).toBe("string"); expect(typeof row.body).toBe("string"); }
    }
  }
  // The inherited names do not answer for a reason or a workspace.
  for (const value of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    expect(presentNotice({ code: "session_restarted", reason: value }).title).toBe("已开启新的原生会话继续此线程");
    expect(presentNotice({ code: "runtime_handoff", level: "warning", workspace: value }))
      .toMatchObject({ form: "card", title: "已交接运行时上下文", body: "" });
    expect(notice("itm_e", { class: value, message: "m" }, "error")).toMatchObject({ title: "出错了", body: "m" });
  }
  // A size that is no size is not shown: huge, fractional-infinite, not a number.
  for (const freedBytes of [1e300, Infinity, NaN, -5, "12", {}, null]) {
    expect(presentNotice({ code: "worktree_cleaned", freedBytes }).title).toBe("工作区已清理");
  }
  expect(presentNotice({ code: "worktree_cleaned", freedBytes: 0 }).title).toBe("工作区已清理 · 已释放 0 字节");
});

test("a question's skip reason is looked up safely too", () => {
  const skipped = (reason: unknown) => timelineItem({ item: "itm_q", kind: "question", status: "cancelled", ts: 1,
    data: { request: "qst_1", reason, questions: [{ id: "q1", prompt: "继续吗？" }] } } as unknown as RecordBody) as { note?: string } | undefined;
  for (const reason of ["__proto__", "constructor", "toString"]) expect(skipped(reason)?.note).toBe("已跳过。");
  expect(skipped("expired")?.note).toBe("提问已过期，没有收到回答。");
});

test("interrupt_requested is the quiet line 已请求停止, from every adapter's record", () => {
  // The record each adapter writes (claude, codex, dsh and the fake adapter): level info, English text.
  for (const [index, data] of [
    { level: "info", code: "interrupt_requested", text: "Interrupt requested" },
    { code: "interrupt_requested", text: "Interrupt requested", level: "info" },
    { level: "info", code: "interrupt_requested", text: "Interrupt requested", unrelated: "x" },
  ].entries()) {
    const row = notice(`itm_i${index}`, data);
    expect(row).toEqual({ kind: "notice", id: `itm_i${index}`, tone: "neutral", icon: "stop", title: "已请求停止", body: "", quiet: true });
  }
  expect(presentNotice({ code: "interrupt_requested", level: "info", text: "Interrupt requested" })).toMatchObject({ form: "line", title: "已请求停止" });
  // Whatever text it carries, the English is not shown.
  expect(notice("itm_i9", { level: "info", code: "interrupt_requested", text: "something else" })?.title).toBe("已请求停止");
});

test("quiet lines and cards: progress is a line, a stopped or failed run and a needed action are cards", () => {
  const form = (data: Record<string, unknown>) => presentNotice(data).form;
  for (const code of ["interrupt_requested", "session_restarted", "task_dispatched", "worktree_cleaned", "snapshot_too_large"]) {
    expect(form({ code, level: "info", text: "x" })).toBe("line");
  }
  for (const code of ["server_restarted", "worktree_missing", "dependency_failed", "native_secret_unsupported", "mcp_elicitation_unsupported",
    "unsupported_tool_input", "dsh_permission_unavailable", "thread_writer_conflict", "plan_changed", "plan_unavailable", "record_too_large",
    "runtime_unavailable", "hash_chain_break"]) {
    expect(form({ code, level: "warning", text: "x" })).toBe("card");
  }
  // The limit rows, the settings, import and recall records and receipts have rows of their own or none.
  for (const code of ["usage_limited", "limit_postponed", "limit_resume_stopped", "limit_resumed", "settings_changed", "import_project_changed",
    "pr_snapshot", "recall_audit", "recall_denied", "task_result_delivered"]) {
    expect(form({ code, level: "info", text: "English text" })).toBe("hidden");
  }
  expect(notice("itm_l", { level: "warning", code: "usage_limited", text: "A thread paused at its usage limit" })).toBeUndefined();
});

test("a handoff to the same workspace is a line, a different or unknown one is a warning card with the structured reason", () => {
  expect(presentNotice({ code: "runtime_handoff", level: "info", workspace: "same", method: "native", runtimeEpoch: 2 }))
    .toMatchObject({ form: "line", title: "已交接运行时上下文" });
  expect(presentNotice({ code: "runtime_handoff", level: "warning", workspace: "different", method: "tagged_prefix", runtimeEpoch: 2 }))
    .toMatchObject({ form: "card", tone: "warning", title: "已交接运行时上下文", body: "新运行时的工作区与之前不同。" });
  expect(presentNotice({ code: "runtime_handoff", level: "warning", workspace: "unknown" }).body).toBe("无法确认新运行时的工作区是否相同。");
});

test("a restarted session says why, from the structured reason only", () => {
  expect(presentNotice({ code: "session_restarted", reason: "model_changed", text: "Started a new native session to continue this thread." }).form)
    .toBe("hidden");
  expect(presentNotice({ code: "session_restarted", reason: "a_future_reason" }).title).toBe("已开启新的原生会话继续此线程");
});

test("a cleaned workspace is a line with the bytes it freed, and says nothing it was not told", () => {
  expect(notice("itm_c", { code: "worktree_cleaned", workspace: "thr_1", freedBytes: 1234567 })).toMatchObject({ quiet: true, title: "工作区已清理 · 已释放 1,234,567 字节", body: "" });
  expect(presentNotice({ code: "worktree_cleaned", workspace: "thr_1" }).title).toBe("工作区已清理");
  expect(presentNotice({ code: "worktree_cleaned", freedBytes: -1 }).title).toBe("工作区已清理");
});

test("an error a writer wrote with a code and no class uses the code's copy", () => {
  expect(notice("itm_e", { level: "warning", code: "runtime_unavailable", text: "The paused native session is unavailable" }, "error"))
    .toMatchObject({ tone: "danger", title: "原会话已不可用" });
  // A runtime error with a class is unchanged.
  expect(notice("itm_e2", { class: "transport_error", message: "codex app-server exited", retryable: true }, "error"))
    .toMatchObject({ title: "与运行时的连接中断", body: "codex app-server exited" });
});

test("an unknown code keeps the record's text as plain text, in a card toned by its level", () => {
  expect(notice("itm_u1", { level: "warn", code: "something_new", text: "Heads up" })).toMatchObject({ tone: "warning", icon: "alert", title: "Heads up", body: "", code: "something_new" });
  expect(notice("itm_u2", { level: "error", code: "something_else", text: "Broke" })).toMatchObject({ tone: "danger", title: "Broke" });
  expect(notice("itm_u3", { level: "info", text: "No code at all" })).toMatchObject({ tone: "neutral", title: "No code at all" });
  expect(notice("itm_u4", { level: "info", code: "t3_system_notice", text: "Imported system notice" })).toMatchObject({ title: "Imported system notice" });
  // Nothing to say, nothing shown.
  expect(notice("itm_u5", { level: "info", code: "something_new" })).toBeUndefined();
  expect(notice("itm_u6", { level: "info", code: "something_new", text: "  \n " })).toBeUndefined();
});

test("raw text is plain, one line and bounded; odd codes and data never crash or reach the table's prototype", () => {
  expect(plainNoticeText("a\u0000b‮c\u0007 d\n\ne\t f")).toBe("a b c d e f");
  expect(plainNoticeText("x".repeat(2000)).length).toBe(500);
  expect(plainNoticeText("x".repeat(2000)).endsWith("…")).toBe(true);
  // A cut never splits a surrogate pair.
  expect(Array.from(plainNoticeText("😀".repeat(900))).length).toBe(500);
  expect(plainNoticeText(42)).toBe("");
  for (const code of ["__proto__", "constructor", "toString", "hasOwnProperty", "", "x".repeat(10_000)]) {
    expect(() => presentNotice({ code, text: "t" })).not.toThrow();
    expect(presentNotice({ code, text: "t" })).toMatchObject({ form: "card", title: "t" });
  }
  for (const data of [{}, { code: 5, text: {} }, { code: ["interrupt_requested"] }, { text: null, level: 3 }]) {
    expect(() => presentNotice(data as never)).not.toThrow();
    expect(presentNotice(data as never).form).toBe("hidden");
  }
  expect(notice("itm_ctl", { level: "info", code: "x_new", text: "line one\nline two\u0000" })?.title).toBe("line one line two");
});

test("what echoes a notice (search text) is the same Chinese line, title then body", () => {
  expect(noticeLineText(presentNotice({ code: "interrupt_requested", text: "Interrupt requested" }))).toBe("已请求停止");
  expect(noticeLineText(presentNotice({ code: "server_restarted", text: "bosund restarted; the run was cancelled." }))).toBe("守护进程已重启 · 进行中的运行已停止。");
  expect(noticeLineText(presentNotice({ code: "settings_changed" }))).toBe("");
});

test("runtime_auth_retry keeps live retrying copy while its run is active and settles to past tense once the run ends", () => {
  const row = timelineItem({
    item: "ntc_auth_1",
    kind: "notice",
    run: "run_auth_1",
    status: "completed",
    ts: 1,
    data: { level: "warning", code: "runtime_auth_retry", text: "Authentication failed. The runtime is retrying." },
  } as unknown as RecordBody);
  expect(row?.kind).toBe("notice");
  if (row?.kind !== "notice") throw new Error("expected notice");
  expect(row.run).toBe("run_auth_1");
  expect(settledNoticeCopy(row, { activeRun: "run_auth_1", working: true })).toEqual({
    title: "运行时认证失败，正在重试",
    body: "请检查这台机器上的登录状态或代理凭据。可停止当前任务，重新登录后再发送。",
  });
  expect(settledNoticeCopy(row, { activeRun: null, working: false })).toEqual({
    title: "运行时认证失败（重试已结束）",
    body: "请检查这台机器上的登录状态或代理凭据，重新登录后再发送。",
  });
  expect(settledNoticeCopy(row, { activeRun: "run_other_2", working: true })).toEqual({
    title: "运行时认证失败（重试已结束）",
    body: "请检查这台机器上的登录状态或代理凭据，重新登录后再发送。",
  });
});
