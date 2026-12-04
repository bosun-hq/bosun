// Runs the signed pairing and relay scenario on a booted iOS simulator.
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  accountSigner, addEntry, createDevice, DeviceList, joinRequest, PairMailbox, PairSocket, restoreAccount, threadKey,
} from "@bosun/identity";
import { buildRecord, genesisHash, relayAuthResponse } from "@bosun/protocol";
import { LiveSession } from "../../apps/client/src/data/live-session";
import type { ProjectionStore } from "../../apps/client/src/data/record-projection";
import type { JoinNotice } from "../../apps/client/src/enrollment/adapter";
import { desktopEnrollment } from "../../apps/client/src/enrollment/desktop";
import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay";
import { testAccountAuth } from "../../apps/account/src/access-fixture";
import { startRelay } from "../../apps/account/src/server";
import type { ClientIdentity } from "../../apps/client/src/identity";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture";

const device = process.argv[2];
const out = process.argv[3];
if (!device || !out) throw new Error("Usage: bun simulator.ts <booted simulator UDID> <build output dir>");
const app = resolve(import.meta.dir, "../../apps/client");
const bundleId = `dev.bosun.client.simulator-tests.${crypto.randomUUID()}`;
const email = "ios-simulator@example.test";
const signal = () => AbortSignal.timeout(15_000);

function run(argv: string[], env?: NodeJS.ProcessEnv) {
  const result = Bun.spawnSync(argv, { ...(env && { env }), stdout: "pipe", stderr: "inherit" });
  assert.equal(result.exitCode, 0, argv[0] + " " + argv.slice(1, 3).join(" ") + " failed");
  return result.stdout.toString().trim();
}

function launch(id: string, env?: NodeJS.ProcessEnv) {
  const output = run(["xcrun", "simctl", "launch", device!, id], env);
  const pid = Number(output.split(": ").at(-1));
  assert.ok(Number.isInteger(pid) && pid > 0, "simctl launch must return a process ID");
  return pid;
}

const auth = testAccountAuth("open");
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
const origin = auth.options.origin = probe.url.origin;
const port = probe.port!;
await probe.stop(true);
const events = new Map<string, string>();
const control = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/otp" && request.method === "GET") {
      const otp = auth.sent.get(email);
      auth.sent.delete(email);
      return otp ? new Response(otp, { headers: { "Cache-Control": "no-store" } }) : new Response(null, { status: 404 });
    }
    if (pathname !== "/event" || request.method !== "POST") return new Response(null, { status: 404 });
    const { stage, value } = await request.json() as { stage: string; value: string };
    events.set(stage, value);
    return new Response(null, { status: 204 });
  },
});
const production = await Bun.file(join(app, "nsh.json")).json();
const scratch = join(app, ".nsh");
mkdirSync(scratch, { recursive: true });
const staged = mkdtempSync(join(scratch, "ios-fixture-"));
const relay = startRelay({ hostname: "127.0.0.1", port, dbPath: ":memory:", accountAuth: auth.options });
const endpoint = origin.replace(/^http/, "ws") + "/ws";
const network = provisioningRelay(endpoint);

async function until(check: () => boolean | Promise<boolean>, label: string) {
  const timeout = signal();
  while (!(await check())) {
    assert.ok(!events.has("failed"), `iOS fixture failed during ${events.get("failed")}`);
    if (timeout.aborted) throw new Error("Timed out waiting for " + label);
    await Bun.sleep(25);
  }
}

async function connections() {
  const metrics = await (await fetch(origin + "/metrics")).text();
  return Number(metrics.match(/^bosun_relay_authenticated_connections (\d+)$/m)?.[1]);
}

