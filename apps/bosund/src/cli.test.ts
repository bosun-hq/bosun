import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "./args.ts";
import { type CliIO, main } from "./cli.ts";
import type { Runner } from "./exec.ts";
import { runArgv } from "./exec.ts";
import { bosunPaths } from "./config.ts";
import { slotLock } from "./enrollment.ts";
import { renderLaunchdPlist, unitPath } from "./service.ts";

let root: string;
let stdout: string;
let stderr: string;
let serviceCalls: string[][];

/** Service managers are faked; everything else (the fake runtimes) really runs. */
const run: Runner = async (argv, options) => {
  if (["launchctl", "systemctl", "loginctl"].includes(argv[0] ?? "")) {
    serviceCalls.push([...argv]);
    return { exitCode: 113, stdout: "", stderr: "", timedOut: false };
  }
  return runArgv(argv, options);
};

function io(platform: NodeJS.Platform = "darwin"): CliIO {
  return {
    out: (t) => {
      stdout += t;
    },
    err: (t) => {
      stderr += t;
    },
    env: { BOSUN_HOME: join(root, "bosun"), HOME: join(root, "home"), PATH: join(root, "bin") },
    run,
    platform,
    discovery: { extraDirs: [], extraCandidates: {} },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosun-cli-"));
  stdout = "";
  stderr = "";
  serviceCalls = [];
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "home"));
  const claude = join(root, "bin", "claude");
  writeFileSync(claude, `#!/bin/sh\ncase "$1" in --version) echo "2.1.325 (Claude Code)";; auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}';; esac\n`);
  chmodSync(claude, 0o755);
  // Claude Code's own record of its claude.ai sign-in (Bosun never runs `claude auth status`).
  writeFileSync(join(root, "home", ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "fixture" } }));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const takeoverCommit = "a".repeat(40);

function takeoverCli(input: string | Uint8Array, ...args: string[]) {
  // Exercise the actual stdin path and CLI parser on both macOS and Linux CI.
  // The subprocess fakes the macOS platform and rejects the executable at the
  // signature check. This fixture has no way to invoke the real service manager.
  const child = Bun.spawnSync([
    process.execPath, "--no-env-file", `--define=BOSUN_BUILD_COMMIT:${JSON.stringify(takeoverCommit)}`, "-e", `
      import { main } from ${JSON.stringify(new URL("./cli.ts", import.meta.url).href)};
      Object.defineProperty(process, "arch", { value: "arm64" });
      Object.defineProperty(process, "getuid", { value: () => 501 });
      process.exitCode = await main(process.argv.slice(1), {
        out: text => process.stdout.write(text), err: text => process.stderr.write(text),
        env: process.env, platform: "darwin", async run(argv) {
          const [command, action, strict, requirement, separator, executable] = argv;
          if (argv.length !== 6 || command !== "/usr/bin/codesign" || action !== "--verify" || strict !== "--strict" ||
              !requirement.startsWith('-R=anchor apple generic and identifier "dev.bosun.bosund.staging"') ||
              !requirement.includes('certificate leaf[subject.OU] = "A1B2C3D4E5"') ||
              separator !== "--" || executable !== process.execPath) throw new Error("Unexpected fixture operation");
          return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
        },
      });
    `, "--", "local-app-takeover", ...args,
  ], {
    cwd: root, env: { HOME: join(root, "home"), PATH: "/usr/bin:/bin" },
    stdin: typeof input === "string" ? Buffer.from(input) : input, stdout: "pipe", stderr: "pipe", timeout: 5_000,
  });
  for (const path of ["Library/Application Support/Bosun Staging", "Library/LaunchAgents", ".bosun-staging", ".bosun-staging-app"]) {
    expect(existsSync(join(root, "home", path))).toBe(false);
  }
  return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
}

function takeoverFailure(reason: string) {
  return { code: 0, stdout: `${JSON.stringify({ channel: "staging", state: "failed", reason })}\n`, stderr: "" };
}

