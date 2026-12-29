// The desktop app invites a machine: its real host and engine, the bridge that its page uses, a real relay, and
// `bosund join` in a real terminal. Build the daemon first with `cargo build` in crates/bosund, or name it in
// BOSUND_RUST_BIN.
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { addEntry, buildGrant, committedAccountKey, deviceSigner } from "@bosun/identity";
import { fromB64u } from "@bosun/protocol";
import { type Fixture, fixture, relayUrl, until } from "../../apps/bosund/src/testing/e2e.ts";
import { DesktopBridgeDataSource, type DesktopBridgeConfig } from "../../packages/client-core/src/index.ts";
import { hasRustDaemon, RUST_BOSUND } from "./rust-daemon/account-harness.ts";

const root = resolve(import.meta.dir, "../..");
const probe = resolve(root, process.env.CARGO_TARGET_DIR ?? "apps/desktop/target", "debug/examples/desktop_sync_probe");

describe.skipIf(!hasRustDaemon)("the desktop app invites a machine", () => {
  let fx: Fixture;
  let host: Bun.Subprocess<"pipe", "pipe", "inherit">;
  let source: DesktopBridgeDataSource;
  let machine: number;
  /** What the page got from the host. */
  let seen: string;
  const machines = () => source.devices().filter(device => device.role === "machine").length;

  beforeAll(() => {
    const build = Bun.spawnSync(["cargo", "build", "--locked", "--no-default-features", "--manifest-path", "apps/desktop/Cargo.toml",
      "-p", "bosun-desktop", "--example", "desktop_sync_probe"], { cwd: root, stdout: "ignore", stderr: "pipe" });
    if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  }, 600_000);

  beforeEach(async () => {
    machine = 0;
    seen = "";
    fx = await fixture({ signedRelay: true, activatedAccountKey: true });
    const web = join(fx.dir, "web");
    mkdirSync(web);
    writeFileSync(join(web, "index.html"), "<!doctype html><html><head></head><body></body></html>");
    const key = join(fx.dir, "credential.key");
    writeFileSync(key, crypto.getRandomValues(new Uint8Array(32)), { mode: 0o600 });
    const relay = relayUrl(fx.relay.port!);
    host = Bun.spawn([probe, "--live", "--offline", "--data-dir", join(fx.dir, "desktop"), "--credential-key-file", key,
      "--account", fx.account, "--email", "desktop@example.test", "--relay", relay, "--web-dist", web],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    let output = "";
    const lines = host.stdout.pipeThrough(new TextDecoderStream()).getReader();
    while (!output.includes("\n")) output += (await lines.read()).value ?? "";
    lines.releaseLock();
    const ready = JSON.parse(output.slice(0, output.indexOf("\n")));

    const { client, account, accountMaterial } = fx;
    const entry = addEntry(client.list, deviceSigner(client.keys), ready.joinRequest, Date.now());
    client.list.append(JSON.parse(JSON.stringify(entry)));
    await client.publish(entry);
    const desktop = { id: ready.deviceId as string, box: fromB64u(ready.joinRequest.box) };
    client.ws!.send(JSON.stringify(buildGrant(committedAccountKey(account, accountMaterial), desktop, client.keys, client.list)));
    await until(() => client.inbox.some(m => m.t === "granted" && m.to === desktop.id), 3_000, "the desktop's account key");

    const page = await (await fetch(ready.webBootstrapUrl)).text();
    const config = JSON.parse(/__BOSUN_DESKTOP_BRIDGE__=Object\.freeze\((\{.*?\})\)/.exec(page)![1]!) as DesktopBridgeConfig;
    source = new DesktopBridgeDataSource(config, undefined, { fetchImpl: async (input, init) => {
      const response = await fetch(input, init);
      if (!String(input).endsWith("/action")) return response;
      const text = await response.text();
      seen += text;
      return new Response(text, { status: response.status });
    } });
    await source.connectDesktopRelay(relay);
    await until(() => source.connection() === "connected" && machines() === 2, 10_000, "the desktop's device list");
  });

  afterEach(async () => {
    source?.close();
    host?.kill("SIGKILL");
    await fx?.cleanup();
  });

  /** Runs the command of an invite on a new machine, and types an answer to each prompt. */
  function run(command: string, answers: [RegExp, string][]) {
    const home = join(fx.dir, `machine-${++machine}`);
    mkdirSync(home);
    let screen = "";
    const left = [...answers];
    const type = (term: Bun.Terminal, answer: string) => {
      if (term.closed) return;
      const before = screen;
      term.write(`${answer}\r`);
      // Under load Bun can lose what it writes to a terminal, and then the terminal does not echo it.
      setTimeout(() => { if (screen === before) type(term, answer); }, 1_000);
    };
    const proc = Bun.spawn([RUST_BOSUND, ...command.replaceAll("'", "").split(" ").slice(1)], {
      env: { PATH: process.env.PATH ?? "", HOME: home, BOSUN_HOME: join(home, "bosun"), XDG_RUNTIME_DIR: join(home, "run") },
      terminal: {
        cols: 120, rows: 60,
        data(term, bytes) {
          screen += new TextDecoder().decode(bytes);
          while (left[0]?.[0].test(screen)) type(term, left.shift()![1]);
        },
      },
    });
    return { exited: proc.exited, stop: () => proc.kill("SIGKILL"), screen: () => screen };
  }
  const yes: [RegExp, string][] = [[/match the approving device\?/, "y"], [/Join account acc_\w+ through ws:\/\/127/, "y"]];
  test("a machine joins with the command, and no other can use it", async () => {
    const invite = await source.inviteMachine!();
    const joining = run(invite.command, yes);
    const prompt = await invite.compare();
    await until(() => joining.screen().includes(`Does ${prompt.sas} match`), 5_000, "the same digits in the terminal");
    expect(await run(invite.command, yes).exited).toBe(1);

    const candidate = await prompt.confirm(true);
    expect(candidate).toMatchObject({ role: "machine", platform: "linux" });
    expect(machines()).toBe(2);
    const paired = await candidate!.confirm();
    expect(await joining.exited).toBe(0);
    expect(joining.screen()).toContain(`Paired with ${fx.account}`);
    expect(source.devices()).toContainEqual(expect.objectContaining({ device: paired.device, role: "machine" }));
    expect(await run(invite.command, yes).exited).toBe(1);
    expect(seen).not.toMatch(/"(secret|isk|share|sign_seed|box_secret|proof)"/);
  }, 40_000);

  test("a no on either side, and a closed dialog, leave the machine out", async () => {
    const here = await source.inviteMachine!();
    const refused = run(here.command, yes);
    expect(await (await here.compare()).confirm(false)).toBeNull();
    expect(await refused.exited).toBe(1);

    const there = await source.inviteMachine!();
    const refusing = run(there.command, [[/match the approving device\?/, "n"]]);
    await expect((await there.compare()).confirm(true)).rejects.toMatchObject({ code: "declined" });
    expect(await refusing.exited).toBe(1);

    const cut = await source.inviteMachine!();
    const dying = run(cut.command, []);
    const shown = await cut.compare();
    dying.stop();
    expect(await shown.stopped).toMatchObject({ code: "pair_closed" });

    const closed = await source.inviteMachine!();
    const left = run(closed.command, yes);
    await closed.compare();
    closed.close();
    expect(await left.exited).toBe(1);
    expect(machines()).toBe(2);
  }, 40_000);
});
