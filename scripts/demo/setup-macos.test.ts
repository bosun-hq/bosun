import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoCheckout } from "./setup-macos";

test("the demo checkout rejects a redirected project or parent directory", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-demo-")));
  const root = join(home, "Desktop", "Bosun-demo");
  const project = join(root, "demo-project");
  try {
    mkdirSync(project, { recursive: true });
    expect(demoCheckout(home)).toBe(project);
    const outside = join(home, "outside");
    renameSync(root, outside);
    symlinkSync(outside, root);
    expect(() => demoCheckout(home)).toThrow("符号链接");

    rmSync(root);
    mkdirSync(root);
    symlinkSync(join(outside, "demo-project"), project);
    expect(() => demoCheckout(home)).toThrow("符号链接");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
