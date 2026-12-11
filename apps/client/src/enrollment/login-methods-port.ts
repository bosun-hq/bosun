// The production `LoginMethodsPort`: the 登录方式 page's seam, built from the native account client (`native-login-methods.ts`) and the
// device-side recovery rotation (`recovery-rotation.ts`). No UI and no nsh import, so the same function is used by the desktop host and
// by the tests that run it against a real account service.
//
// Nothing here opens a web page, and nothing is logged: only fixed failure kinds leave this module. Every call is cancellable: the page's
// signal and the port's own lifetime (`close()`) are joined and handed to the request in flight. Passkeys are used only where the host
// supplies a platform WebAuthn (`passkeys`); the app has no native module for it today, so `canAddPasskey` is false and neither adding a
// passkey nor verifying with one is offered.

import { ProtocolError } from "@bosun/protocol";
import {
  LoginMethodsFailure, classifyLoginMethodsError, type LoginMethod, type LoginMethodsFailureKind, type LoginMethodsPort, type LoginReauth,
  type RecoveryRegeneration, type RecoveryStepUp, type StagedRecovery, type StagedRecoveryPort,
} from "./login-methods";
import { LoginMethodsError, type LoginMethods, type LoginMethodsClient } from "./native-login-methods";
import type { RecoveryRotationPort, RecoveryRotationPreparation } from "./recovery-rotation";
import { EnrollmentFailure } from "./adapter";
import type { AccountDetails } from "./account";

/** The platform's WebAuthn, as JSON in and out. The app has none yet; a host that gets one supplies it here and nothing else changes. */
export interface PasskeyPlatform {
  create(options: PublicKeyCredentialCreationOptionsJSON, signal: AbortSignal): Promise<RegistrationResponseJSON>;
  get(options: PublicKeyCredentialRequestOptionsJSON, signal: AbortSignal): Promise<AuthenticationResponseJSON>;
}

export interface LoginMethodsHost {
  client: Pick<LoginMethodsClient, "list" | "probe" | "beginEmailReauth" | "finishEmailReauth" | "beginPasskeyReauth" | "beginPasskeyRegistration" |
    "deletePasskey" | "unlinkGithub" | "beginEmailChange" | "finishEmailChange" | "clearSession">;
  /** Absent: the recovery code cannot be regenerated from this client and the page says nothing about it being possible. */
  rotation?: Pick<RecoveryRotationPort, "beginAuthorization" | "finishAuthorization" | "clearAuthorization" | "prepare" | "pending" | "resume" | "abandon">;
  /** The address this client signed in with, if it knows it. */
  email(): string | undefined;
  passkeys?: PasskeyPlatform;
}

export type ProductionLoginMethodsPort = LoginMethodsPort & { close(): void };

const failure = (kind: LoginMethodsFailureKind) => new LoginMethodsFailure(kind);

/** Native account client codes -> the page's kinds. `action` decides the two codes whose meaning depends on the call. */
function nativeKind(error: LoginMethodsError, action: "email-start" | "email-confirm" | "other"): LoginMethodsFailureKind {
  switch (error.code) {
    case "unauthorized": case "reauth_required": return "reauth_required";
    case "forbidden": case "disabled": case "wrong_account": return "forbidden";
    case "last_method": return "last_method";
    case "not_found": return "gone";
    case "invalid_code": return "invalid_code";
    case "expired_code": return "expired_code";
    case "invalid_passkey": return "invalid_passkey";
    case "email_in_use": return "email_in_use";
    case "method_limit": return "method_limit";
    case "rate_limit": return "rate_limited";
    case "network": return "offline";
    // "invalid" is a malformed or no-longer-pending request: for the address step it is a bad address, for the code step the pending
    // change is gone (used, or expired), which is what the person needs to hear.
    case "invalid": return action === "email-start" ? "invalid_email" : action === "email-confirm" ? "expired_code" : "unknown";
    // A 404 is a server without the endpoint; any other "unavailable" is a service that could not do it now (mail, plugin): unknown.
    case "unavailable": return error.status === 404 ? "unsupported" : "unknown";
    case "unsupported": return "unsupported";
    default: return "unknown";
  }
}

/** Rotation and sign-in failures (`ProtocolError`, `EnrollmentFailure`) -> the page's kinds. */
function rotationKind(error: unknown): LoginMethodsFailureKind {
  const code: string | undefined = error instanceof ProtocolError || error instanceof EnrollmentFailure ? error.code : undefined;
  switch (code) {
    case "bad_recovery_code": case "wrong_account": return "invalid_recovery_code";
    case "reauth_required": case "unauthorized": return "reauth_required";
    case "recovery_upgrade_required": return "unsupported";
    case "recovery_pending": return "recovery_pending";
    case "seq_conflict": case "stale_recovery_generation": case "superseded": return "conflict";
    case "rate_limited": case "rate_limit": return "rate_limited";
    case "invalid_code": case "code_attempts": return "invalid_code";
    case "invalid_email": return "invalid_email";
    case "account_disabled": case "disabled": return "forbidden";
    case "network": case "blocked": case "host_not_granted": return "offline";
    default: return "unknown";
  }
}

