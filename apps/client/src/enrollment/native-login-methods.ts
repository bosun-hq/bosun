import { isAccountId } from "@bosun/identity";
import { isRelayLoopback } from "@bosun/protocol";
import { readNativeAccountCookie, requestNativeAccount } from "./native-account-http";

export interface LoginMethods {
  account: string;
  email: { address: string; verified: boolean; canSignIn: boolean; canChange: boolean };
  passkeys: { id: string; name: string | null; createdAt: number | null }[];
  github: { id: string; linkedAt: number | null; canSignIn: boolean }[];
}

const errors = [
  "unauthorized", "forbidden", "disabled", "reauth_required", "last_method", "not_found",
  "invalid", "invalid_code", "expired_code", "invalid_passkey", "email_in_use",
  "method_limit", "rate_limit", "unavailable",
] as const;
export type LoginMethodsErrorCode = (typeof errors)[number] | "wrong_account" | "network" | "unexpected" | "unsupported";

export class LoginMethodsError extends Error {
  /** `status` is the HTTP status of a refusal, when there was one: it tells a server without these endpoints (404) from one that refused. */
  constructor(readonly code: LoginMethodsErrorCode, readonly retryAfterSeconds?: number, readonly status?: number) {
    super(code);
  }
}

/**
 * Whether the server has the login-methods endpoints. `unsupported`: it answered, and not as this API does (an older or self-hosted
 * server). `forbidden`: it answered 403, which is how the account service refuses an `Origin` it was not configured for (checked before
 * anything else): the endpoints may well exist, but every call would be refused, so it is neither "supported" nor "too old".
 */
export type LoginMethodsSupport = "supported" | "unsupported" | "forbidden";

export interface PasskeyCeremony<Options, Credential, Extra extends unknown[] = []> {
  readonly options: Options;
  finish(credential: Credential, ...args: Extra): Promise<LoginMethods>;
  cancel(): void;
}

const isDate = (value: unknown) => value === null || Number.isSafeInteger(value);
function snapshot(raw: unknown, account: string): LoginMethods {
  const value = raw as Partial<LoginMethods> | null;
  if (isAccountId(value?.account) && value.account !== account) throw new LoginMethodsError("wrong_account");
  if (value?.account !== account || !value.email || typeof value.email.address !== "string" ||
      typeof value.email.verified !== "boolean" || typeof value.email.canSignIn !== "boolean" ||
      typeof value.email.canChange !== "boolean" ||
      !Array.isArray(value.passkeys) || !value.passkeys.every(key =>
        key && typeof key.id === "string" && (key.name === null || typeof key.name === "string") && isDate(key.createdAt)) ||
      !Array.isArray(value.github) || !value.github.every(link =>
        link && typeof link.id === "string" && isDate(link.linkedAt) &&
        typeof link.canSignIn === "boolean")) throw new LoginMethodsError("unexpected");
  return value as LoginMethods;
}

function cookie(response: Response, name: string): string {
  const result = readNativeAccountCookie(response, name);
  if (!result) throw new LoginMethodsError("unexpected", undefined, response.status);
  return result;
}

async function refusal(response: Response): Promise<LoginMethodsError> {
  const { status } = response;
  if (status === 401) return new LoginMethodsError("unauthorized", undefined, status);
  const body = await response.json().catch(() => null) as { error?: (typeof errors)[number] } | null;
  const code = body?.error && errors.includes(body.error) ? body.error
    : status === 403 ? "forbidden" : status === 404 ? "unavailable" : "unexpected";
  const wait = Number(response.headers.get("Retry-After"));
  return new LoginMethodsError(code, Number.isSafeInteger(wait) && wait > 0 ? wait : undefined, status);
}

async function requireApiResponse(response: Response) {
  const type = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  // Older Bosun relays answer unknown paths with their plain-text banner.
  if (type === "text/html" || type === "application/xhtml+xml" ||
      (type === "text/plain" && await response.clone().text().catch(() => null) === "bosun-relay\n")) {
    throw new LoginMethodsError("unsupported", undefined, response.status);
  }
}

