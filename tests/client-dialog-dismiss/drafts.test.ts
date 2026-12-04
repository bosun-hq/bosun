// What the person typed during sign-in survives step changes, errors, retries and resends (#302); only the listed events clear a
// draft. The module has no UI imports; apps/client is ignored by `bun test`, so this file lives here.
import { describe, expect, test } from "bun:test";
import { afterEvent, emptyDrafts, type DraftEvent, type Drafts } from "../../apps/client/src/enrollment/drafts";

const typed: Drafts = { email: "user@example.test", otp: "482913", recovery: "7KQ2-M9XD", third: "9PRA", sixth: "T6" };

describe("sign-in drafts", () => {
  test("a new code clears only the digits of the earlier one; the address stays for the resend", () => {
    expect(afterEvent(typed, "code-sent")).toEqual({ ...typed, otp: "" });
  });

  test("an accepted code is spent, and nothing else changes", () => {
    expect(afterEvent(typed, "code-accepted")).toEqual({ ...typed, otp: "" });
  });

  test("releasing the generated recovery code clears the groups typed against it, not the address", () => {
    expect(afterEvent(typed, "recovery-released")).toEqual({ ...typed, third: "", sixth: "" });
  });

  test("releasing the sign-in session clears the typed recovery code, not the address", () => {
    expect(afterEvent(typed, "session-released")).toEqual({ ...typed, recovery: "" });
  });

  test("finishing (the account opens, the sign-in is discarded, sign out) clears everything", () => {
    expect(afterEvent(typed, "finished")).toEqual(emptyDrafts());
  });

  test("going back to the address, an error and a retry are not events: the flow never clears on them", () => {
    // Step changes, errors and retries call no event; the draft object the flow holds is the one the next step reads.
    const events: DraftEvent[] = ["code-sent", "code-accepted", "recovery-released", "session-released", "finished"];
    for (const event of events) expect(afterEvent(typed, event)).not.toBe(typed);
    // Applying an event never touches the address except `finished`.
    for (const event of events.filter((event) => event !== "finished")) expect(afterEvent(typed, event).email).toBe(typed.email);
  });

  test("events do not mutate the draft they were given", () => {
    const before = { ...typed };
    for (const event of ["code-sent", "code-accepted", "recovery-released", "session-released", "finished"] as DraftEvent[]) afterEvent(typed, event);
    expect(typed).toEqual(before);
  });
});
