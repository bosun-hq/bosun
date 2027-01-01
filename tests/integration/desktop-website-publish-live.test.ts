// 发布网站 beside an artifact: the page's client and the bridge and engine of the Mac app, a real daemon that made the artifact,
// the real account service, and a stand-in for here.now. Nothing leaves this computer.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { addEntry, buildGrant, committedAccountKey, deviceSigner, joinRequest, type JoinRequest } from "@bosun/identity";
import { DesktopBridgeDataSource, publishFlows, type ArtifactItem, type FetchLike, type WebsitePublishPort } from "../../packages/client-core/src/index.ts";
import { fakeHereNow } from "../../apps/api/src/here-now-fixture.ts";
import { relayUrl } from "../../apps/bosund/src/testing/e2e.ts";
import { Daemon, hasRustDaemon, RUST_BOSUND, until } from "./rust-daemon/account-harness.ts";

const PROBE_BIN = process.env.BOSUN_DESKTOP_PROBE_BIN ?? resolve(import.meta.dir, "../../apps/desktop/target/debug/examples/desktop_sync_probe");
const SERVER_KEY = "synthetic-server-key";
const ACCOUNT_KEY = "synthetic-account-key-1";
const LOCAL_KEY = "synthetic-local-key-1";
const ready = hasRustDaemon && (!!process.env.CI || existsSync(PROBE_BIN));

let daemon: Daemon;
let hereNow: ReturnType<typeof fakeHereNow>;
let app: DesktopBridgeDataSource;
let probe: Bun.Subprocess<"pipe", "pipe", "inherit">;
let thread: string;
/** What the bridge answered, to look for keys in it. */
let answers: string[];

/** The Mac app without its window, as one more client of the account. */
async function openApp() {
  const { fx, dir } = daemon;
  const [dist, key] = [join(dir, "dist"), join(dir, "cred.key")];
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "<html><head></head><body></body></html>");
  writeFileSync(key, new Uint8Array(32).fill(7));
  chmodSync(key, 0o600);
  const relay = relayUrl(fx.relay.port!);
  probe = Bun.spawn([PROBE_BIN, "--relay", relay, "--account", fx.account, "--data-dir", join(dir, "mac"), "--credential-key-file", key, "--web-dist", dist], {
    env: { PATH: "/usr/bin:/bin", HOME: join(dir, "mac-home"), BOSUN_HOME: join(dir, "mac-home/bosun"), BOSUN_TEST_HERENOW_ORIGIN: hereNow.origin },
    stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  const reader = probe.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("the app stopped");
    text += new TextDecoder().decode(value);
  }
  const started = JSON.parse(text.split("\n")[0]!) as { webHostUrl: string; webBootstrapUrl: string; joinRequest: JoinRequest };

  const { client, account, accountMaterial } = fx;
  const entry = addEntry(client.list, deviceSigner(client.keys), started.joinRequest, Date.now());
  client.list.append(JSON.parse(JSON.stringify(entry)));
  await client.publish(entry);
  client.ws!.send(JSON.stringify(buildGrant(committedAccountKey(account, accountMaterial),
    { id: started.joinRequest.device, box: Buffer.from(started.joinRequest.box, "base64url") }, client.keys, client.list)));

  const html = await (await fetch(started.webBootstrapUrl)).text();
  const { token } = JSON.parse(/__BOSUN_DESKTOP_BRIDGE__\s*=\s*(?:Object\.freeze\()?(\{[^)]+\})/.exec(html)![1]!) as { token: string };
  const fetchImpl: FetchLike = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Origin", started.webHostUrl);
    headers.set("X-Bosun-Desktop-Token", token);
    const response = await fetch(input, { ...init, headers });
    if (String(init.body ?? "").includes("websitePublish")) answers.push(await response.clone().text());
    return response;
  };
  const state = await (await fetchImpl(`${started.webHostUrl}/api/desktop/state`)).json();
  app = new DesktopBridgeDataSource({ baseUrl: started.webHostUrl, token, client: "bosun-desktop", websitePublishing: true }, state as never, { fetchImpl });
  app.startEvents();
  probe.stdin.write(`${JSON.stringify({ cmd: "connect", relayUrl: relay })}\n`);
  probe.stdin.flush();
}

async function push(html: string, ...more: string[]) {
  writeFileSync(join(daemon.project, "page.html"), html);
  const cli = Bun.spawn([RUST_BOSUND, "artifact", "push", "page.html", ...more],
    { cwd: daemon.project, env: { ...daemon.env(), BOSUN_THREAD_ID: thread }, stdout: "pipe", stderr: "pipe" });
  expect(await new Response(cli.stderr).text()).toBe("");
}

