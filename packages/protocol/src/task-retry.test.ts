import { describe, expect, test } from "bun:test";
import { commandDigest } from "./envelopes.ts";
import { parseRetryAction, parseTaskClientCommand, parseTaskRetry, retryActionDigest, RETRY_ACTION_KEYS, type RetryAction } from "./task-orchestration.ts";

const text1 = "Run the unit tests in apps/client and report failures.";
const text2 = "Fix the flaky retry test.\nKeep the public API unchanged.";
const text3 = "Résumé the build log — summarize errors 📦";
const text4 = "Update the changelog for the 2.3 release.";
const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };

const r1: RetryAction = {
  v: 1, orchestrationVersion: 1, thread: "thr_parent01", task: "tsk_0001", from: "tsk_0001.a1", target: "dev_machineA",
  project: "prj_web", runtime: "claude", model: "opus", modelSource: "sent", workspace: "shared", base: null, returns: null,
  text: "DPl8qRmpjuqvmQqergYerDdQolwrBhOH6hfqg5PZ29E", attachments: [], refs: [], dependencies: [], peers: [],
  includeResults: false,
};
const r2: RetryAction = {
  ...r1, task: "tsk_0002", from: "tsk_0002.a3", target: "dev_machineB", project: "prj_api", runtime: "codex", model: "gpt-5.4",
  workspace: "worktree", base: "0123456789abcdef0123456789abcdef01234567", returns: "RSijx5xKruJCox5YY2Zlf46aPxHMjSywQNm_Yasbu2M",
  text: "z14CpDhxqQ_1ahv26BYPRxll2wkoLEPHDyc2iiDy_9s",
};
const r3: RetryAction = {
  ...r1, thread: "thr_parent02", task: "tsk_0003", from: "tsk_0003.a2", project: "prj_docs", runtime: "dsh", model: "default",
  workspace: "worktree", base: "a".repeat(64), text: "WXrAZNNc8SWBbIBEoqp_YsGnnoCWSgGjiZWp5UpKwBw",
};
const r4: RetryAction = {
  ...r1, task: "tsk_0004", from: "tsk_0004.a1", model: "default", modelSource: "default", workspace: "worktree",
  base: "89abcdef0123456789abcdef0123456789abcdef", text: "20eWU3XID1Xx1mFkG8UvV530s9TUOnHjPp4vJx-ameE",
};

describe("retry action vectors", () => {
  test("text and schema digests", () => {
    expect(commandDigest(text1)).toBe("DPl8qRmpjuqvmQqergYerDdQolwrBhOH6hfqg5PZ29E");
    expect(commandDigest(text2)).toBe("z14CpDhxqQ_1ahv26BYPRxll2wkoLEPHDyc2iiDy_9s");
    expect(commandDigest(text3)).toBe("WXrAZNNc8SWBbIBEoqp_YsGnnoCWSgGjiZWp5UpKwBw");
    expect(commandDigest(text4)).toBe("20eWU3XID1Xx1mFkG8UvV530s9TUOnHjPp4vJx-ameE");
    expect(commandDigest(schema)).toBe("RSijx5xKruJCox5YY2Zlf46aPxHMjSywQNm_Yasbu2M");
  });

  test.each([
    ["R1", r1, "-Tb2YenDKGTcvOA5piSqc5F_hk2qKVQN3GXge8aoo3U"],
    ["R2", r2, "fvIjGoq6yBdxk5KgLZK3aEuFwYXj6REZAWzpN-5UsFQ"],
    ["R3", r3, "u3ErnRVVzgLWUuBEeAj2HYhoKnKICTAeuNACCb2Mt8A"],
    ["R4", r4, "jwHrbRWCY7BQZNolgaT31ZQewb0hVpk6vmOXa8gnSOE"],
  ] as const)("%s parses and digests to its published action", (_name, action, digest) => {
    expect(Object.keys(action)).toHaveLength(19);
    expect(parseRetryAction(JSON.parse(JSON.stringify(action)))).toEqual(action);
    expect(retryActionDigest(parseRetryAction(action))).toBe(digest);
    expect(retryActionDigest(action)).toBe(commandDigest(action));
  });

  test("negative and property fixtures", () => {
    const { base: _base, ...withoutBase } = r1;
    expect(commandDigest(withoutBase)).toBe("YYTTXxixK4imEkWPFchhu-TdKpAPa5OczSNewNTM2YQ");
    expect(() => parseRetryAction(withoutBase)).toThrow();
    const { modelSource: _source, ...withoutSource } = r1;
    expect(commandDigest(withoutSource)).toBe("03W_VuYu1HRbD3M2VUHhuMDKcqeWb-B4NLtzKV1Ip3U");
    expect(() => parseRetryAction(withoutSource)).toThrow();
    expect(retryActionDigest({ ...r4, modelSource: "sent" })).toBe("Os3npW6K2ca4ZzstBqFfn57V_PR9HWMQoauCMzg43Fk");
    const reversed = Object.fromEntries(Object.entries(r1).reverse());
    expect(Object.keys(reversed)[0]).toBe("includeResults");
    expect(retryActionDigest(parseRetryAction(reversed))).toBe("-Tb2YenDKGTcvOA5piSqc5F_hk2qKVQN3GXge8aoo3U");
    expect(commandDigest(reversed)).toBe("-Tb2YenDKGTcvOA5piSqc5F_hk2qKVQN3GXge8aoo3U");
  });
});

