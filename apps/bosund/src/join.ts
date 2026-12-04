import { hostname } from "node:os";
import qrcode from "qrcode-generator";
import {
  buildDiscovery, createPairShortCode, createQrCode, createWordCode, formatPairQr, openGrant, PAIR_TTL_MS, type DeviceIdentity,
  type JoinerOptions, type KeyMaterial, type PairCode, type PairInvitationClaim, type PairMode, type PairResult, pairRelayUrl, runPairJoiner,
  type Rendezvous, type RendezvousLink, stagingRelayEndpoints,
} from "@bosun/identity";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";
import { type BosunPaths, type Env, loadOrCreateConfig, stagingLocalDaemon } from "./config.ts";
import { slotLock } from "./enrollment.ts";
import { SqliteEventLog } from "./eventlog.ts";
import { claimPairInvitation, loadMachineKey, MachineIdentity, nextDiscoverySeq, pairedRelay, persistMachinePair, pinnedAccount } from "./identity.ts";
import { signInMachine } from "./machine-sign-in.ts";
import { daemonPid } from "./pidfile.ts";
import { readPairDeviceList, WebSocketRendezvous, withPairDevice } from "./pair-relay.ts";
import { relayEndpoint } from "./relay-client.ts";

export function terminalPairQr(uri: string): string {
  const qr = qrcode(0, "M");
  qr.addData(uri);
  qr.make();
  const size = qr.getModuleCount();
  const dark = (y: number, x: number) => y >= 0 && y < size && x >= 0 && x < size && qr.isDark(y, x);
  const pixels = [" ", "▀", "▄", "█"];
  const rows: string[] = [];
  for (let y = -4; y < size + 4; y += 2) {
    let row = "\x1b[30;107m";
    for (let x = -4; x < size + 4; x++) row += pixels[Number(dark(y, x)) + 2 * Number(dark(y + 1, x))];
    rows.push(row + "\x1b[0m");
  }
  return rows.join("\n");
}

export function machineJoiner(
  log: SqliteEventLog, device: DeviceIdentity, name: string, platform: string,
): Pick<JoinerOptions, "device" | "name" | "platform" | "fetchList" | "persist"> & { claimInvitation: PairInvitationClaim } {
  return {
    device, name, platform,
    claimInvitation: (id) => claimPairInvitation(log.db, id),
    fetchList: (account, signal, relay, trusted) => readPairDeviceList(relay, account, device, trusted, signal),
    persist: (result) => persistMachinePair(log.db, result),
  };
}

/** Publish initial discovery under the locally verified active account key. */
export async function publishPairedMachine(
  log: SqliteEventLog, result: PairResult, device: DeviceIdentity, name: string, signal: AbortSignal,
  sessionReady = () => true,
): Promise<void> {
  const { list } = result;
  const publicationKey = () => sessionReady() && !list.frozen && list.isActive(device.device) ? list.accountKeyForPublication() : undefined;
  const key = publicationKey();
  if (!key) return;
  await withPairDevice(result.relay, result.account, device, signal, async (socket) => {
    let material: KeyMaterial | undefined;
    try {
      let after = 0;
      pages: for (;;) {
        socket.send({ v: 0, t: "grants", to: device.device, scope: result.account, after });
        for (;;) {
          const msg = await socket.receive(["grant", "grants_end"]);
          if (msg.t === "grant") {
            if (msg.key !== key || msg.scope !== result.account) continue;
            try {
              const opened = openGrant(msg, { list: result.list, reader: device });
              material?.secret.fill(0);
              material = opened;
            }
            catch (error) {
              if (list.frozen || (error instanceof ProtocolError && error.code === "list_behind")) throw error;
              continue;
            }
            continue;
          }
          if (msg.t !== "grants_end" || msg.to !== device.device || msg.scope !== result.account || typeof msg.more !== "boolean") {
            throw new ProtocolError("invalid", "invalid account grants page during pairing");
          }
          if (material || !msg.more) break pages;
          if (typeof msg.next !== "number" || !Number.isSafeInteger(msg.next) || msg.next <= after) {
            throw new ProtocolError("invalid", "account grants page made no progress");
          }
          after = msg.next;
          break;
        }
      }
      if (!material) throw new ProtocolError("missing_key", "machine did not receive its committed account key");
      if (publicationKey() !== key) return;
      const seq = nextDiscoverySeq(log.db);
      socket.send(buildDiscovery({ account: result.account, author: device, seq, accountKey: material,
        inventory: { name, at: Date.now() } }));
      const reply = await socket.receive(["disc_stored"]);
      if (reply.t !== "disc_stored" || reply.account !== result.account || reply.author !== device.device || reply.seq !== seq) {
        throw new ProtocolError("invalid", "relay did not acknowledge discovery publication");
      }
    } finally {
      material?.secret.fill(0);
    }
  });
}

