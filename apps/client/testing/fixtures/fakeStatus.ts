import type { RuntimeSummary } from "@bosun/identity";
import type { StatusAccount } from "../../src/data/status";

const MINUTE = 60_000;

export function fakeStatusAccounts(now: number): StatusAccount[] {
  const resetAt = now + 95 * MINUTE;
  return [
    {
      account: "claude-1", runtime: "Claude Code", label: "账号 1", machines: ["mac-mini"],
      billing: "window", limited: null, updatedAt: now - MINUTE,
      windows: [
        { window: "five_hour", lengthMin: 300, used: 0.86, resetAt: now + 80 * MINUTE },
        { window: "weekly", lengthMin: 10080, used: 0.42, resetAt: resetAt + 4 * 1440 * MINUTE },
      ],
    },
    {
      account: "codex-1", runtime: "Codex", label: "账号 1", machines: ["dev-vm"],
      billing: "window", limited: { window: "primary", resetAt }, updatedAt: now - 2 * MINUTE,
      windows: [
        { window: "primary", lengthMin: 300, used: 1, resetAt },
        { window: "secondary", lengthMin: 10080, used: 0.64, resetAt: resetAt + 2 * 1440 * MINUTE },
      ],
      scheduledContinues: [{ threadId: "sync-st3", title: "整理工单回复", resumeAt: resetAt + MINUTE }],
    },
    {
      account: "codex-2", runtime: "Codex", label: "账号 2", machines: ["mbp"],
      billing: "window", limited: null, updatedAt: now - 120 * MINUTE, windows: [], stale: true,
    },
    {
      account: "dsh-1", runtime: "DSH", label: "DeepSeek", machines: ["dev-vm"],
      billing: "metered", limited: null, updatedAt: now - MINUTE, windows: [], spentToday: "¥3.20",
    },
  ];
}

/** The authenticated inventories paired with these synthetic account snapshots. */
export const statusInventory: RuntimeSummary[] = [
  { id: "claude", version: "2.1.0", login: "logged_in", accountCount: 1, limits: [] },
  { id: "codex", version: "0.172.0", login: "logged_in", accountCount: 1, limits: [] },
  { id: "dsh", version: null, login: "logged_in", accountCount: 1, limits: [], profiles: ["dsh_native_default"] },
];
