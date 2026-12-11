import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { BrokerFetch } from "../secrets/public-https.ts";
import {
  type ArtifactKey, lookupLatest, lookupUrl, MAX_REQUESTS_PER_HOUR, UpdateChecks, updateCheckFetch,
} from "./checks.ts";

const HOUR = 3_600_000;
const never = new AbortController().signal;
const claude = { source: "npm" as const, artifact: "@anthropic-ai/claude-code" };
const cask = { source: "homebrew" as const, artifact: "claude-code@latest" };
const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);
const publicAddress = async () => [{ address: "1.1.1.1" }];

describe("requests", () => {
  test("the two URLs, the headers and the pinned transport, with a proxy in the environment", async () => {
    expect(lookupUrl(claude)).toBe("https://registry.npmjs.org/-/package/%40anthropic-ai%2Fclaude-code/dist-tags");
    expect(lookupUrl(cask)).toBe("https://formulae.brew.sh/api/cask/claude-code@latest.json");
    const previous = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    try {
      const seen: { url: string; init: BunFetchRequestInit }[] = [];
      const hosts: string[] = [];
      const fetcher = updateCheckFetch(async host => { hosts.push(host); return publicAddress(); },
        async (url, init) => { seen.push({ url: url.href, init }); return json({ latest: "2.1.0", stable: "2.0.0" }); });
      expect(await lookupLatest(fetcher, claude, never)).toEqual({ status: "200", versions: { latest: "2.1.0", stable: "2.0.0" } });
      expect(hosts).toEqual(["registry.npmjs.org"]);
      const { init, url } = seen[0]!;
      expect(url).toBe("https://1.1.1.1/-/package/%40anthropic-ai%2Fclaude-code/dist-tags");
      expect(init).toMatchObject({ method: "GET", redirect: "manual", proxy: false });
      expect(init.tls).toMatchObject({ serverName: "registry.npmjs.org", rejectUnauthorized: true });
      expect([...new Headers(init.headers).entries()].sort()).toEqual(
        [["accept", "application/json"], ["host", "registry.npmjs.org"], ["user-agent", "bosund"]]);
      expect(init.body).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = previous;
    }
  });

  const answer = (response: () => Response, key: Pick<ArtifactKey, "source" | "artifact"> = claude) =>
    lookupLatest(async () => response(), key, never);

  test.each([204, 301, 302, 304, 404, 429, 500])("status %d is a failure", async status => {
    const result = await answer(() => new Response(null, { status }));
    expect(result.status).toBe(`${String(status)[0]}xx` as "4xx");
  });

  test("a cask answers only for its own token", async () => {
    expect(await answer(() => json({ token: "claude-code@latest", version: "2.1.0" }), cask))
      .toEqual({ status: "200", versions: { latest: "2.1.0", stable: "2.1.0" } });
    expect(await answer(() => json({ token: "claude-code", version: "2.1.0" }), cask)).toEqual({ status: "invalid" });
    expect(await answer(() => json({ token: "claude-code@latest", version: 2 }), cask)).toEqual({ status: "invalid" });
  });

  test.each([
    "v1.2.3", "1.2", "01.2.3", "1.2.3-beta.1", "1.2.3,abc", "1.2.3+5", "١.٢.٣", `1.2.${"3".repeat(61)}`, "123456789.0.0", "",
  ])("the version %p is refused", async value => {
    expect(await answer(() => json({ latest: value }))).toEqual({ status: "invalid" });
  });

  test.each([["not JSON", "<html>sign in</html>"], ["an array", "[]"], ["a number", '{"latest":3}']])(
    "a 200 with %s is a failure", async (_name, body) => {
      expect(await answer(() => new Response(body))).toEqual({ status: "invalid" });
    });

  test("invalid UTF-8 is a failure", async () => {
    expect(await answer(() => new Response(Uint8Array.of(0xff, 0xfe)))).toEqual({ status: "invalid" });
  });

  test.each([[claude, 64 * 1024], [cask, 256 * 1024]] as const)("a body over the cap is aborted (%o)", async (key, cap) => {
    let cancelled = false;
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(pulled === 1 ? cap : 1));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    expect(await answer(() => new Response(body), key)).toEqual({ status: "oversize" });
    expect(cancelled).toBe(true);
    expect(pulled).toBe(2);
  });

  test("one deadline covers a slow resolution, a slow connection and a slow body", async () => {
    const hang = () => new Promise<never>(() => {});
    const slowDns = updateCheckFetch(hang, async () => json({ latest: "1.0.0" }));
    expect(await lookupLatest(slowDns, claude, never, { timeoutMs: 20 })).toEqual({ status: "timeout" });
    const slowConnect = updateCheckFetch(publicAddress, hang);
    expect(await lookupLatest(slowConnect, claude, never, { timeoutMs: 20 })).toEqual({ status: "timeout" });
    const slowBody = updateCheckFetch(publicAddress, async () => new Response(new ReadableStream({ start() {} })));
    expect(await lookupLatest(slowBody, claude, never, { timeoutMs: 20 })).toEqual({ status: "timeout" });
  });

  test("offline, proxy-only and captive-portal paths fail", async () => {
    const run = (resolve: () => Promise<{ address: string }[]>, connect: BrokerFetch) =>
      lookupLatest(updateCheckFetch(resolve, connect), claude, never);
    const unreachable: BrokerFetch = async () => { throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" }); };
    expect(await run(async () => { throw new Error("ENOTFOUND"); }, unreachable)).toEqual({ status: "dns" });
    expect(await run(async () => [{ address: "10.0.0.1" }], unreachable)).toEqual({ status: "dns" });
    expect(await run(publicAddress, unreachable)).toEqual({ status: "connect" });
    expect(await run(publicAddress, async () => { throw Object.assign(new Error("certificate"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }); }))
      .toEqual({ status: "tls" });
    expect(await run(publicAddress, async () => new Response(null, { status: 302, headers: { location: "http://portal/" } })))
      .toEqual({ status: "3xx" });
  });
});

