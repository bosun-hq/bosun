// The pure parts of the iPhone account pages: input checks, the digits' text, the countdown, the sheet's step. No UI.
import { expect, test } from "nsh/test";
import { sponsor } from "./src/enrollment/sponsor";
import {
  approvalStep, cleanGroup, expiryText, isEmail, recoveryText, relayHost, sasGroups, sasSpoken, secondsUntil,
} from "./src/ui/mobile/account/model";

test("an email address needs a name, an @ and a dotted host, and surrounding space is ignored", () => {
  expect(isEmail("user@example.test")).toBe(true);
  expect(isEmail("  user@example.test ")).toBe(true);
  for (const bad of ["", "demo", "demo@", "user@example", "us er@example.test", "@example.test"]) expect(isEmail(bad)).toBe(false);
});

test("the six digits are shown as two groups of three and spoken one by one", () => {
  expect(sasGroups("482913")).toBe("482 913");
  expect(sasGroups("12345")).toBe("12345");
  expect(sasSpoken("482913")).toBe("确认数字 4 8 2 9 1 3");
});

test("the recovery code is the eight groups joined with hyphens, and a group takes four letters or digits", () => {
  expect(recoveryText(["7KQ2", "M9XD"])).toBe("7KQ2-M9XD");
  expect(cleanGroup("3h-f8 xyz")).toBe("3hf8");
  expect(cleanGroup("")).toBe("");
});

test("the relay host is the address's host, or nothing for what is not an address", () => {
  expect(relayHost("wss://relay.example.test/ws")).toBe("relay.example.test");
  expect(relayHost("ws://127.0.0.1:8080/ws")).toBe("127.0.0.1:8080");
  expect(relayHost("not an address")).toBe("");
});

test("the expiry counts down in whole seconds and stops at zero", () => {
  expect(secondsUntil(10_000, 0)).toBe(10);
  expect(secondsUntil(10_000, 9_001)).toBe(1);
  expect(secondsUntil(10_000, 20_000)).toBe(0);
  expect(expiryText(292_000, 0)).toBe("请求将在 4:52 后过期");
  expect(expiryText(5_000, 0)).toBe("请求将在 0:05 后过期");
  expect(expiryText(0, 1_000)).toBe("请求将在 0:00 后过期");
});

test("the sheet's step follows the sponsor panel; no panel is an ended request, with its error if it failed", () => {
  expect(approvalStep({ kind: "approval" }, null)).toEqual({ kind: "connecting" });
  expect(approvalStep({ kind: "sas", sas: "482913", expiresAt: 9 }, null)).toEqual({ kind: "sas", sas: "482913", expiresAt: 9 });
  expect(approvalStep({ kind: "confirm-client", name: "MacBook Pro", platform: "macOS 16.1", device: "d" }, null))
    .toEqual({ kind: "client", name: "MacBook Pro", platform: "macOS 16.1", device: "d" });
  expect(approvalStep({ kind: "confirm-machine", name: "dev-vm", platform: "linux", idCode: ["K7Q2"] }, null))
    .toEqual({ kind: "machine", name: "dev-vm", platform: "linux", idCode: ["K7Q2"] });
  expect(approvalStep(null, null)).toEqual({ kind: "ended", error: null });
  expect(approvalStep(null, "expired")).toEqual({ kind: "ended", error: "expired" });
});

test("sponsor single-screen 3-choice SAS immediately aborts on first wrong tap and enters 5-minute cooldown", async () => {
  const confirmCalls: boolean[] = [];
  let closed = false;
  let notify: ((n: { id: string; expiresAt: number }) => void) | undefined;
  const flow = sponsor({
    subscribe(cb) { notify = cb; return () => {}; },
    async compare() {
      return {
        sas: "123456",
        expiresAt: Date.now() + 60_000,
        preview: { device: "dev_x", role: "client", name: "Test", platform: "linux", choices: ["123456", "234567", "345678"] },
        async confirm(match: boolean) { confirmCalls.push(match); },
        close() { closed = true; },
      };
    },
    async decline() {},
    async prepareMachine() { throw new Error("unused"); },
  }, false);
  notify!({ id: "req-1", expiresAt: Date.now() + 60_000 });
  flow.show("approval");
  flow.startComparison();
  for (let i = 0; i < 10 && flow.task.busy(); i++) await Promise.resolve();
  expect(flow.panel()?.kind).toBe("preview");
  flow.chooseSas("234567");
  for (let i = 0; i < 10 && flow.task.busy(); i++) await Promise.resolve();
  expect(closed).toBe(true);
  expect(confirmCalls).toEqual([false]);
  expect(flow.panel()).toBeNull();
  expect(flow.task.error()).toBe("mismatch");

  notify!({ id: "req-2", expiresAt: Date.now() + 60_000 });
  flow.show("approval");
  flow.startComparison();
  expect(flow.task.error()).toBe("rate_limited");
  flow.show(null);
});
