import { describe, expect, setDefaultTimeout, test } from "bun:test";

// The recovery vault tests derive real Argon2id keys (64 MiB, three passes); on a loaded CI runner one test can
// take longer than the default five seconds. The parameters and assertions stay as they are.
setDefaultTimeout(30_000);
import { b64u } from "@bosun/protocol";
import {
  accountKey, committedAccountKey, createAccount, createDevice, createQrCode, createRecoveryReplacement, decoySasCodes,
  DeviceList, deviceSigner, formatMachinePairUrl, generateRecoveryPassphrase, genesisEntry, joinRequest, keyActiveEntry,
  MemoryRendezvous, normalizeRecoveryGroup, openPassphraseRecoveryVault, openPrfRecoveryVault,
  parseMachinePairUrl, runPairJoiner, runPairSponsor, sealPassphraseRecoveryVault,
  sealPrfRecoveryVault, validateRecoveryPassphrase, verifyRecoveryVaultEnvelope,
} from "./index.ts";

function setupAccount() {
  const { recoveryCode, keys } = createAccount();
  const sponsor = createDevice("client");
  const list = DeviceList.verify([genesisEntry(keys, joinRequest(sponsor, keys.account), 1000)], { account: keys.account });
  const created = accountKey({ list, author: sponsor, at: 1001 });
  list.append(created.entry);
  list.append(keyActiveEntry(list, deviceSigner(sponsor), created.material.key, 1002));
  const k1 = committedAccountKey(list.account, created.material);
  return { recoveryCode, keys, sponsor, list, k1 };
}

