import { expect, test } from "bun:test";
import { canonicalBytes, PairChannel, pairingSessionId, pairSas, pairShareCommitment, startCPace } from "@bosun/crypto";
import { b64u, ProtocolError } from "@bosun/protocol";
import {
  addEntry, commitThreadKey, committedAccountKey, createDevice, createQrCode, createWordCode, DeviceList, deviceFromSecrets, deviceSigner,
  formatPairQr, type GrantEnvelope, joinRequest, keyCommit, keyEntry, MemoryRendezvous, newKey, newThread, openGrant,
  type PairLink, type PairMode, type PairResult, parsePairQr, parsePairWords, prepareFirstDevice, restoreAccount, runPairJoiner,
  revokeEntry, runPairSponsor, type SponsorOptions,
} from "./index.ts";
import { account, ACTIVE, ACCOUNT_KEY, fixtureEntries, mac, mini, phone } from "./fixture.ts";
import { pairingContext } from "./pairing.ts";

const relay = "wss://relay.example/ws";
const deadline = () => AbortSignal.timeout(5000);

function invitationClaims() {
  const claimed = new Set<string>();
  return (id: string) => {
    if (claimed.has(id)) return false;
    claimed.add(id);
    return true;
  };
}

async function fixture(role: "client" | "machine" = "machine") {
  const { entries } = fixtureEntries();
  const sponsorList = DeviceList.verify(entries.slice(0, ACTIVE), { account: account.account });
  const stored = DeviceList.verify(sponsorList.entries, { account: account.account });
  const transport = new MemoryRendezvous();
  const code = createQrCode(relay);
  const rv = b64u(code.rv);
  const signal = deadline();
  const joiner = createDevice(role);
  const from = await transport.open(rv, signal);
  const to = await transport.join(rv, signal);
  const thread = newThread(account.account, mini.device);
  const keys = [committedAccountKey(account.account, ACCOUNT_KEY), commitThreadKey(newKey(thread.thread), thread, mini)];
  const grants: GrantEnvelope[] = [];
  const writes: PairResult[] = [];
  const mode = { kind: "code", code } satisfies PairMode;
  const sponsorOpts = {
    signal, mode, device: phone, link: to, list: sponsorList, keys: () => keys, claimInvitation: invitationClaims(),
    fetchList: async () => stored.entries, append: async (entry) => { stored.append(entry); },
    grant: async (grant) => { grants.push(grant); },
    confirm: ({ name, platform }) => name === "new device" && platform === "linux",
  } satisfies SponsorOptions;
  const joinerOpts = {
    mode, signal, device: joiner, link: from, name: "new device", platform: "linux", claimInvitation: invitationClaims(),
    fetchList: async () => stored.entries as readonly unknown[],
    persist: (record: PairResult) => { writes.push(record); },
  };
  return { code, rv, transport, signal, joiner, sponsorList, stored, keys, grants, writes, sponsorOpts, joinerOpts };
}

test("first device prepares a verified genesis and checks one recovery-code group", () => {
  const first = prepareFirstDevice();
  expect(DeviceList.verify([first.genesis], { account: first.keys.account }).active("client")[0]?.device).toBe(first.device.device);
  expect(restoreAccount(first.recoveryCode).account).toBe(first.keys.account);
  expect(first.confirmGroup("????")).toBeFalse();
  expect(first.confirmGroup(first.recoveryCode.split("-")[first.confirmationGroup - 1]!)).toBeTrue();
  expect(first.confirmGroup(first.recoveryCode.split("-")[first.confirmationGroup - 1]!)).toBeFalse();
});

test("QR round trips and six BIP-39 indexes carry separate rendezvous and big-endian secret bits", () => {
  const now = Date.now();
  const code = createQrCode(relay, now + 300_000);
  const uri = formatPairQr(code);
  expect(parsePairQr(uri, now)).toEqual({ ...code, expiresAt: Math.floor(code.expiresAt / 1000) * 1000 });
  expect(() => parsePairQr(uri + "&s=other", now)).toThrow();
  expect(() => parsePairQr(uri, code.expiresAt)).toThrow("expired");
  const text = "  ZOO zoo zoo zoo zoo zoo ";
  const words = parsePairWords(text, relay);
  expect(new TextDecoder().decode(words.rv)).toBe("w4194303");
  expect([...words.secret]).toEqual([15, 255, 255, 255, 255, 255]);
  expect(() => parsePairWords("zoo ".repeat(5) + "invalidword", relay)).toThrow();
});

