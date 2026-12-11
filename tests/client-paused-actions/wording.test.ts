// What a card says about carried context and about an attempt that has not retired (protocol §8.8): delivery is stated
// only from the destination's own notice. The module has no UI imports; apps/client is ignored by `bun test`.
import { expect, test } from "bun:test";
import { abandonedText, deliveryText, retirementText } from "../../apps/client/src/data/paused-actions";

const notice = { entries: 5, dropped: 2, delivered: "block" };

test("delivery is stated from the notice, whatever the attempt's state", () => {
  for (const state of ["running", "done", "failed", "cancelled"] as const) {
    expect(deliveryText({ notice, carried: true, state })).toBe("上下文已送入（3 段，略去 2 段）");
    // A receipt supersedes "cannot be confirmed".
    expect(deliveryText({ notice, carried: true, state, deliveryUnconfirmed: true })).toBe("上下文已送入（3 段，略去 2 段）");
  }
  expect(deliveryText({ notice: { ...notice, delivered: "", dropped: 5 }, carried: true, state: "done" }))
    .toBe("上下文未送入：超出该运行时的预算");
});

test("without a notice a card never says the context arrived", () => {
  expect(deliveryText({ carried: true, state: "not_started" })).toBe("上下文未送入");
  expect(deliveryText({ carried: true, state: "failed", deliveryUnconfirmed: true }))
    .toBe("上下文是否送达无法确认；这次尝试可能已经执行过一部分。不会自动重发。");
  for (const state of ["blocked", "requested", "accepted", "running", "done", "failed", "cancelled"] as const) {
    expect(deliveryText({ carried: true, state })).toBe("上下文：待确认");
  }
  expect(deliveryText({ carried: false, state: "done" })).toBeUndefined();
});

const names: Record<string, string> = { dev_other: "Mac mini", dev_home: "MacBook" };
const text = (fields: Parameters<typeof retirementText>[0]) => retirementText(fields, "dev_home", id => names[id]!).join("");

test("each retirement state has its own text, and a stuck attempt on this machine offers no removal", () => {
  expect(text({ retirement: { attempt: "a1", target: "dev_other", proof: "awaited" } }))
    .toBe("原尝试仍在停止。请让 Mac mini 保持联网。如果这台机器再也无法回来，先把它从账号移除，再在这里放弃原尝试。");
  const local = text({ retirement: { attempt: "a1", target: "dev_home", proof: "awaited" } });
  expect(local).toContain("移除本机解决不了");
  expect(local).not.toContain("从账号移除，再在这里");
  expect(text({ retirement: { attempt: "a1", target: "dev_other", proof: "unobtainable" },
    giveUp: { attempt: "a1", target: "dev_other" } })).toBe("Mac mini 已从账号移除，无法确认原尝试是否停止。放弃原尝试后，任务才能继续。");
  expect(text({ giveUp: { attempt: "a1", target: "dev_other" } })).toBe("Mac mini 已从账号移除，无法确认这次尝试是否停止。");
  expect(text({ retirement: { attempt: "a1", proof: "unobtainable" } })).toContain("原尝试的记录已删除");
  expect(text({})).toBe("");
});

test("a given-up attempt that succeeded says its result is kept", () => {
  const abandoned = { attempt: "a1", target: "dev_other", at: 1 };
  const base = "已放弃原尝试（Mac mini，10:00）。没有确认它已停止，它之后的结果会被拒收。";
  expect(abandonedText(abandoned, "failed", "a1", id => names[id]!, "10:00")).toBe(base);
  expect(abandonedText(abandoned, "done", "a1", id => names[id]!, "10:00")).toBe(`${base}它已经交回的结果保留。`);
  // The card's state is that of a later attempt: the given-up one is only named.
  expect(abandonedText(abandoned, "done", "a2", id => names[id]!, "10:00")).toBe(base);
});
