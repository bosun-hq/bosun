import { expect, test } from "bun:test";
import { join } from "node:path";
import { buildCommand, Keyring, openDiscovery } from "@bosun/identity";
import { MAX_TERMINAL_POLICY_TTL_MS, type TerminalPolicyMode } from "@bosun/protocol";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import { fixture, TestClient, until } from "../testing/e2e.ts";
import { readLocalTerminalPolicy, setLocalTerminalOverride } from "./policy.ts";

const inventory: DiscoveryInventory = {
  refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
  quotaSink: () => () => {}, accountFor: () => "terminal-policy-fixture",
};

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "signed terminal policy expires, compares revisions and replays across daemon restart",
  async () => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    const { client, machine } = f;
    const peer = new TestClient(f.peer, () => f.relay.port!, machine, client.list, true);
    const keys = new Keyring(f.account);
    keys.add(f.accountMaterial);
    const path = join(f.dir, "terminal-policy.json");
    let clock = Date.now();
    const options = {
      discovery: { name: "Terminal policy fixture", inventory },
      now: () => clock,
      terminalAccess: () => readLocalTerminalPolicy(path),
    };
    const setter = (mode: TerminalPolicyMode, ifRevision: number, expiresAt = clock + 1_000) =>
      ({ op: "terminal_policy_set", mode, ifRevision, expiresAt });
    try {
      const first = await f.bosund(options);
      client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
      const latest = () => {
        const row = client.inbox.findLast(message => message.t === "disc" && message.author === machine.device);
        return row && openDiscovery(row, { list: client.list, accountKeys: keys }).inventory;
      };
      await until(() => latest()?.terminalPolicy?.mode === "account", 3000, "default writer preference");
      expect(latest()?.terminalPolicy).toEqual({ mode: "account", revision: 0, localOverride: null });
      expect(client.inbox.filter(row => row.t === "disc").every(row => !("terminalPolicy" in row))).toBe(true);

      await peer.connect();
      expect(await peer.call(setter("disabled", 0))).toMatchObject({ outcome: "rejected", reason: "not_client" });
      expect(await client.call(setter("disabled", 0, clock))).toMatchObject({ outcome: "rejected", reason: "expired" });
      expect(await client.call(setter("disabled", 0, clock + MAX_TERMINAL_POLICY_TTL_MS + 1)))
        .toMatchObject({ outcome: "rejected", reason: "invalid" });
      expect(await client.call({ ...setter("disabled", 0), localOverride: "disabled" }))
        .toMatchObject({ outcome: "rejected", reason: "invalid" });

      setLocalTerminalOverride(path, "account", "account");
      await until(() => latest()?.terminalPolicy?.localOverride === "account", 3000, "local override while mode unchanged");
      const preference = setter("disabled", 0);
      const command = await client.call(preference);
      expect(command).toMatchObject({ outcome: "accepted", disposition: "applied" });
      await until(() => latest()?.terminalPolicy?.revision === 1, 3000, "saved terminal preference");
      expect(latest()?.terminalPolicy).toEqual({ mode: "disabled", revision: 1, localOverride: "account" });
      expect(await client.call(setter("account", 0))).toMatchObject({ outcome: "rejected", reason: "stale_revision" });

      await first.bosund.stop();
      clock += 2_000;
      const second = await f.bosund(options);
      // Bypass the relay's delivered-ID tombstone to exercise the writer's durable replay.
      const replay = buildCommand({ list: client.list, from: client.keys, to: machine.device, id: command.id, body: preference });
      await second.bosund.handleCommand({ ...replay });
      expect(second.store.ledger(client.keys.device, command.id)?.outcome).toBe("accepted:applied");
      expect(await client.call(setter("account", 1))).toMatchObject({ outcome: "accepted", disposition: "applied" });
      await until(() => latest()?.terminalPolicy?.revision === 2, 3000, "preference revision survives restart");
      expect(latest()?.terminalPolicy).toEqual({ mode: "account", revision: 2, localOverride: "account" });
    } finally {
      peer.disconnect();
      await f.cleanup();
    }
  },
  20_000,
);
