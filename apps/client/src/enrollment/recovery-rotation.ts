import { canonicalize } from "@bosun/crypto";
import {
  buildRecoveryRotationAbort, createRecoveryReplacement, entryHash, parseCheckpoint, parseDeviceEntry,
  recoveryRotateEntry, restoreAccount, verifyRecoveryKeys,
  type AccountKeys, type Checkpoint, type DeviceEntry, type DeviceIdentity, type DeviceList, type RecoveryRotateEntry,
  type RecoveryRotationAbort, type RecoveryRotationSupport,
} from "@bosun/identity";
import { b64u, ProtocolError } from "@bosun/protocol";
import type { EnrollmentJournal } from "./first-device";
import { verifiedList } from "./joined-device";
import type { EnrollmentSocket, RecoveryRotationSession, RelayBinding } from "./provisioning-relay";

const MAX_SIGN_IN_AGE = 300_000;
type Status = "none" | "pending" | "committed" | "superseded" | "conflict";

interface StagedRotation {
  v: 0;
  relay: string;
  checkpoint: Checkpoint;
  entry: RecoveryRotateEntry;
}

export interface RecoveryRotationPreparation {
  /** A candidate recovery code. It takes effect only after confirmed commit. */
  readonly code: string;
  confirm(reenteredCode: string, signal: AbortSignal): Promise<"committed" | "superseded" | "conflict">;
  close(): void;
}

export interface RecoveryRotationPort {
  beginAuthorization(email: string, signal: AbortSignal): Promise<void>;
  finishAuthorization(email: string, otp: string, signal: AbortSignal): Promise<RecoveryRotationSession>;
  clearAuthorization(): void;
  prepare(currentCode: string, authorization: RecoveryRotationSession, signal: AbortSignal): Promise<RecoveryRotationPreparation>;
  pending(signal: AbortSignal): Promise<Status>;
  /**
   * The person gave up on a staged rotation. The journal is dropped ONLY when the signed list proves the entry can never apply (another
   * entry took its sequence number: `superseded`/`conflict`). A rotation the service does not have yet (`pending`) stays staged and is
   * reported `unresolved`: the account service has no fence, so a commit already on its way (a lost reply, a request still in flight) may land
   * AFTER this call, and then the new code is the one that works. `committed` is left for `resume` to verify against the new code. The
   * journal holds the signed entry and with it the new code's public keys, which is what any later check needs.
   * See the contract issue for the service-side guarantee that would let this clear a pending rotation.
   */
  abandon(signal: AbortSignal): Promise<"unresolved" | Status>;
  /** Explicit resume. A pending candidate requires both codes and a fresh sign-in. */
  resume(input: {
    replacementCode: string;
    currentCode?: string;
    authorization?: RecoveryRotationSession;
  }, signal: AbortSignal): Promise<"committed" | "superseded" | "conflict">;
}

function erase(keys: AccountKeys): void {
  keys.root.seed.fill(0);
  keys.rbox.secretKey.fill(0);
}

function refusal(code: string): never {
  throw new ProtocolError(code, "Recovery rotation could not proceed");
}

export async function bindRecoveryAuthorization(account: string, signedIn: Promise<RelayBinding>) {
  const binding = await signedIn;
  if (binding.accountId !== account || !binding.recoveryRotation) {
    void binding.signOut(AbortSignal.timeout(3_000));
    refusal(binding.accountId !== account ? "wrong_account" : "recovery_upgrade_required");
  }
  return { session: binding.recoveryRotation, close: () => { void binding.signOut(AbortSignal.timeout(3_000)); } };
}

function sameHead(a: Checkpoint, b: Checkpoint): boolean {
  return a.account === b.account && a.seq === b.seq && a.hash === b.hash;
}

function statusOf(list: DeviceList, staged: StagedRotation): Exclude<Status, "none"> {
  list.checkTrusted(staged.checkpoint);
  const entry = list.entries[staged.entry.seq - 1];
  if (!entry) return "pending";
  if (canonicalize(entry) !== canonicalize(staged.entry)) return "conflict";
  return list.recoveryGeneration === staged.entry.generation ? "committed" : "superseded";
}