describe("login simplification primitives", () => {
  test("pairV1 runs single-screen preview approval with 3-choice SAS and zero-click joiner", async () => {
    const { sponsor, list, k1 } = setupAccount();
    const joiner = createDevice("client");
    const rv = crypto.getRandomValues(new Uint8Array(16));
    const rendezvous = new MemoryRendezvous();
    const relay = "wss://account.bosun.test/ws";
    const expiresAt = Date.now() + 60_000;
    const mode = { kind: "sas" as const, relay, rv, account: list.account, joiner: joiner.device, expiresAt, role: "client" as const };
    const joinerLink = await rendezvous.open(b64u(rv), new AbortController().signal, { proto: 1 });
    const sponsorLink = await rendezvous.join(b64u(rv), new AbortController().signal, { proto: 1 });
    expect(joinerLink.proto).toBe(1);
    expect(sponsorLink.proto).toBe(1);

    let joinerSas: string | undefined;
    let sponsorConfirmCalled = false;
    let previewSeen: { name: string; platform: string; sas: string; choices: readonly string[] } | undefined;
    const grants: unknown[] = [];

    const [ckpt, result] = await Promise.all([
      runPairSponsor({
        link: sponsorLink,
        mode,
        claimInvitation: () => true,
        list,
        device: sponsor,
        keys: () => [k1],
        fetchList: async () => list.entries,
        append: async () => {},
        grant: async (g) => { grants.push(g); },
        confirmPreview: async (preview) => {
          previewSeen = preview;
          expect(preview.choices).toHaveLength(3);
          expect(new Set(preview.choices).size).toBe(3);
          expect(preview.choices).toContain(preview.sas);
          return true;
        },
        confirm: () => { sponsorConfirmCalled = true; return true; },
      }),
      runPairJoiner({
        link: joinerLink,
        mode,
        claimInvitation: () => true,
        device: joiner,
        name: "MacBook Pro",
        platform: "macos",
        onSas: (digits) => { joinerSas = digits; },
        fetchList: async () => list.entries,
        persist: () => {},
      }),
    ]);

    expect(sponsorConfirmCalled).toBe(false);
    expect(previewSeen?.name).toBe("MacBook Pro");
    expect(previewSeen?.platform).toBe("macos");
    expect(joinerSas).toBe(previewSeen?.sas);
    expect(grants).toHaveLength(1);
    expect(result.ckpt.seq).toBe(ckpt.seq);
    expect(list.isActive(joiner.device)).toBe(true);
  });

  test("pairV1 automatically downgrades to proto 0 when peer does not opt into proto 1", async () => {
    const { sponsor, list, k1 } = setupAccount();
    const joiner = createDevice("client");
    const rv = crypto.getRandomValues(new Uint8Array(16));
    const rendezvous = new MemoryRendezvous();
    const relay = "wss://account.bosun.test/ws";
    const expiresAt = Date.now() + 60_000;
    const mode = { kind: "sas" as const, relay, rv, account: list.account, joiner: joiner.device, expiresAt, role: "client" as const };
    const joinerLink = await rendezvous.open(b64u(rv), new AbortController().signal, { proto: 1 });
    const sponsorLink = await rendezvous.join(b64u(rv), new AbortController().signal); // legacy proto 0
    expect(joinerLink.proto).toBe(0);
    expect(sponsorLink.proto).toBe(0);

    let legacySponsorCompare = false;
    let legacyJoinerCompare = false;
    await Promise.all([
      runPairSponsor({
        link: sponsorLink, mode, claimInvitation: () => true, list, device: sponsor,
        keys: () => [k1], fetchList: async () => list.entries, append: async () => {}, grant: async () => {},
        compareSas: () => { legacySponsorCompare = true; return true; },
        confirm: () => true,
      }),
      runPairJoiner({
        link: joinerLink, mode, claimInvitation: () => true, device: joiner, name: "Phone", platform: "ios",
        compareSas: () => { legacyJoinerCompare = true; return true; },
        fetchList: async () => list.entries, persist: () => {},
      }),
    ]);
    expect(legacySponsorCompare).toBe(true);
    expect(legacyJoinerCompare).toBe(true);
  });

  test("pairV1 headless machine flow delivers encrypted accountHint and asks for single confirmOffer", async () => {
    const { sponsor, list, k1 } = setupAccount();
    const machine = createDevice("machine");
    const rv = crypto.getRandomValues(new Uint8Array(16));
    const rendezvous = new MemoryRendezvous();
    const relay = "wss://account.bosun.test/ws";
    const expiresAt = Date.now() + 60_000;
    const mode = { kind: "sas" as const, relay, rv, account: list.account, joiner: machine.device, expiresAt, role: "machine" as const };
    const joinerLink = await rendezvous.open(b64u(rv), new AbortController().signal, { proto: 1 });
    const sponsorLink = await rendezvous.join(b64u(rv), new AbortController().signal, { proto: 1 });

    let offeredHint: string | undefined;
    await Promise.all([
      runPairSponsor({
        link: sponsorLink, mode, claimInvitation: () => true, list, device: sponsor,
        keys: () => [k1], fetchList: async () => list.entries, append: async () => {}, grant: async () => {},
        accountHint: "d***@example.com",
        confirmPreview: (preview) => preview.role === "machine" && preview.name === "dev-box",
        confirm: () => { throw new Error("second confirmation must not run"); },
      }),
      runPairJoiner({
        link: joinerLink, mode, claimInvitation: () => true, device: machine, name: "dev-box", platform: "linux",
        onSas: () => {},
        confirmOffer: (offer) => { offeredHint = offer.accountHint; return offer.account === list.account; },
        fetchList: async () => list.entries, persist: () => {},
      }),
    ]);
    expect(offeredHint).toBe("d***@example.com");
    expect(list.isActive(machine.device)).toBe(true);
  });

  test("decoySasCodes always yields 3 distinct 6-digit codes containing the real SAS", () => {
    for (let i = 0; i < 25; i++) {
      const choices = decoySasCodes("048291");
      expect(choices).toHaveLength(3);
      expect(new Set(choices).size).toBe(3);
      expect(choices).toContain("048291");
      for (const code of choices) expect(code).toMatch(/^\d{6}$/);
    }
  });

  test("Universal Link machine pair URL puts secret exclusively in #fragment", () => {
    const now = 1_700_000_000_000;
    const code = createQrCode("wss://account.bosun.test/ws", now + 300_000);
    const url = formatMachinePairUrl("https://account.bosun.test", code);
    const parsedUrl = new URL(url);
    expect(parsedUrl.pathname).toBe("/m/pair");
    expect(parsedUrl.search).toBe("");
    expect(parsedUrl.hash).toContain("s=");
    expect(parsedUrl.hash).not.toContain("r=");

    const decoded = parseMachinePairUrl(url, now + 1000);
    expect(decoded.relay).toBe("wss://account.bosun.test/ws");
    expect(decoded.rv).toEqual(code.rv);
    expect(decoded.secret).toEqual(code.secret);

    // Custom relay differs from origin -> included inside #fragment
    const custom = createQrCode("wss://relay.bosun.test/ws", now + 300_000);
    const customUrl = formatMachinePairUrl("https://account.bosun.test", custom);
    expect(new URL(customUrl).search).toBe("");
    expect(parseMachinePairUrl(customUrl, now + 1000).relay).toBe("wss://relay.bosun.test/ws");

    // Secrets in query string must always be rejected
    const leaked = url.replace("#", "?");
    expect(() => parseMachinePairUrl(leaked, now + 1000)).toThrow();
    expect(() => parseMachinePairUrl(url, now + 301_000)).toThrow("expired");
  });

  test("zero-knowledge recovery vaults (Argon2id passphrase + PRF) seal, verify and reject tampering", async () => {
    const { recoveryCode, keys, sponsor, list } = setupAccount();
    expect(validateRecoveryPassphrase("123456").ok).toBe(false);
    expect(validateRecoveryPassphrase("1234567890").ok).toBe(false);
    expect(validateRecoveryPassphrase("1234-5678-90").ok).toBe(false);
    expect(validateRecoveryPassphrase("123 456 789 0").ok).toBe(false);
    expect(validateRecoveryPassphrase("   a b c d e   ").ok).toBe(false);
    expect(validateRecoveryPassphrase("aaaaaaaaaa").ok).toBe(false);
    const phrase = generateRecoveryPassphrase();
    expect(validateRecoveryPassphrase(phrase).ok).toBe(true);

    const envelope = await sealPassphraseRecoveryVault({
      account: keys.account, generation: 0, rev: 1, recoveryCode, passphrase: phrase, signer: sponsor,
    });
    expect(envelope.rev).toBe(1);
    expect(verifyRecoveryVaultEnvelope(list, envelope).signer).toBe(sponsor.device);
    expect(await openPassphraseRecoveryVault(envelope, phrase)).toBe(recoveryCode);
    await expect(openPassphraseRecoveryVault(envelope, "wrong passphrase value")).rejects.toThrow();

    // Tampered generation or rev breaks signature and AEAD AAD verification
    expect(() => verifyRecoveryVaultEnvelope(list, { ...envelope, generation: 1 })).toThrow();
    expect(() => verifyRecoveryVaultEnvelope(list, { ...envelope, rev: 2 })).toThrow();
    await expect(openPassphraseRecoveryVault({ ...envelope, rev: 2 }, phrase)).rejects.toThrow();

    // Cross-account B1 replacement code is rejected during sealing
    const otherAccount = createAccount();
    const otherReplacement = createRecoveryReplacement(otherAccount.keys.account);
    await expect(sealPassphraseRecoveryVault({
      account: keys.account, generation: 1, rev: 1, recoveryCode: otherReplacement.recoveryCode, passphrase: phrase, signer: sponsor,
    })).rejects.toThrow();

    // PRF vault with B1 replacement code
    const replacement = createRecoveryReplacement(keys.account);
    const prfOutput = crypto.getRandomValues(new Uint8Array(32));
    const prfEnvelope = sealPrfRecoveryVault({
      account: keys.account, slot: "prf:0123456789abcdef", generation: 1,
      recoveryCode: replacement.recoveryCode, credentialId: "cred_0123456789abcdef",
      prfOutput, signer: sponsor,
    });
    expect(verifyRecoveryVaultEnvelope(list, prfEnvelope).slot).toBe("prf:0123456789abcdef");
    expect(openPrfRecoveryVault(prfEnvelope, prfOutput)).toBe(replacement.recoveryCode);
    expect(() => openPrfRecoveryVault(prfEnvelope, new Uint8Array(32).fill(9))).toThrow();

    // Crockford group normalization helper
    expect(normalizeRecoveryGroup(" io1l ")).toBe("1011");
  });
});
