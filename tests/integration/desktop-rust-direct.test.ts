// The signed-in Rust desktop client works with the Rust daemon on the same computer over its socket. Build the daemon
// first with `cargo build` in crates/bosund, or name it in BOSUND_RUST_BIN.
import { afterEach, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { b64u } from "@bosun/protocol";
import { relayUrl, type TestClient } from "../../apps/bosund/src/testing/e2e.ts";
import { Daemon, hasRustDaemon, until } from "./rust-daemon/account-harness.ts";

const root = resolve(import.meta.dir, "../..");
type Reply = { sentAt: number; shown: [time: number, text: string][]; done: boolean; serverAway: boolean };

let daemon: Daemon;
let app: ReturnType<typeof desktop> | undefined;
afterEach(async () => {
  app?.stop();
  await daemon?.cleanup();
});

/** The desktop client with the keys of `client`. */
function desktop({ keys }: TestClient) {
  const { fx, sockets } = daemon;
  const process = Bun.spawn([resolve(root, "apps/desktop/target/debug/examples/direct_way"), relayUrl(fx.relay.port!), fx.account,
    b64u(keys.sign.seed), b64u(keys.box.secretKey), join(fx.dir, "desktop"), sockets], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const output = process.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  const ask = async (request: { thread: string; text?: string; until: string }): Promise<Reply> => {
    process.stdin.write(JSON.stringify(request) + "\n");
    process.stdin.flush();
    while (!text.includes("\n")) {
      const { value, done } = await output.read();
      if (done) throw new Error("the desktop client stopped");
      text += value;
    }
    const line = text.slice(0, text.indexOf("\n"));
    text = text.slice(line.length + 1);
    return JSON.parse(line);
  };
  return { ask, stop: () => process.kill() };
}

test.skipIf(!hasRustDaemon)("the desktop goes on with this computer when the relay or the daemon is away", async () => {
  const build = Bun.spawnSync(["cargo", "build", "--locked", "--manifest-path", "apps/desktop/Cargo.toml", "-p", "bosun-client-core", "--example", "direct_way"],
    { cwd: root, stdout: "ignore", stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());

  daemon = await Daemon.create();
  const { client } = daemon.fx;
  daemon.start();
  const thread = await daemon.createThread(client);
  await daemon.send(client, thread, "before");
  await client.waitFor(thread, body => body.kind === "run" && body.status === "completed", "reply", 15_000);
  const device = await daemon.addClient();
  device.disconnect();
  await until(() => daemon.knownDevices() === client.list.entries.length, 5000, "the device list");

  app = desktop(device);
  expect(await app.ask({ thread, until: "ok: before" })).toMatchObject({ done: true, serverAway: false });
  const streamed = await app.ask({ thread, text: 'STREAM [["one ", "two ", "three ", "four"], 120]', until: "one two three four" });
  expect(streamed.done).toBe(true);
  expect(streamed.shown.filter(([, text]) => text.startsWith("one") && text !== "one two three four")).not.toEqual([]);

  await daemon.fx.restartRelay(async () => {
    client.disconnect();
    expect(await app!.ask({ thread, text: "no relay", until: "ok: no relay" })).toMatchObject({ done: true, serverAway: true });
    app!.stop();
    app = desktop(device);
    expect(await app.ask({ thread, until: "ok: no relay" })).toMatchObject({ done: true });
    expect(await app.ask({ thread, text: "still none", until: "ok: still none" })).toMatchObject({ done: true, serverAway: true });
  });

  // The account relay keeps what is sent while the daemon is away.
  await client.connect();
  await client.waitFor(thread, body => body.kind === "assistant_message" && body.data.text === "ok: still none", "the replies at the account", 30_000);
  await daemon.stop("SIGKILL");
  const waiting = app!.ask({ thread, text: "no daemon", until: "ok: no daemon" });
  await Bun.sleep(1500);
  daemon.start();
  expect(await waiting).toMatchObject({ done: true, serverAway: false });
  for (const text of ["no relay", "still none", "no daemon"]) expect(daemon.prompts().filter(prompt => prompt.includes(text))).toHaveLength(1);
}, 240_000);
