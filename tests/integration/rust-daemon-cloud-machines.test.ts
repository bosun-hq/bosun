// A machine that the server makes in Berth: a stand-in for Berth runs the real Rust `bosund login --ticket`, and the web client of
// the account adds it without a question. Build bosund first with `cargo build` in crates/bosund, or name it in BOSUND_RUST_BIN.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testAccountAuth } from "../../apps/api/src/access-fixture.ts";
import { fakeBerth, type FakeExec } from "../../apps/api/src/berth-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import { hasRustDaemon, RUST_BOSUND } from "./rust-daemon/binary.ts";
import { createSignedInWebSession, waitUntil } from "./web-session.ts";

describe.skipIf(!hasRustDaemon)("cloud machines", () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

  async function start() {
    const dir = mkdtempSync(join(tmpdir(), "bosun-cloud-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const allowed: string[] = [], runs: FakeExec[] = [], screens: string[] = [];
    const berth = fakeBerth(allowed);
    const env = (sandbox: string) => ({ PATH: process.env.PATH ?? "", HOME: join(dir, sandbox), BOSUN_HOME: join(dir, sandbox, "bosun"), XDG_RUNTIME_DIR: join(dir, sandbox) });
    berth.state.exec = async run => {
      runs.push(run);
      // Berth starts the daemon together with the sandbox, so it runs before it has an account.
      const daemon = Bun.spawn([RUST_BOSUND, "daemon"], { env: env(run.sandbox.id), stdin: "ignore", stdout: "ignore", stderr: process.env.DBG ? "inherit" : "ignore" });
      cleanup.push(() => daemon.kill("SIGKILL"));
      await Bun.sleep(1_500);
      const proc = Bun.spawn([RUST_BOSUND, ...run.argv.slice(1)], { env: env(run.sandbox.id), stdin: new Blob([run.stdin]), stdout: "pipe", stderr: "pipe" });
      cleanup.push(() => proc.kill("SIGKILL"));
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      screens.push(out + err);
      return code;
    };
    const auth = testAccountAuth("open");
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
    const port = probe.port!;
    await probe.stop(true);
    auth.options.origin = `http://127.0.0.1:${port}`;
    const relay = startRelay({
      hostname: "127.0.0.1", port, dbPath: ":memory:", accountAuth: auth.options, webOrigins: ["http://localhost:5173"],
      cloudMachines: berth.options,
    });
    cleanup.push(() => relay.stop());
    await relay.ready;
    return { allowed, runs, screens, berth, auth, relay, env };
  }

  test("joins the account of the person who made it, and no other account has it", async () => {
    const { allowed, runs, screens, berth, auth, relay, env } = await start();
    const mine = await createSignedInWebSession(relay.port!, "mine@example.test", auth.sent);
    cleanup.push(() => mine.session.close());
    const other = await createSignedInWebSession(relay.port!, "other@example.test", auth.sent);
    cleanup.push(() => other.session.close());
    allowed.push(mine.accountId);

    expect(await other.session.cloudMachines.list()).toBeUndefined();
    expect(other.session.cloudMachines.change("create", "claude")).rejects.toThrow();
    expect(await mine.session.cloudMachines.list()).toEqual({ agents: ["claude", "codex"], machines: [] });
    await mine.session.cloudMachines.change("create", "claude");

    const machines = () => mine.session.devices().filter(device => device.role === "machine");
    await waitUntil(() => machines().length === 1, 20_000, "machine in the account");
    await waitUntil(() => screens.length === 1, 10_000, "end of the sign-in");
    expect(screens[0]).toContain("已连接到账号");
    const { stdin: ticket, argv, sandbox } = runs[0]!;
    expect(screens[0] + argv.join(" ")).not.toContain(ticket);
    expect(other.session.devices().filter(device => device.role === "machine")).toEqual([]);

    await waitUntil(() => mine.session.machines().some(machine => machine.online && machine.name === "Claude Code Sandbox"), 20_000, "machine online");
    const { machines: [cloud] } = (await mine.session.cloudMachines.list())!;
    expect(cloud).toEqual({ agent: "claude", name: "Claude Code Sandbox", state: "running", device: machines()[0]!.device });

    // The ticket was for one use.
    const again = await fetch(`${auth.options.origin}/v0/machine-sign-in/ticket`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticket, device: cloud!.device }),
    });
    expect(again.status).toBe(410);
    // A second run of the same command finds the machine in the account already.
    expect(await berth.state.exec(runs[0]!)).toBe(0);
  }, 60_000);

  test("a ticket that was never given signs nobody in", async () => {
    const { screens, berth } = await start();
    const argv = ["bosun", "login", "--ticket", "--name", "x", "--relay", "ws://127.0.0.1:1"];
    expect(await berth.state.exec({ sandbox: { id: "sbx_x", status: "running" }, argv, stdin: "not-a-ticket" })).not.toBe(0);
    expect(screens[0]).not.toContain("not-a-ticket");
  }, 20_000);
});
