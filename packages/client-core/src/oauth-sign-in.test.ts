import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { AccountHttpError, OAUTH_ATTEMPT_TTL_MS, oauthStateFromPollSecret, WebAccountClient } from "./web-account.ts";
import { DesktopBridgeDataSource } from "./desktop-bridge.ts";

const b64urlToBytes = (value: string) => new Uint8Array(Buffer.from(value, "base64url"));

describe("browser OAuth sign-in attempt", () => {
  test("state is the server's hash of the poll secret, and the secret never enters the URL", () => {
    // Same formula as `oauthStateFromPollSecret` in apps/api/src/accounts.ts, computed independently.
    const fixed = new Uint8Array(32).map((_, i) => i * 7 + 1);
    const expected = createHash("sha256").update("bosun/oauth-state/v1").update(fixed).digest("base64url");
    expect(oauthStateFromPollSecret(fixed)).toBe(expected);
    expect(() => oauthStateFromPollSecret(new Uint8Array(31))).toThrow();

    const client = new WebAccountClient({ relayUrl: "https://relay.example.test" });
    const attempt = client.createOAuthAttempt("github", 1_000);
    const url = new URL(attempt.startUrl);
    expect(url.origin + url.pathname).toBe("https://relay.example.test/v0/auth/oauth/start");
    expect(url.searchParams.get("provider")).toBe("github");
    expect(attempt.expiresAtMs).toBe(1_000 + OAUTH_ATTEMPT_TTL_MS);
    expect(attempt.pollSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(attempt.startUrl).not.toContain(attempt.pollSecret);
    expect(url.searchParams.get("state")).toBe(oauthStateFromPollSecret(b64urlToBytes(attempt.pollSecret)));
    expect(client.createOAuthAttempt("google").pollSecret).not.toBe(attempt.pollSecret);
  });

  test("poll maps 202 to pending, 200 to ok and server errors to AccountHttpError", async () => {
    const seen: { url: string; body: string; credentials: RequestCredentials | undefined }[] = [];
    let next: Response = new Response(JSON.stringify({ status: "pending" }), { status: 202 });
    const client = new WebAccountClient({
      relayUrl: "https://relay.example.test",
      fetchImpl: async (input, init) => {
        seen.push({ url: String(input), body: String(init?.body ?? ""), credentials: init?.credentials });
        return next;
      },
    });

    expect(await client.pollOAuthSignIn("secret")).toEqual({ status: "pending" });
    expect(seen[0]).toEqual({
      url: "https://relay.example.test/v0/auth/oauth/poll",
      body: JSON.stringify({ pollSecret: "secret" }),
      credentials: "include",
    });

    next = new Response(JSON.stringify({ status: "ok", user: { id: "u1", email: " a@example.test " } }), { status: 200 });
    expect(await client.pollOAuthSignIn("secret")).toEqual({ status: "ok", email: "a@example.test" });

    next = new Response(JSON.stringify({ error: "oauth_failed" }), { status: 400 });
    const failed = await client.pollOAuthSignIn("secret").catch(err => err);
    expect(failed).toBeInstanceOf(AccountHttpError);
    expect((failed as AccountHttpError).status).toBe(400);
    expect((failed as AccountHttpError).message).toBe("oauth_failed");

    next = new Response(JSON.stringify({ error: "throttled" }), { status: 429, headers: { "Retry-After": "2" } });
    const throttled = (await client.pollOAuthSignIn("secret").catch(err => err)) as AccountHttpError;
    expect(throttled.status).toBe(429);
    expect(throttled.retryAfterSeconds).toBe(2);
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
