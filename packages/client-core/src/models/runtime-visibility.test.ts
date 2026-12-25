import { expect, test } from "bun:test";
import type { RuntimeSummary } from "@bosun/identity";

import { tightestWindow, unreadRuntimes } from "./runtime-visibility.ts";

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
