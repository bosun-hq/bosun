import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { browser, canRunReplicas, startReplicas, type ReplicaCluster } from "./harness.ts";

describe.skipIf(!canRunReplicas)("sign-in over API replicas", () => {
  let cluster: ReplicaCluster;
  let names: string[];
  beforeAll(async () => {
    cluster = await startReplicas({ relays: 0 });
    names = cluster.api.ready();
  }, 30_000);
  afterAll(() => cluster?.close());

  const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  test("replicas that start together on an empty database both migrate it and serve", async () => {
    expect(names).toHaveLength(2);
    for (const name of names) {
      const response = await browser(cluster.api.http).fetch(cluster.api.http + "/v0/auth/providers", {}, name);
      expect(await response.json()).toMatchObject({ email: true, github: true });
    }
  });

  test("a code requested on one replica signs in on the other, and the session works and ends on both", async () => {
    const [a, b] = names as [string, string];
    const page = browser(cluster.api.http);
    const url = (path: string) => cluster.api.http + path;
    expect((await page.fetch(url("/api/auth/email-otp/send-verification-otp"), post({ email: "ann@example.test", type: "sign-in" }), a)).status).toBe(200);
    expect((await page.fetch(url("/api/auth/sign-in/email-otp"), post({ email: "ann@example.test", otp: cluster.providers.codes.get("ann@example.test") }), b)).status).toBe(200);
    for (const name of [a, b, a]) {
      const session = await page.fetch(url("/api/auth/get-session"), {}, name);
      expect(await session.json()).toMatchObject({ user: { email: "ann@example.test" } });
    }
    // The code was used up for every replica.
    expect((await browser(cluster.api.http).fetch(url("/api/auth/sign-in/email-otp"), post({ email: "ann@example.test", otp: cluster.providers.codes.get("ann@example.test") }), a)).ok).toBe(false);
    const stolen = [...page.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    expect((await page.fetch(url("/api/auth/sign-out"), post({}), a)).status).toBe(200);
    const after = await browser(cluster.api.http).fetch(url("/api/auth/get-session"), { headers: { Cookie: stolen } }, b);
    expect(await after.json()).toBeNull();
  });

  test("GitHub comes back to the other replica, once", async () => {
    const [a, b] = names as [string, string];
    const page = browser(cluster.api.http);
    const started = await page.fetch(cluster.api.http + "/api/auth/sign-in/social", post({
      provider: "github", callbackURL: cluster.api.http + "/", errorCallbackURL: cluster.api.http + "/", disableRedirect: true,
    }), a);
    const { url } = await started.json() as { url: string };
    expect(new URL(url).searchParams.get("redirect_uri")).toBe(cluster.api.http + "/api/auth/callback/github");
    const callback = `${cluster.api.http}/api/auth/callback/github?` + new URLSearchParams({ state: new URL(url).searchParams.get("state")!, code: "fixture" });
    const pending = new Map(page.cookies);
    expect((await page.fetch(callback, { redirect: "manual" }, b)).status).toBe(302);
    const session = await page.fetch(cluster.api.http + "/api/auth/get-session", {}, a);
    expect(await session.json()).toMatchObject({ user: { email: "octo@example.test" } });
    const replay = browser(cluster.api.http);
    for (const [name, value] of pending) replay.cookies.set(name, value);
    await replay.fetch(callback, { redirect: "manual" }, a);
    expect(await (await replay.fetch(cluster.api.http + "/api/auth/get-session", {}, a)).json()).toBeNull();
  });
});