interface Harness {
  checks: UpdateChecks;
  db: Database;
  requests: string[];
  logs: string[];
  state: { now: number; generation: number | undefined; wanted: ArtifactKey[]; random: number; changed: number;
    respond: (url: URL) => Response | Promise<Response> };
  /** A second instance over the same database, as after a restart. */
  restart(): Harness;
  step(ms: number): Promise<void>;
}

const key = (artifact = claude.artifact): ArtifactKey => ({ source: "npm", artifact, channel: "latest" });

function harness(db = new Database(":memory:"), state?: Harness["state"], requests: string[] = []): Harness {
  const shared = state ?? { now: 1_800_000_000_000, generation: 1 as number | undefined, wanted: [key()], random: 0, changed: 0,
    respond: () => json({ latest: "2.1.0" }) };
  const logs: string[] = [];
  const checks = new UpdateChecks({
    db, account: "acct", machine: "dev", now: () => shared.now, random: () => shared.random,
    fetch: async url => { requests.push(url.href); return shared.respond(url); },
    schedule: () => () => {}, generation: () => shared.generation, wanted: () => shared.wanted,
    changed: () => { shared.changed++; }, log: line => logs.push(line),
  });
  const self: Harness = {
    checks, db, requests, logs, state: shared,
    restart: () => { checks.stop(); return harness(db, shared, requests); },
    async step(ms) {
      await checks.tick();
      shared.now += ms;
      await checks.tick();
    },
  };
  return self;
}

async function started(h: Harness): Promise<Harness> {
  h.checks.start();
  await h.checks.tick();
  return h;
}

const rows = (db: Database, table: string) => db.query<Record<string, unknown>, []>(`SELECT * FROM ${table}`).all();

