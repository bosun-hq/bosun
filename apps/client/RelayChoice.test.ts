import { expect, test } from "nsh/test";
import {
  changeRelay, readRelayChoice, relayEndpoint, RelayChangeFailure, saveRelayChoice,
} from "./src/enrollment/relay-choice";

const current = "wss://relay.example.test/ws";

test("a typed server address becomes a validated wss endpoint", () => {
  expect(relayEndpoint("relay.next.test")).toBe("wss://relay.next.test/ws");
  expect(relayEndpoint("  https://relay.next.test  ")).toBe("wss://relay.next.test/ws");
  expect(relayEndpoint("wss://relay.next.test:8443/ws")).toBe("wss://relay.next.test:8443/ws");
  expect(relayEndpoint("http://127.0.0.1:8080")).toBe("ws://127.0.0.1:8080/ws");
  expect(relayEndpoint("http://127.0.0.1:8080", false)).toBeNull();
  expect(relayEndpoint("https://relay.next.test", false)).toBe("wss://relay.next.test/ws");
  for (const bad of ["", "   ", "ws://relay.next.test", "http://relay.next.test", "ftp://relay.next.test",
    "wss://user:pass@relay.next.test", "wss://relay.next.test/ws?token=abc", "wss://relay.next.test/ws#x", "two words", "wss://"]) {
    expect(relayEndpoint(bad)).toBeNull();
  }
});

test("the relay choice is remembered as a validated endpoint and a bad stored value is ignored", async () => {
  const data = new Map<string, unknown>();
  const storage = {
    async getSetting(_account: null, key: string) { return data.get(key) ?? null; },
    async setSetting(_account: null, key: string, value: string | null) { data.set(key, value); },
  };
  expect(await readRelayChoice(storage)).toBeNull();
  await saveRelayChoice(storage, "wss://relay.next.test/ws");
  expect(await readRelayChoice(storage)).toBe("wss://relay.next.test/ws");
  data.set("relay-endpoint-v0", "ws://127.0.0.1:8080/ws");
  expect(await readRelayChoice(storage, false)).toBeNull();
  data.set("relay-endpoint-v0", "ws://plain.test/ws");
  expect(await readRelayChoice(storage)).toBeNull();
});

function harness(overrides: { state?: "ready" | "unavailable" | "unknown"; allowInsecureLoopback?: boolean; check?: () => Promise<never>; signOut?: () => Promise<void>; save?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  return {
    calls,
    run: (entered: string) => changeRelay({
      entered, current, allowInsecureLoopback: overrides.allowInsecureLoopback,
      async check(endpoint) { calls.push(`check ${endpoint}`); if (overrides.check) return overrides.check(); return overrides.state ?? "ready"; },
      async signOut() { calls.push("signOut"); await overrides.signOut?.(); },
      async save(endpoint) { calls.push(`save ${endpoint}`); await overrides.save?.(); },
      select(endpoint) { calls.push(`select ${endpoint}`); },
    }),
  };
}

test("changing relay checks the new relay, signs this device out, then remembers and selects it, in that order", async () => {
  const run = harness();
  await run.run("relay.next.test");
  expect(run.calls).toEqual([
    "check wss://relay.next.test/ws", "signOut", "save wss://relay.next.test/ws", "select wss://relay.next.test/ws",
  ]);
});

test("an invalid, identical or unreachable relay changes nothing and never signs out", async () => {
  for (const [entered, code, overrides] of [
    ["ws://plain.test", "invalid", {}],
    ["ws://127.0.0.1:8080", "invalid", { allowInsecureLoopback: false }],
    ["relay.example.test", "same", {}],
    ["relay.next.test", "unreachable", { state: "unavailable" as const }],
    ["relay.next.test", "unreachable", { state: "unknown" as const }],
    ["relay.next.test", "unreachable", { check: async (): Promise<never> => { throw new Error("secret-token-123"); } }],
    ["relay.next.test", "blocked", { check: async (): Promise<never> => { throw Object.assign(new Error("network request is not granted"), { code: "ERR_ACCESS_DENIED", permission: "network" }); } }],
  ] as const) {
    const run = harness(overrides);
    const failure = await run.run(entered).then(() => null, (error: unknown) => error);
    expect(failure instanceof RelayChangeFailure).toBe(true);
    expect((failure as RelayChangeFailure).code).toBe(code);
    expect((failure as RelayChangeFailure).message).not.toContain("secret");
    expect(run.calls.filter(call => !call.startsWith("check"))).toEqual([]);
  }
});

test("a failed sign-out keeps the old relay selected, and a failed save still selects the new one", async () => {
  const stuck = harness({ signOut: async () => { throw new Error("busy"); } });
  await expect(stuck.run("relay.next.test")).rejects.toThrow("busy");
  expect(stuck.calls).toEqual(["check wss://relay.next.test/ws", "signOut"]);
  const unsaved = harness({ save: async () => { throw new Error("disk"); } });
  await unsaved.run("relay.next.test");
  expect(unsaved.calls.at(-1)).toBe("select wss://relay.next.test/ws");
});
