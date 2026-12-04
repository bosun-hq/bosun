import { expect, test } from "bun:test";
import { MessageBudget } from "./message-budget.ts";

test("denied account messages leave process capacity for other accounts", () => {
  const budget = new MessageBudget({ perSecond: 1, burst: 3 }, { perSecond: 2, burst: 1 });
  expect(budget.take("a", 0)).toBe(true);
  expect(budget.take("a", 0)).toBe(false);
  expect(budget.take("b", 0)).toBe(true);
  expect(budget.take(undefined, 0)).toBe(true);
  expect(budget.take("c", 0)).toBe(false);
  expect(budget.take("a", 1000)).toBe(true);
});

test("the bounded account history retains depleted buckets until fully replenished", () => {
  const budget = new MessageBudget({ perSecond: 10, burst: 10 }, { perSecond: 1, burst: 2 }, 1);
  expect(budget.take("a", 0)).toBe(true);
  expect(budget.take("a", 0)).toBe(true);
  budget.prune(1000);
  expect(budget.take("b", 1000)).toBe(false);
  expect(budget.take(undefined, 1000)).toBe(true);
  budget.prune(2000);
  expect(budget.take("b", 2000)).toBe(true);
});

test("a byte-rate refusal leaves the shared message allowance for another account", () => {
  const budget = new MessageBudget({ perSecond: 1, burst: 2 }, { perSecond: 1, burst: 2 }, 2,
    { perSecond: 500, burst: 1000 });
  expect(budget.take("noisy", 0, 950)).toBe(true);
  expect(budget.take("noisy", 0, 100)).toBe(false);
  expect(budget.take("quiet", 0, 950)).toBe(true);
  expect(budget.take("quiet", 0, 1)).toBe(false);
  expect(budget.take("noisy", 1000, 551)).toBe(false);
  expect(budget.take("quiet", 1000, 550)).toBe(true);
});
