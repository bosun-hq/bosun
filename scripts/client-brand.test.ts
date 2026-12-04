import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// NSH only bundles files inside the app's directory (imports and symlinks out of it are refused),
// so apps/client keeps copies of the shared brand files. They must stay identical to assets/brand.
test("apps/client brand files match assets/brand", () => {
  for (const f of ["bosun-mark-small.svg", "app-icon-macos.svg"]) {
    expect(readFileSync(`apps/client/assets/brand/${f}`, "utf8")).toBe(readFileSync(`assets/brand/${f}`, "utf8"));
  }
});