describe("strict parsers", () => {
  test("every key is required and no other key is accepted", () => {
    for (const key of RETRY_ACTION_KEYS) {
      const { [key]: _dropped, ...rest } = r1;
      expect(() => parseRetryAction(rest)).toThrow();
    }
    expect(() => parseRetryAction({ ...r1, extra: null })).toThrow();
    expect(() => parseRetryAction({ ...r1, base: undefined })).toThrow();
  });

  test.each([
    ["absent-versus-null substitution", { returns: undefined }],
    ["a shared workspace with a base", { base: "0123456789abcdef0123456789abcdef01234567" }],
    ["a worktree without a base", { workspace: "worktree" }],
    ["an abbreviated base", { workspace: "worktree", base: "0123456" }],
    ["an uppercase base", { workspace: "worktree", base: "0123456789ABCDEF0123456789ABCDEF01234567" }],
    ["an empty model", { model: "" }],
    ["a model selector source", { modelSource: "resolved" }],
    ["a mismatched attempt", { from: "tsk_other.a1" }],
    ["a text that is not a digest", { text: text1 }],
    ["a non-empty input list", { refs: [{ ref: "ref_1" }] }],
    ["results included", { includeResults: true }],
    ["another action version", { v: 2 }],
    ["another orchestration version", { orchestrationVersion: 2 }],
    ["an invalid thread", { thread: "thr parent" }],
  ])("rejects %s", (_name, change) => {
    expect(() => parseRetryAction({ ...r1, ...change })).toThrow();
  });

  test("card retry is closed and bounded", () => {
    const retry = { used: 1, limit: 3, mode: "auto_edit", action: r1 };
    expect(parseTaskRetry(retry)).toEqual(retry as never);
    expect(() => parseTaskRetry({ ...retry, used: 3 })).toThrow();
    expect(() => parseTaskRetry({ ...retry, limit: 4 })).toThrow();
    expect(() => parseTaskRetry({ ...retry, mode: "auto" })).toThrow();
    expect(() => parseTaskRetry({ ...retry, action: { ...r1, model: "" } })).toThrow();
    expect(() => parseTaskRetry({ ...retry, extra: true })).toThrow();
  });

  test("the task_retry command is closed after the checkpoint is removed", () => {
    const command = { op: "task_retry", thread: "thr_parent01", task: "tsk_0001", attempt: "tsk_0001.a1",
      action: retryActionDigest(r1), mode: "approval_required", origin: "user" };
    expect(parseTaskClientCommand(command)).toEqual(command as never);
    expect(() => parseTaskClientCommand({ ...command, ckpt: {} })).toThrow();
    expect(() => parseTaskClientCommand({ ...command, mode: "auto" })).toThrow();
    expect(() => parseTaskClientCommand({ ...command, action: "short" })).toThrow();
    expect(() => parseTaskClientCommand({ ...command, origin: "agent" })).toThrow();
    const { mode: _mode, ...withoutMode } = command;
    expect(() => parseTaskClientCommand(withoutMode)).toThrow();
  });
});
