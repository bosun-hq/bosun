import { expect, test } from "bun:test";
import { computeBind } from "../../apps/bosund/src/adapters/bind";
import { approvalCommand, visibleApprovalText } from "../../apps/bosund/src/adapters/approval-display";
import { formatApprovalCommandDisplay, visibleApprovalCommandText } from "../../apps/client/src/data/approval-display";

test("restores real newlines unambiguously when old display text matches visibleApprovalText(rawShell)", () => {
  const raw = "cd /repo\ngit diff --stat\npython3 -c \"print('ok')\"";
  const legacyDisplay = { shell: visibleApprovalText(raw) };
  expect(legacyDisplay.shell).toContain("\\u{a}");

  expect(formatApprovalCommandDisplay(legacyDisplay, { shell: raw })).toBe(raw);
});

test("keeps literal \\u{a} in raw shell intact while restoring only true newlines", () => {
  const raw = "printf '%s\\n' '\\u{a}'\ngit status";
  const legacyDisplay = { shell: visibleApprovalText(raw) };

  expect(formatApprovalCommandDisplay(legacyDisplay, { shell: raw })).toBe("printf '%s\\n' '\\u{a}'\ngit status");
});

test("still escapes carriage returns, ANSI escapes, and bidi overrides when displaying newlines", () => {
  const raw = "echo safe\r\x1b[31mhidden\u202e\nnext line";
  const legacyDisplay = { shell: visibleApprovalText(raw) };

  const expected = "echo safe\\u{d}\\u{1b}[31mhidden\\u{202e}\nnext line";
  expect(visibleApprovalCommandText(raw)).toBe(expected);
  expect(formatApprovalCommandDisplay(legacyDisplay, { shell: raw })).toBe(expected);
  expect(approvalCommand({ shell: raw })).toEqual({ shell: expected });
});

test("never guesses when display text does not unambiguously match action.command", () => {
  expect(formatApprovalCommandDisplay({ shell: "first\\u{a}second" }, { shell: "different\ncommand" })).toBe("first\\u{a}second");
  expect(formatApprovalCommandDisplay({ shell: "first\\u{a}second" }, undefined)).toBe("first\\u{a}second");
});

test("new display formatting does not change cryptographic bind (bind hashes raw action only)", () => {
  const tuple = {
    request: "apr_1",
    type: "command" as const,
    action: { command: { shell: "cd /repo\ngit status" }, cwd: "/repo" },
    choices: ["approve_once", "decline"],
    scope: ["once"],
    native: null,
    runtimeGen: "gen_1",
  };
  const bindBefore = computeBind(tuple);
  const shown = formatApprovalCommandDisplay(approvalCommand({ shell: "cd /repo\ngit status" }), tuple.action.command);
  expect(shown).toBe("cd /repo\ngit status");
  expect(computeBind(tuple)).toBe(bindBefore);
});