const artifacts = () => (app.thread(thread)?.items ?? []).filter(item => item.kind === "artifact") as ArtifactItem[];
/** The artifact at `version`, as the app shows it. */
async function shown(version = 1): Promise<ArtifactItem> {
  await until(() => artifacts().some(item => item.version === version), 15_000, `version ${version} in the app`);
  return artifacts().find(item => item.version === version)!;
}
const port = (): WebsitePublishPort => app.websites!;
const codeOf = (work: Promise<unknown>) => work.then(() => "ok", error => error.code as string);
const keys = () => [...new Set(hereNow.calls.map(call => call.key))];

async function setUp({ websites = true } = {}) {
  hereNow = fakeHereNow();
  daemon = await Daemon.create({ storage: true, ...(websites && { websites: { apiKey: SERVER_KEY, origin: hereNow.origin } }) });
  daemon.extraEnv = { BOSUN_TEST_HERENOW_ORIGIN: hereNow.origin };
  answers = [];
  await openApp();
  daemon.start();
  await until(() => app.connection() === "connected" && app.websiteChoice() !== undefined, 15_000, "the settings of the account");
  // Pages stay here by themselves. The person can still publish one. Until the account key has arrived, a change is refused
  // as `offline`.
  for (const end = Date.now() + 15_000; ; await Bun.sleep(50)) {
    const code = await codeOf(app.setWebsiteChoice({ auto: false }));
    if (code === "ok") break;
    if (code !== "offline" || Date.now() > end) throw new Error(`the choice was refused: ${code}`);
  }
  const kept = join(daemon.home, "websites.json");
  await until(() => existsSync(kept) && JSON.parse(readFileSync(kept, "utf8")).choice.auto === false, 10_000, "the choice on the machine");
  thread = await daemon.createThread(daemon.fx.client);
  await push("<h1>1");
}

