import { expect, test } from "nsh/test";
import { enrollmentProblem } from "./src/enrollment/adapter";

test("store contention gets its own enrollment message", () => {
  expect(enrollmentProblem(new Error("native call failed: STORE_BUSY")).code).toBe("store_busy");
});

test("Keychain locks and pending opens retain their enrollment handling", () => {
  expect(enrollmentProblem(new Error("STORE_CREDENTIAL_LOCKED")).code).toBe("store_locked");
  expect(enrollmentProblem(new Error("STORE_OPENING")).code).toBe("store_locked");
});
