import { expect, test } from "bun:test";
import { daemonText, subtaskText, taskAttemptNumber, taskEndText } from "./daemon-text.ts";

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
