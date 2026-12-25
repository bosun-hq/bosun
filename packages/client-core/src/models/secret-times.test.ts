import { expect, test } from "bun:test";
import { secretEndText, secretEndsAt, secretLifetime, secretTimes } from "./secret-times.ts";
import type { SecretItem } from "../types.ts";

test("reads the times that the machine recorded", () => {
  expect(secretTimes({ ttl: 600, expiresAt: 5, deleteAt: 9, cancelReason: undefined }, "file")).toEqual({ ttlHours: 0.17, ttlSeconds: 600, expiresAt: 5, deleteAt: 9 });
  // The runtime keeps it, so nothing is deleted then.
  expect(secretTimes({ ttl: 7200, expiresAt: "soon", deleteAt: 9, cancelReason: "expired" }, "runtime_login")).toEqual({ ttlHours: 2, ttlSeconds: 7200, cancelReason: "expired" });
});

test("says how long a value stays", () => {
  expect(secretLifetime({ ttlHours: 2 })).toBe("2 小时后删除");
  expect(secretLifetime({ ttlHours: 0.17, ttlSeconds: 600 })).toBe("10 分钟后删除");
  expect(secretLifetime({ ttlHours: 1.52, ttlSeconds: 5475 })).toBe("1 小时 31 分 15 秒后删除");
});

test("a card ends when the request runs out or the value is deleted", () => {
  const item = (more: Partial<SecretItem>) => ({ state: "waiting", expiresAt: 5, deleteAt: 9, ...more }) as SecretItem;
  expect([item({}), item({ state: "saved" }), item({ state: "deleted" })].map(secretEndsAt)).toEqual([5, 9, undefined]);
  expect(secretEndText(item({ cancelReason: "runtime_switched" }), "cancelled")).toBe("运行时已切换。请让智能体重新请求。");
  expect(secretEndText(item({}), "cancelled")).toBe("请求已取消。");
});
