import { sameBind } from "../adapters/bind.ts";

const ttl = 10 * 60_000;
const maxRequests = 256;
const exchangeTimeout = 15_000;

export interface McpOAuthRegistration {
  issuer: string;
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  redirectMode: "local" | "client";
  redirectUri: string;
  scopes?: readonly string[];
  resource?: string;
}

type Reason = "oauth_expired" | "oauth_used" | "oauth_unavailable" |
  "oauth_state_mismatch" | "stale_registration" | "not_client" | "invalid";

export class McpOAuthError extends Error {
  constructor(readonly reason: Reason) {
    super(reason);
    this.name = "McpOAuthError";
  }
}

type Lookup = {
  registration(server: string): McpOAuthRegistration | undefined;
  isActiveClient(client: string): boolean;
  fetch?: typeof fetch;
  onChange?: () => void;
};

type Callback = { server: string; request: string; state: string; code: string };

type Pending = {
  server: string;
  client: string;
  fingerprint: string;
  expiresAt: number;
  flow: {
    state: string;
    verifier: string;
    redirectUri: string;
    redirectMode: McpOAuthRegistration["redirectMode"];
    stop: (() => void) | undefined;
  } | undefined;
  timer: ReturnType<typeof setTimeout>;
};

type Credentials = {
  authorization: string;
  expiresAt: number;
  refreshToken: string | undefined;
};

type Grant = Credentials & {
  fingerprint: string;
  client: string;
  refresh?: Promise<string | undefined>;
};

function randomSecret(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

function fingerprint(registration: McpOAuthRegistration): string {
  return JSON.stringify([
    registration.issuer, registration.authorizeUrl, registration.tokenUrl, registration.clientId,
    registration.redirectMode, registration.redirectUri, registration.scopes ?? [], registration.resource,
  ]);
}

function httpsUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new McpOAuthError("oauth_unavailable");
  }
  return url;
}

function redirectUrl(value: string, mode: McpOAuthRegistration["redirectMode"]): URL {
  const url = new URL(value);
  if (url.username || url.password || url.hash || url.search) {
    throw new McpOAuthError("oauth_unavailable");
  }
  const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1";
  if (mode === "local" ? !loopback || !!url.port : !loopback && url.protocol !== "https:") {
    throw new McpOAuthError("oauth_unavailable");
  }
  return url;
}

function parseCredentials(value: unknown): Credentials {
  if (typeof value !== "object" || value === null) throw new McpOAuthError("oauth_unavailable");
  const { access_token, refresh_token, token_type, expires_in } = value as Record<string, unknown>;
  if (typeof access_token !== "string" || !/^[A-Za-z0-9._~+\/-]+=*$/.test(access_token) ||
      typeof token_type !== "string" || token_type.toLowerCase() !== "bearer" ||
      (refresh_token !== undefined && (typeof refresh_token !== "string" || !refresh_token)) ||
      (expires_in !== undefined && (typeof expires_in !== "number" || !Number.isFinite(expires_in) || expires_in <= 0))) {
    throw new McpOAuthError("oauth_unavailable");
  }
  return {
    authorization: `Bearer ${access_token}`,
    expiresAt: expires_in === undefined ? Infinity : Date.now() + expires_in * 1000,
    refreshToken: refresh_token,
  };
}

/** Owner-side OAuth state. Runtime adapters retrieve authorization at request time. */
export class McpOAuth {
  private readonly requests = new Map<string, Pending>();
  private readonly grants = new Map<string, Grant>();
  private readonly exchanges = new Map<string, string>();
  private closed = false;

  constructor(private readonly lookup: Lookup) {}

