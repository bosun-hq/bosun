import { expect, test } from "bun:test";
import { secretStrengthWarning } from "../../apps/client/src/data/secret-strength.ts";

test("warns about short and low-diversity broker secrets without returning their text", () => {
  expect(secretStrengthWarning("")).toBeNull();
  expect(secretStrengthWarning("qW3!bV9/sX0")).toBe("short");
  expect(secretStrengthWarning("qW3!bV9/sX0+")).toBeNull();
  expect(secretStrengthWarning("012345678901")).toBe("low_entropy");
  expect(secretStrengthWarning("passwordpassword")).toBe("low_entropy");
  expect(secretStrengthWarning("f6Vp8+XA_4kqE9")).toBeNull();
});
