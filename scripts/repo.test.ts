import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

test("public project documentation exists", () => {
  for (const file of ["README.md", "CONTRIBUTING.md", "LICENSE", "docs/protocol.md"]) {
    expect(existsSync(file)).toBe(true);
  }
});
