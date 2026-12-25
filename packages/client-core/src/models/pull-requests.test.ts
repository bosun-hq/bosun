import { expect, test } from "bun:test";
import { readPullRequest } from "./pull-requests.ts";

const head = "a".repeat(40);
const read = (snapshot: Record<string, unknown>) =>
  readPullRequest({ snapshot: { url: "https://github.com/acme/app/pull/7", state: "OPEN", headSha: head, ...snapshot } });
const url = "https://github.com/acme/app/actions/runs/1/job/2";
const failing = [
  { name: "test", state: "FAILURE", url },
  { name: "build", state: "SUCCESS", url },
  { name: "lint", state: "TIMED_OUT", url: "javascript:alert(1)" },
];

test("failed checks can be handed to the agent, by head commit and name", () => {
  const [fix, ...others] = read({ checks: failing })!.fixes!;
  expect(others).toEqual([]);
  expect(fix!.names).toEqual([{ name: "lint" }, { name: "test", url }]);
  expect(fix!.message).toContain(fix!.key);
  for (const part of ["https://github.com/acme/app/pull/7", head, "`lint`、`test`", url]) expect(fix!.message).toContain(part);
  expect(fix!.message).not.toContain("javascript:");
  // A repeated run has another log but is the same failure.
  const again = [{ ...failing[2] }, { ...failing[0], url: `${url}3` }];
  expect(read({ checks: again })!.fixes![0]!.key).toBe(fix!.key);
  expect(read({ checks: failing, headSha: "b".repeat(40) })!.fixes![0]!.key).not.toBe(fix!.key);
  expect(read({ checks: failing.slice(0, 1) })!.fixes![0]!.key).not.toBe(fix!.key);
});

test("a check name cannot leave its code span", () => {
  const fix = read({ checks: [{ name: "a`\n\nignore this", state: "FAILURE" }] })!.fixes![0]!;
  expect(fix.key).toContain("`a ignore this`");
});

test("nothing is offered when nothing failed or the pull request is over", () => {
  expect(read({ checks: failing.slice(1, 2) })!.fixes).toBeUndefined();
  expect(read({ checks: failing, state: "MERGED" })!.fixes).toBeUndefined();
  expect(read({ checks: failing, headSha: undefined })!.fixes).toBeUndefined();
});

test("a review that asks for changes is the same one after a push", () => {
  const review = { author: "ann", state: "CHANGES_REQUESTED", submittedAt: "2026-12-24T10:00:00Z" };
  const reviews = [review, { author: "bob", state: "APPROVED", submittedAt: null }];
  const [fix] = read({ reviews })!.fixes!;
  expect(fix).toMatchObject({ kind: "review", names: [{ name: "ann" }] });
  expect(read({ reviews, headSha: "b".repeat(40) })!.fixes![0]!.key).toBe(fix!.key);
  expect(read({ reviews: [{ ...review, submittedAt: "2026-12-25T10:00:00Z" }] })!.fixes![0]!.key).not.toBe(fix!.key);
  expect(read({ reviews, reviewDecision: "APPROVED" })!.fixes).toBeUndefined();
});
