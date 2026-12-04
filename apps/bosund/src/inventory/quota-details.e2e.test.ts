import { expect, test } from "bun:test";
import { buildCommand, Keyring, openDiscovery } from "@bosun/identity";
import { CODEX_RESET_CREDIT_DETAILS } from "@bosun/protocol";
import { fixture, TestClient, until } from "../testing/e2e.ts";
import type { DiscoveryInventory } from "./discovery.ts";
import type { RuntimeInventory } from "./types.ts";

const local = "acct_" + "a".repeat(26);
const differentAccount = "acct_" + "b".repeat(26);
const title = "Private fixture reset credit";

test("Codex reset credits are read on demand, privately sealed, and replayed without another read", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  let now = Date.now();
  let reads = 0;
  let detailAccount = local;
  let detailGate: Promise<void> | undefined;
  let finishDetail: (() => void) | undefined;
  const runtime = (): RuntimeInventory => ({ id: "codex", name: "Codex", installed: true, path: null,
    version: "0.172.0", login: "logged_in", accounts: [{ id: local, runtime: "codex", plan: "pro", method: "chatgpt" }],
    health: { ok: true, checkedAt: now, failure: null } });
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => [runtime()], inventory: () => [runtime()], rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: runtime => runtime === "codex" ? local : "unknown",
    runtimeQuota: () => ({ codex: { account: local, observedAt: now, plan: "pro", ordinaryUsageAllowed: false,
      spendControlReached: false, paidCredits: { hasCredits: true, unlimited: false, balance: "28.5" }, resetCreditCount: 2, access: "paid_only" } }),
    readCodexResetCreditDetails: async expectedLocalAccount => {
      expect(expectedLocalAccount).toBe(local);
      reads++;
      await detailGate;
      const expiresAt = now + 120_000;
      return { account: detailAccount, observedAt: now, availableCount: 2, earliestExpiryAt: expiresAt,
        credits: [{ title, expiresAt }, { title: null, expiresAt: null }], complete: true };
    },
  };
  try {
    const keys = new Keyring(f.account);
    keys.add(f.accountMaterial);
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    const { bosund, store } = await f.bosund({ discovery: { name: "Quota fixture", inventory }, now: () => now });
    const latest = () => f.client.inbox.findLast(row => row.t === "disc" && row.author === f.machine.device);
    const current = () => {
      const envelope = latest();
      return envelope && openDiscovery(envelope, { list: f.client.list, accountKeys: keys }).inventory;
    };
    await until(() => !!current()?.runtimeQuota?.codex, 3000, "quota discovery");
    const discovery = current()!;
    expect(discovery.runtimeQuotaV1).toBe(true);
    expect(discovery.runtimeQuota?.codex).toMatchObject({ resetCreditCount: 2, access: "paid_only" });
    expect(JSON.stringify(latest())).not.toContain("paid_only");
    expect(JSON.stringify(discovery)).not.toContain(title);
    expect(reads).toBe(0);
    const account = discovery.runtimeQuota!.codex!.account;
    const body = { op: CODEX_RESET_CREDIT_DETAILS, account, expiresAt: now + 30_000 };
    expect(await f.client.call({ ...body, account: "use_" + "c".repeat(26) })).toMatchObject({ reason: "unavailable" });
    expect(await f.client.call({ ...body, expiresAt: now })).toMatchObject({ reason: "expired" });
    await peer.connect();
    expect(await peer.call(body)).toMatchObject({ reason: "not_client" });
    expect(reads).toBe(0);

    const reply = await f.client.call(body);
    expect(reply).toMatchObject({ outcome: "accepted", disposition: "applied", codexResetCredits: {
      account, observedAt: now, availableCount: 2, earliestExpiryAt: now + 120_000, complete: true,
      credits: [{ title, expiresAt: now + 120_000 }, { title: null, expiresAt: null }],
    } });
    const saved = store.ledger(f.client.keys.device, reply.id);
    expect(saved?.result).toBeTruthy();
    expect(saved?.result).not.toContain(title);
    expect(JSON.stringify(f.logs)).not.toContain(title);
    expect(JSON.stringify(peer.inbox)).not.toContain(saved?.resultId!);
    expect(await f.client.call(body)).toMatchObject({ reason: "busy" });

    const replay = buildCommand({ list: f.client.list, from: f.client.keys, to: f.machine.device, id: reply.id, body });
    await bosund.handleCommand({ ...replay });
    expect(store.ledger(f.client.keys.device, reply.id)?.result).toBe(saved?.result);
    expect(reads).toBe(1);

    now += 15_000;
    detailAccount = differentAccount;
    expect(await f.client.call({ ...body, expiresAt: now + 30_000 })).toMatchObject({ reason: "unavailable" });
    expect(reads).toBe(2);

    now += 15_000;
    detailAccount = local;
    const gate = Promise.withResolvers<void>();
    detailGate = gate.promise;
    finishDetail = gate.resolve;
    const expiring = await f.client.command({ ...body, expiresAt: now + 500 });
    await until(() => reads === 3, 3000, "detail lookup admission");
    now += 501;
    gate.resolve();
    expect(await f.client.result(expiring)).toMatchObject({ outcome: "rejected", reason: "expired" });
  } finally {
    finishDetail?.();
    peer.disconnect();
    await f.cleanup();
  }
});