describe.skipIf(!ready)("publishing by hand from the Mac app", () => {
  beforeEach(() => { answers = []; });
  afterEach(async () => {
    app?.close();
    probe?.kill();
    await probe?.exited;
    await daemon?.cleanup();
    hereNow?.stop();
  });

  test("without a key of one's own, the page goes out through the account service, once, and can be taken down", async () => {
    await setUp();
    const item = await shown();
    expect(item.website).toBeUndefined();

    // A look at the files, and a change of mind.
    const flow = publishFlows(port(), thread, item.id);
    await flow.start(item);
    expect(flow.flow()).toMatchObject({ step: "confirm", preview: {
      account: "bosun", destination: "here.now · Bosun 的账户", access: "public_link", files: [{ path: "index.html", size: 5 }],
    } });
    flow.reset();
    expect(hereNow.calls).toEqual([]);

    // Two presses at once make one site.
    const preview = await port().preview(thread, item);
    expect(preview.url).toBeUndefined();
    const both = await Promise.allSettled([port().publish(thread, item, preview.digest), port().publish(thread, item, preview.digest)]);
    expect(both.filter(result => result.status === "fulfilled").map(result => (result as PromiseFulfilledResult<string>).value)).toContain("https://calm-sun-1.here.now/");
    expect(hereNow.sites.get("calm-sun-1")!.live.get("index.html")).toBe("<h1>1");
    expect(keys()).toEqual([`Bearer ${SERVER_KEY}`]);

    // Again is the same address, and nothing is sent.
    const sent = hereNow.calls.length;
    expect(await port().publish(thread, item, preview.digest)).toBe("https://calm-sun-1.here.now/");
    await flow.start(item);
    expect(flow.flow()).toMatchObject({ step: "published", url: "https://calm-sun-1.here.now/" });
    expect([hereNow.calls.length, hereNow.sites.size]).toEqual([sent, 1]);

    await flow.withdraw();
    expect(flow.flow().step).toBe("withdrawn");
    expect(hereNow.sites.size).toBe(0);
    expect(answers.join()).not.toContain(SERVER_KEY);
  }, 90_000);

  test("the page of an earlier version can still be taken down, also with a key of one's own by now", async () => {
    await setUp();
    const item = await shown();
    const { digest } = await port().preview(thread, item);
    const url = await port().publish(thread, item, digest);
    await push("<h1>2", "--id", item.id);
    const second = await shown(2);
    const flow = publishFlows(port(), thread, item.id);
    await flow.start(second);
    expect(flow.flow()).toMatchObject({ step: "confirm", preview: { account: "bosun", earlier: [{ digest, url }] } });
    flow.reset();
    await app.setWebsiteChoice({ key: ACCOUNT_KEY });
    await flow.start(second);
    expect(flow.flow()).toMatchObject({ step: "confirm", preview: { account: "own", earlier: [{ digest, url }] } });
    expect(await flow.withdrawEarlier(digest)).toBeUndefined();
    expect(hereNow.sites.size).toBe(0);
    expect((await port().preview(thread, second)).earlier).toBeUndefined();
  }, 90_000);

  test("a service without websites says so, and works once it has them", async () => {
    await setUp({ websites: false });
    const item = await shown();
    const flow = publishFlows(port(), thread, item.id);
    await flow.start(item);
    expect(flow.flow()).toMatchObject({ step: "failed", code: "service_unavailable", next: "service" });

    await daemon.fx.restartRelay(undefined, { websites: { apiKey: SERVER_KEY, origin: hereNow.origin } });
    // 重试, until the app is connected again and can read the page.
    for (const end = Date.now() + 20_000; flow.flow().step !== "confirm" && Date.now() < end; await Bun.sleep(200)) await flow.start(item);
    expect(flow.flow()).toMatchObject({ step: "confirm", preview: { account: "bosun" } });
    await flow.confirm(item);
    expect(flow.flow()).toMatchObject({ step: "published", url: "https://calm-sun-1.here.now/" });
  }, 90_000);

  test("a key of one's own is used and never replaced in silence, and each change needs a new look", async () => {
    await setUp();
    let item = await shown();
    const service = await port().preview(thread, item);

    // The key of this computer, from before the account could keep one.
    await port().saveCredential(LOCAL_KEY);
    expect(await codeOf(port().publish(thread, item, service.digest))).toBe("manifest_changed");
    const local = await port().preview(thread, item);
    expect(local).toMatchObject({ account: "own", destination: "here.now · 个人站点" });
    hereNow.state.refuse = 401;
    expect(await codeOf(port().publish(thread, item, local.digest))).toBe("credentials_rejected");
    expect(keys()).toEqual([`Bearer ${LOCAL_KEY}`]);
    delete hereNow.state.refuse;
    expect(await port().publish(thread, item, local.digest)).toMatch(/^https:\/\/calm-sun-\d+\.here\.now\/$/);

    // The key of the account comes first, as for pages that go out by themselves.
    await app.setWebsiteChoice({ key: ACCOUNT_KEY });
    expect(await codeOf(port().publish(thread, item, local.digest))).toBe("manifest_changed");
    const account = await port().preview(thread, item);
    hereNow.calls.length = 0;
    await port().publish(thread, item, account.digest);
    expect(keys()).toEqual([`Bearer ${ACCOUNT_KEY}`]);

    // A newer version of the page.
    await push("<h1>2", "--id", item.id);
    hereNow.calls.length = 0;
    const second = await shown(2);
    expect(await codeOf(port().publish(thread, item, account.digest))).toBe("manifest_changed");
    expect(await codeOf(port().publish(thread, second, account.digest))).toBe("manifest_changed");
    expect(hereNow.calls).toEqual([]);

    // Without any key it is the account of Bosun again.
    await app.setWebsiteChoice({ key: null });
    await port().deleteCredential();
    item = second;
    expect(await port().preview(thread, item)).toMatchObject({ account: "bosun" });
    for (const key of [ACCOUNT_KEY, LOCAL_KEY, SERVER_KEY]) expect(answers.join()).not.toContain(key);
  }, 120_000);

  test("a failure on the way goes on with the same site, and a service that is away is not a missing key", async () => {
    await setUp();
    const item = await shown();
    const preview = await port().preview(thread, item);
    hereNow.state.refuse = 500;
    expect(await codeOf(port().publish(thread, item, preview.digest))).toBe("service_failed");
    hereNow.state.refuse = 429;
    expect(await codeOf(port().publish(thread, item, preview.digest))).toBe("rate_limited");
    delete hereNow.state.refuse;

    await daemon.fx.restartRelay(async () => {
      expect(await codeOf(port().publish(thread, item, preview.digest))).toBe("offline");
      expect(await codeOf(port().preview(thread, item))).toBe("offline");
    });
    expect(hereNow.sites.size).toBe(0);
    expect(await port().publish(thread, item, preview.digest)).toMatch(/here\.now\/$/);
    expect(hereNow.sites.size).toBe(1);
  }, 90_000);
});
