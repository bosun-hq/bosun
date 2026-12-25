import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { AccountHttpError, oauthStateFromPollSecret, WebAccountClient } from "./web-account.ts";
import { DesktopBridgeDataSource } from "./desktop-bridge.ts";

const b64urlToBytes = (value: string) => new Uint8Array(Buffer.from(value, "base64url"));

describe("app OAuth sign-in attempt", () => {
  test("state is the server's hash of the poll secret, and the secret never enters the URL", () => {
    // Same formula as `oauthStateFromPollSecret` in apps/api/src/accounts.ts, computed independently.
    const fixed = new Uint8Array(32).map((_, i) => i * 7 + 1);
    const expected = createHash("sha256").update("bosun/oauth-state/v1").update(fixed).digest("base64url");
    expect(oauthStateFromPollSecret(fixed)).toBe(expected);
    expect(() => oauthStateFromPollSecret(new Uint8Array(31))).toThrow();

    const client = new WebAccountClient({ relayUrl: "https://relay.example.test" });
    const attempt = client.createOAuthAttempt("github");
    const url = new URL(attempt.startUrl);
    expect(url.origin + url.pathname).toBe("https://relay.example.test/v0/auth/oauth/start");
    expect(url.searchParams.get("provider")).toBe("github");
    expect(url.searchParams.get("return")).toBe("app");
    expect(attempt.pollSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(attempt.startUrl).not.toContain(attempt.pollSecret);
    expect(url.searchParams.get("state")).toBe(oauthStateFromPollSecret(b64urlToBytes(attempt.pollSecret)));
    expect(client.createOAuthAttempt("google").pollSecret).not.toBe(attempt.pollSecret);
  });

  test("the returned link is redeemed with the code and the secret, and only for its own attempt", async () => {
    const seen: { url: string; body: unknown; credentials: RequestCredentials | undefined }[] = [];
    let next: Response = new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    const client = new WebAccountClient({
      relayUrl: "https://relay.example.test",
      fetchImpl: async (input, init) => {
        seen.push({ url: String(input), body: JSON.parse(String(init?.body)), credentials: init?.credentials });
        return next;
      },
    });
    const attempt = client.createOAuthAttempt("github");
    const state = new URL(attempt.startUrl).searchParams.get("state")!;
    const link = `bosun://auth/callback?code=c1&state=${state}`;
    await client.redeemOAuthReturn(attempt, link);
    expect(seen).toEqual([{
      url: "https://relay.example.test/v0/auth/oauth/exchange",
      body: { code: "c1", state, pollSecret: attempt.pollSecret },
      credentials: "include",
    }]);

    const failure = (url: string) => client.redeemOAuthReturn(attempt, url).catch(err => err) as Promise<AccountHttpError>;
    expect((await failure(`bosun://auth/callback?state=${state}&error=account_disabled`)).message).toBe("account_disabled");
    expect((await failure("bosun://auth/callback?code=c1&state=someone-elses")).message).toBe("oauth_failed");
    expect(seen).toHaveLength(1);

    next = new Response(JSON.stringify({ error: "invalid_code" }), { status: 400 });
    expect(await failure(link)).toMatchObject({ status: 400, message: "invalid_code" });
    next = new Response(JSON.stringify({ error: "throttled" }), { status: 429, headers: { "Retry-After": "2" } });
    expect(await failure(link)).toMatchObject({ status: 429, retryAfterSeconds: 2 });
  });
});

describe("desktop bridge OAuth actions", () => {
  const makeBridge = (reply: (action: Record<string, unknown>) => Record<string, unknown> | Error) => {
    const actions: Record<string, unknown>[] = [];
    const bridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:45678", token: "test_token", client: "bosun-desktop", artifactExternalBrowser: true },
      { state: { connectionState: "connected", machines: [], projects: [], threads: [] }, threadDetails: {} } as never,
      {
        fetchImpl: async (_input, init) => {
          const action = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          actions.push(action);
          const outcome = reply(action);
          if (outcome instanceof Error) {
            return new Response(JSON.stringify({ ok: false, error: outcome.message }), { status: 400 });
          }
          return new Response(JSON.stringify({ ok: true, outcome }), { status: 200 });
        },
      },
    );
    return { bridge, actions };
  };

  test("sends the agreed action kinds and maps their outcomes", async () => {
    const { bridge, actions } = makeBridge(action => {
      switch (action.kind) {
        case "authProviders":
          return { kind: "authProviders", email: true, github: true, google: false };
        case "startOAuthSignIn":
          return { kind: "oauthStarted", provider: action.provider, expiresAtMs: 1_800_000_000_000 };
        case "pollOAuthSignIn":
          return actions.filter(a => a.kind === "pollOAuthSignIn").length === 1
            ? { kind: "oauthPending" }
            : {
                kind: "enrollmentRequired",
                accountId: "acc_1",
                email: "a@example.test",
                sponsorOnline: false,
                sponsorReachable: true,
                pairV1: true,
                hasPassphraseVault: false,
              };
        default:
          return { kind: "ok" };
      }
    });

    expect(await bridge.desktopAuthProviders("https://relay.example.test")).toEqual({ email: true, github: true, google: false });
    expect(await bridge.startDesktopOAuth("https://relay.example.test", "github")).toEqual({ expiresAtMs: 1_800_000_000_000 });
    expect(await bridge.pollDesktopOAuth()).toEqual({ kind: "pending" });
    expect(await bridge.pollDesktopOAuth()).toMatchObject({ kind: "enrollmentRequired", accountId: "acc_1", sponsorReachable: true });
    await bridge.reopenDesktopOAuth();
    await bridge.cancelDesktopOAuth();

    expect(actions).toEqual([
      { kind: "authProviders", serviceUrl: "https://relay.example.test" },
      { kind: "startOAuthSignIn", serviceUrl: "https://relay.example.test", provider: "github" },
      { kind: "pollOAuthSignIn" },
      { kind: "pollOAuthSignIn" },
      { kind: "reopenOAuthSignIn" },
      { kind: "cancelOAuthSignIn" },
    ]);
    bridge.close();
  });

  test("falls back to email-only when the provider lookup fails and surfaces start errors", async () => {
    const { bridge } = makeBridge(action => new Error(`${String(action.kind)} failed`));
    expect(await bridge.desktopAuthProviders("https://relay.example.test")).toEqual({ email: true, github: false, google: false });
    expect(bridge.startDesktopOAuth("https://relay.example.test", "google")).rejects.toThrow("startOAuthSignIn failed");
    expect(bridge.pollDesktopOAuth()).rejects.toThrow("pollOAuthSignIn failed");
    bridge.close();
  });
});
