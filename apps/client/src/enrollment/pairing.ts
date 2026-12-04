import {
  enrollLocalMachine, entryHash, isDeviceId, PAIR_TTL_MS, parsePairQr, parsePairShortCode, parsePairWords, runPairJoiner,
  runPairSponsor, waitForPair, WebSocketRendezvous,
  type Checkpoint, type CommittedKey, type DeviceIdentity, type DeviceList, type JoinRequest, type PairInvitationClaim, type PairLink,
  type PairMode, type PairRequest, type RendezvousLink, type SponsorOptions,
} from "@bosun/identity";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";
import type { ClientIdentity } from "../identity";
import {
  EnrollmentFailure, type ExistingAccount, type JoinCandidate, type JoinNotice, type MachineCandidate, type MachineInvite,
  type SponsorAdapter, type VerifiedEnrollment,
} from "./adapter";
import { eraseMaterials, joinedKeys, recoverJoinedDevice, verifiedList, type EnrollmentRelay } from "./joined-device";
import type { Announcement, RelayBinding } from "./provisioning-relay";

const failed = () => new EnrollmentFailure("failed");

function mapped(error: unknown): unknown {
  if (!(error instanceof ProtocolError)) return error;
  if (error.code === "expired") return new EnrollmentFailure("expired");
  if (error.code === "declined") return new EnrollmentFailure("declined");
  if (error.code === "unsupported_version") return new EnrollmentFailure("pair_version");
  return error;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(finish => { resolve = finish; });
  return { promise, resolve };
}

/** Bind one explicit decision to one invocation of the pairing state machine. */
function prompt<T>() {
  const ready = deferred<T>(), decision = deferred<boolean>();
  let decided = false;
  return {
    ready: ready.promise,
    ask(value: T, signal: AbortSignal) {
      signal.throwIfAborted();
      ready.resolve(value);
      return waitForPair(decision.promise, signal);
    },
    decide(value: boolean) {
      if (decided) throw failed();
      decided = true;
      decision.resolve(value);
    },
  };
}

function receivePrompt<T>(ready: Promise<T>, done: Promise<unknown>, signal: AbortSignal): Promise<T> {
  return waitForPair(Promise.race([ready, done.then(() => { throw failed(); })]), signal);
}

function eraseDevice(device: DeviceIdentity) {
  device.sign.seed.fill(0);
  device.box.secretKey.fill(0);
}