test("bundled staging takeover CLI parses stdin within the 4096-byte limit", async () => {
  const sha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(process.execPath).arrayBuffer()).digest("hex");
  const request = {
    channel: "staging", commit: takeoverCommit, build: 1, sha256, teamId: "A1B2C3D4E5",
    relay: "wss://staging.example.test/ws", live: "wss://staging.example.test:8443",
  };
  const maximum = JSON.stringify(request).padEnd(4096);
  expect(takeoverCli(maximum)).toEqual(takeoverFailure("signature_invalid"));
  expect(takeoverCli(`${maximum} `)).toEqual(takeoverFailure("build_mismatch"));

  const multibyte = JSON.stringify({ ...request, note: "é" }).padEnd(4096);
  expect(Buffer.byteLength(multibyte)).toBe(4097);
  expect(takeoverCli(multibyte)).toEqual(takeoverFailure("build_mismatch"));

  const malformedUtf8 = Buffer.from(JSON.stringify({ ...request, note: "?" }));
  malformedUtf8[malformedUtf8.lastIndexOf("?")] = 0xff;
  expect(takeoverCli(malformedUtf8)).toEqual(takeoverFailure("build_mismatch"));
  expect(takeoverCli(maximum, "extra")).toEqual(takeoverFailure("build_mismatch"));
});

test("bundled staging takeover CLI distinguishes invalid stdin from an unknown option", () => {
  expect(takeoverCli("{")).toEqual(takeoverFailure("build_mismatch"));
  expect(takeoverCli("{}", "--staging")).toEqual({
    code: 2, stdout: "", stderr: "bosun: unknown option: --staging\nRun 'bosun help' for usage.\n",
  });
});

test("join rejects competing invitation modes without asking for input", async () => {
  const fixture = io();
  fixture.readInviteStdin = async () => { throw new Error("unexpected invite read"); };
  for (const flags of [["--invite-file", "private"], ["--words"], ["--sign-in"]]) {
    stderr = "";
    expect(await main(["join", "--invite-stdin", ...flags], fixture)).toBe(2);
    expect(stderr).toContain("Choose one");
    expect(stderr).not.toContain("unexpected invite read");
  }
});

test("status creates ~/.bosun with config, device id placeholder and a WAL state.db", async () => {
  expect(await main(["status"], io())).toBe(0);
  const home = join(root, "bosun");
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(statSync(join(home, "config.json")).mode & 0o777).toBe(0o600);
  expect(existsSync(join(home, "state.db"))).toBe(true);
  const config = await Bun.file(join(home, "config.json")).json();
  expect(config.device.placeholder).toBe(true);
  expect(config.device.id).toMatch(/^[a-z2-7]{26}$/);

  expect(stdout).toContain(config.device.id);
  expect(stdout).toContain("(wal)");
  expect(stdout).toMatch(/Claude Code\s+2\.1\.325\s+logged in \(claude\.ai\)/);
  expect(stdout).toMatch(/Codex\s+-\s+-\s+not installed/);
  expect(stdout).toMatch(/DeepSeek Harness\s+-\s+-\s+not installed/);
  expect(stdout).toContain("launchd: not installed");

  // A second run keeps the same device id.
  stdout = "";
  await main(["status"], io());
  expect(stdout).toContain(config.device.id);
});

test("status --json", async () => {
  expect(await main(["status", "--json"], io("linux"))).toBe(0);
  const parsed = JSON.parse(stdout);
  expect(parsed.runtimes.map((r: { id: string; installed: boolean }) => [r.id, r.installed])).toEqual([
    ["claude", true],
    ["codex", false],
    ["dsh", false],
    ["agy", false],
    ["cursor", false],
    ["opencode", false],
    ["grok", false],
    ["kiro", false],
    ["pi", false],
    ["muse", false],
    ["fx", false],
  ]);
  expect(parsed.daemon).toEqual({ running: false, pid: null });
  expect(parsed.eventLog).toEqual({ threads: 0, records: 0, journalMode: "wal" });
  expect(parsed.service.platform).toBe("systemd");
});