for (const role of ["machine", "client"] as const) {
  test(`pairs a ${role}, stores the trusted checkpoint and grants only eligible keys`, async () => {
    const f = await fixture(role);
    const [sponsored, joined] = await Promise.all([runPairSponsor(f.sponsorOpts), runPairJoiner(f.joinerOpts)]);
    expect(joined.ckpt).toEqual(sponsored);
    expect(joined.list.get(f.joiner.device)?.role).toBe(role);
    expect(f.writes).toEqual([joined]);
    const scopes = f.grants.map((grant) => openGrant(grant, { list: joined.list, reader: f.joiner }).scope);
    expect(scopes).toEqual(role === "machine" ? [f.keys[0]!.scope] : f.keys.map((key) => key.scope));
  });
}

test("a wrong code burns the rendezvous even when the correct secret is retried", async () => {
  const f = await fixture();
  const bad = f.code.secret.slice();
  bad[0]! ^= 1;
  const [sponsor, joiner] = await Promise.allSettled([
    runPairSponsor({ ...f.sponsorOpts, mode: { kind: "code", code: { ...f.code, secret: bad } } }),
    runPairJoiner(f.joinerOpts),
  ]);
  expect(sponsor.status).toBe("rejected");
  expect(joiner).toMatchObject({ status: "rejected", reason: { code: "pair_auth" } });
  expect(f.stored.head?.seq).toBe(ACTIVE);
  await expect(f.transport.open(f.rv, f.signal)).rejects.toMatchObject({ code: "rv_busy" });
  await expect(f.transport.join(f.rv, f.signal)).rejects.toMatchObject({ code: "rv_busy" });
});

test("a tampered CPace share is rejected before a device can be added", async () => {
  const f = await fixture();
  const link = { ...f.joinerOpts.link, send: () => f.joinerOpts.link.send(new Uint8Array(32)) };
  const result = await Promise.allSettled([runPairSponsor(f.sponsorOpts), runPairJoiner({ ...f.joinerOpts, link })]);
  expect(result[0]).toMatchObject({ status: "rejected", reason: { code: "bad_share" } });
  expect(f.stored.head?.seq).toBe(ACTIVE);
});

const sasMode = (f: Awaited<ReturnType<typeof fixture>>) =>
  ({ kind: "sas", relay, rv: f.code.rv, account: account.account, joiner: f.joiner.device, expiresAt: f.code.expiresAt } as const);

test("SAS displays matching digits and waits for both local decisions before sending the request", async () => {
  const f = await fixture("client");
  const mode = sasMode(f);
  const sponsorDigits = Promise.withResolvers<string>();
  const joinerDigits = Promise.withResolvers<string>();
  const confirmed = Promise.withResolvers<boolean>();
  const offerSent = Promise.withResolvers<void>();
  let fromSponsor = 0, fromJoiner = 0;
  const a = f.sponsorOpts.link;
  const b = f.joinerOpts.link;
  const result = Promise.all([
    runPairSponsor({ ...f.sponsorOpts, mode, compareSas: (digits) => { sponsorDigits.resolve(digits); return true; },
      link: { ...a, send(bytes) { a.send(bytes); if (++fromSponsor === 2) offerSent.resolve(); } } }),
    runPairJoiner({ ...f.joinerOpts, mode, compareSas: (digits) => { joinerDigits.resolve(digits); return confirmed.promise; },
      link: { ...b, send(bytes) { fromJoiner++; b.send(bytes); } } }),
  ]);
  const [compared, displayed] = await Promise.all([sponsorDigits.promise, joinerDigits.promise, offerSent.promise]);
  expect(compared).toBe(displayed);
  expect(displayed).toMatch(/^\d{6}$/);
  expect(fromJoiner).toBe(2); // Commitment and reveal only.
  expect(f.stored.head?.seq).toBe(ACTIVE);
  confirmed.resolve(true);
  await result;
  expect(f.writes).toHaveLength(1);
});

