import { expect, it } from "vitest";
import type { ThreadSummary } from "@bosun/client-core";
import { approvalPlace } from "./approval-place.ts";

it("names the project inside the thread's own folder, and gives the whole path anywhere else", () => {
  const location = { project: "pay", path: "/tmp/pay", machineName: "Mac mini" } as ThreadSummary["location"];
  expect(approvalPlace({ location }, "/tmp/pay")).toBe("pay");
  expect(approvalPlace({ location }, "/private/tmp/pay/src")).toBe("pay/src");
  expect(approvalPlace({ location }, "/tmp/pay-old")).toBe("/tmp/pay-old");
  expect(approvalPlace({ location }, "/etc")).toBe("/etc");
  const workspace = { id: "thr_1", branch: "bosun/fix" } as NonNullable<ThreadSummary["workspace"]>;
  expect(approvalPlace({ location, workspace }, "/Users/a/.bosun/worktrees/thr_1")).toBe("pay · bosun/fix");
  expect(approvalPlace({ location, workspace }, "/Users/a/.bosun/worktrees/thr_1/web")).toBe("pay · bosun/fix/web");
  expect(approvalPlace({ location, workspace }, "/Users/a/.bosun/worktrees/thr_12")).toBe("/Users/a/.bosun/worktrees/thr_12");
});