async function openCode(rendezvous: Rendezvous, generate: () => { code: PairCode; words?: string }, signal: AbortSignal) {
  for (;;) {
    const offer = generate();
    try {
      const link = await rendezvous.open(b64u(offer.code.rv), signal);
      return { ...offer, link };
    } catch (error) {
      offer.code.secret.fill(0);
      if (!(error instanceof ProtocolError) || error.code !== "rv_busy") throw error;
    }
  }
}

interface CodesInput {
  relay: string;
  wordsOnly: boolean;
  rendezvous: Rendezvous;
  signal: AbortSignal;
  out(text: string): void;
}

/** Print both options by default, then exclusively claim whichever rendezvous gets its first peer. */
export async function waitForMachineSponsor(input: CodesInput): Promise<{ code: PairCode; link: RendezvousLink }> {
  const offers: Awaited<ReturnType<typeof openCode>>[] = [];
  let selected: (typeof offers)[number] | undefined;
  const pending = new AbortController();
  const signal = AbortSignal.any([input.signal, pending.signal]);
  try {
    if (!input.wordsOnly) offers.push(await openCode(input.rendezvous, () => ({ code: createQrCode(input.relay) }), signal));
    const words = await openCode(input.rendezvous, () => {
      if (input.wordsOnly) return createWordCode(input.relay);
      const { code, text } = createPairShortCode(input.relay);
      return { code, words: text };
    }, signal);
    offers.push(words);
    const qr = input.wordsOnly ? undefined : offers[0];
    if (qr) input.out(terminalPairQr(formatPairQr({ ...qr.code, expiresAt: Math.min(qr.code.expiresAt!, qr.link.expiresAt) })) + "\n");
    input.out(`Pairing ${input.wordsOnly ? "words" : "code"}: ${words.words}\nWaiting for sponsor approval (up to 5 minutes)…\n`);
    selected = await Promise.race(offers.map(async (offer) => {
      await offer.link.waitForPeer(signal);
      return offer;
    }));
    return selected;
  } finally {
    pending.abort();
    for (const offer of offers) {
      if (offer === selected) continue;
      offer.code.secret.fill(0);
      offer.link.close();
    }
  }
}

interface JoinInput {
  paths: BosunPaths; env: Env; platform: string; wordsOnly: boolean;
  invite?: string; readInvite?(): Promise<string>; relayOverride?: string; signIn?: boolean; ifNeeded?: boolean;
  confirm?(prompt: string, signal: AbortSignal): Promise<boolean>;
  out(text: string): void; err(text: string): void;
}

export async function joinMachine(input: JoinInput): Promise<void> {
  const release = slotLock(input.paths, "pairing");
  if (!release) throw new ProtocolError("rv_busy", "another local enrollment is in progress");
  try { await joinMachineLocked(input); }
  finally { release(); }
}