let installed = false;
try {
  // Only the fixture can reach the disposable loopback relay and control server.
  symlinkSync(join(app, "ext"), join(staged, "ext"));
  for (const name of ["assets", "theme.json", "src"]) cpSync(join(app, name), join(staged, name), { recursive: true });
  await Bun.write(join(staged, "App.tsx"), (await Bun.file(join(app, "testing/ios/SimulatorApp.tsx")).text()).replaceAll("../../src/", "./src/"));
  await Bun.write(join(staged, "nsh.json"), JSON.stringify({
    ...production,
    capabilities: { network: { hosts: ["127.0.0.1"] }, process: { env: ["BOSUN_CLIENT_RELAY_URL", "BOSUN_IOS_FIXTURE_CONTROL"] } },
    schemes: [],
  }));
  const packageScript = resolve(app, "../../scripts/package-ios-simulator.py");
  console.log(run(["python3", packageScript, "--app", staged, "--id", bundleId, "--out", resolve(out)]));
  run(["xcrun", "simctl", "install", device, join(out, "Bosun.app")]);
  installed = true;

  const keys = new Map<string, string>();
  const settings = new Map<string, unknown>();
  const acceptFrame = testFrameReplayStore();
  let macIdentity: ClientIdentity | undefined;
  const macStore: Parameters<typeof desktopEnrollment>[0]["stores"]["localStore"] = {
    async bindAccount(account) {
      const key = JSON.stringify([null, "projection-account-v0"]);
      const owner = settings.get(key);
      if (owner && owner !== account) return false;
      settings.set(key, account);
      return true;
    },
    async getSetting(scope: string | null, key: string) { return settings.get(JSON.stringify([scope, key])) ?? null; },
    async setSetting(scope: string | null, key: string, value: unknown) { settings.set(JSON.stringify([scope, key]), value); },
    async purgeAccount() {},
    async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
  };
  const projection: ProjectionStore = {
    async applyProjection() {}, async listThreads() { return []; }, async threadState() { return { cursors: [] }; },
    async timeline() { return []; }, async timelineAfter() { return []; }, async timelineAround() { return null; },
    async search() { return []; }, async searchThread() { return []; },
  };
  const mac = desktopEnrollment({
    relay: network, stores: { localStore: macStore, secureStore: {
      async get(key) { return keys.get(key) ?? null; },
      async set(key, value) { keys.set(key, value); },
      async delete(key) { keys.delete(key); },
    } },
    async mount(identity, onJoinAnnouncement) {
      macIdentity = identity;
      const live = new LiveSession({ identity, store: projection, url: endpoint, allowInsecureLoopback: true, onJoinAnnouncement });
      live.start();
      return { source: live.source, close: () => live.stop() };
    },
  });
  await mac.sendSignInCode!(email, signal());
  const first = await mac.signIn(signal(), { email, otp: auth.sent.get(email)! });
  auth.sent.delete(email);
  assert.equal(first.kind, "first");
  const draft = await first.prepare(signal());
  const groups = draft.revealRecoveryCode();
  const recovery = restoreAccount(groups.join("-"));
  const macAccount = await draft.confirm(groups[draft.challengeGroup - 1]!, signal());
  first.close();
  try {
    await until(() => macAccount.source.connection() === "connected", "the Mac relay session");
    const account = macAccount.accountLabel;
    const writer = createDevice("machine");
    const root = await network.connect(account, recovery, signal());
    let list: DeviceList;
    try {
      list = DeviceList.verify((await root.devices(account, 0)).entries, { account });
      const add = addEntry(list, accountSigner(recovery), joinRequest(writer, account), Date.now());
      await root.append(add);
      list.append(add);
    } finally { root.close(); }
    const thread = threadKey({ list, writer });
    const publisher = await network.connect(account, writer, signal());
    try { for (const grant of thread.grants) await publisher.grant(grant); }
    finally { publisher.close(); }
    let prev = genesisHash();
    async function append(seq: number) {
      const socket = new PairSocket(endpoint, [{ v: 0, t: "hello", mode: "device", account, device: writer.device }]);
      try {
        socket.send(relayAuthResponse(await socket.receive(signal()), endpoint, account, writer.device, writer.sign.seed));
        assert.equal((await socket.receive(signal())).t, "welcome");
        const { envelope, hash } = buildRecord({
          thread: thread.thread.thread, epoch: 0, seq, prev,
          body: { item: `fixture-${seq}`, kind: "assistant_message", ts: Date.now(), status: "completed", data: { text: `simulator fixture ${seq}` } },
          threadKey: { id: thread.key.key, key: thread.key.secret },
          writer: { deviceId: writer.device, signingSeed: writer.sign.seed },
        });
        socket.send(envelope);
        const deadline = signal();
        while (true) {
          const reply = await socket.receive(deadline);
          if (reply.t === "appended") break;
          assert.notEqual(reply.t, "error", "Fixture append was rejected");
        }
        prev = hash;
        return envelope;
      } finally { socket.close(); }
    }
    const record = await append(1);
    await until(() => {
      try { return macIdentity?.openRecord(record.thread, record).supported === true; }
      catch { return false; }
    }, "Mac possession of the existing thread grant");

    const notices = new PairMailbox<JoinNotice>();
    const unsubscribe = macAccount.pairing.subscribe(notice => notices.push(notice));
    const env = { ...process.env, SIMCTL_CHILD_BOSUN_CLIENT_RELAY_URL: endpoint, SIMCTL_CHILD_BOSUN_IOS_FIXTURE_CONTROL: control.url.origin };
    const before = relay.store.devHead(account)!.seq;
    launch(bundleId, env);
    await until(() => events.get("boot") === "fresh", "native iOS boot and empty Keychain");
    const sponsor = await macAccount.pairing.compare(await notices.read(signal()), signal());
    unsubscribe();
    await until(() => events.has("compare"), "iOS SAS prompt");
    assert.ok(sponsor.sas === events.get("compare"), "The two SAS prompts must match");
    events.delete("compare");
    const candidate = await sponsor.confirm(true, signal());
    assert.equal(candidate?.platform, "ios");
    assert.equal(candidate?.name, "iPhone");
    assert.equal(relay.store.devHead(account)?.seq, before, "Both SAS choices still require signed Mac approval");
    await candidate.confirm(signal());
    assert.equal(relay.store.devHead(account)?.seq, before + 1);
    await until(() => events.get("projected") === "1", "the decrypted thread through the shared data source");
    console.log("iOS boot, signed Mac enrollment and encrypted thread projection passed");

    run(["xcrun", "simctl", "terminate", device, bundleId]);
    await until(async () => await connections() === 1, "the terminated iOS socket to close");
    events.clear();
    const pid = launch(bundleId, env);
    await until(() => events.get("boot") === "restored", "Keychain-backed identity after relaunch");
    await until(async () => await connections() === 2, "a fresh device-authenticated socket");
    await until(() => events.get("projected") === "1", "persisted encrypted store after relaunch");
    assert.equal(relay.store.devHead(account)?.seq, before + 1, "Relaunch must use the existing device identity");
    console.log("iOS Keychain identity and SQLCipher persistence passed");

    launch("com.apple.Preferences");
    await until(async () => await connections() === 1, "the backgrounded iOS socket to close");
    await append(2);
    await Bun.sleep(500);
    assert.equal(await connections(), 1);
    assert.equal(events.get("projected"), "1");
    assert.equal(launch(bundleId, env), pid, "Foreground resumes the same process");
    await until(() => events.get("projected") === "2", "the record missed in the background");
    await until(async () => await connections() === 2, "foreground relay session");
    console.log("iOS background disconnect and foreground catch-up passed");
  } finally { macAccount.close(); }
} finally {
  try {
    if (installed) run(["xcrun", "simctl", "uninstall", device, bundleId]);
  } finally {
    await control.stop(true);
    await relay.stop();
    rmSync(staged, { recursive: true, force: true });
  }
}