export function existingAccount(input: {
  relay: EnrollmentRelay;
  binding: RelayBinding;
  device(): Promise<DeviceIdentity>;
  claim: PairInvitationClaim;
  presentation?: { name: string; platform: string };
  finish(device: DeviceIdentity, list: DeviceList, materials: readonly CommittedKey[], signal: AbortSignal,
    how?: { recovered: true }): Promise<VerifiedEnrollment>;
}): ExistingAccount {
  const { relay, binding, claim } = input;
  const account = binding.accountId;
  if (!account) throw failed();
  const rendezvous = new WebSocketRendezvous(relay.socketUrl);
  const session = new AbortController();
  let busy = false;

  async function finish(device: DeviceIdentity, list: DeviceList, materials: CommittedKey[], signal: AbortSignal,
    how?: { recovered: true }) {
    try {
      signal.throwIfAborted();
      return await input.finish(device, list, materials, signal, how);
    } finally { eraseMaterials(materials); }
  }

  return {
    kind: "existing",
    sponsorOnline: binding.sponsorOnline,
    close() { session.abort(); binding.close(); },
    async requestApproval(signal) {
      if (busy) throw failed();
      busy = true;
      const lifetime = new AbortController();
      const active = AbortSignal.any([signal, lifetime.signal, session.signal, AbortSignal.timeout(PAIR_TTL_MS)]);
      const comparison = prompt<string>();
      let verified: VerifiedEnrollment | undefined;
      let deadline = 0;
      const done = (async () => {
        const device = await input.device();
        try {
          const rv = crypto.getRandomValues(new Uint8Array(16));
          const link = await rendezvous.open(b64u(rv), active);
          const expiresAt = deadline = Math.min(link.expiresAt, Date.now() + PAIR_TTL_MS);
          try {
            await binding.announce({ v: 0, t: "join_announce", rv: b64u(rv), device: device.device, role: "client", expiresAt }, active);
            const result = await runPairJoiner({
              mode: { kind: "sas", rv, relay: relay.socketUrl, account, joiner: device.device, expiresAt },
              link, signal: active, device, claimInvitation: claim,
              ...(input.presentation ?? { name: "Mac", platform: "macos" }),
              compareSas: comparison.ask,
              async fetchList(expected, abort, endpoint, trusted) {
                if (expected !== account || new URL(endpoint).origin !== new URL(relay.socketUrl).origin) throw failed();
                const socket = await relay.connect(account, device, abort);
                try { return (await verifiedList(socket, account, trusted)).entries; }
                finally { socket.close(); }
              },
              persist() { /* Promotion happens after recipient grants are verified on a separate socket. */ },
            });
            const materials = await joinedKeys(relay, result.list, device, active);
            verified = await finish(device, result.list, materials, active);
            return verified;
          } finally { link.close(); }
        } finally { eraseDevice(device); }
      })().catch(error => {
        if (deadline !== 0 && Date.now() >= deadline) throw new EnrollmentFailure("expired");
        throw mapped(error);
      }).finally(() => { busy = false; });
      let handedOff = false;
      const close = () => {
        lifetime.abort();
        if (!handedOff) verified?.close();
      };
      try {
        const sas = await receivePrompt(comparison.ready, done, active);
        return {
          sas,
          expiresAt: deadline,
          close,
          async confirm(matches, abort) {
            const cancel = () => close();
            abort.throwIfAborted();
            abort.addEventListener("abort", cancel, { once: true });
            try {
              comparison.decide(matches);
              const result = await waitForPair(done, abort);
              handedOff = true;
              return result;
            } catch (error) {
              if (!matches && error instanceof EnrollmentFailure && error.code === "declined") return;
              throw error;
            } finally { abort.removeEventListener("abort", cancel); }
          },
        };
      } catch (error) {
        close();
        throw error;
      }
    },
    async recover(code, signal) {
      if (busy) throw failed();
      busy = true;
      const active = AbortSignal.any([signal, session.signal, AbortSignal.timeout(PAIR_TTL_MS)]);
      try {
        const device = await input.device();
        try {
          const result = await recoverJoinedDevice(relay, account, device, code, active);
          return await finish(device, result.list, result.materials, active, { recovered: true });
        } finally { eraseDevice(device); }
      } finally { busy = false; }
    },
  };
}

function announcement(raw: Record<string, unknown>): Announcement | undefined {
  const { rv, device, expiresAt } = raw;
  if (raw.v !== 0 || raw.t !== "join_announce" || (raw.role !== "client" && raw.role !== "machine") || Object.keys(raw).length !== 6 ||
      typeof rv !== "string" || rv.length !== 22 || !isDeviceId(device) ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) return;
  try { if (fromB64u(rv).length !== 16) return; } catch { return; }
  const now = Date.now();
  if (expiresAt <= now) return;
  return { v: 0, t: "join_announce", rv, device, role: raw.role, expiresAt: Math.min(expiresAt, now + PAIR_TTL_MS) };
}

const INVITE_HOST = /^[a-z0-9.:[\]-]+$/i;
const INVITE_LOCATOR = /^[A-Za-z0-9_-]{22}$/;

/**
 * The command a machine runs to join with this client's invitation, exactly as the add-machine dialog shows and copies it, or null
 * when it cannot be shown safely: the relay must serve `/ws` on a host of letters, digits, dots, colons, brackets and hyphens (so
 * the origin cannot leave its single quotes or add an argument), and the locator must be the 22-character base64url form of 16
 * random bytes. The origin never carries credentials, a path or a query.
 */
export function machineInviteCommand(locator: string, socketUrl: string): string | null {
  let relay: URL;
  try { relay = new URL(socketUrl); } catch { return null; }
  if (relay.pathname !== "/ws" || !INVITE_HOST.test(relay.hostname) || !INVITE_LOCATOR.test(locator)) return null;
  return `bosun join --invite ${locator} --relay '${relay.origin}'`;
}

type LocalLink = PairLink & { check(signal: AbortSignal): Promise<void>; flush?(): Promise<void> };