/** In-memory, account-bound native auth. The caller presents OS WebAuthn using the JSON
 * options and hands its JSON credential back to finish. No URL is opened by this API. */
export function loginMethodsClient(
  endpoint: string, account: string,
  send: (url: string, init?: RequestInit) => Promise<Response> = fetch,
) {
  const relay = new URL(endpoint);
  if (!isAccountId(account) || relay.username || relay.password || relay.search || relay.hash ||
      (relay.protocol !== "wss:" && !(relay.protocol === "ws:" && isRelayLoopback(relay.hostname)))) {
    throw new LoginMethodsError("invalid");
  }
  const origin = relay.origin.replace(/^ws/, "http");
  let session: string | undefined;
  let generation = 0;
  let disposed = false;

  async function exchange(path: string, signal: AbortSignal, cookies?: string, payload?: object) {
    if (disposed) throw new LoginMethodsError("unauthorized");
    const headers = new Headers({ Origin: origin });
    if (cookies) headers.set("Cookie", cookies);
    if (payload) headers.set("Content-Type", "application/json");
    let response: Response;
    try {
      response = await requestNativeAccount(send, origin + "/v0/account/login-methods" + path, {
        method: payload ? "POST" : "GET", headers, signal,
        ...(payload && { body: JSON.stringify(payload) }),
      });
    } catch {
      signal.throwIfAborted();
      throw new LoginMethodsError("network");
    }
    signal.throwIfAborted();
    return response;
  }
  async function request(path: string, signal: AbortSignal, cookies?: string, payload?: object) {
    const stamp = generation;
    const response = await exchange(path, signal, cookies, payload);
    if (stamp !== generation) throw new LoginMethodsError("unauthorized");
    if (!response.ok) {
      const error = await refusal(response);
      signal.throwIfAborted();
      if (stamp !== generation) throw new LoginMethodsError("unauthorized");
      if (cookies === session && error.code === "unauthorized") session = undefined;
      throw error;
    }
    await requireApiResponse(response);
    signal.throwIfAborted();
    if (stamp !== generation) throw new LoginMethodsError("unauthorized");
    return response;
  }
  function signedIn() {
    if (!session || disposed) throw new LoginMethodsError("reauth_required");
    return session;
  }
  async function read(response: Response) {
    if (response.status === 204 || response.status === 205) {
      throw new LoginMethodsError("unsupported", undefined, response.status);
    }
    return snapshot(await response.json().catch(() => null), account);
  }
  /** The begin calls answer 204 with no body. */
  async function begun(response: Response) {
    if (response.status !== 204) throw new LoginMethodsError("unexpected", undefined, response.status);
  }
  async function list(signal: AbortSignal) {
    return read(await request("", signal, signedIn()));
  }
  async function install(response: Response, signal: AbortSignal, stamp: number) {
    const pending = cookie(response, "better-auth.session_token");
    const methods = await read(await request("", signal, pending));
    if (generation !== stamp) throw new LoginMethodsError("unauthorized");
    session = pending;
    return methods;
  }
  async function options<T extends { challenge: string }>(response: Response, rp: (options: T) => string | undefined) {
    const value = await response.json().catch(() => null) as T | null;
    if (!value || !/^[a-zA-Z0-9_-]{16,256}$/.test(value.challenge) || rp(value) !== relay.hostname) {
      throw new LoginMethodsError("unexpected");
    }
    return value;
  }
  async function update(path: string, body: object, signal: AbortSignal) {
    return read(await request(path, signal, signedIn(), body));
  }

  return {
    list,
    /** Check the HTTP status before decoding the body. The unauthenticated list returns 401 when the endpoint exists. */
    async probe(signal: AbortSignal): Promise<LoginMethodsSupport> {
      const response = await exchange("", signal);
      if (response.status === 401) return "supported";
      if (response.status === 403) return "forbidden";
      if (response.status === 404) return "unsupported";
      if (!response.ok) throw await refusal(response);
      try {
        await requireApiResponse(response);
        await read(response);
      } catch (error) {
        if (!(error instanceof LoginMethodsError)) throw error;
        if (error.code === "unsupported") return "unsupported";
        if (error.code === "wrong_account") return "forbidden";
        throw error;
      }
      return "supported";
    },
    async beginEmailReauth(email: string, signal: AbortSignal) {
      await begun(await request("/reauth/email/begin", signal, undefined, { account, email }));
    },
    async finishEmailReauth(email: string, otp: string, signal: AbortSignal) {
      const stamp = ++generation;
      session = undefined;
      return install(await request("/reauth/email/finish", signal, undefined, { account, email, otp }), signal, stamp);
    },
    async beginPasskeyReauth(signal: AbortSignal, email?: string): Promise<
      PasskeyCeremony<PublicKeyCredentialRequestOptionsJSON, AuthenticationResponseJSON, [AbortSignal]>
    > {
      const stamp = ++generation;
      session = undefined;
      const response = await request("/reauth/passkey/begin", signal, undefined, { account, ...(email && { email }) });
      let challenge: string | undefined = cookie(response, "better-auth.better-auth-passkey");
      return {
        options: await options<PublicKeyCredentialRequestOptionsJSON>(response, value => value.rpId),
        async finish(credential, abort) {
          if (!challenge || generation !== stamp) throw new LoginMethodsError("invalid_passkey");
          const boundChallenge = challenge;
          challenge = undefined;
          return install(await request("/reauth/passkey/finish", abort, boundChallenge, { account, response: credential }), abort, stamp);
        },
        cancel() { challenge = undefined; },
      };
    },
    async beginPasskeyRegistration(signal: AbortSignal): Promise<
      PasskeyCeremony<PublicKeyCredentialCreationOptionsJSON, RegistrationResponseJSON, [AbortSignal, string?]>
    > {
      const bound = signedIn();
      const stamp = generation;
      const response = await request("/passkeys/begin", signal, bound);
      let challenge: string | undefined = cookie(response, "better-auth.better-auth-passkey");
      return {
        options: await options<PublicKeyCredentialCreationOptionsJSON>(response, value => value.rp?.id),
        async finish(credential, abort, name) {
          if (!challenge || generation !== stamp || session !== bound) throw new LoginMethodsError("invalid_passkey");
          const boundChallenge = challenge;
          challenge = undefined;
          return read(await request("/passkeys/finish", abort, bound + "; " + boundChallenge, { response: credential, name }));
        },
        cancel() { challenge = undefined; },
      };
    },
    deletePasskey: (id: string, signal: AbortSignal) => update("/passkeys/delete", { id }, signal),
    unlinkGithub: (id: string, signal: AbortSignal) => update("/github/unlink", { id }, signal),
    async beginEmailChange(email: string, signal: AbortSignal) {
      await begun(await request("/email/begin", signal, signedIn(), { email }));
    },
    finishEmailChange: (email: string, otp: string, signal: AbortSignal) => update("/email/finish", { email, otp }, signal),
    async revokeSession(signal?: AbortSignal) {
      const active = session;
      generation++;
      session = undefined;
      if (!active) return;
      try {
        await requestNativeAccount(send, origin + "/api/auth/sign-out", {
          method: "POST",
          headers: new Headers({ Origin: origin, Cookie: active, "Content-Type": "application/json" }),
          body: "{}",
          ...(signal && { signal }),
        });
      } catch { /* Best-effort server session revocation; local session is already cleared. */ }
    },
    clearSession() { generation++; session = undefined; },
    dispose() { disposed = true; generation++; session = undefined; },
  };
}

export type LoginMethodsClient = ReturnType<typeof loginMethodsClient>;