/** Anything a call threw -> a `LoginMethodsFailure`. A cancelled call stays cancelled; only the kind is kept. */
function toFailure(error: unknown, action: "email-start" | "email-confirm" | "other" | "rotation" = "other"): LoginMethodsFailure {
  if (error instanceof LoginMethodsFailure) return error;
  if (error instanceof LoginMethodsError) return failure(nativeKind(error, action === "rotation" ? "other" : action));
  const general = classifyLoginMethodsError(error);
  if (general === "cancelled") return failure("cancelled");
  const kind = rotationKind(error);
  return failure(kind !== "unknown" ? kind : general);
}

/** The service's snapshot as the page's rows. A field the service does not report is left out. */
export function methodsOf(snapshot: LoginMethods): LoginMethod[] {
  return [
    { kind: "email", id: "email", address: snapshot.email.address, canChange: snapshot.email.canChange, canSignIn: snapshot.email.canSignIn },
    ...snapshot.passkeys.map((key): LoginMethod => ({
      kind: "passkey", id: key.id, ...(key.name && { name: key.name }), ...(key.createdAt !== null && { createdAt: key.createdAt }),
    })),
    ...snapshot.github.map((link): LoginMethod => ({ kind: "github", id: link.id, ...(link.linkedAt !== null && { linkedAt: link.linkedAt }) })),
  ];
}