export function pairingSponsor(input: {
  relay: EnrollmentRelay;
  identity: ClientIdentity;
  claim: PairInvitationClaim;
  local?: (signal: AbortSignal) => Promise<LocalLink>;
}): SponsorAdapter & {
  announce(raw: Record<string, unknown>): void;
  enrollLocalMachine(request: JoinRequest, signal: AbortSignal, check?: LocalLink["check"]): Promise<Checkpoint>;
  close(): void;
} {
  const { relay, identity, claim } = input;
  const rendezvous = new WebSocketRendezvous(relay.socketUrl);
  const canInvite = machineInviteCommand("A".repeat(22), relay.socketUrl) !== null;
  const session = new AbortController();
  const notices = new Map<string, Announcement>();
  const listeners = new Set<(notice: JoinNotice) => void>();

  function prune() {
    for (const [id, notice] of notices) if (notice.expiresAt <= Date.now()) notices.delete(id);
  }

  function take(notice: JoinNotice) {
    prune();
    const record = notices.get(notice.id);
    if (!record || record.expiresAt !== notice.expiresAt) throw new EnrollmentFailure("expired");
    notices.delete(notice.id);
    return record;
  }

  async function withSponsor(signal: AbortSignal, check: LocalLink["check"] | undefined,
    publish: (ports: Parameters<typeof enrollLocalMachine>[0]) => Promise<Checkpoint>) {
    const { device, list, keys } = identity.pairingState();
    const socket = await relay.connect(identity.account, device, signal);
    try {
      return await publish({
        list, device, keys,
        async fetchList(_account, abort) {
          identity.requirePairing();
          const fresh = await relay.connect(identity.account, device, abort);
          try {
            const observed = await verifiedList(fresh, identity.account);
            try { observed.checkTrusted(list.checkpoint()); }
            catch (error) {
              if (error instanceof ProtocolError && error.code === "fork") {
                const divergence = observed.entries.find(entry => {
                  const pinned = list.hashAt(entry.seq);
                  return pinned !== undefined && b64u(pinned) !== b64u(entryHash(entry));
                });
                if (divergence) await identity.applyDeviceEntry(divergence);
              }
              throw error;
            }
            return observed.entries;
          }
          finally { fresh.close(); }
        },
        async append(entry, abort) {
          abort.throwIfAborted();
          await check?.(abort);
          abort.throwIfAborted();
          identity.requirePairing();
          await socket.append(entry);
        },
        async grant(envelope, abort) {
          abort.throwIfAborted();
          identity.requirePairing();
          await socket.grant(envelope);
        },
      });
    } finally { socket.close(); }
  }

  function run(
    link: PairLink, mode: PairMode, signal: AbortSignal, compareSas: SponsorOptions["compareSas"],
    confirm: SponsorOptions["confirm"], check?: LocalLink["check"],
  ) {
    return withSponsor(signal, check, ports => runPairSponsor({
      ...ports, ...(mode.kind === "local" ? { mode } : { mode, claimInvitation: claim }),
      link, signal, confirm, ...(compareSas && { compareSas }),
    }));
  }

  function startSas(notice: JoinNotice, signal: AbortSignal, compare: SponsorOptions["compareSas"], confirm: SponsorOptions["confirm"]) {
    identity.requirePairing();
    const record = take(notice);
    const active = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, record.expiresAt - Date.now()))]);
    const mode = {
      kind: "sas" as const, relay: relay.socketUrl, account: identity.account,
      rv: fromB64u(record.rv), joiner: record.device, role: record.role, expiresAt: record.expiresAt,
    };
    return (async () => {
      const link = await rendezvous.join(record.rv, active);
      try {
        return await run(link, mode, active, compare, (request, abort) => {
          if (request.role !== record.role) throw new EnrollmentFailure("wrong_role");
          return confirm(request, abort);
        });
      }
      finally { link.close(); }
    })().catch(error => {
      if (Date.now() >= record.expiresAt) throw new EnrollmentFailure("expired");
      throw mapped(error);
    });
  }

  function candidate(request: PairRequest, expiresAt: number | undefined, decision: ReturnType<typeof prompt<PairRequest>>,
    done: Promise<Checkpoint>, close: () => void): JoinCandidate {
    async function decide(approved: boolean, signal: AbortSignal) {
      signal.throwIfAborted();
      signal.addEventListener("abort", close, { once: true });
      try {
        decision.decide(approved);
        await waitForPair(done, signal);
      } catch (error) {
        if (approved || !(error instanceof EnrollmentFailure) || error.code !== "declined") throw error;
      } finally { signal.removeEventListener("abort", close); }
    }

    return {
      device: request.device, name: request.name, platform: request.platform, role: request.role,
      ...(expiresAt !== undefined && { expiresAt }), close,
      confirm: signal => decide(true, signal),
      decline: signal => decide(false, signal),
    };
  }

  return {
    close() { session.abort(); notices.clear(); listeners.clear(); },
    async enrollLocalMachine(request, signal, check) {
      const active = AbortSignal.any([signal, session.signal, AbortSignal.timeout(PAIR_TTL_MS)]);
      active.throwIfAborted();
      await check?.(active);
      return withSponsor(active, check, ports => enrollLocalMachine({
        ...ports,
        async grant(envelope, abort) {
          await check?.(abort);
          await ports.grant(envelope, abort);
        },
      }, request, active));
    },
    announce(raw) {
      const input = announcement(raw);
      prune();
      if (!input || input.device === identity.deviceId || notices.has(input.rv) || notices.size >= 5) return;
      notices.set(input.rv, input);
      for (const listener of listeners) listener({ id: input.rv, expiresAt: input.expiresAt, role: input.role });
    },
    subscribe(listener) {
      prune();
      listeners.add(listener);
      for (const notice of notices.values()) listener({ id: notice.rv, expiresAt: notice.expiresAt, role: notice.role });
      return () => { listeners.delete(listener); };
    },
    async compare(notice, signal) {
      const lifetime = new AbortController();
      const close = () => lifetime.abort();
      const active = AbortSignal.any([signal, session.signal, lifetime.signal]);
      const compare = prompt<string>(), request = prompt<PairRequest>();
      const done = startSas(notice, active, compare.ask, request.ask);
      try {
        const sas = await receivePrompt(compare.ready, done, active);
        return {
          sas, expiresAt: notice.expiresAt, close,
          async confirm(matches, abort) {
            abort.throwIfAborted();
            abort.addEventListener("abort", close, { once: true });
            try {
              compare.decide(matches);
              if (!matches) {
                try { await waitForPair(done, abort); }
                catch (error) {
                  if (!(error instanceof EnrollmentFailure) || error.code !== "declined") throw error;
                }
                return;
              }
              const joiner = await receivePrompt(request.ready, done, abort);
              return candidate(joiner, notice.expiresAt, request, done, close);
            } finally { abort.removeEventListener("abort", close); }
          },
        };
      } catch (error) { close(); throw error; }
    },
    async decline(notice, signal) {
      const active = AbortSignal.any([signal, session.signal, AbortSignal.timeout(PAIR_TTL_MS)]);
      try { await startSas(notice, active, () => false, () => false); }
      catch (error) {
        if (!(error instanceof EnrollmentFailure) || error.code !== "declined") throw error;
      }
    },
    ...(canInvite && { async inviteMachine(signal: AbortSignal): Promise<MachineInvite> {
      identity.requirePairing();
      const lifetime = new AbortController();
      const deadline = Date.now() + PAIR_TTL_MS;
      const active = AbortSignal.any([signal, session.signal, lifetime.signal, AbortSignal.timeout(PAIR_TTL_MS)]);
      let rv: Uint8Array;
      let locator: string;
      let link: RendezvousLink;
      for (;;) {
        active.throwIfAborted();
        rv = crypto.getRandomValues(new Uint8Array(16));
        locator = b64u(rv);
        try {
          link = await rendezvous.open(locator, active);
          break;
        } catch (error) {
          if (!(error instanceof ProtocolError) || error.code !== "rv_busy") throw mapped(error);
        }
      }
      let comparisonStarted = false;
      const close = () => {
        lifetime.abort();
        link.close();
      };
      const expiresAt = Math.min(deadline, link.expiresAt);
      const command = machineInviteCommand(locator, relay.socketUrl);
      if (!command) { close(); throw failed(); }
      return {
        command,
        expiresAt,
        close,
        async compare(abort) {
          const waiting = AbortSignal.any([abort, active]);
          waiting.throwIfAborted();
          if (comparisonStarted) throw failed();
          comparisonStarted = true;
          const comparison = prompt<string>();
          const request = prompt<PairRequest>();
          const mode = { kind: "sponsor_invite" as const, relay: relay.socketUrl, rv, expiresAt };
          const done = (async () => {
            await link.waitForPeer(waiting);
            return run(link, mode, waiting, comparison.ask, (incoming, check) => {
              if (incoming.role !== "machine") throw new EnrollmentFailure("wrong_role");
              return request.ask(incoming, check);
            });
          })().catch(error => {
            if (Date.now() >= expiresAt) throw new EnrollmentFailure("expired");
            throw mapped(error);
          });
          try {
            const sas = await receivePrompt(comparison.ready, done, waiting);
            return {
              sas, expiresAt, close,
              async confirm(matches, decisionSignal) {
                decisionSignal.throwIfAborted();
                decisionSignal.addEventListener("abort", close, { once: true });
                try {
                  comparison.decide(matches);
                  if (!matches) {
                    try { await waitForPair(done, decisionSignal); }
                    catch (error) {
                      if (!(error instanceof EnrollmentFailure) || error.code !== "declined") throw error;
                    }
                    return;
                  }
                  const machine = await receivePrompt(request.ready, done, decisionSignal);
                  return {
                    ...candidate(machine, expiresAt, request, done, close),
                    role: "machine", transport: "remote",
                  };
                } finally { decisionSignal.removeEventListener("abort", close); }
              },
            };
          } catch (error) { close(); throw error; }
        },
      };
    } }),
    async prepareMachine(pair, signal): Promise<MachineCandidate> {
      identity.requirePairing();
      const lifetime = new AbortController();
      const close = () => lifetime.abort();
      const active = AbortSignal.any([signal, session.signal, lifetime.signal, AbortSignal.timeout(PAIR_TTL_MS)]);
      const request = prompt<PairRequest>();
      const confirm: SponsorOptions["confirm"] = (incoming, abort) => {
        if (incoming.role !== "machine") throw new EnrollmentFailure("wrong_role");
        return request.ask(incoming, abort);
      };
      let expiresAt: number | undefined;
      const done = (async () => {
        if (pair.transport === "local") {
          if (!input.local) throw new EnrollmentFailure("local_unavailable");
          const link = await input.local(active);
          try {
            const result = await run(link, { kind: "local", relay: relay.socketUrl }, active, undefined, confirm, link.check);
            await link.flush?.();
            return result;
          }
          finally { link.close(); }
        }
        let code;
        try {
          if (pair.code.startsWith("bosun:")) code = parsePairQr(pair.code);
          else if (/\s/.test(pair.code)) code = parsePairWords(pair.code, relay.socketUrl);
          else code = parsePairShortCode(pair.code, relay.socketUrl);
          if (new URL(code.relay).origin !== new URL(relay.socketUrl).origin) throw failed();
        } catch (error) {
          if (error instanceof ProtocolError && error.code === "expired") throw mapped(error);
          throw new EnrollmentFailure("invalid_machine_code");
        }
        try {
          const link = await rendezvous.join(b64u(code.rv), active).catch(error => {
            if (error instanceof ProtocolError) {
              if (error.code === "rv_not_found" || error.code === "rv_busy") throw new EnrollmentFailure("machine_room_missing");
              if (error.code === "pair_closed") throw new EnrollmentFailure("machine_offline");
            }
            throw error;
          });
          expiresAt = Math.min(code.expiresAt ?? Infinity, link.expiresAt);
          try { return await run(link, { kind: "code", code }, active, undefined, confirm); }
          finally { link.close(); }
        } catch (error) {
          if (error instanceof ProtocolError) {
            if (error.code === "rv_not_found" || error.code === "rv_busy") throw new EnrollmentFailure("invalid_machine_code");
            if (error.code === "pair_closed") throw new EnrollmentFailure("machine_disconnected");
          }
          throw error;
        } finally { code.secret.fill(0); }
      })().catch(error => { throw mapped(error); });
      try {
        const machine = await receivePrompt(request.ready, done, active);
        return {
          ...candidate(machine, expiresAt, request, done, close),
          role: "machine",
          transport: pair.transport,
          ...(pair.transport === "remote" && { idCode: [machine.device] }),
        };
      } catch (error) { close(); throw error; }
    },
  };
}
