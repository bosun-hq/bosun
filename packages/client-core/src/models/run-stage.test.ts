import { afterEach, expect, test } from "bun:test";
import { runStage, runStageText } from "../index.ts";
import { closeSessions, createAccountHarness, until } from "../live-session-account.fixture.ts";

afterEach(closeSessions);

test("the stage of a run follows its records and its live text", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.thread(h.thread) !== undefined);
  const snapshot = () => session.thread(h.thread)!;
  const stage = async (expected: string) => {
    await until(() => snapshot().summary.running && runStage(snapshot()) === expected);
  };
  h.publish({ item: "u1", kind: "user_message", data: { text: "go" } });
  h.publish({ item: "run_1", kind: "run", status: "running", data: { starting: true } });
  await stage("starting");
  h.publish({ item: "run_1", kind: "run", status: "running", data: { starting: false } });
  await stage("thinking");
  expect(snapshot().summary.starting).toBeUndefined();
  h.publish({ item: "t1", kind: "command", status: "running", data: { command: "ls" } });
  await stage("tool");
  h.publish({ item: "t1", kind: "command", status: "completed", data: { command: "ls" } });
  await stage("thinking");
  h.delta("a1", 0, "Hi");
  await stage("replying");
  h.publish({ item: "run_1", kind: "run", status: "completed", data: {} });
  await until(() => !snapshot().summary.running);
  expect(runStageText("starting", "Codex")).toBe("正在启动 Codex…");
});
