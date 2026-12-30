import { expect, test } from "bun:test";
import type { RuntimeSummary } from "@bosun/identity";

import { choiceProblem, choiceProblemText, runtimeCatalogs, tightestWindow, unreadRuntimes } from "./runtime-visibility.ts";

type Row = Pick<RuntimeSummary, "limits" | "quotaGroups">;
const window = (remaining: number | null, limited = false) => ({ window: "weekly", remaining, limited, resetAt: Date.now() + 60_000 });
const left = (account: unknown[], ...models: unknown[][]) =>
  tightestWindow({ limits: account, quotaGroups: models.map((windows, i) => ({ id: `g${i}`, label: "", windows })) } as unknown as Row);

test("a model group at its limit does not hide what the others have left", () => {
  expect(left([window(0.6), window(0.8)], [window(0, true)])).toEqual({ remaining: 0.6, limited: false });
  expect(left([window(0.6)], [window(0, true)], [window(0.3)])).toEqual({ remaining: 0.3, limited: false });
  // Another window of the group at its limit does not count either.
  expect(left([window(0.6)], [window(null, true), window(0.1)])).toEqual({ remaining: 0.6, limited: false });
  expect(left([window(0, true)], [window(0, true)])).toEqual({ remaining: 0, limited: true });
  expect(left([])).toBeNull();
});

test("only an agent whose sign-in could not be read is offered to be checked again", () => {
  const agent = (id: string, more: object) => ({ id, version: "1", login: "logged_in", healthy: true, limits: [], ...more });
  const machine = {
    runtimes: [
      agent("claude", {}),
      agent("codex", { login: "unknown", loginProbeFailed: true }),
      agent("agy", { healthy: false }),
      agent("opencode", { login: "logged_out" }),
    ],
  } as unknown as Parameters<typeof unreadRuntimes>[0];
  expect(unreadRuntimes(machine).map(row => row.id)).toEqual(["codex", "agy"]);
  expect(unreadRuntimes({ ...machine!, disabledRuntimes: ["codex"] }).map(row => row.id)).toEqual(["agy"]);
  expect(unreadRuntimes(null)).toEqual([]);
});

test("says what keeps a picked agent or model from running", () => {
  const codex = { id: "codex", version: "1", login: "logged_in", healthy: true, limits: [], models: [{ id: "gpt-5.5", label: "GPT-5.5" }] };
  const problem = (more: object, choice: { runtimeId: string; model?: string } = { runtimeId: "codex", model: "gpt-5.5" }) =>
    choiceProblem({ runtimes: [codex], ...more } as unknown as Parameters<typeof choiceProblem>[0], choice as Parameters<typeof choiceProblem>[1]);
  expect(problem({})).toBeNull();
  expect(problem({ runtimes: [] })).toBe("unread");
  expect(problem({ disabledRuntimes: ["codex"] })).toBe("disabled");
  expect(problem({ runtimes: [{ ...codex, enabled: false }] })).toBe("disabled");
  expect(problem({}, { runtimeId: "claude" })).toBe("missing");
  expect(problem({ runtimes: [{ ...codex, installed: false }] })).toBe("missing");
  expect(problem({ runtimes: [{ ...codex, login: "logged_out" }] })).toBe("signed_out");
  expect(problem({}, { runtimeId: "codex", model: "gpt-4" })).toBe("model_gone");
  // A list that has not arrived says nothing, and neither does a sign-in that could not be read.
  expect(problem({ runtimes: [{ ...codex, models: [] }] }, { runtimeId: "codex", model: "gpt-4" })).toBeNull();
  expect(problem({ runtimes: [{ ...codex, login: "unknown", loginProbeFailed: true }] })).toBeNull();
  expect(choiceProblemText("model_gone", { runtimeId: "codex", model: "gpt-4" }, "mini")).toBe("mini 上的 Codex 已经没有模型 gpt-4。请重新选择模型。");
});

test("a model that the runtime did not list says so in the person's language", () => {
  const [catalog] = runtimeCatalogs({ runtimes: [{ id: "claude", version: "1", login: "logged_in", healthy: true, limits: [], models: [
    { id: "claude-opus-5-6", label: "Opus 5.6", description: "Not listed by this Claude Code. Your account may not have it." },
  ] }] } as never);
  expect(catalog!.models[0]!.description).toStartWith("这台机器上的 Claude Code 没有列出它");
});