test("installed DSH shows its ACP privacy settings in text and JSON", async () => {
  const dsh = join(root, "bin", "dsh");
  writeFileSync(dsh, '#!/bin/sh\n[ "$1" = "--version" ] && echo "dsh 1.2.3"\n');
  chmodSync(dsh, 0o755);

  expect(await main(["status"], io())).toBe(0);
  expect(stdout).toMatch(/DeepSeek Harness[^\n]+\[Bosun ACP: session log upload off, telemetry off\]/);

  stdout = "";
  expect(await main(["status", "--json"], io())).toBe(0);
  expect(JSON.parse(stdout).runtimes.find((runtime: { id: string }) => runtime.id === "dsh")).toMatchObject({
    installed: true,
    version: "1.2.3",
    privacy: { sessionLogUpload: false, telemetry: false },
  });
});

test("status reads a Codex sign-in as the inventory does: an API key is not a sign-in", async () => {
  const codex = join(root, "bin", "codex");
  writeFileSync(codex, '#!/bin/sh\n[ "$1" = "--version" ] && echo "codex-cli 0.174.0"\n');
  chmodSync(codex, 0o755);
  mkdirSync(join(root, "home", ".codex"));
  writeFileSync(join(root, "home", ".codex", "auth.json"), "{}");
  /** The login `status --json` reports; `account` is what `account/read` answers, absent where nothing answers. */
  const login = async (account?: { type: string } | null) => {
    stdout = "";
    const fixture = io();
    if (account !== undefined) fixture.readCodexAccount = async () => ({ account: { account }, rateLimits: null });
    expect(await main(["status", "--json"], fixture)).toBe(0);
    return JSON.parse(stdout).runtimes.find((runtime: { id: string }) => runtime.id === "codex").login;
  };

  expect(await login({ type: "apiKey" })).toMatchObject({ state: "unknown", method: null });
  expect(await login({ type: "chatgpt" })).toMatchObject({ state: "logged_in", method: "auth.json" });
  expect(await login(null)).toMatchObject({ state: "logged_out" });
  // The real reader against a CLI with no app-server: what auth.json suggests stands.
  expect(await login()).toMatchObject({ state: "logged_in", method: "auth.json" });

  stdout = "";
  const fixture = io();
  fixture.readCodexAccount = async () => ({ account: { account: { type: "apiKey" } }, rateLimits: null });
  expect(await main(["status"], fixture)).toBe(0);
  expect(stdout).toMatch(/Codex\s+0\.174\.0\s+unknown\s/);
});

test("service install --dry-run prints the unit and touches nothing", async () => {
  expect(await main(["service", "install", "--dry-run", "--bin", "/usr/local/bin/bosun"], io("darwin"))).toBe(0);
  expect(stdout).toContain(join(root, "home", "Library", "LaunchAgents", "dev.bosun.bosund.plist"));
  expect(stdout).toContain("<string>/usr/local/bin/bosun</string>");
  expect(stdout).toContain('#   ["launchctl","bootstrap","gui/');
  expect(serviceCalls).toEqual([]);
  expect(existsSync(join(root, "home", "Library"))).toBe(false);

  stdout = "";
  expect(await main(["service", "install", "--dry-run", "--bin=/usr/local/bin/bosun"], io("linux"))).toBe(0);
  expect(stdout).toContain("ExecStart=:/usr/local/bin/bosun daemon");
  expect(stdout).toContain('#   ["systemctl","--user","enable","--now","--","bosund.service"]');
  expect(existsSync(join(root, "home", ".config"))).toBe(false);

  stdout = "";
  expect(await main(["service", "uninstall", "--dry-run"], io("linux"))).toBe(0);
  expect(stdout).toContain('#   ["systemctl","--user","disable","--now","--","bosund.service"]');
  expect(serviceCalls).toEqual([]);
});

