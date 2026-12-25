import { describe, expect, it } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import {
  canRetryDelete, checkThreadDeleted, threadDeleteCommand, threadDeleteFailure, threadDeleteLines, threadMarkdown, ticketEdit, titleCounter, titleEdit,
} from "./thread-actions.ts";

const failed = (code: string) => threadDeleteFailure(new ProtocolError(code, "x"));

describe("thread actions", () => {
  it("counts a title in code points", () => {
    expect(titleEdit("  修复登录  ")).toEqual({ ok: true, title: "修复登录" });
    expect(titleEdit("   ")).toEqual({ ok: false, reason: "empty" });
    expect(titleEdit("🧭".repeat(200)).ok).toBe(true);
    expect(titleEdit("🧭".repeat(201))).toEqual({ ok: false, reason: "too_long" });
    expect(titleCounter("a".repeat(180))).toBeUndefined();
    expect(titleCounter("a".repeat(181))).toBe("181 / 200");
  });

  it("takes a ticket away with an empty field", () => {
    expect(ticketEdit(" BOS-412 ")).toEqual({ ok: true, ticket: "BOS-412" });
    expect(ticketEdit(" ")).toEqual({ ok: true, ticket: null });
    expect(ticketEdit("a\u0007b").ok).toBe(false);
    expect(ticketEdit("a".repeat(65)).ok).toBe(false);
  });

  it("calls a thread deleted only when its machine names it", () => {
    const { thread } = threadDeleteCommand("thr_a");
    expect(() => checkThreadDeleted({ disposition: "applied", thread }, "thr_a")).not.toThrow();
    for (const answer of [{}, { disposition: "queued", thread }, { disposition: "applied", thread: "thr_b" }]) {
      expect(() => checkThreadDeleted(answer, "thr_a")).toThrow();
    }
  });

  it("does not claim that nothing happened when there was no answer", () => {
    expect(["timeout", "delivery_unknown", "internal"].map(failed)).toEqual(["unknown", "unknown", "unknown"]);
    expect(threadDeleteFailure(new Error("x"))).toBe("unknown");
    expect(["target_offline", "busy", "unknown_thread", "not_client", "unsupported_op", "mailbox_full"].map(failed))
      .toEqual(["offline", "busy", "failed", "refused", "unsupported", "not_sent"]);
    expect(canRetryDelete("unknown")).toBe(true);
    expect(canRetryDelete("refused")).toBe(false);
  });

  it("says what stays", () => {
    const last = (kind: Parameters<typeof threadDeleteLines>[0]) => threadDeleteLines(kind).at(-1);
    expect(last({ imported: true, scratch: false })).toContain("原始会话不受影响");
    expect(last({ imported: false, scratch: true, scratchManaged: true })).toContain("机器设置里单独移除");
    expect(last({ imported: false, scratch: false })).toContain("项目文件夹");
  });

  it("writes a conversation as Markdown", () => {
    expect(threadMarkdown("标题", [{ kind: "user", md: "问" }, { kind: "tool" }, { kind: "assistant", md: " 答 " }, { kind: "assistant", md: " " }]))
      .toBe("# 标题\n\n## 用户\n\n问\n\n## 助手\n\n答");
  });
});