function checkReplacement(keys: AccountKeys, proposed: { root: string; rbox: string }) {
  if (keys.recoveryVersion !== 1 || b64u(keys.root.publicKey) !== proposed.root ||
      b64u(keys.rbox.publicKey) !== proposed.rbox) refusal("bad_recovery_code");
}

/** The journal stores only the exact signed transition and its verified predecessor.
 * Signing authority and the replacement remain local while the person confirms the code. */
export function recoveryRotation(input: {
  account: string;
  relay: string;
  device: DeviceIdentity;
  journal: EnrollmentJournal;
  trustedList(): DeviceList;
  connect(signal: AbortSignal): Promise<EnrollmentSocket>;
  reauthenticate?: {
    begin(email: string, signal: AbortSignal): Promise<void>;
    finish(email: string, otp: string, signal: AbortSignal): Promise<{ session: RecoveryRotationSession; close(): void }>;
  };
  observeFork?(entry: DeviceEntry): Promise<void>;
  /** Optional server-side abort fence (POST /v0/recovery/rotate/abort). */
  abort?(payload: RecoveryRotationAbort, signal: AbortSignal): Promise<"aborted" | "applied">;
  /** Called after a replacement recovery code has been durably committed on the server. */
  onCommitted?(replacementCode: string): Promise<void> | void;
  now?: () => number;
}): RecoveryRotationPort & { close(): void } {
  const { account, device, journal } = input;
  const now = input.now ?? Date.now;
  const lifetime = new AbortController();
  let queue = Promise.resolve();
  let preparation: RecoveryRotationPreparation | undefined;
  let authorizationBinding: { session: RecoveryRotationSession; close(): void } | undefined;
  const clearAuthorization = () => {
    authorizationBinding?.close();
    authorizationBinding = undefined;
  };

  function serialize<T>(signal: AbortSignal, task: (active: AbortSignal) => Promise<T>): Promise<T> {
    const active = AbortSignal.any([lifetime.signal, signal]);
    const result = queue.then(() => {
      active.throwIfAborted();
      return task(active);
    });
    queue = result.then(() => {}, () => {});
    return result;
  }

  async function readStage(): Promise<StagedRotation | null> {
    const raw = await journal.read();
    if (raw === null) return null;
    const body: unknown = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 4 ||
        !("v" in body) || body.v !== 0 || !("relay" in body) || body.relay !== input.relay ||
        !("checkpoint" in body) || !("entry" in body)) refusal("recovery_integrity");
    const entry = parseDeviceEntry(body.entry);
    const checkpoint = parseCheckpoint(body.checkpoint);
    if (entry.op !== "recovery_rotate" || entry.author !== device.device || entry.account !== account ||
        !sameHead(checkpoint, { account, seq: entry.seq - 1, hash: entry.prev })) refusal("recovery_integrity");
    return { v: 0, relay: input.relay, entry, checkpoint };
  }

  function requireFresh(authorization: RecoveryRotationSession | undefined): RecoveryRotationSession {
    if (!authorization || authorization.account !== account) refusal("reauth_required");
    const age = now() - authorization.signedInAt;
    if (!Number.isSafeInteger(age) || age < 0 || age > MAX_SIGN_IN_AGE) refusal("reauth_required");
    if (authorization.supported !== true) refusal("recovery_upgrade_required");
    return authorization;
  }

  async function observe(signal: AbortSignal, trusted?: Checkpoint) {
    const locallyVerified = input.trustedList();
    locallyVerified.requireOpen();
    const socket = await input.connect(signal);
    try {
      const list = await verifiedList(socket, account);
      try { list.checkTrusted(locallyVerified.checkpoint()); }
      catch (error) {
        if (error instanceof ProtocolError && error.code === "fork") {
          const conflicting = list.entries.find(entry => {
            const pinned = locallyVerified.hashAt(entry.seq);
            return pinned && b64u(pinned) !== b64u(entryHash(entry));
          });
          if (conflicting) await input.observeFork?.(conflicting);
        }
        throw error;
      }
      if (trusted) list.checkTrusted(trusted);
      return list;
    } finally { socket.close(); }
  }

  async function collect(checkpoint: Checkpoint, signal: AbortSignal) {
    const socket = await input.connect(signal);
    try {
      const list = await verifiedList(socket, account, checkpoint);
      if (!sameHead(list.checkpoint(), checkpoint)) refusal("seq_conflict");
      if (!socket.collectRecoverySupport) refusal("recovery_upgrade_required");
      return await socket.collectRecoverySupport(list, now);
    } finally { socket.close(); }
  }

  async function settle(staged: StagedRotation, replacement: AccountKeys, signal: AbortSignal) {
    const list = await observe(signal, staged.checkpoint);
    const status = statusOf(list, staged);
    if (status === "committed") verifyRecoveryKeys(list, replacement, staged.entry.generation);
    if (status !== "pending") await journal.clear();
    return status;
  }

  async function commit(
    staged: StagedRotation, replacement: AccountKeys, authorization: RecoveryRotationSession,
    evidence: readonly RecoveryRotationSupport[], signal: AbortSignal,
  ) {
    requireFresh(authorization);
    signal.throwIfAborted();
    let responseError: unknown;
    try {
      const { head } = await authorization.commit(staged.entry, evidence, signal);
      if (head.seq !== staged.entry.seq || head.hash !== b64u(entryHash(staged.entry))) refusal("recovery_integrity");
    } catch (error) {
      responseError = error;
    }
    signal.throwIfAborted();
    const observed = await settle(staged, replacement, signal);
    if (observed !== "pending") return observed;
    throw responseError ?? new ProtocolError("recovery_unavailable", "Recovery rotation is awaiting confirmation");
  }

  return {
    beginAuthorization(email, signal) {
      return serialize(signal, async active => {
        if (!input.reauthenticate) refusal("recovery_upgrade_required");
        await input.reauthenticate.begin(email, active);
      });
    },
    finishAuthorization(email, otp, signal) {
      return serialize(signal, async active => {
        if (!input.reauthenticate) refusal("recovery_upgrade_required");
        clearAuthorization();
        const binding = await input.reauthenticate.finish(email, otp, active);
        try {
          active.throwIfAborted();
          requireFresh(binding.session);
          authorizationBinding = binding;
          return binding.session;
        } catch (error) {
          binding.close();
          throw error;
        }
      });
    },
    clearAuthorization,
    prepare(currentCode, authorization, signal) {
      return serialize(signal, async active => {
        requireFresh(authorization);
        if (preparation || await readStage()) refusal("recovery_pending");
        const list = await observe(active);
        const checkpoint = list.checkpoint();
        if (list.recoveryGeneration >= 64) refusal("rotation_limit");
        const current = restoreAccount(currentCode, account);
        let handedOff = false;
        try {
          verifyRecoveryKeys(list, current);
          const evidence = await collect(checkpoint, active);
          requireFresh(authorization);
          active.throwIfAborted();
          const generated = createRecoveryReplacement(account);
          let code = generated.recoveryCode;
          const proposed = { root: b64u(generated.keys.root.publicKey), rbox: b64u(generated.keys.rbox.publicKey) };
          erase(generated.keys);
          const controller = new AbortController();
          const expiry = setTimeout(() => pending.close(), Math.max(0, authorization.signedInAt + MAX_SIGN_IN_AGE - now()));
          const pending: RecoveryRotationPreparation = {
            get code() { return code; },
            confirm(reentered, signal) {
              return serialize(AbortSignal.any([signal, controller.signal]), async confirming => {
                if (preparation !== pending) refusal("recovery_pending");
                requireFresh(authorization);
                const replacement = restoreAccount(reentered, account);
                try {
                  checkReplacement(replacement, proposed);
                  const support = evidence.every(item => item.expiresAt > now() + 1_000)
                    ? evidence : await collect(checkpoint, confirming);
                  requireFresh(authorization);
                  const observed = await observe(confirming, checkpoint);
                  if (!sameHead(observed.checkpoint(), checkpoint)) refusal("seq_conflict");
                  confirming.throwIfAborted();
                  const entry = recoveryRotateEntry(observed, { current, replacement, author: device, at: now() });
                  const staged: StagedRotation = { v: 0, relay: input.relay, checkpoint, entry };
                  await journal.save(JSON.stringify(staged));
                  code = "";
                  erase(current);
                  clearTimeout(expiry);
                  preparation = undefined;
                  const result = await commit(staged, replacement, authorization, support, confirming);
                  if (result === "committed") await input.onCommitted?.(reentered);
                  return result;
                } finally { erase(replacement); }
              });
            },
            close() {
              controller.abort();
              clearTimeout(expiry);
              code = "";
              erase(current);
              if (preparation === pending) preparation = undefined;
            },
          };
          preparation = pending;
          handedOff = true;
          return pending;
        } finally { if (!handedOff) erase(current); }
      });
    },
    pending(signal) {
      return serialize(signal, async active => {
        const staged = await readStage();
        return staged ? statusOf(await observe(active, staged.checkpoint), staged) : "none";
      });
    },
    abandon(signal) {
      return serialize(signal, async active => {
        if (preparation) refusal("recovery_pending");
        const staged = await readStage();
        if (!staged) return "none";
        // Read the signed list first: a rotation the service already applied is not abandoned (a reply may only have been lost), and one it
        // has not applied YET is not either unless the account service fences it via /v0/recovery/rotate/abort.
        const observed = await observe(active, staged.checkpoint);
        const status = statusOf(observed, staged);
        if (status === "pending") {
          if (!input.abort) return "unresolved";
          try {
            const payload = buildRecoveryRotationAbort(staged.entry, device);
            const outcome = await input.abort(payload, active);
            if (outcome === "aborted") {
              await journal.clear();
              return "superseded";
            }
            if (outcome === "applied") return "committed";
          } catch {
            // Fall back to unresolved if the abort fence is unsupported or unreachable.
          }
          return "unresolved";
        }
        if (status === "superseded" || status === "conflict") await journal.clear();
        return status;
      });
    },
    resume({ replacementCode, currentCode, authorization }, signal) {
      return serialize(signal, async active => {
        if (preparation) refusal("recovery_pending");
        const staged = await readStage();
        if (!staged) return refusal("recovery_pending");
        const list = await observe(active, staged.checkpoint);
        const status = statusOf(list, staged);
        if (status === "conflict" || status === "superseded") {
          await journal.clear();
          return status;
        }
        const replacement = restoreAccount(replacementCode, account);
        try {
          checkReplacement(replacement, staged.entry);
          if (status === "committed") {
            verifyRecoveryKeys(list, replacement, staged.entry.generation);
            await journal.clear();
            await input.onCommitted?.(replacementCode);
            return status;
          }
          if (!currentCode) return refusal("bad_recovery_code");
          const authorized = requireFresh(authorization);
          const current = restoreAccount(currentCode, account);
          try { verifyRecoveryKeys(list, current, staged.entry.generation - 1); }
          finally { erase(current); }
          // The journal is not an authority. Verify every signature and the
          // predecessor before sending the staged entry to the service.
          list.append(staged.entry);
          const support = await collect(staged.checkpoint, active);
          const result = await commit(staged, replacement, authorized, support, active);
          if (result === "committed") await input.onCommitted?.(replacementCode);
          return result;
        } finally { erase(replacement); }
      });
    },
    close() {
      clearAuthorization();
      lifetime.abort();
      preparation?.close();
    },
  };
}