export function buildLoginMethodsPort(host: LoginMethodsHost): ProductionLoginMethodsPort {
  const { client, rotation, passkeys } = host;
  let lifetime = new AbortController();
  type Support = "supported" | "unsupported" | "forbidden";
  let support: Support | undefined;
  let probing: Promise<Support> | undefined;
  let typed: string | undefined;
  let prepared: RecoveryRotationPreparation | undefined;

  /** The page's signal joined with this port's lifetime: `close()` cancels everything in flight. */
  const joined = (signal?: AbortSignal) => signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
  async function run<T>(signal: AbortSignal | undefined, action: "email-start" | "email-confirm" | "other" | "rotation",
    work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const active = joined(signal);
    try {
      active.throwIfAborted();
      return await work(active);
    } catch (error) { throw toFailure(error, action); }
  }

  const sendCode = (email: string, signal?: AbortSignal) => run(signal, "other", async active => { await client.beginEmailReauth(email, active); });
  const reauth: LoginReauth = {
    get email() { return host.email(); },
    sendCode,
    verifyCode: (email, code, signal) => run(signal, "other", async active => {
      await client.finishEmailReauth(email, code, active);
      typed = email;
    }),
    ...(passkeys && {
      verifyPasskey: (signal?: AbortSignal) => run(signal, "other", async active => {
        const ceremony = await client.beginPasskeyReauth(active, host.email());
        try { await ceremony.finish(await passkeys.get(ceremony.options, active), active); }
        catch (error) { ceremony.cancel(); throw error; }
      }),
    }),
  };

  const recoveryStepUp: RecoveryStepUp | undefined = rotation && {
    get email() { return host.email() ?? typed; },
    sendCode: (email, signal) => run(signal, "rotation", async active => { await rotation.beginAuthorization(email, active); }),
  };

  async function regenerate(credentials: { currentCode: string; email: string; otp: string } | undefined, signal?: AbortSignal): Promise<RecoveryRegeneration> {
    if (!rotation || !credentials) throw failure("unsupported");
    return run(signal, "rotation", async active => {
      prepared?.close();
      prepared = undefined;
      const session = await rotation.finishAuthorization(credentials.email, credentials.otp, active);
      const preparation = await rotation.prepare(credentials.currentCode, session, active);
      prepared = preparation;
      let current: string | undefined = credentials.currentCode;
      let staged = false;
      let done = false;
      const groups = preparation.code.split("-");
      return {
        groups,
        requiresReentry: true,
        async confirmSaved(reentered) {
          if (done) return;
          const typedCode = reentered ?? "";
          try {
            // Once the signed entry is journalled, the preparation is spent: a retry resumes it with the same two codes and the same
            // sign-in. Before that, the preparation is still live and confirming again is the retry.
            const resume = () => rotation.resume({ replacementCode: typedCode, ...(current !== undefined && { currentCode: current }), authorization: session }, joined());
            let result: "committed" | "superseded" | "conflict";
            if (staged) {
              try { result = await resume(); }
              catch (error) {
                // Nothing was journalled after all (the status could not be read): the preparation is still live.
                if (!(error instanceof ProtocolError && error.code === "recovery_pending")) throw error;
                staged = false;
                result = await preparation.confirm(typedCode, joined());
              }
            } else result = await preparation.confirm(typedCode, joined());
            if (result !== "committed") throw failure("conflict");
            done = true;
            current = undefined;
            if (prepared === preparation) prepared = undefined;
          } catch (error) {
            const kind = toFailure(error, "rotation");
            // Whatever the failure, the signed entry may be journalled by now (a sign-in that expired, a throttle, a lost reply, a
            // cancel): ask the journal, and when it cannot be read assume so. A staged rotation is finished or abandoned from the page
            // (`stagedRecovery`); it is never left for a later `prepare` to refuse.
            const status = await rotation.pending(joined()).catch(() => "pending" as const);
            if (status !== "none") staged = true;
            throw kind;
          }
        },
        discard() {
          current = undefined;
          if (!done) preparation.close();
          if (prepared === preparation) prepared = undefined;
        },
      };
    });
  }

  const mapStatus = (status: "none" | "pending" | "committed" | "superseded" | "conflict"): StagedRecovery =>
    status === "committed" ? "active" : status === "superseded" || status === "conflict" ? "ended" : status;
  const stagedRecovery: StagedRecoveryPort | undefined = rotation && {
    status: signal => run(signal, "rotation", async active => {
      const status = await rotation.pending(active);
      // A rotation the list moved past needs no codes to be forgotten.
      if (status === "superseded" || status === "conflict") await rotation.resume({ replacementCode: "" }, active);
      return mapStatus(status);
    }),
    finish: (input, signal) => run(signal, "rotation", async active => {
      let authorization;
      if (input.currentCode !== undefined) {
        if (input.email === undefined || input.otp === undefined) throw failure("reauth_required");
        authorization = await rotation.finishAuthorization(input.email, input.otp, active);
      }
      const result = await rotation.resume({
        replacementCode: input.newCode, ...(input.currentCode !== undefined && { currentCode: input.currentCode }),
        ...(authorization && { authorization }),
      }, active);
      if (result !== "committed") throw failure("conflict");
    }),
    abandon: signal => run(signal, "rotation", async active => {
      const result = await rotation.abandon(active);
      return result === "unresolved" ? "pending" : mapStatus(result);
    }),
  };

  return {
    canAddPasskey: !!passkeys,
    canRegenerateRecovery: !!rotation,
    ...(stagedRecovery && { stagedRecovery }),
    probe(signal) {
      // Only a found server is remembered: an unsupported answer is asked again (the server may have been updated), one request at a time.
      if (support) return Promise.resolve(support);
      // One probe at a time; a page that is left does not cancel it for the next one, so each caller's signal only stops its own wait.
      probing ??= client.probe(lifetime.signal).then(answer => { support = answer === "supported" ? answer : undefined; return answer; }).finally(() => { probing = undefined; });
      return run(signal, "other", () => probing!);
    },
    reauth,
    ...(recoveryStepUp && { recoveryStepUp }),
    listMethods: signal => run(signal, "other", async active => methodsOf(await client.list(active))),
    addPasskey: signal => run(signal, "other", async active => {
      if (!passkeys) throw failure("unsupported");
      const ceremony = await client.beginPasskeyRegistration(active);
      try { await ceremony.finish(await passkeys.create(ceremony.options, active), active); }
      catch (error) { ceremony.cancel(); throw error; }
    }),
    removePasskey: (id, signal) => run(signal, "other", async active => { await client.deletePasskey(id, active); }),
    unlinkGitHub: (id, signal) => run(signal, "other", async active => { await client.unlinkGithub(id, active); }),
    startChangeEmail: (address, signal) => run(signal, "email-start", async active => { await client.beginEmailChange(address, active); }),
    confirmChangeEmail: (address, code, signal) => run(signal, "email-confirm", async active => { await client.finishEmailChange(address, code, active); }),
    regenerateRecoveryCode: regenerate,
    close() {
      lifetime.abort();
      lifetime = new AbortController();
      client.clearSession();
      rotation?.clearAuthorization();
      prepared?.close();
      prepared = undefined;
      typed = undefined;
    },
  };
}

/**
 * The port for a verified account, from what the account's details carry. The desktop host (EnrollmentDesktop.tsx) calls this once per
 * account; `undefined` when the details have no native client (a host that did not wire one shows no 管理登录方式).
 */
export function accountLoginMethodsPort(
  details: Pick<AccountDetails, "loginMethods" | "recoveryRotation" | "profile" | "passkeys">, passkeys?: PasskeyPlatform,
): ProductionLoginMethodsPort | undefined {
  const { loginMethods } = details;
  if (!loginMethods) return undefined;
  const effectivePasskeys = passkeys ?? details.passkeys;
  return buildLoginMethodsPort({
    client: loginMethods, ...(details.recoveryRotation && { rotation: details.recoveryRotation }),
    email: () => details.profile().email, ...(effectivePasskeys && { passkeys: effectivePasskeys }),
  });
}
