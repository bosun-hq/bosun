import { expect, test } from "bun:test";
import type { TaskPolicyRule } from "@bosun/protocol";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRegisteredTaskDirectory, parsePolicyRule } from "./incoming-task-policy.ts";

test("the wire policy validates the cap and bounded, unique allowlists", () => {
  const policy: TaskPolicyRule = { decision: "ask", maxMode: "approval_required", projects: ["prj_example"], runtimes: "all" };
  expect(parsePolicyRule({ ...policy })).toEqual(policy);
  expect(parsePolicyRule({ ...policy, maxMode: "full-access" })).toBeNull();
  expect(parsePolicyRule({ ...policy, projects: ["prj_example", "prj_example"] })).toBeNull();
  expect(parsePolicyRule({ ...policy, projects: ["../folder"] })).toBeNull();
  expect(parsePolicyRule({ ...policy, runtimes: "codex" })).toBeNull();
});

test("registration does not survive a directory being replaced by a symlink", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bosun-policy-")));
  try {
    const alias = join(dir, "alias");
    symlinkSync(dir, alias, "dir");
    expect(isRegisteredTaskDirectory(dir)).toBe(true);
    expect(isRegisteredTaskDirectory(alias)).toBe(false);
    expect(isRegisteredTaskDirectory(join(dir, "missing"))).toBe(false);
    expect(isRegisteredTaskDirectory("relative")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