for (const declining of ["sponsor", "joiner"] as const) {
  test(`SAS decline by the ${declining} aborts both prompts without appending`, async () => {
    const f = await fixture("client");
    const mode = sasMode(f);
    const pending = new Promise<boolean>(() => {});
    const results = await Promise.allSettled([
      runPairSponsor({
        ...f.sponsorOpts, mode,
        compareSas: () => declining === "sponsor" ? false : pending,
        confirm: () => { throw new Error("must not ask for approval"); },
      }),
      runPairJoiner({ ...f.joinerOpts, mode, compareSas: () => declining === "joiner" ? false : pending }),
    ]);
    for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { code: "declined" } });
    expect(f.stored.head?.seq).toBe(ACTIVE);
    expect(f.writes).toHaveLength(0);
  });
}

test("Bosun remote pairing modes use fixed CPace transcript vectors", () => {
  const rv = Uint8Array.from({ length: 16 }, (_, i) => i);
  const relay = "wss://RELAY.example:443/ws";
  const secret = Uint8Array.from({ length: 32 }, (_, i) => i);
  const modes = [
    { kind: "code", code: { relay, rv, secret } },
    { kind: "sas", relay, rv, account: "acc_" + "a".repeat(26), joiner: "dev_" + "b".repeat(26), expiresAt: 1 },
    { kind: "sponsor_invite", relay, rv },
  ] as const;
  // The code and SAS vectors were independently calculated using libsodium Ristretto255.
  const vectors = [
    "23e04d79722f18aaecfaef7fe236282f88543e5f4570d918a7b594502e1eacdd44c88dc5815389e6d312790c7af4a4ce9b31f02c834eae052333f7c6a8ff70d6",
    "5affa7da55a3617b8925e8df703ac1739376a861052beb18f8ed764f8bc785682cd00fba9af27dec4aa97de9d1a5a8947f17d3c37f57307d0c7561e057702ec6",
    "27d9f83046caec1b97cb67a5efcc6d69c90d226cda55e04bae82da282ea6ebfdbeaa4b81ebcc0e32826f40fb91c1bd40dc88e000be2563c7de779346c84a534b",
  ];
  for (const [i, mode] of modes.entries()) {
    const ci = pairingContext(mode);
    const sid = pairingSessionId(rv);
    const prs = mode.kind === "code" ? secret : new Uint8Array();
    const a = startCPace("initiator", prs, ci, sid, { scalar: 5n });
    const b = startCPace("responder", prs, ci, sid, { scalar: 13n });
    const isk = a.finish(b.share);
    expect(Buffer.from(isk).toString("hex")).toBe(vectors[i]!);
    expect(b.finish(a.share)).toEqual(isk);
    if (mode.kind === "sas") expect(pairSas(isk)).toBe("304908");
    if (mode.kind === "sponsor_invite") expect(pairSas(isk)).toBe("739767");
  }
});

for (const field of ["account", "joiner", "relay", "rv"] as const) {
  test(`SAS rejects a mismatched ${field} in the encrypted transcript`, async () => {
    const f = await fixture("client");
    const mode = sasMode(f);
    const alternate = { account: prepareFirstDevice().keys.account, joiner: mac.device, relay: "wss://other.example", rv: new Uint8Array(16) };
    const sponsorMode = field === "account" ? mode : { ...mode, [field]: alternate[field] };
    const joinerMode = field === "account" ? { ...mode, account: alternate.account } : mode;
    const [sponsor, joiner] = await Promise.allSettled([
      runPairSponsor({ ...f.sponsorOpts, mode: sponsorMode, compareSas: () => true }),
      runPairJoiner({ ...f.joinerOpts, mode: joinerMode, compareSas: () => true }),
    ]);
    expect(sponsor.status).toBe("rejected");
    expect(joiner).toMatchObject({ status: "rejected", reason: { code: "pair_auth" } });
    expect(f.stored.head?.seq).toBe(ACTIVE);
  });
}