async function joinMachineLocked(input: JoinInput): Promise<void> {
  const fixedStaging = input.platform === "linux" && stagingLocalDaemon(input.env, "linux")
    ? stagingRelayEndpoints().account.href : undefined;
  if (fixedStaging && input.relayOverride !== undefined && pairRelayUrl(input.relayOverride) !== fixedStaging) {
    throw new ProtocolError("invalid", "Linux staging requires the staging account endpoint");
  }
  const config = await loadOrCreateConfig(input.paths);
  const log = new SqliteEventLog(input.paths.stateDb);
  try {
    const paired = pairedRelay(log.db);
    if (paired) {
      if (fixedStaging && fixedStaging !== paired) throw new ProtocolError("invalid", "Linux staging requires a staging pairing");
      if (!input.ifNeeded) throw new ProtocolError("already_paired", "machine is already paired");
      input.out("Bosun is already paired. Kept the existing pairing.\n");
      return;
    }
    if (log.db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'local_mode'").get()?.v === "1") {
      throw new ProtocolError("already_paired", "this service has a local identity; sign in from the desktop app to attach it");
    }
    const configured = fixedStaging ?? input.relayOverride ?? (input.env.BOSUN_ACCOUNT_URL || input.env.BOSUN_RELAY_URL || config.relay);
    if (!configured) throw new ProtocolError("missing_relay", "set BOSUN_ACCOUNT_URL or config.json relay before pairing");
    const relayUrl = pairRelayUrl(configured);
    const invite = input.invite ?? await input.readInvite?.();
    const relay = invite === undefined ? relayUrl : relayEndpoint(relayUrl);
    const legacyPin = pinnedAccount(log.db);
    const device = await loadMachineKey(input.paths);
    input.out(`Pairing relay: ${new URL(relay).origin}\nMachine fingerprint: ${device.device}\n`);
    const binding = input.signIn
      ? await signInMachine({ relay, device: device.device, signal: AbortSignal.timeout(PAIR_TTL_MS), out: input.out })
      : undefined;
    const signal = AbortSignal.timeout(PAIR_TTL_MS);
    const rendezvous = new WebSocketRendezvous(relay);
    let mode: Exclude<PairMode, { kind: "local" }>;
    let link: RendezvousLink;
    if (binding) {
      const rv = crypto.getRandomValues(new Uint8Array(16));
      link = await rendezvous.open(b64u(rv), signal);
      try { await binding.announce(b64u(rv), link.expiresAt, signal); }
      catch (error) { link.close(); throw error; }
      mode = { kind: "sas", relay, rv, account: binding.account, joiner: device.device, role: "machine", expiresAt: link.expiresAt };
    } else if (invite !== undefined) {
      const rv = fromB64u(invite);
      if (rv.length !== 16 || b64u(rv) !== invite) throw new ProtocolError("invalid", "Invalid invitation locator");
      link = await rendezvous.join(invite, signal);
      mode = { kind: "sponsor_invite", relay, rv };
    } else {
      const offer = await waitForMachineSponsor({ ...input, relay, rendezvous, signal });
      link = offer.link;
      mode = { kind: "code", code: offer.code };
    }
    try {
      const result = await runPairJoiner({
        ...machineJoiner(log, device, config.machineName || hostname(), input.platform), link, mode, signal,
        compareSas: (digits, abort) => input.confirm?.(`Does ${digits} match the approving device? [y/N] `, abort) ?? false,
        confirmOffer: ({ account, relay }, abort) =>
          input.confirm?.(`Join account ${account} through ${relay}? [y/N] `, abort) ?? false,
      });
      input.out(`Paired with ${result.account}\n`);
      try {
        if (legacyPin || await daemonPid(input.paths) === null) {
          const identity = new MachineIdentity(device, result.account, log.db);
          try {
            await publishPairedMachine(log, { ...result, list: identity.list }, device, config.machineName,
              AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
          } finally {
            identity.persist();
          }
        }
      }
      catch { input.err("Pairing was saved. The relay did not confirm discovery publication.\n"); }
    } finally {
      if (mode.kind === "code") mode.code.secret.fill(0);
    }
  } finally {
    log.close();
  }
}
