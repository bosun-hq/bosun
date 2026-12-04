import { expect, test } from "bun:test";
import { b64u } from "./b64.ts";
import { isPrivateDirectAddress, readDirectLanInventory } from "./direct-flow.ts";

test("direct discovery accepts only closed, canonical, pinned private origins", () => {
  const endpoint = (origin: string) => ({ origin, spkiSha256: b64u(new Uint8Array(32)) });
  const good = { v: 1 as const, enabled: true, endpoints: [endpoint("wss://192.168.1.2:1234"), endpoint("wss://[fd12::1]:1234")] };
  expect(readDirectLanInventory(good)).toEqual(good);
  for (const origin of ["ws://192.168.1.2:1234", "wss://example.invalid:1234", "wss://0.0.0.0:1234", "wss://8.8.8.8:1234",
    "wss://[::ffff:192.168.1.2]:1234", "wss://[fe80::1%25en0]:1234", "wss://192.168.1.2:1234/ws", "wss://192.168.1.2:1234?"]) {
    expect(readDirectLanInventory({ ...good, endpoints: [endpoint(origin)] })).toBeUndefined();
  }
  expect(readDirectLanInventory({ ...good, enabled: false })).toBeUndefined();
  expect(isPrivateDirectAddress("100.64.1.2")).toBe(true);
  expect(isPrivateDirectAddress("100.128.1.2")).toBe(false);
  expect(isPrivateDirectAddress("fe80::1")).toBe(true);
});