test("SAS sponsor rejects a valid signed join request from a different device on the same channel", async () => {
  const f = await fixture("client");
  const mode = sasMode(f);
  const impostor = createDevice("client");
  const link = f.joinerOpts.link;
  const attempt = runPairSponsor({
    ...f.sponsorOpts, mode, compareSas: () => true,
    confirm: () => { throw new Error("must not request approval for an unannounced device"); },
  });
  const result = Promise.allSettled([attempt]);
  const cpace = startCPace("initiator", new Uint8Array(), pairingContext(mode), pairingSessionId(mode.rv));
  link.send(pairShareCommitment(cpace.share));
  const peer = await link.receive(f.signal);
  const channel = new PairChannel(cpace.finish(peer), "joiner");
  try {
    link.send(cpace.share);
    const offer = JSON.parse(new TextDecoder().decode(channel.open(await link.receive(f.signal))));
    expect(offer.ckpt).toEqual(f.sponsorList.checkpoint());
    link.send(channel.seal(canonicalBytes({
      t: "join_request", account: mode.account, ...joinRequest(impostor, mode.account), name: "Private name", platform: "macos",
    })));
    expect((await result)[0]).toMatchObject({ status: "rejected", reason: { code: "wrong_device" } });
    expect(f.stored.head?.seq).toBe(ACTIVE);
  } finally {
    channel.close();
    link.close();
  }
});

test("SAS rejects a reveal that differs from the joiner's commitment", async () => {
  const f = await fixture("client");
  const mode = sasMode(f);
  let sent = 0;
  const link: PairLink = { ...f.joinerOpts.link, send: (bytes) => {
    f.joinerOpts.link.send(++sent === 2 ? new Uint8Array(32).fill(12) : bytes);
  } };
  const [sponsor] = await Promise.allSettled([
    runPairSponsor({ ...f.sponsorOpts, mode, compareSas: () => true }),
    runPairJoiner({ ...f.joinerOpts, mode, link }),
  ]);
  expect(sponsor).toMatchObject({ status: "rejected", reason: { code: "bad_share" } });
  expect(f.stored.head?.seq).toBe(ACTIVE);
});

test("an invalid SAS responder share never elicits the joiner's reveal", async () => {
  const f = await fixture("client");
  const sent: Uint8Array[] = [];
  const link: PairLink = {
    send: (bytes) => { sent.push(bytes); },
    receive: async () => new Uint8Array(32),
    close: () => {},
  };
  try {
    await expect(runPairJoiner({ ...f.joinerOpts, mode: sasMode(f), link })).rejects.toMatchObject({ code: "bad_share" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(32);
  } finally { f.joinerOpts.link.close(); }
});

test("a signed request with a low-order box key is refused before approval and append", async () => {
  const f = await fixture();
  const joiner = { ...f.joiner, box: { ...f.joiner.box, publicKey: new Uint8Array(32) } };
  const results = await Promise.allSettled([
    runPairSponsor({ ...f.sponsorOpts, confirm: () => { throw new Error("must not ask for approval"); } }),
    runPairJoiner({ ...f.joinerOpts, device: joiner }),
  ]);
  for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { code: "bad_box_key" } });
  expect(f.stored.head?.seq).toBe(ACTIVE);
  expect(f.writes).toHaveLength(0);
});

test("a relay-substituted device key in an otherwise valid signed list is caught by pair_done", async () => {
  const f = await fixture();
  const wrong = deviceFromSecrets("machine", f.joiner.sign.seed, new Uint8Array(32).fill(8));
  const substituted = addEntry(f.stored, deviceSigner(phone), joinRequest(wrong, account.account), Date.now());
  const substitutedList = [...f.stored.entries, substituted];
  expect(DeviceList.verify(substitutedList, { account: account.account }).isActive(f.joiner.device)).toBeTrue();
  const [, joined] = await Promise.allSettled([
    runPairSponsor(f.sponsorOpts),
    runPairJoiner({ ...f.joinerOpts, fetchList: async () => substitutedList }),
  ]);
  expect(joined).toMatchObject({ status: "rejected", reason: { code: "fork" } });
  expect(f.writes).toHaveLength(0);
});

