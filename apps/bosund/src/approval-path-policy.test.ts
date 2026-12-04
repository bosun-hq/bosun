import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalPathMatches, classifyApprovalPath } from "./approval-path-policy.ts";

test("classifies lexical and physical project paths independently", () => {
  const directory = mkdtempSync(join(tmpdir(), "bosun-approval-path-"));
  const root = join(directory, "project");
  try {
    mkdirSync(join(root, ".git"), { recursive: true });
    symlinkSync(".git", join(root, "alias"));
    symlinkSync(directory, join(root, "escape"));
    symlinkSync("missing", join(root, "dangling"));
    expect(classifyApprovalPath(root, "./alias//hooks/new")).toEqual({
      lexical: "alias/hooks/new",
      canonical: ".git/hooks/new",
      resolved: true,
      outsideProject: false,
      protectedPath: true,
      regularFileOrNew: true,
    });
    expect(classifyApprovalPath(root, "escape/new")).toEqual({
      lexical: "escape/new",
      resolved: true,
      outsideProject: true,
      protectedPath: false,
    });
    expect(classifyApprovalPath(root, "dangling/new").canonical).toBeUndefined();
    expect(classifyApprovalPath(root, "../other").outsideProject).toBe(true);
    expect(classifyApprovalPath(root, "alias/../new").canonical).toBeUndefined();
    expect(classifyApprovalPath(root, ".git").regularFileOrNew).toBe(false);

    const config = join(root, "custom/config");
    symlinkSync("custom", join(root, "configuration"));
    mkdirSync(join(root, "custom"));
    expect(classifyApprovalPath(root, "configuration/config", [config]).protectedPath).toBe(true);
    expect(classifyApprovalPath(root, "configuration/config-copy", [config]).protectedPath).toBe(false);
    expect(classifyApprovalPath(root, "nested/.CoDeX/settings").protectedPath).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("matches segment globs and Unicode equivalents while keeping allow case-sensitive", () => {
  expect(approvalPathMatches("src/**/café.?", "src/cafe\u0301.c", "allow")).toBe(true);
  expect(approvalPathMatches("src/**/café.?", "src/one/two/café.c", "deny")).toBe(true);
  expect(approvalPathMatches("src/*", "src/one/café.c", "deny")).toBe(false);
  expect(approvalPathMatches("../src/**", "src/café.c", "deny")).toBe(false);
  expect(approvalPathMatches("SRC/**", "src/café.c", "allow")).toBe(false);
  expect(approvalPathMatches("SRC/**", "src/café.c", "deny")).toBe(process.platform === "darwin");
  expect(approvalPathMatches("SRC/**", "src/café.c", "ask")).toBe(process.platform === "darwin");
});
