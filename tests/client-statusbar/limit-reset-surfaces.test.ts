import { expect, test } from "bun:test";
// The popover's limited line and the iPhone's repeated-reset rule, which both depend on the shared formatter.
import { limitedRowText, type StatusAccount } from "../../apps/client/src/data/status";
import { limitsView } from "../../apps/client/src/ui/mobile/usageLimitsModel";
import type { MachineQuota } from "../../apps/client/src/data/usage-quota";

const limitedAccount = (windowReset: number | null, limitedReset: number | null) => ({
  limited: limitedReset === null ? null : { window: "five_hour", resetAt: limitedReset, displayResetAt: limitedReset },
  windows: [{ window: "five_hour", lengthMin: 300, used: 1, resetAt: windowReset }],
}) as unknown as Pick<StatusAccount, "limited" | "windows">;

test("a limited line drops its time when a window row already dates the same reset, and keeps it otherwise", () => {
  const now = new Date(2026, 10, 25, 16, 25).getTime();
  const at = new Date(2026, 10, 25, 18, 0).getTime();
  expect(limitedRowText(limitedAccount(at, at), now)).toBe("已达上限");
  expect(limitedRowText(limitedAccount(null, at), now)).toBe("已达上限 · 18:00 重置");
  expect(limitedRowText(limitedAccount(at + 3_600_000, at), now)).toBe("已达上限 · 18:00 重置");
  expect(limitedRowText(limitedAccount(at, null), now)).toBe("已达上限 · 重置时间未知");
});

test("two weekly resets in one rounded minute but on opposite sides of the 24h threshold are both said", () => {
  const now = new Date(2026, 10, 25, 23, 59, 58).getTime();
  const weekly = { window: "weekly", remaining: 0.5, resetAt: new Date(2026, 10, 26, 23, 59, 55).getTime(), observedAt: now, limited: false };
  const model = { ...weekly, model: "Fable", resetAt: new Date(2026, 10, 27, 0, 0, 5).getTime() };
  const machine = { id: "m", name: "Mac mini", state: "reported", runtimes: [{ runtime: "Claude Code", accountCount: 1, login: "logged_in", windows: [], accounts: [{ id: "a", windows: [weekly, model] }] }] } as unknown as MachineQuota;
  const [section] = limitsView([machine], "connected", now).sections;
  const [first, second] = section!.blocks;
  expect(first!.reset).toContain("明天 23:59");
  expect(second!.reset).toContain("11月27日 周五 00:00");
});
