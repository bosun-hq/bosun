// The boundary invariant of the named local fences (protocol §8.8), watched through a test file's transactions: after
// every owned commit the names on disk are exactly the fences that hold.
import { afterEach, beforeEach, expect } from "bun:test";
import { heldFences, LOCAL_FENCES, presentFences } from "../local-fences.ts";
import { setTestBuild } from "./local-fences.ts";

export function watchFenceBoundary(): void {
  let violations: string[] = [];
  beforeEach(() => {
    violations = [];
    setTestBuild({ fences: LOCAL_FENCES, onBoundary: db => {
      const present = presentFences(db).map(row => row.name).sort().join();
      const held = heldFences(db).sort().join();
      if (present !== held) violations.push(`present [${present}] held [${held}]`);
    } });
  });
  afterEach(() => {
    setTestBuild(undefined);
    expect(violations).toEqual([]);
  });
}
