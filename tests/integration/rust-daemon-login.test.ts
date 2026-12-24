// `bosund login` against the native client's approval screens, with a real Rust binary in a real terminal.
// Build it first with `cargo build` in crates/bosund, or name it in BOSUND_RUST_BIN.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "../../apps/api/src/access-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import type { JoinNotice, VerifiedEnrollment } from "../../apps/client/src/enrollment/adapter.ts";
import { makeClient, memoryVault } from "./native-client.ts";
import { waitUntil } from "./web-session.ts";

const BOSUND = process.env.BOSUND_RUST_BIN ?? join(import.meta.dir, "../../crates/bosund/target/debug/bosund");
const EMAIL = "login@example.test";
const soon = () => AbortSignal.timeout(10_000);

describe.skipIf(!existsSync(BOSUND))("Rust bosund login", () => {
  let dir: string;
  let auth: ReturnType<typeof testAccountAuth>;
  let relay: ReturnType<typeof startRelay>;
  let phone: VerifiedEnrollment;
  const running = new Set<Bun.Subprocess>();

  const env = () => ({ PATH: process.env.PATH ?? "", HOME: dir, BOSUN_HOME: join(dir, "bosun"), XDG_RUNTIME_DIR: join(dir, "run") });

  /** Runs `bosund login` in a terminal and types an answer to each prompt that it shows. */
  function login(args: string[], answers: [RegExp, () => string][], cols = 120) {
    let screen = "";
    const left = [...answers];
    /** Under load Bun can lose what it writes to a terminal, and then the terminal does not echo it. */
    const type = (term: Bun.Terminal, answer: string) => {
      if (term.closed) return;
      const before = screen;
      term.write(`${answer}\r`);
      setTimeout(() => { if (screen === before) type(term, answer); }, 1_000);
    };
    const proc = Bun.spawn([BOSUND, "login", "--relay", `ws://127.0.0.1:${relay.port}/ws`, ...args], {
      env: env(),
      terminal: {
        cols, rows: 60,
        data(term, bytes) {
          screen += new TextDecoder().decode(bytes);
          while (left[0]?.[0].test(screen)) type(term, left.shift()![1]());
        },
      },
    });
    running.add(proc);
    return { proc, screen: () => screen, exit: async () => ({ code: await proc.exited, screen }) };
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "bosund-login-"));
    auth = testAccountAuth("open");
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
    const port = probe.port!;
    await probe.stop(true);
    auth.options.origin = `http://127.0.0.1:${port}`;
    relay = startRelay({ hostname: "127.0.0.1", port, dbPath: ":memory:", accountAuth: auth.options });
    await relay.ready;
    const client = makeClient(`ws://127.0.0.1:${port}/ws`, auth.options.origin, memoryVault(), { name: "Phone", platform: "ios" });
    await client.adapter.sendSignInCode!(EMAIL, soon());
    const first = await client.adapter.signIn(soon(), { email: EMAIL, otp: auth.sent.get(EMAIL)! });
    if (first.kind !== "first" || !first.completeAutomatically) throw new Error("expected a new account");
    phone = await first.completeAutomatically(soon());
    auth.sent.clear();
  });

  afterEach(async () => {
    phone.close();
    for (const proc of running) proc.kill("SIGKILL");
    running.clear();
    await relay.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  async function notice(): Promise<JoinNotice> {
    let seen: JoinNotice | undefined;
    const stop = phone.pairing.subscribe(next => { seen = next; });
    await waitUntil(() => seen !== undefined, 10_000, "request on the phone");
    stop();
    return seen!;
  }

  const email: [RegExp, () => string][] = [
    [/请输入账号邮箱/, () => EMAIL],
    [/请输入 6 位验证码/, () => auth.sent.get(EMAIL)!],
  ];

  /** The phone acts for the account only once it has read the device list. */
  async function ready<T>(act: () => Promise<T>): Promise<T> {
    for (let left = 100; ; left--) {
      try { return await act(); } catch (error) {
        if (left === 0 || (error as { code?: string }).code !== "list_behind") throw error;
        await Bun.sleep(20);
      }
    }
  }

  const joins = (name: string): [RegExp, () => string] => [new RegExp(`确认将 ${name} 接入账号 l\\*\\*\\*@example\\.test`), () => "y"];

  async function approve(machine: ReturnType<typeof login>, right = true) {
    const approval = await phone.pairing.compare(await notice(), soon(), { singleStep: true });
    await waitUntil(() => machine.screen().includes(`${approval.sas.slice(0, 3)} ${approval.sas.slice(3)}`), 5_000, "digits in the terminal");
    return approval.confirm(right, soon());
  }

  test("signs in by email and joins with one tap on the phone", async () => {
    const machine = login(["--headless", "--name", "ssh-box"], [...email, joins("ssh-box")]);
    const approval = await phone.pairing.compare(await notice(), soon(), { singleStep: true });
    expect(approval.preview).toMatchObject({ role: "machine", name: "ssh-box", platform: "linux" });
    expect(approval.preview!.choices).toContain(approval.sas);
    await approval.confirm(true, soon());
    const { code, screen } = await machine.exit();
    expect(screen).toContain(`${approval.sas.slice(0, 3)} ${approval.sas.slice(3)}`);
    expect(screen).toContain(`已连接到账号 ${phone.accountLabel}`);
    expect(code).toBe(0);

    // A daemon that starts now tells the account at once what it can do.
    const published = () => [...relay.store.db.query("SELECT author FROM discovery").all()];
    expect(published()).toHaveLength(0);
    running.add(Bun.spawn([BOSUND, "daemon"], { env: env(), stdin: "ignore", stdout: "ignore", stderr: "ignore" }));
    await waitUntil(() => published().length === 1, 10_000, "inventory");
  }, 40_000);

  test("signs in with a code in the browser", async () => {
    // A narrow terminal has no room for the QR code.
    const machine = login(["--name", "narrow"], [[/请输入账号邮箱/, () => "b"], joins("narrow")], 50);
    const shown = /enter code\s+([0-9A-F]{10})/;
    await waitUntil(() => shown.test(machine.screen()), 5_000, "code for the browser");
    const request = webRequests(relay);
    const headers = { Cookie: sessionCookie(await emailSignIn(request, auth.sent, EMAIL)), Origin: auth.options.origin! };
    const approved = await fetch(`${auth.options.origin}/admin/machine-sign-in`, {
      method: "POST", headers, body: new URLSearchParams({ code: shown.exec(machine.screen())![1]! }),
    });
    expect(await approved.text()).toContain("CLI sign-in approved");
    await approve(machine);
    expect((await machine.exit()).code).toBe(0);
  }, 40_000);

  test("takes a code or an invitation from the app without showing it", async () => {
    const invite = await ready(() => phone.pairing.inviteMachine!(soon()));
    const locator = /[\w-]{22}/.exec(invite.command)![0];
    const machine = login(["--code"], [
      [/Pairing code or invitation: /, () => locator], [/校验码 \d{3} \d{3} 与批准设备一致吗/, () => "y"], [/确认将 .+ 接入账号/, () => ""],
    ]);
    const pending = await invite.compare(soon());
    const candidate = await pending.confirm(true, soon());
    await candidate!.confirm(soon());
    const { code, screen } = await machine.exit();
    expect(screen).not.toContain(locator);
    expect(screen).toContain("已连接到账号");
    expect(code).toBe(0);
    expect(await login(["--if-needed"], []).proc.exited).toBe(0);
  }, 40_000);

  test("a wrong tap, a wrong code and an unknown email leave the machine out", async () => {
    const tapped = login(["--headless", "--name", "ssh-box"], [...email, joins("ssh-box")]);
    await approve(tapped, false).catch(() => {});
    expect((await tapped.exit()).code).toBe(1);

    const mistyped = await login(["--headless"], [email[0]!, [/请输入 6 位验证码/, () => "000000"]]).exit();
    expect(mistyped).toMatchObject({ code: 1, screen: expect.stringContaining("invalid or expired") });

    const stranger = "stranger@example.test";
    const unknown = login(["--headless"], [[/请输入账号邮箱/, () => stranger], [/请输入 6 位验证码/, () => auth.sent.get(stranger) ?? "000000"]]);
    expect((await unknown.exit()).code).toBe(1);
  }, 60_000);
});
