import { afterEach, expect, spyOn, test } from "bun:test";
import { McpOAuth, type McpOAuthRegistration } from "./oauth.ts";

const registration: McpOAuthRegistration = {
  issuer: "https://issuer.example",
  authorizeUrl: "https://issuer.example/authorize",
  tokenUrl: "https://issuer.example/token",
  clientId: "bosun",
  redirectMode: "client",
  redirectUri: "http://127.0.0.1:12345/callback",
};

let oauth: McpOAuth;
afterEach(() => oauth?.close());

function setup(initial = registration, fail = false) {
  let current = initial;
  const active = new Set(["client-a", "client-b"]);
  const exchanges: URLSearchParams[] = [];
  const tokenFetch = (async (url, options) => {
    expect(String(url)).toBe(registration.tokenUrl);
    expect(options?.redirect).toBe("error");
    exchanges.push(new URLSearchParams(options?.body as URLSearchParams));
    if (fail) throw new Error("fixture containing a secret");
    return Response.json({ access_token: "fixture-token", token_type: "Bearer" });
  }) as typeof fetch;
  oauth = new McpOAuth({
    registration: (server) => server === "server-a" ? current : undefined,
    isActiveClient: (client) => active.has(client),
    fetch: tokenFetch,
  });
  return { exchanges, active, replace: (next: McpOAuthRegistration) => { current = next; } };
}

function start() {
  const result = oauth.start("server-a", "client-a");
  const authorize = new URL(result.authorizeUrl);
  const body = {
    server: "server-a",
    request: result.request,
    state: authorize.searchParams.get("state")!,
    code: "fixture-code",
  };
  return { authorize, body };
}

test("remote OAuth binds the client and registration, consumes before exchange and keeps the bearer in memory", async () => {
  const { exchanges, active, replace } = setup();
  const { authorize, body } = start();
  await expect(oauth.callback(body, "client-b")).rejects.toMatchObject({ reason: "oauth_state_mismatch" });
  await expect(oauth.callback({ ...body, state: "wrong" }, "client-a")).rejects.toMatchObject({ reason: "oauth_state_mismatch" });
  replace({ ...registration, issuer: "https://different.example" });
  await expect(oauth.callback(body, "client-a")).rejects.toMatchObject({ reason: "stale_registration" });
  expect(exchanges).toHaveLength(0);
  replace(registration);
  const callback = oauth.callback(body, "client-a");
  await expect(oauth.callback(body, "client-a")).rejects.toMatchObject({ reason: "oauth_used" });
  await callback;
  expect(exchanges).toHaveLength(1);
  expect(exchanges[0]?.get("code")).toBe("fixture-code");
  expect(exchanges[0]?.get("redirect_uri")).toBe(registration.redirectUri);
  const verifier = exchanges[0]?.get("code_verifier");
  expect(verifier).toBeTruthy();
  expect(authorize.searchParams.get("code_challenge")).toBe(Bun.SHA256.hash(verifier!, "base64url"));
  expect(await oauth.authorization("server-a")).toBe("Bearer fixture-token");
  active.delete("client-a");
  expect(await oauth.authorization("server-a")).toBeUndefined();
});

test("failed exchange consumes the code and returns a fixed reason", async () => {
  const { exchanges } = setup(registration, true);
  const { body } = start();
  await expect(oauth.callback(body, "client-a")).rejects.toThrow("oauth_unavailable");
  await expect(oauth.callback(body, "client-a")).rejects.toMatchObject({ reason: "oauth_used" });
  expect(exchanges).toHaveLength(1);
});

test("local OAuth uses an ephemeral loopback listener and rejects remote commands", async () => {
  const { exchanges } = setup({
    ...registration, redirectMode: "local", redirectUri: "http://127.0.0.1/callback",
  });
  const { authorize, body } = start();
  const redirect = new URL(authorize.searchParams.get("redirect_uri")!);
  expect(redirect.hostname).toBe("127.0.0.1");
  expect(Number(redirect.port)).toBeGreaterThan(0);
  await expect(oauth.callback(body, "client-a")).rejects.toMatchObject({ reason: "oauth_state_mismatch" });
  redirect.searchParams.set("state", body.state);
  redirect.searchParams.set("code", body.code);
  const response = await fetch(redirect);
  expect(response.status).toBe(200);
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(await response.text()).not.toContain(body.code);
  expect(exchanges).toHaveLength(1);
});

test("expiry rejects a callback without sending the code to the token endpoint", async () => {
  const { exchanges } = setup();
  const { body } = start();
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 600_001);
  try {
    await expect(oauth.callback(body, "client-a")).rejects.toMatchObject({ reason: "oauth_expired" });
    expect(exchanges).toHaveLength(0);
  } finally {
    clock.mockRestore();
  }
});

test("concurrent header requests share a refresh and keep the rotated token in memory", async () => {
  let refreshed = 0;
  const tokenFetch = (async (_url, options) => {
    const params = new URLSearchParams(options?.body as URLSearchParams);
    if (params.get("grant_type") === "authorization_code") {
      return Response.json({
        access_token: "fixture-before", token_type: "Bearer", expires_in: 1, refresh_token: "fixture-refresh",
      });
    }
    expect(params.get("refresh_token")).toBe("fixture-refresh");
    expect(params.has("code")).toBe(false);
    refreshed++;
    return Response.json({ access_token: "fixture-after", token_type: "Bearer", expires_in: 10 });
  }) as typeof fetch;
  oauth = new McpOAuth({
    registration: () => registration,
    isActiveClient: () => true,
    fetch: tokenFetch,
  });
  const { body } = start();
  await oauth.callback(body, "client-a");
  expect(await oauth.authorization("server-a")).toBe("Bearer fixture-before");
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 1001);
  try {
    expect(await Promise.all([oauth.authorization("server-a"), oauth.authorization("server-a")]))
      .toEqual(["Bearer fixture-after", "Bearer fixture-after"]);
    expect(await oauth.authorization("server-a")).toBe("Bearer fixture-after");
    expect(refreshed).toBe(1);
  } finally {
    clock.mockRestore();
  }
});