describe("cadence", () => {
  test("the first request waits 2 to 10 minutes after the checks start", async () => {
    for (const [random, wait] of [[0, 2 * 60_000], [0.999999, 10 * 60_000]] as const) {
      const h = harness();
      h.state.random = random;
      await started(h);
      await h.step(wait - 1_000);
      expect(h.requests).toHaveLength(0);
      await h.step(1_000);
      expect(h.requests).toHaveLength(1);
      expect(h.checks.cached(key())).toEqual({ latest: "2.1.0", okAt: h.state.now, failures: 0 });
      expect(h.state.changed).toBe(1);
    }
  });

  test("one artifact is never asked again within 6 hours, across restart and disable", async () => {
    let h = await started(harness());
    await h.step(2 * 60_000);
    const first = h.state.now;
    for (const again of [() => h, () => h.restart(), () => { h.checks.stop(); h.checks.purge(); return h; }]) {
      h = again();
      await started(h);
      h.state.now = first + 6 * HOUR - 1;
      await h.checks.tick();
      expect(h.requests).toHaveLength(1);
      h.state.now = first;
    }
    h = h.restart();
    await started(h);
    h.state.now = first + 6 * HOUR + 10 * 60_000;
    await h.checks.tick();
    expect(h.requests).toHaveLength(2);
  });

  test("jitter only adds to the 6 hours", async () => {
    const h = harness();
    h.state.random = 0.5;
    await started(h);
    await h.step(10 * 60_000);
    const asked = h.state.now;
    h.state.now = asked + 6.5 * HOUR - 1;
    await h.checks.tick();
    expect(h.requests).toHaveLength(1);
    h.state.now = asked + 6.5 * HOUR;
    await h.checks.tick();
    expect(h.requests).toHaveLength(2);
  });

  test("at most 8 requests in any hour, across restart and disable", async () => {
    let h = harness();
    h.state.wanted = Array.from({ length: 12 }, (_, i) => key(`package-${i}`));
    await started(h);
    await h.step(10 * 60_000);
    expect(h.requests).toHaveLength(MAX_REQUESTS_PER_HOUR);
    for (let cycle = 0; cycle < 3; cycle++) {
      h.checks.stop();
      h.checks.purge();
      h = h.restart();
      await started(h);
      await h.step(15 * 60_000);
      expect(h.requests).toHaveLength(MAX_REQUESTS_PER_HOUR);
    }
    await h.step(HOUR);
    expect(h.requests).toHaveLength(12);
    expect(new Set(h.requests).size).toBe(12);
  });

  test("one request serves every installation of an artifact, and a version change asks nothing", async () => {
    const h = harness();
    h.state.wanted = [key(), key()];
    await started(h);
    await h.step(10 * 60_000);
    await h.step(HOUR);
    expect(h.requests).toHaveLength(1);
  });

  test("failures back off from 1 hour, doubling to a day, and keep the last result", async () => {
    const h = await started(harness());
    await h.step(10 * 60_000);
    const good = h.checks.cached(key())!;
    h.state.respond = () => new Response(null, { status: 500 });
    h.state.now += 6 * HOUR;
    for (const [index, hours] of [1, 2, 4, 8, 16, 24, 24].entries()) {
      await h.checks.tick();
      expect(h.requests).toHaveLength(index + 2);
      expect(h.checks.cached(key())).toEqual({ latest: good.latest, okAt: good.okAt, failures: index + 1 });
      h.state.now += hours * HOUR - 1;
      await h.checks.tick();
      expect(h.requests).toHaveLength(index + 2);
      h.state.now += 1;
    }
  });

  test("a restart keeps the back-off instead of the full spacing", async () => {
    let h = harness();
    h.state.respond = () => new Response(null, { status: 500 });
    await started(h);
    await h.step(10 * 60_000);
    const failed = h.state.now;
    h = h.restart();
    await started(h);
    h.state.now = failed + HOUR - 1;
    await h.checks.tick();
    expect(h.requests).toHaveLength(1);
    h.state.now = failed + HOUR;
    await h.checks.tick();
    expect(h.requests).toHaveLength(2);
  });

  test("an unsettled request after a cached result still holds the 6-hour spacing across restart", async () => {
    let h = await started(harness());
    await h.step(10 * 60_000);
    expect(h.requests).toHaveLength(1);
    // Advance past the first cycle's 6-hour window and claim a second request that never settles.
    const second = Promise.withResolvers<Response>();
    h.state.respond = () => second.promise;
    h.state.now += 6 * HOUR;
    const flight = h.checks.tick();
    await Bun.sleep(1);
    expect(h.requests).toHaveLength(2);
    const claimed = h.state.now;
    h = h.restart();
    second.resolve(json({ latest: "2.2.0" }));
    await flight;
    // Restore normal responses and confirm the restarted daemon waits 6 hours from the unsettled claim.
    h.state.respond = () => json({ latest: "2.2.0" });
    await started(h);
    h.state.now = claimed + 10 * 60_000;
    await h.checks.tick();
    expect(h.requests).toHaveLength(2);
    h.state.now = claimed + 6 * HOUR - 1;
    await h.checks.tick();
    expect(h.requests).toHaveLength(2);
    h.state.now = claimed + 6 * HOUR;
    await h.checks.tick();
    expect(h.requests).toHaveLength(3);
  });

  test.each([[429, "7200", 2], [503, "1", 1], [429, "999999", 24], [500, "7200", 1]])(
    "status %d with Retry-After %s waits %d hours", async (status, header, hours) => {
      const h = harness();
      h.state.respond = () => new Response(null, { status, headers: { "retry-after": header } });
      await started(h);
      await h.step(10 * 60_000);
      h.state.now += hours * HOUR - 1;
      await h.checks.tick();
      expect(h.requests).toHaveLength(1);
      h.state.now += 1;
      await h.checks.tick();
      expect(h.requests).toHaveLength(2);
    });
});

describe("the generation fence", () => {
  const pending = () => {
    const h = harness();
    const response = Promise.withResolvers<Response>();
    h.state.respond = () => response.promise;
    return { h, response };
  };

  test.each(["disabled", "disabled and enabled again"])("a response after checks were %s writes nothing", async how => {
    const { h, response } = pending();
    await started(h);
    h.state.now += 10 * 60_000;
    const flight = h.checks.tick();
    await Bun.sleep(1);
    expect(h.requests).toHaveLength(1);
    h.state.generation = how === "disabled" ? undefined : 3;
    response.resolve(json({ latest: "2.1.0" }));
    await flight;
    expect(rows(h.db, "bosun_runtime_update_latest")).toEqual([]);
    expect(h.state.changed).toBe(0);
  });

  test("stopping aborts the request in flight", async () => {
    const { h, response } = pending();
    await started(h);
    h.state.now += 10 * 60_000;
    const flight = h.checks.tick();
    await Bun.sleep(1);
    h.checks.stop();
    await flight;
    response.resolve(json({ latest: "2.1.0" }));
    expect(rows(h.db, "bosun_runtime_update_latest")).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  test("the tables that survive a disable hold no version, and logs name no artifact", async () => {
    const h = await started(harness());
    await h.step(10 * 60_000);
    h.checks.purge();
    expect(rows(h.db, "bosun_runtime_update_latest")).toEqual([]);
    expect(JSON.stringify([rows(h.db, "bosun_runtime_update_requests"), rows(h.db, "bosun_runtime_update_budget")]))
      .not.toContain("2.1.0");
    expect(h.logs).toEqual(["runtime-update-check source=npm status=200"]);
  });
});
