import { expect, test } from "bun:test";
import { prDiffStats } from "./pr-diff.ts";

test.each(["rename", "copy"])("counts a metadata-only %s only when both path headers are present", (kind) => {
  const header = "diff --git a/old.ts b/new.ts\nsimilarity index 100%\n";
  const from = `${kind} from old.ts\n`;
  const to = `${kind} to new.ts\n`;
  expect(prDiffStats(header + from + to)).toEqual({ changedFiles: 1, additions: 0, deletions: 0 });
  expect(prDiffStats(header + from)).toBeUndefined();
  expect(prDiffStats(header + to)).toBeUndefined();
  expect(prDiffStats(header + from + from + to)).toBeUndefined();
  expect(prDiffStats(header + from + `${kind} to \n`)).toBeUndefined();
});