test("macOS staging service selects the default or explicit staging home even with an inherited home", async () => {
  const fixture = io("darwin");
  const install = ["service", "install", "--staging", "--dry-run", "--bin", "/usr/local/bin/bosun"];
  const home = fixture.env.HOME!;
  expect(await main(install, fixture)).toBe(0);
  expect(stdout).toContain(join(home, "Library", "LaunchAgents", "dev.bosun.bosund.staging.plist"));
  expect(stdout).toContain(`<key>BOSUN_HOME</key>\n    <string>${join(home, ".bosun-staging")}</string>`);
  expect(stdout).toContain("<key>BOSUN_STAGING_LOCAL</key>\n    <string>1</string>");
  expect(stdout).toContain(`<key>HOME</key>\n    <string>${home}</string>`);
  expect(stdout).toContain("<key>BOSUN_RELAY_URL</key>\n    <string>wss://bosun-relay.douni.one/ws</string>");
  expect(stdout).not.toContain("<key>BOSUN_LIVE_RELAY_URL</key>");
  expect(stdout).toContain('/dev.bosun.bosund.staging"]');
  stdout = "";

  const custom = join(root, "existing staging state");
  expect(await main([...install, "--home", custom], fixture)).toBe(0);
  expect(stdout).toContain(`<key>BOSUN_HOME</key>\n    <string>${custom}</string>`);
  expect(existsSync(custom)).toBe(false);

  mkdirSync(custom, { mode: 0o700 });
  const config = {
    version: 1, machineName: "fixture", device: { id: "fixture", placeholder: true },
    relay: "wss://preview.example.test/ws", liveRelay: "wss://preview.example.test:9443",
  };
  writeFileSync(join(custom, "config.json"), JSON.stringify(config), { mode: 0o600 });
  stdout = "";
  expect(await main([...install, "--home", custom], fixture)).toBe(0);
  expect(stdout).toContain(`<string>${config.relay}</string>`);
  expect(stdout).toContain(`<string>${config.liveRelay}</string>`);
  expect(stdout).not.toContain("staging-45-63-51-205");
  expect(await main([...install, "--home", join(home, ".bosun")], fixture)).toBe(1);
  expect(stderr).toContain("Staging bosund requires a staging state directory");
  expect(await main(install, io("win32"))).toBe(2);
  expect(stderr).toContain("--staging is supported only on macOS and Linux");
  expect(serviceCalls).toEqual([]);
});

test.skipIf(process.getuid?.() === 0)("Linux staging previews a separate headless unit with fixed relay routes", async () => {
  const fixture = io("linux");
  fixture.env.BOSUN_RELAY_URL = "wss://prod.example.test/ws";
  fixture.env.BOSUN_LIVE_RELAY_URL = "wss://prod.example.test:8443";
  expect(await main(["service", "install", "--staging", "--dry-run", "--bin", "/usr/local/bin/bosun"], fixture)).toBe(0);
  expect(stdout).toContain("systemd/user/bosund-staging.service");
  expect(stdout).toContain(`Environment=BOSUN_HOME=${join(fixture.env.HOME!, ".bosun-staging")}`);
  expect(stdout).toContain("Environment=BOSUN_RELAY_URL=wss://bosun-relay.douni.one/ws");
  expect(stdout).not.toContain("Environment=BOSUN_LIVE_RELAY_URL=");
  expect(stdout).toContain("enables loginctl lingering");
  expect(stdout).not.toContain("prod.example.test");
  expect(serviceCalls).toEqual([]);
});

test("Linux staging refuses an explicit production pairing endpoint before rendezvous", async () => {
  const fixture = io("linux");
  fixture.env.BOSUN_STAGING_LOCAL = "1";
  expect(await main(["join", "--relay", "wss://prod.example.test/ws"], fixture)).toBe(1);
  expect(stderr).toContain("Linux staging requires the staging account endpoint");
  expect(stdout).not.toContain("Pairing relay:");
});

