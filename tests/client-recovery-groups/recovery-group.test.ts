import { describe, expect, test } from "bun:test";
import { recoveryGroupInput } from "../../apps/client/src/enrollment/recovery-group";

const CODE = "3HF8-9PRA-K2M4-ZX7Q-T0BN-T6WC-88RD-VV1E";

describe("recoveryGroupInput", () => {
  test("ASCII letters and digits are kept as typed, at most four", () => {
    expect(recoveryGroupInput("9PRA", 3)).toBe("9PRA");
    expect(recoveryGroupInput("9pra", 3)).toBe("9pra");
    expect(recoveryGroupInput("9P", 6)).toBe("9P");
    expect(recoveryGroupInput("9PRAX", 3)).toBe("9PRA");
    expect(recoveryGroupInput("", 3)).toBe("");
  });

  test("full-width letters and digits from an input method become ASCII", () => {
    expect(recoveryGroupInput("９ＰＲＡ", 3)).toBe("9PRA");
    expect(recoveryGroupInput("ｔ６ｗｃ", 6)).toBe("t6wc");
    expect(recoveryGroupInput("９Ｐ－ＲＡ", 3)).toBe("9PRA");
    expect(recoveryGroupInput("　T6WC　", 6)).toBe("T6WC");
  });

  test("spaces, dashes and other separators are dropped", () => {
    expect(recoveryGroupInput(" 9P RA ", 3)).toBe("9PRA");
    expect(recoveryGroupInput("9P-RA", 3)).toBe("9PRA");
    expect(recoveryGroupInput("9P—RA\n", 3)).toBe("9PRA");
    // Characters an input method may commit that are not letters or digits never count.
    expect(recoveryGroupInput("九PRA", 3)).toBe("PRA");
    expect(recoveryGroupInput("3h-f8 xyz", 1)).toBe("3hf8");
  });

  test("the whole recovery code pasted gives the field's own group", () => {
    expect(recoveryGroupInput(CODE, 3)).toBe("K2M4");
    expect(recoveryGroupInput(CODE, 6)).toBe("T6WC");
    expect(recoveryGroupInput(` ${CODE.toLowerCase()}\n`, 6)).toBe("t6wc");
    expect(recoveryGroupInput(CODE.replaceAll("-", " "), 3)).toBe("K2M4");
    expect(recoveryGroupInput(CODE.replaceAll("-", "\n"), 6)).toBe("T6WC");
    expect(recoveryGroupInput(CODE.replaceAll("-", ""), 6)).toBe("T6WC");
    // Full-width, as an input method or a document may carry it.
    const wide = [...CODE].map((c) => c === "-" ? "－" : String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join("");
    expect(recoveryGroupInput(wide, 3)).toBe("K2M4");
    // A code with the account prefix (`B1-<account>-…`): the groups are its last eight.
    expect(recoveryGroupInput(`B1-7QK2M9XW-${CODE}`, 6)).toBe("T6WC");
  });

  test("part of a code is not mistaken for the whole one", () => {
    expect(recoveryGroupInput("9PRA-T6WC", 6)).toBe("9PRA");
    expect(recoveryGroupInput(CODE.split("-").slice(0, 7).join("-"), 6)).toBe("3HF8");
  });

  test("cleaning is idempotent, so cleaning again on submit changes nothing", () => {
    for (const input of ["９ＰＲＡ", " 9P RA ", CODE, "9P", "t6wc"]) {
      const once = recoveryGroupInput(input, 6);
      expect(recoveryGroupInput(once, 6)).toBe(once);
    }
  });
});
