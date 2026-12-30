import { expect, test } from "bun:test";
import { noticeItem } from "./notices.ts";
import { daemonText, programErrorText, subtaskText, taskAttemptNumber, taskEndText } from "./daemon-text.ts";

test("says that something was cancelled in the user's language", () => {
  expect(daemonText("Cancelled")).toBe("已取消");
  expect(daemonText("cancelled")).toBe("已取消");
  expect(daemonText("Cancelled: cancelled")).toBe("已取消");
  expect(daemonText("Cancelled: Cancelled by user")).toBe("已由你取消");
  expect(daemonText("Cancelled: 换了方案")).toBe("已取消：换了方案");
});

test("a task that ended says why in Chinese and never shows a code", () => {
  expect(taskEndText("runtime_unavailable").text).toContain("没能启动");
  expect(taskEndText("reassigned")).toEqual({ text: "已经换成新的一次尝试。" });
  expect(taskEndText("Subtask cancelled (reassigned).")).toEqual({ text: "已经换成新的一次尝试。" });
  expect(taskEndText("Subtask cancelled (换了方案).")).toEqual({ text: "换了方案" });
  expect(taskEndText("Task failed: three consecutive failed starts.").text).toContain("连续三次没能启动");
  expect(taskEndText("some_new_code")).toEqual({ text: "任务没有完成，可以重试。", original: "some_new_code" });
  expect(taskEndText("Target ended task (Failed): some_new_code").text).toBe("任务没有完成，可以重试。");
  expect(taskEndText("Not logged in · Please run /login")).toEqual({
    text: "智能体还没有登录。请在那台机器上登录，再重试。", original: "Not logged in · Please run /login",
  });
});

test("the words of an agent stay as they are", () => {
  expect(taskEndText("Tests fail.")).toEqual({ text: "Tests fail." });
  expect(subtaskText("running", "cancelled")).toBe("已取消");
  expect(subtaskText("queued", "queue_full")).toContain("排队的任务太多");
  expect(subtaskText("done", "All checks green")).toBe("All checks green");
});

test("reads the number of an attempt", () => {
  expect(taskAttemptNumber("tsk_1.a2")).toBe(2);
  expect(taskAttemptNumber("tsk_1")).toBeUndefined();
});

test.each([
  ["Antigravity requires sign-in", "还没有登录"],
  ["Not logged in · Please run /login", "还没有登录"],
  ["Antigravity rejected the thought level", "没有接受所选的模型或思考强度"],
  ["There's an issue with the selected model (claude-opus-5-6). It may not exist or you may not have access to it.", "用不了所选的模型"],
  ["The model `gpt-x` does not exist or you do not have access to it.", "用不了所选的模型"],
  ["Prompt is too long", "对话太长"],
  ["Antigravity reached the output token limit", "回复太长"],
  ["Antigravity reached the request limit for one turn", "步骤太多"],
  ["Antigravity refused to continue", "拒绝继续"],
  ["API Error: 529 Overloaded", "很忙"],
  ["Selected model is at capacity. Please try a different model.", "很忙"],
  ["Resource has been exhausted (e.g. check quota).", "额度用完"],
  ["exceeded retry limit, last status: 429 Too Many Requests", "额度用完"],
  ["Provider request timed out", "等得太久"],
  ["Codex app-server disconnected before the turn ended", "连接断开"],
])("says what helps after %p", (raw, words) => {
  expect(programErrorText(raw)).toContain(words);
});

test("a grant that came too late says why", () => {
  const said = (text: string) => noticeItem("notice", "n", { code: "approval_outdated", level: "warning", text }, 1);
  expect(said("The file changed while the request waited. Try again.")).toMatchObject({ title: "批准没有生效，操作没有执行", body: expect.stringContaining("文件变了") });
  expect(said("Bosun policy denies this action.")).toMatchObject({ body: expect.stringContaining("规则不允许") });
});

test("does not guess at an error that it does not know", () => {
  for (const raw of ["Provider rejected the request", "model quoted 4290 tokens", "exit status 1"]) expect(programErrorText(raw)).toBeUndefined();
});
