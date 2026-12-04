import { expect, test } from "bun:test";
import { accountData } from "../../apps/client/src/enrollment/account-data";

test("account reads join verified membership with available machine names", () => {
  const url = "wss://relay.example.test/ws";
  const data = accountData(url, "reconnecting", [
    { device: "client", role: "client" },
    { device: "machine", role: "machine" },
    { device: "unnamed", role: "machine" },
    { device: "removed", role: "machine", revokedSeq: 9 },
  ], [
    { id: "client", name: "Incorrect client name" },
    { id: "machine", name: "Build machine" },
    { id: "unnamed", name: "unnamed" },
    { id: "removed", name: "Old name" },
    { id: "unknown", name: "Unverified member" },
  ]);
  expect(data).toEqual({
    relay: { url, connection: "reconnecting" },
    devices: [
      { id: "client", role: "client", revoked: false },
      { id: "machine", role: "machine", name: "Build machine", revoked: false },
      { id: "unnamed", role: "machine", revoked: false },
      { id: "removed", role: "machine", revoked: true },
    ],
    signInMethods: null,
    recoveryCodeStatus: "unknown",
  });
});

test("relay health uses the configured HTTP origin without sending credentials", async () => {
  const { provisioningRelay } = await import("../../apps/client/src/enrollment/provisioning-relay");
  const signal = new AbortController().signal;
  for (const [status, expected] of [[200, "ready"], [503, "unavailable"], [404, "unknown"]] as const) {
    const relay = provisioningRelay("wss://relay.example.test/ws", async (url, options) => {
      expect(url).toBe("https://relay.example.test/health");
      expect(options).toMatchObject({ credentials: "omit", redirect: "error" });
      return new Response("synthetic", { status });
    });
    expect(await relay.health(signal)).toBe(expected);
  }
});
