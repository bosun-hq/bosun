// `bosund join` against the web app's "connect a machine" flow, with a real Rust binary in a real terminal.
// Build it first with `cargo build` in crates/bosund, or name it in BOSUND_RUST_BIN.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testAccountAuth } from "../../apps/api/src/access-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import type { WebLiveSession } from "../../packages/client-core/src/index.ts";
import { createSignedInWebSession, waitUntil } from "./web-session.ts";
import { hasRustDaemon, RUST_BOSUND } from "./rust-daemon/binary.ts";

describe.skipIf(!hasRustDaemon)("Rust bosund join", () => {
  let dir: string;
  let relay: ReturnType<typeof startRelay>;
  let session: WebLiveSession;
  let account: string;
  const running = new Set<Bun.Subprocess>();

  const env = () => ({ PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, BOSUN_HOME: join(dir, "bosun"), XDG_RUNTIME_DIR: join(dir, "run") });

  function daemon() {
    const proc = Bun.spawn([RUST_BOSUND, "daemon"], { env: env(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    running.add(proc);
    return proc;
  }

  /** Runs a command in a terminal and types an answer to each prompt that it shows. */
  function terminal(args: string[], answers: [RegExp, string][]) {
    let screen = "";
    const left = [...answers];
    /** Under load Bun can lose what it writes to a terminal, and then the terminal does not echo it. */
    const type = (term: Bun.Terminal, answer: string) => {
      if (term.closed) return;
      const before = screen;
      term.write(`${answer}\r`);
      setTimeout(() => { if (screen === before) type(term, answer); }, 1_000);
    };
    const proc = Bun.spawn([RUST_BOSUND, ...args], {
      env: env(),
      terminal: {
        cols: 120, rows: 60,
        data(term, bytes) {
          screen += new TextDecoder().decode(bytes);
          while (left[0]?.[0].test(screen)) type(term, left.shift()![1]);
        },
      },
    });
    running.add(proc);
    return { proc, screen: () => screen };
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "bosund-join-"));
    // The inventory lists the agents of the computer, and not every computer that runs this has one.
    mkdirSync(join(dir, "bin"));
    symlinkSync(join(import.meta.dir, "rust-daemon.fixture.ts"), join(dir, "bin/codex"));
    const auth = testAccountAuth("open");
    relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options, webOrigins: ["http://localhost:5173"] });
    await relay.ready;
    ({ session, accountId: account } = await createSignedInWebSession(relay.port!, "join@example.test", auth.sent));
  });

  afterEach(async () => {
    session.close();
    for (const proc of running) proc.kill("SIGKILL");
    running.clear();
    await relay.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const yes: [RegExp, string][] = [[/match the approving device\?/, "y"], [/Join account acc_\w+ through ws:\/\/127/, "y"]];

  /** Follows the web app's dialog, with the arguments of the command that it shows. */
  async function pair(answers: [RegExp, string][] = yes) {
    const invite = await session.inviteMachine();
    const args = invite.command.replaceAll("'", "").split(" ").slice(1);
    const joining = terminal(args, answers);
    const prompt = await invite.compare();
    await waitUntil(() => joining.screen().includes(`Does ${prompt.sas} match`), 5_000, "digits in the terminal");
    return { joining, prompt };
  }

  const online = () => {
    void session.refreshMachines().catch(() => {});
    return session.machines().some(machine => machine.online);
  };

  test.each(["a running daemon", "a daemon that starts later"])("connects %s to the account", async when => {
    const running = when === "a running daemon";
    if (running) {
      daemon();
      await waitUntil(() => existsSync(join(dir, "bosun/bosund.sock")), 10_000, "daemon");
    }
    const { joining, prompt } = await pair();
    const candidate = await prompt.confirm(true);
    expect(candidate).toMatchObject({ role: "machine", platform: "linux" });
    const machine = await candidate!.confirm();
    expect(await joining.proc.exited).toBe(0);
    expect(joining.screen()).toContain(`Paired with ${account}`);
    expect(joining.screen().includes("service install")).toBe(!running);
    if (!running) daemon();
    await waitUntil(online, 10_000, "machine online");
    expect(session.machines().map(({ id }) => id)).toEqual([machine.device]);
    // Only the inventory of the daemon tells which programs it can run.
    await waitUntil(() => session.machines()[0]!.runtimes.length > 0, 5_000, "inventory");

    await waitUntil(() => session.machines()[0]!.taskPolicy !== undefined, 5_000, "task rules");
    await session.setTaskPolicy(machine.device, { default: { decision: "ask" } });
    // The daemon's own command line acts for the account that it joined, and the web app gets its question.
    const spawn = Bun.spawnSync([RUST_BOSUND, "task", "spawn", "--runtime", "codex", "--mode", "read_only", "--prompt", "写测试"], { env: env() });
    expect(JSON.parse(spawn.stdout.toString())).toMatchObject({ ok: true, data: { task: { state: "pending_policy" } } });
    await waitUntil(() => session.incomingTasks().some(task => task.text === "写测试"), 5_000, "request card");

    // A refused task fails for a script too, and says why.
    const refused = Bun.spawnSync([RUST_BOSUND, "task", "spawn", "--runtime", "codex", "--mode", "full_access", "--prompt", "写测试"], { env: env() });
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout.toString())).toMatchObject({ ok: false, error: "policy_rejected" });
    expect(refused.stderr.toString()).toContain("--mode");

    const again = terminal(["join", "--if-needed"], []);
    expect(await again.proc.exited).toBe(0);
    expect(terminal(["join"], []).proc.exited).resolves.toBe(1);
  }, 40_000);

  test("a refusal on either side leaves the machine out", async () => {
    const there = await pair();
    expect(await there.prompt.confirm(false)).toBeNull();
    expect(await there.joining.proc.exited).toBe(1);

    const here = await pair([[/match the approving device\?/, "n"]]);
    await expect(here.prompt.confirm(true)).rejects.toThrow();
    expect(await here.joining.proc.exited).toBe(1);
    expect(here.joining.screen()).toContain("pairing declined");
    expect(session.devices().filter(device => device.role === "machine")).toHaveLength(0);
  }, 30_000);

  test("reads the invitation from a private file or standard input, and only from there", async () => {
    const file = join(dir, "invite");
    writeFileSync(file, "x".repeat(22), { mode: 0o644 });
    const origin = `ws://127.0.0.1:${relay.port}`;
    const open = terminal(["join", "--invite-file", file, "--relay", origin], []);
    expect(await open.proc.exited).toBe(1);
    expect(open.screen()).toContain("mode 0600");
    const both = terminal(["join", "--words", "--sign-in"], []);
    expect(await both.proc.exited).toBe(2);

    const invite = await session.inviteMachine();
    const typed = terminal(["join", "--invite-stdin", "--relay", origin], [[/Invitation locator: /, invite.locator], ...yes]);
    const prompt = await invite.compare();
    await (await prompt.confirm(true))!.confirm();
    expect(await typed.proc.exited).toBe(0);
    expect(typed.screen()).not.toContain(invite.locator);
  }, 30_000);
});