test("local pairing scoped to another staging account stops before sharing the machine identity", async () => {
  const f = await fixture();
  f.joinerOpts.link.close();
  const link: PairLink = {
    send() { throw new Error("a mismatched local offer must not receive a join request"); },
    receive: async () => new TextEncoder().encode(JSON.stringify({
      t: "pair_offer", account: account.account, ckpt: f.stored.checkpoint(), relay,
    })),
    close() {},
  };
  await expect(runPairJoiner({ ...f.joinerOpts, mode: { kind: "local", account: `acc_${"z".repeat(26)}`, relay }, link }))
    .rejects.toMatchObject({ code: "wrong_account" });
  expect(f.writes).toHaveLength(0);
});

for (const scenario of ["offer_fork", "late_add", "wrong_box", "wrong_role", "revoked"] as const) {
  test(`pair bootstrap rejects a signed list with ${scenario} before persistence`, async () => {
    const f = await fixture();
    f.joinerOpts.link.close();
    const prior = f.stored.checkpoint();
    const wrongDevice = deviceFromSecrets(scenario === "wrong_role" ? "client" : "machine",
      f.joiner.sign.seed, scenario === "wrong_box" ? new Uint8Array(32).fill(8) : f.joiner.box.secretKey);
    f.stored.append(addEntry(f.stored, deviceSigner(phone), joinRequest(wrongDevice, account.account), Date.now()));
    const done = f.stored.checkpoint();
    if (scenario === "revoked") f.stored.append(revokeEntry(f.stored, deviceSigner(mac), f.joiner.device, Date.now()));
    const fork = DeviceList.verify(f.stored.entries.slice(0, prior.seq - 1), { account: account.account });
    fork.append(revokeEntry(fork, deviceSigner(phone), mini.device, Date.now()));
    const messages = [
      { t: "pair_offer", account: account.account, ckpt: scenario === "offer_fork" ? fork.checkpoint() : prior, relay },
      { t: "pair_done", account: account.account, ckpt: scenario === "late_add" ? prior : done },
    ];
    let closed = false;
    const link: PairLink = {
      send() {},
      receive: async () => new TextEncoder().encode(JSON.stringify(messages.shift())),
      close: () => { closed = true; },
    };
    const code = { offer_fork: "fork", late_add: "bad_add", wrong_box: "bad_add", wrong_role: "not_machine", revoked: "revoked_device" };
    await expect(runPairJoiner({
      ...f.joinerOpts, mode: { kind: "local" }, link,
      fetchList: async () => {
        expect(closed).toBeTrue();
        return f.stored.entries;
      },
    })).rejects.toMatchObject({ code: code[scenario] });
    expect(f.writes).toHaveLength(0);
  });
}

test("an exact prior add can be retried through a fresh invitation and a different sponsor", async () => {
  const f = await fixture();
  const original = f.sponsorOpts.link;
  let sent = 0;
  const [sponsor, joiner] = await Promise.allSettled([
    runPairSponsor({ ...f.sponsorOpts, link: { ...original, send(bytes) { if (++sent !== 3) original.send(bytes); } } }),
    runPairJoiner(f.joinerOpts),
  ]);
  expect(sponsor.status).toBe("fulfilled");
  expect(joiner).toMatchObject({ status: "rejected", reason: { code: "pair_closed" } });
  expect(f.writes).toHaveLength(0);
  const retry = await fixture();
  const list = DeviceList.verify(f.stored.entries, { account: account.account });
  const existing = list.checkpoint();
  const [, joined] = await Promise.all([
    runPairSponsor({ ...f.sponsorOpts, list, device: mac, link: retry.sponsorOpts.link, mode: retry.sponsorOpts.mode,
      append: async () => { throw new Error("retry must not append a second add"); } }),
    runPairJoiner({ ...f.joinerOpts, link: retry.joinerOpts.link, mode: retry.joinerOpts.mode }),
  ]);
  expect(joined.ckpt).toEqual(existing);
  expect(f.grants.map((grant) => grant.author)).toEqual([phone.device, mac.device]);
  expect(f.writes).toEqual([joined]);
});