test.skipIf(process.platform !== "darwin" || process.getuid?.() === 0)(
  "macOS staging upgrade dry-run and reinstall use the same persisted relay routes",
  async () => {
    const fixture = io("darwin");
    let managerCalls = 0;
    fixture.run = async (argv, options) => {
      if (argv[0] !== "launchctl") return runArgv(argv, options);
      managerCalls++;
      return { exitCode: argv[1] === "print" ? 113 : 0, stdout: "", stderr: "", timedOut: false };
    };
    const install = ["service", "install", "--staging", "--bin", process.execPath];
    const account = "wss://preview.example.test/ws";
    const live = "wss://preview.example.test:9443";
    expect(await main(install, { ...fixture, env: {
      ...fixture.env, BOSUN_ACCOUNT_URL: account, BOSUN_LIVE_RELAY_URL: live,
    } })).toBe(0);
    const plist = Bun.file(join(fixture.env.HOME!, "Library", "LaunchAgents", "dev.bosun.bosund.staging.plist"));
    const installed = await plist.text();
    const beforePreview = managerCalls;
    stdout = "";
    expect(await main([...install, "--dry-run"], fixture)).toBe(0);
    expect(stdout).toContain(installed);
    expect(managerCalls).toBe(beforePreview);
    expect(await main(install, fixture)).toBe(0);
    expect(await plist.text()).toBe(installed);
  },
);

test.skipIf(process.getuid?.() === 0)("current service CLI adopts a legacy unit with --bin pointing at the old executable", async () => {
  const legacyBin = join(root, "bin", "old bosun");
  writeFileSync(legacyBin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const fixture = io("darwin");
  const unit = unitPath({ platform: "launchd", env: fixture.env });
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, renderLaunchdPlist({
    env: fixture.env, paths: bosunPaths(fixture.env.BOSUN_HOME), program: [legacyBin, "daemon"],
  }));
  fixture.run = async (argv) => ({
    exitCode: argv[1] === "print" ? 113 : 0, stdout: "", stderr: "", timedOut: false,
  });

  expect(await main(["service", "install", "--bin", legacyBin], fixture)).toBe(0);
  expect(await Bun.file(unit).text()).toContain("Managed by bosun");
  expect(await main(["service", "install"], fixture)).toBe(0);
  expect(await Bun.file(unit).text()).not.toContain(legacyBin);
});

test("service status exits non-zero when not running", async () => {
  expect(await main(["service", "status"], io("darwin"))).toBe(3);
  expect(stdout).toBe("launchd: not installed\n");
});

test("headless service management is Linux-only", async () => {
  expect(await main(["service", "install", "--headless", "--dry-run"], io("darwin"))).toBe(2);
  expect(stderr).toContain("--headless is supported only on Linux");
  expect(serviceCalls).toEqual([]);
});

test.skipIf(process.getuid?.() === 0)("headless dry run previews boot persistence without invoking any manager", async () => {
  expect(await main(["service", "install", "--headless", "--dry-run", "--bin=/usr/local/bin/bosun"], io("linux"))).toBe(0);
  expect(stdout).toContain("ExecStart=:/usr/local/bin/bosun daemon");
  expect(stdout).toContain("enables loginctl lingering");
  expect(serviceCalls).toEqual([]);
  expect(existsSync(join(root, "home", ".config"))).toBe(false);
});

test("installer join waits for daemon startup's operator lock, while ordinary join still fails fast", async () => {
  const context = io("linux");
  const release = slotLock(bosunPaths(context.env.BOSUN_HOME), "operator");
  expect(release).not.toBeNull();
  let released = false;
  try {
    expect(await main(["join"], context)).toBe(1);
    expect(stderr).toContain("another Bosun operation is using this enrollment");
    stderr = "";
    const joining = main(["join", "--if-needed"], context);
    await Bun.sleep(50);
    expect(stderr).toBe("");
    release!();
    released = true;
    expect(await joining).toBe(1);
    expect(stderr).toContain("set BOSUN_ACCOUNT_URL");
  } finally {
    if (!released) release?.();
  }
});