  start(server: string, client: string) {
    if (!this.lookup.isActiveClient(client)) throw new McpOAuthError("not_client");
    const registration = this.registration(server);
    if (this.requests.size >= maxRequests) throw new McpOAuthError("oauth_unavailable");
    const request = randomSecret();
    const state = randomSecret();
    const verifier = randomSecret();
    const expiresAt = Date.now() + ttl;
    const redirectMode = registration.redirectMode;
    let authorize: URL;
    let redirect: URL;
    let stop: (() => void) | undefined;
    try {
      authorize = httpsUrl(registration.authorizeUrl);
      httpsUrl(registration.issuer);
      httpsUrl(registration.tokenUrl);
      redirect = redirectUrl(registration.redirectUri, redirectMode);
      if (redirectMode === "local") {
        const listener = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          development: false,
          fetch: (incoming) => this.loopback(incoming, redirect, server, request, client),
          error: () => this.loopbackResponse(500),
        });
        stop = () => { void listener.stop(); };
        redirect.port = String(listener.port);
      }
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("client_id", registration.clientId);
      authorize.searchParams.set("redirect_uri", redirect.href);
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("code_challenge", Bun.SHA256.hash(verifier, "base64url"));
      authorize.searchParams.set("code_challenge_method", "S256");
      if (registration.scopes?.length) authorize.searchParams.set("scope", registration.scopes.join(" "));
      if (registration.resource) authorize.searchParams.set("resource", registration.resource);
    } catch {
      stop?.();
      throw new McpOAuthError("oauth_unavailable");
    }

    const timer = setTimeout(() => {
      stop?.();
      this.requests.delete(request);
    }, ttl);
    timer.unref();
    this.requests.set(request, {
      server, client, expiresAt, fingerprint: fingerprint(registration), timer,
      flow: { state, verifier, redirectMode, redirectUri: redirect.href, stop },
    });
    return { request, authorizeUrl: authorize.href, expiresAt, redirectMode };
  }

  async callback(body: Callback, client: string): Promise<void> {
    await this.complete(body, client, "client");
  }

  connected(server: string): boolean {
    const grant = this.grants.get(server);
    return !!grant && this.grantIsCurrent(server, grant) && (grant.expiresAt > Date.now() || !!grant.refreshToken);
  }

  async authorization(server: string): Promise<string | undefined> {
    const grant = this.grants.get(server);
    if (!grant) return;
    const registration = this.lookup.registration(server);
    if (!registration || !this.grantIsCurrent(server, grant)) {
      this.grants.delete(server);
      return;
    }
    if (grant.expiresAt > Date.now()) return grant.authorization;
    if (!grant.refreshToken) {
      this.grants.delete(server);
      return;
    }
    return grant.refresh ??= this.refresh(server, registration, grant, grant.refreshToken);
  }

  close(): void {
    this.closed = true;
    for (const request of this.requests.values()) {
      clearTimeout(request.timer);
      request.flow?.stop?.();
    }
    this.requests.clear();
    this.grants.clear();
    this.exchanges.clear();
  }

  private registration(server: string): McpOAuthRegistration {
    if (this.closed) throw new McpOAuthError("oauth_unavailable");
    const registration = this.lookup.registration(server);
    if (!registration) throw new McpOAuthError("stale_registration");
    return registration;
  }

  private async complete({ server, request, state, code }: Callback, client: string,
    mode: McpOAuthRegistration["redirectMode"]): Promise<void> {
    if (!this.lookup.isActiveClient(client)) throw new McpOAuthError("not_client");
    const registration = this.registration(server);
    const pending = this.requests.get(request);
    if (!pending || pending.expiresAt <= Date.now()) throw new McpOAuthError("oauth_expired");
    if (pending.server !== server || pending.fingerprint !== fingerprint(registration)) {
      throw new McpOAuthError("stale_registration");
    }
    if (pending.client !== client) throw new McpOAuthError("oauth_state_mismatch");
    const flow = pending.flow;
    if (!flow) throw new McpOAuthError("oauth_used");
    if (flow.redirectMode !== mode || !sameBind(flow.state, state)) {
      throw new McpOAuthError("oauth_state_mismatch");
    }
    if (!code || code.length > 8192) throw new McpOAuthError("invalid");

    pending.flow = undefined;
    flow.stop?.();
    this.exchanges.set(server, request);
    try {
      const credentials = await this.exchange(registration, {
        grant_type: "authorization_code",
        code,
        code_verifier: flow.verifier,
        redirect_uri: flow.redirectUri,
      });
      if (!this.lookup.isActiveClient(client)) throw new McpOAuthError("not_client");
      if (fingerprint(this.registration(server)) !== pending.fingerprint) {
        throw new McpOAuthError("stale_registration");
      }
      if (this.exchanges.get(server) !== request) throw new McpOAuthError("oauth_unavailable");
      this.grants.set(server, { ...credentials, fingerprint: pending.fingerprint, client });
      this.lookup.onChange?.();
    } finally {
      if (this.exchanges.get(server) === request) this.exchanges.delete(server);
    }
  }

  private grantIsCurrent(server: string, grant: Grant): boolean {
    const registration = this.lookup.registration(server);
    return !this.closed && this.grants.get(server) === grant && !!registration &&
      fingerprint(registration) === grant.fingerprint && this.lookup.isActiveClient(grant.client);
  }

  private async refresh(server: string, registration: McpOAuthRegistration, grant: Grant,
    refreshToken: string): Promise<string | undefined> {
    try {
      const credentials = await this.exchange(registration, {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      });
      if (!this.grantIsCurrent(server, grant)) return;
      this.grants.set(server, {
        ...credentials, refreshToken: credentials.refreshToken ?? refreshToken,
        fingerprint: grant.fingerprint, client: grant.client,
      });
      return credentials.authorization;
    } catch {
      return;
    } finally {
      if (this.grants.get(server) === grant) this.grants.delete(server);
    }
  }

  private async exchange(registration: McpOAuthRegistration, grant: Record<string, string>): Promise<Credentials> {
    try {
      const body = new URLSearchParams({ ...grant, client_id: registration.clientId });
      if (registration.resource) body.set("resource", registration.resource);
      const response = await (this.lookup.fetch ?? fetch)(httpsUrl(registration.tokenUrl), {
        method: "POST",
        redirect: "error",
        body,
        signal: AbortSignal.timeout(exchangeTimeout),
      });
      if (!response.ok) throw new McpOAuthError("oauth_unavailable");
      return parseCredentials(await response.json());
    } catch {
      throw new McpOAuthError("oauth_unavailable");
    }
  }

  private async loopback(incoming: Request, redirect: URL, server: string, request: string,
    client: string): Promise<Response> {
    const url = new URL(incoming.url);
    if (incoming.method !== "GET" || incoming.headers.get("host") !== redirect.host ||
        url.pathname !== redirect.pathname) return this.loopbackResponse(404);
    const state = url.searchParams.getAll("state");
    const code = url.searchParams.getAll("code");
    if (state.length !== 1 || code.length !== 1) return this.loopbackResponse(400);
    const registration = this.lookup.registration(server);
    const issuer = url.searchParams.getAll("iss");
    if (issuer.length && (issuer.length !== 1 || issuer[0] !== registration?.issuer)) {
      return this.loopbackResponse(400);
    }
    try {
      await this.complete({ server, request, state: state[0]!, code: code[0]! }, client, "local");
      return this.loopbackResponse(200);
    } catch {
      return this.loopbackResponse(400);
    }
  }

  private loopbackResponse(status: number): Response {
    return new Response(status === 200 ? "Authorization complete. You can close this window." : "Authorization failed.", {
      status,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
        "Referrer-Policy": "no-referrer",
      },
    });
  }
}
