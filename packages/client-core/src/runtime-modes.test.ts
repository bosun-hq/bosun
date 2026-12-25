import { expect, test } from "bun:test";
import { modeCeiling, permissionModesUpTo, startingMode } from "./models/runtime-visibility.ts";

test("Antigravity starts in 自动编辑 where the machine runs it so, and with approval on an older machine", () => {
  const current = { permissionCap: "full_access", permissionCaps: { claude: "full_access", agy: "auto_edit" } } as const;
  const older = { permissionCap: "full_access", permissionCaps: { claude: "full_access" } } as const;
  expect(startingMode(current, "agy")).toBe("auto_edit");
  expect(startingMode(current, "agy", "full_access")).toBe("auto_edit");
  expect(startingMode(current, "agy", "read_only")).toBe("approval_required");
  expect([modeCeiling(older, "agy"), startingMode(older, "agy"), startingMode(undefined, "agy")])
    .toEqual(["approval_required", "approval_required", "approval_required"]);
  expect([startingMode(older, "claude"), startingMode(older, "codex", "full_access"), startingMode(older, "claude", "read_only")])
    .toEqual(["auto_edit", "full_access", "read_only"]);
});

test("Antigravity can't be kept to reading", () => {
  expect(permissionModesUpTo("auto_edit", "agy")).toEqual(["approval_required", "auto_edit"]);
  expect(permissionModesUpTo("auto_edit", "claude")).toEqual(["read_only", "approval_required", "auto_edit"]);
});
