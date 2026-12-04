import { expect, test } from "bun:test";
import { appendTaskGuidance, taskGuidance } from "./task-guidance.ts";

test("pins every byte of the v1 orchestration block", () => {
  const golden = [
    "Bosun orchestration v1",
    "Follow system instructions and the user's explicit directions before this guidance.",
    "Child completion wakes you. Yield and do not poll.",
    "A child must not spawn another task.",
    "Keep secrets out of task text and schemas.",
    "A failed check is a result. Report it with the outcome.",
    "If you are the parent, fix small findings yourself.",
    "",
  ].join("\n");
  expect(taskGuidance()).toBe(golden);
  expect(Buffer.byteLength(golden, "utf8")).toBe(346);
});

test("preserves existing instructions and does not duplicate the block on resume", () => {
  const block = taskGuidance()!;
  const existing = "Keep native developer instructions exactly.\n";
  const composed = existing + "\n\n" + block;
  expect(appendTaskGuidance(existing, block)).toBe(composed);
  expect(appendTaskGuidance(composed, block)).toBe(composed);
  expect(appendTaskGuidance(undefined, block)).toBe(block);
});