test("an endpoint rejects a second transcript even when the transport reopens the same invitation", async () => {
  const f = await fixture();
  await Promise.allSettled([runPairSponsor({ ...f.sponsorOpts, confirm: () => false }), runPairJoiner(f.joinerOpts)]);
  const replacement = await fixture();
  const results = await Promise.allSettled([
    runPairSponsor({ ...f.sponsorOpts, link: replacement.sponsorOpts.link }),
    runPairJoiner({ ...f.joinerOpts, link: replacement.joinerOpts.link }),
  ]);
  for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { code: "rv_busy" } });
});

test("an expired word rendezvous and expired QR are refused", async () => {
  let now = Date.now();
  const transport = new MemoryRendezvous(() => now, 10);
  const { rv } = parsePairWords("abandon ".repeat(6), relay);
  const signal = deadline();
  await transport.open(b64u(rv), signal);
  now += 11;
  await expect(transport.join(b64u(rv), signal)).rejects.toMatchObject({ code: "expired" });
  const f = await fixture();
  await expect(runPairJoiner({ ...f.joinerOpts, mode: { kind: "code", code: { ...f.code, expiresAt: now - 60_000 } } }))
    .rejects.toMatchObject({ code: "expired" });
});

test("a new rendezvous cannot extend the local deadline of an issued word code", async () => {
  const f = await fixture();
  const { code } = createWordCode(relay, Date.now() - 100);
  let sent = 0;
  const link = { ...f.joinerOpts.link, send: () => { sent++; } };
  await expect(runPairJoiner({ ...f.joinerOpts, mode: { kind: "code", code }, link }))
    .rejects.toMatchObject({ code: "expired" });
  expect(sent).toBe(0);
});

test("a frozen sponsor refuses pairing", async () => {
  const f = await fixture();
  const ckpt = f.sponsorList.checkpoint();
  expect(() => f.sponsorList.acceptCheckpoint({ ...ckpt, hash: b64u(new Uint8Array(32)) })).toThrow();
  expect(f.sponsorList.frozen).toBeTrue();
  const results = await Promise.allSettled([runPairSponsor(f.sponsorOpts), runPairJoiner(f.joinerOpts)]);
  for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { code: "fork" } });
  expect(f.stored.head?.seq).toBe(ACTIVE);
});

test("an append conflict refreshes the verified list and retries, including all account keys", async () => {
  const f = await fixture();
  const k2 = committedAccountKey(account.account, newKey(account.account, { key: "k2" }));
  let conflict = true;
  const append: SponsorOptions["append"] = async (entry) => {
    if (conflict) {
      conflict = false;
      f.stored.append(keyEntry(f.stored, deviceSigner(mac), k2.key, keyCommit(k2.secret), Date.now()));
      f.keys.push(k2);
      throw new ProtocolError("seq_conflict", "another client appended");
    }
    f.stored.append(entry);
  };
  const [, result] = await Promise.all([runPairSponsor({ ...f.sponsorOpts, append }), runPairJoiner(f.joinerOpts)]);
  expect(result.ckpt.seq).toBe(ACTIVE + 2);
  expect(f.grants.map((grant) => grant.key)).toEqual(["k1", "k2"]);
});

test("declining sends a terminal abort and leaves the list unchanged", async () => {
  const f = await fixture();
  const results = await Promise.allSettled([runPairSponsor({ ...f.sponsorOpts, confirm: () => false }), runPairJoiner(f.joinerOpts)]);
  for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { code: "declined" } });
  expect(f.stored.head?.seq).toBe(ACTIVE);
  expect(f.writes).toHaveLength(0);
});

test("a joiner disconnect during confirmation cancels the sponsor before append", async () => {
  const f = await fixture();
  const confirmed = Promise.withResolvers<void>();
  const cancel = new AbortController();
  const sponsor = runPairSponsor({
    ...f.sponsorOpts,
    confirm: () => { confirmed.resolve(); return new Promise<boolean>(() => {}); },
  });
  const joiner = runPairJoiner({ ...f.joinerOpts, signal: cancel.signal });
  const results = Promise.allSettled([sponsor, joiner]);
  await confirmed.promise;
  cancel.abort();
  expect((await results)[0]).toMatchObject({ status: "rejected", reason: { code: "pair_closed" } });
  expect(f.stored.head?.seq).toBe(ACTIVE);
});
