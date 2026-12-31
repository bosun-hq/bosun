// Pages that agents make get a public address on here.now, with a real Rust daemon, the real account service and a
// stand-in for here.now. Build the daemon first with `cargo build` in crates/bosund.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { committedAccountKey, Keyring } from "@bosun/identity";
import { type AccountSettingEnvelope, stageAccountSetting, WEBSITE_SETTING_FIELD, type WebsiteSetting } from "@bosun/identity/account-settings";
import { fakeHereNow } from "../../apps/api/src/here-now-fixture.ts";
import { Daemon, hasRustDaemon, RUST_BOSUND, until } from "./rust-daemon/account-harness.ts";

const SERVER_KEY = "synthetic-server-key";
const OWN_KEY = "synthetic-own-key-1";
let daemon: Daemon;
let hereNow: ReturnType<typeof fakeHereNow>;
afterEach(async () => { await daemon?.cleanup(); hereNow?.stop(); });

async function push(thread: string, text: string, ...more: string[]) {
  writeFileSync(join(daemon.project, "page.html"), text);
  const cli = Bun.spawn([RUST_BOSUND, "artifact", "push", "page.html", ...more],
    { cwd: daemon.project, env: { ...daemon.env(), BOSUN_THREAD_ID: thread }, stdout: "pipe", stderr: "pipe" });
  expect(await new Response(cli.stderr).text()).toBe("");
}

let staged: AccountSettingEnvelope | undefined;
async function choose(value: WebsiteSetting) {
  const { account, accountMaterial, client } = daemon.fx;
  const accountKeys = new Keyring(account);
  accountKeys.add(committedAccountKey(account, accountMaterial));
  const journal = { update: async (_: unknown, stage: (previous: unknown) => AccountSettingEnvelope) => staged = stage(staged) };
  const hlc = { wall: Date.now(), n: 0, dev: client.keys.device };
  client.ws!.send(JSON.stringify(await stageAccountSetting({ list: client.list, accountKeys }, journal, client.keys, WEBSITE_SETTING_FIELD, { value, hlc })));
}

describe.skipIf(!hasRustDaemon)("websites of pages", () => {
  test("a page gets its address from the account service, or with the account's own key, until the account says no", async () => {
    hereNow = fakeHereNow();
    daemon = await Daemon.create({ storage: true, websites: { apiKey: SERVER_KEY, origin: hereNow.origin } });
    daemon.extraEnv = { BOSUN_TEST_HERENOW_ORIGIN: hereNow.origin };
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    const kept = join(daemon.home, "websites.json");
    const known = (wanted: object) => until(() => existsSync(kept) && Bun.deepMatch(wanted, JSON.parse(readFileSync(kept, "utf8")).choice), 10_000, "the choice on the machine");
    const version = (artifact: string | undefined, number: number) => client.waitFor(thread,
      body => body.kind === "artifact" && (!artifact || body.item === artifact) && body.data.version === number, "the artifact", 15_000);
    await known({ auto: true });

    await push(thread, "<h1>1");
    const first = await version(undefined, 1);
    const site = "https://calm-sun-1.here.now/";
    expect(first.data.website).toBe(site);
    expect(hereNow.sites.get("calm-sun-1")!.live.get("index.html")).toBe("<h1>1");
    await push(thread, "<h1>2", "--id", first.item);
    expect((await version(first.item, 2)).data.website).toBe(site);
    expect(new Set(hereNow.calls.map(call => call.key))).toEqual(new Set([`Bearer ${SERVER_KEY}`]));

    // here.now refuses. The artifact is there all the same.
    hereNow.state.refuse = 500;
    await push(thread, "<h1>3", "--id", first.item);
    expect((await version(first.item, 3)).data.website).toBeUndefined();
    delete hereNow.state.refuse;

    // Its own key goes to here.now without the account service.
    await choose({ v: 1, auto: true, key: OWN_KEY });
    await known({ key: OWN_KEY });
    hereNow.calls.length = 0;
    await push(thread, "<h1>own");
    const own = await client.waitFor(thread, body => body.kind === "artifact" && body.item !== first.item, "the second artifact", 15_000);
    expect(own.data.website).toMatch(/^https:\/\/calm-sun-\d+\.here\.now\/$/);
    expect(new Set(hereNow.calls.map(call => call.key))).toEqual(new Set([`Bearer ${OWN_KEY}`]));
    expect(hereNow.sites.size).toBe(2);
    expect(daemon.log()).not.toContain(OWN_KEY);

    // Nothing new goes public. A deleted page leaves the web.
    await choose({ v: 1, auto: false });
    await known({ auto: false });
    await push(thread, "<h1>4", "--id", first.item);
    expect((await version(first.item, 4)).data.website).toBeUndefined();
    expect(await client.call({ op: "artifact_delete", thread, artifact: first.item, origin: "user" })).toMatchObject({ outcome: "accepted" });
    await until(() => !hereNow.sites.has("calm-sun-1"), 10_000, "the site to go");
  }, 90_000);
});