test("logs prints the tail of the daemon log", async () => {
  expect(await main(["logs"], io())).toBe(0);
  expect(stderr).toContain("no daemon log yet");

  mkdirSync(join(root, "bosun", "logs"), { recursive: true });
  const lines = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(root, "bosun", "logs", "bosund.log"), `${lines.join("\n")}\n`);
  stdout = "";
  expect(await main(["logs", "-n", "3"], io())).toBe(0);
  expect(stdout).toBe("line 78\nline 79\nline 80\n");
  stdout = "";
  await main(["logs"], io());
  expect(stdout.split("\n").filter(Boolean).length).toBe(50);
});

test("usage errors", async () => {
  expect(await main([], io())).toBe(2);
  expect(await main(["nope"], io())).toBe(2);
  expect(await main(["status", "--nope"], io())).toBe(2);
  expect(await main(["service", "install", "--bin", "relative/bosun", "--dry-run"], io())).toBe(2);
  expect(await main(["service", "install", "--dry-run"], io("win32"))).toBe(2);
  expect(stderr).toContain("unknown command: nope");
  stdout = "";
  expect(await main(["--version"], io())).toBe(0);
  expect(stdout).toMatch(/^bosun \d+\.\d+\.\d+\n$/);
});

test("parseArgs", () => {
  const a = parseArgs(["logs", "-n", "5", "-f", "--bin=/x", "--", "-literal"], {
    valued: ["n", "bin"],
    aliases: { f: "follow" },
  });
  expect(a.positionals).toEqual(["logs", "-literal"]);
  expect(Object.fromEntries(a.flags)).toEqual({ n: "5", follow: true, bin: "/x" });
  expect(() => parseArgs(["-n"], { valued: ["n"] })).toThrow("needs a value");
  expect(() => parseArgs(["--json=1"])).toThrow("does not take a value");
});

test("identity show prints public keys only; join-request pins the account and prints the JoinRequest", async () => {
  expect(await main(["identity", "show", "--json"], io())).toBe(0);
  const info = JSON.parse(stdout) as Record<string, string | null>;
  expect(info.device).toMatch(/^dev_[a-z2-7]{26}$/);
  expect(info.account).toBeNull();
  const stored = await Bun.file(join(root, "bosun", "machine-key.json")).json() as Record<string, string>;
  expect(stdout.includes(stored.sign!)).toBe(false);
  expect(stdout.includes(stored.box!)).toBe(false);
  expect(statSync(join(root, "bosun", "machine-key.json")).mode & 0o777).toBe(0o600);

  const { createAccount } = await import("@bosun/identity");
  const account = createAccount().keys.account;
  stdout = "";
  expect(await main(["identity", "join-request", "--account", account], io())).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ device: info.device, role: "machine" });
  stdout = "";
  expect(await main(["identity", "show", "--json"], io())).toBe(0);
  expect(JSON.parse(stdout).account).toBe(account);
  expect(await main(["identity", "join-request", "--account", createAccount().keys.account], io())).toBe(2); // already pinned
  expect(await main(["identity", "join-request"], io())).toBe(2);
});

test("project add/list registers a directory under a prj_ id", async () => {
  const dir = join(root, "home", "My Project");
  mkdirSync(dir);
  expect(await main(["project", "add", dir], io())).toBe(0);
  expect(stdout).toBe("registered prj_my-project\n");
  stdout = "";
  expect(await main(["project", "add", dir, "--id", "prj_other"], io())).toBe(0);
  stdout = "";
  expect(await main(["project", "list", "--json"], io())).toBe(0);
  const canonical = realpathSync(dir);
  expect(JSON.parse(stdout)).toEqual([{ id: "prj_my-project", path: canonical }, { id: "prj_other", path: canonical }]);
  expect(statSync(join(root, "bosun", "projects.json")).mode & 0o777).toBe(0o600);
  expect(await main(["project", "add", join(root, "missing")], io())).toBe(1);
});
