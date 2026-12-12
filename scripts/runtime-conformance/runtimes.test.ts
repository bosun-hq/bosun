import { describe, expect, test } from "bun:test";
import { NEW_RUNTIME_IDS } from "../../apps/bosund/src/testing/fake-runtimes.ts";
import { runRuntimeConformance } from "./runtimes.ts";

describe("hermetic conformance kit for new runtimes", () => {
  test.each(NEW_RUNTIME_IDS)("%s passes dry conformance", async runtime => {
    const result = await runRuntimeConformance({ runtime, dry: true });
    expect(result).toMatchObject({
      runtime,
      dry: true,
      discovered: true,
      loginState: "logged_in",
      basicTurn: true,
      permissionCard: true,
      cancel: true,
      resume: true,
      pass: true,
    });
  }, 20_000);
});
