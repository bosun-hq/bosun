// Pure unit tests for secret lifetime formatting (#982).
// apps/client is ignored by `bun test` (bunfig.toml), so this file lives here where CI collects it.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { formatSecretLifetime, projectSecret } from "../../apps/client/src/data/secrets";

const WRITER = "dev_abcdefghijklmnopqrstuvwxyz";

function secretRecord(ttlSec: number): RecordBody {
  const now = 1_760_000_000_000;
  return {
    item: `itm_sec_${ttlSec}`,
    kind: "secret_request",
    status: "waiting",
    ts: now,
    data: {
      target: WRITER,
      label: "Staging API token",
      reason: "Test short-lived secret copy",
      ttlSec,
      expiresAt: now + 600_000,
      request: `sec_${ttlSec}`,
      bind: `bind_${ttlSec}`,
      runtimeGen: "gen_fixture",
      consumer: { kind: "http", host: "api.example.test" },
      login: null,
    },
  };
}

describe("formatSecretLifetime", () => {
  test("formats sub-minute lifetimes in seconds", () => {
    expect(formatSecretLifetime({ ttlHours: 1 / 3600, ttlSeconds: 1 })).toBe("1 秒后删除");
    expect(formatSecretLifetime({ ttlHours: 45 / 3600, ttlSeconds: 45 })).toBe("45 秒后删除");
    expect(formatSecretLifetime({ ttlHours: 45 / 3600 })).toBe("45 秒后删除");
    expect(formatSecretLifetime({ ttlHours: 59 / 3600 })).toBe("59 秒后删除");
  });

  test("formats exact minutes under one hour cleanly", () => {
    expect(formatSecretLifetime({ ttlHours: 60 / 3600, ttlSeconds: 60 })).toBe("1 分钟后删除");
    expect(formatSecretLifetime({ ttlHours: 60 / 3600 })).toBe("1 分钟后删除");
    expect(formatSecretLifetime({ ttlHours: 0.5, ttlSeconds: 1800 })).toBe("30 分钟后删除");
    expect(formatSecretLifetime({ ttlHours: 0.5 })).toBe("30 分钟后删除");
  });

  test("formats mixed minutes and seconds under one hour without floating-point noise", () => {
    // Reproduction from #982: 75 / 3600 === 0.020833333333333332
    expect(formatSecretLifetime({ ttlHours: 75 / 3600, ttlSeconds: 75 })).toBe("1 分 15 秒后删除");
    expect(formatSecretLifetime({ ttlHours: 75 / 3600 })).toBe("1 分 15 秒后删除");
    expect(formatSecretLifetime({ ttlHours: 90 / 3600 })).toBe("1 分 30 秒后删除");
    expect(formatSecretLifetime({ ttlHours: 3599 / 3600 })).toBe("59 分 59 秒后删除");
  });

  test("formats lifetimes of one hour or more cleanly, including fractional hours", () => {
    expect(formatSecretLifetime({ ttlHours: 1, ttlSeconds: 3600 })).toBe("1 小时后删除");
    expect(formatSecretLifetime({ ttlHours: 1 })).toBe("1 小时后删除");
    expect(formatSecretLifetime({ ttlHours: 1.5, ttlSeconds: 5400 })).toBe("1 小时 30 分钟后删除");
    expect(formatSecretLifetime({ ttlHours: 1.5 })).toBe("1 小时 30 分钟后删除");
    expect(formatSecretLifetime({ ttlHours: 4 / 3 })).toBe("1 小时 20 分钟后删除");
    expect(formatSecretLifetime({ ttlHours: 3605 / 3600, ttlSeconds: 3605 })).toBe("1 小时 5 秒后删除");
    expect(formatSecretLifetime({ ttlHours: 3675 / 3600, ttlSeconds: 3675 })).toBe("1 小时 1 分 15 秒后删除");
    expect(formatSecretLifetime({ ttlHours: 24, ttlSeconds: 86400 })).toBe("24 小时后删除");
    expect(formatSecretLifetime({ ttlHours: 24 })).toBe("24 小时后删除");
  });

  test("handles tiny and invalid lifetimes defensively", () => {
    expect(formatSecretLifetime({ ttlHours: 0.0001 })).toBe("1 秒后删除");
    expect(formatSecretLifetime({ ttlHours: 0 })).toBe("到期后删除");
    expect(formatSecretLifetime({ ttlHours: -1 })).toBe("到期后删除");
    expect(formatSecretLifetime({ ttlHours: Number.NaN })).toBe("到期后删除");
  });

  test("projectSecret preserves exact ttlSeconds from wire ttlSec", () => {
    const cases: [number, string][] = [
      [45, "45 秒后删除"],
      [60, "1 分钟后删除"],
      [75, "1 分 15 秒后删除"],
      [1800, "30 分钟后删除"],
      [3600, "1 小时后删除"],
      [5400, "1 小时 30 分钟后删除"],
      [86400, "24 小时后删除"],
    ];
    for (const [ttlSec, expected] of cases) {
      const projected = projectSecret(secretRecord(ttlSec), { writer: WRITER, runtime: "Claude Code" }, 1_760_000_000_000);
      expect(projected).toBeDefined();
      expect(projected!.ttlSeconds).toBe(ttlSec);
      expect(projected!.ttlHours).toBe(ttlSec / 3600);
      expect(formatSecretLifetime(projected!)).toBe(expected);
    }
  });
});
