import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "./config.ts";
import type { Runner } from "./exec.ts";
import { runtimeAdapterFactory } from "./adapters/factory.ts";
import { CODEX_APP_BINARY, defaultExtraCandidates, discoverRuntimes, findBinary, fishUserPaths, parseVersion, type RuntimeId } from "./runtimes.ts";

let root: string;
let bin: string;
let home: string;

/** Fake runtime: a tiny sh script. Fixtures only; the code under test spawns it by argv. */
function fakeBinary(dir: string, name: string, script: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

function env(extra: Env = {}): Env {
  return { PATH: bin, HOME: home, ...extra };
}

const hermetic = { extraDirs: [] as string[], extraCandidates: {} };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosun-runtimes-"));
  bin = join(root, "bin");
  home = join(root, "home");
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("a cold Codex turn does not probe the other CLIs or wait for a concurrent Claude check", async () => {
  const shellBin = join(root, "login bin");
  const codex = fakeBinary(shellBin, "codex", "exit 1");
  const claude = fakeBinary(shellBin, "claude", "exit 1");
  const dsh = fakeBinary(bin, "dsh", "exit 1");
  const slow = Promise.withResolvers<void>();
  const calls: string[] = [];
  const run: Runner = async ([binary]) => {
    calls.push(binary!);
    if (binary === claude) await slow.promise;
    return { exitCode: 0, stdout: "0.172.0", stderr: "", timedOut: false };
  };
  const options = { ...hermetic, env: env(), nativeEnv: env({ PATH: shellBin }), run };
  const factory = runtimeAdapterFactory({
    discover: only => discoverRuntimes({ ...options, only }),
    claude: { env: options.nativeEnv },
    codex: { argv: [process.execPath, join(import.meta.dir, "adapters/codex/fake-app-server.ts"), "live-stream",
      join(root, "first-token")], env: options.nativeEnv },
  });
  const checking = factory.claudeNativeFork!();
  try {
    expect(calls).toEqual([claude]);
    const thread = "thr_cold_codex";
    const adapter = await factory({ thread, runtime: "codex", cwd: root, mode: "approval_required",
      model: null, nativeThread: null, project: null, createdAt: Date.now() }, {
      thread, cwd: root, runtimeGen: "cold", sink: { record() {}, frame() {} },
    });
    try {
      const result = await adapter.startRun({ run: "run_cold", trigger: "user", delivery: "new",
        message: { item: "itm_cold", text: "fixture", origin: "user", from: "dev_cold" } });
      expect(result.ok).toBe(true);
      if (result.ok) expect((await result.done).status).toBe("completed");
      expect(calls).toEqual([claude, codex]);
    } finally { await adapter.close(); }
  } finally {
    slow.resolve();
    await checking;
  }
  // DSH deliberately uses the daemon PATH, not the login shell.
  expect(await discoverRuntimes({ ...options, only: "dsh" })).toMatchObject([{ id: "dsh", path: dsh }]);
  expect(calls).toEqual([claude, codex, dsh]);
});

test("adapter discovery shares successful probes, retries failures and notices a newly installed CLI", async () => {
  let checks = 0;
  const run: Runner = async () => {
    checks++;
    if (checks === 1) throw new Error("spawn failed");
    return { exitCode: 0, timedOut: checks === 2, stdout: "0.172.0", stderr: "" };
  };
  const discover = (only: RuntimeId) => discoverRuntimes({ ...hermetic, env: env(), only, run });
  const factory = runtimeAdapterFactory({ discover });
  const probe = factory.codexNativeFork!;
  expect(await probe()).toBeUndefined();
  const executable = fakeBinary(bin, "codex", "exit 1");
  await expect(probe()).rejects.toThrow("spawn failed");
  expect(await probe()).toBeUndefined(); // Version check timed out.
  const [a, b] = await Promise.all([probe(), probe()]);
  expect(a).toMatchObject({ executable, version: "0.172.0" });
  expect(b).toEqual(a);
  expect(await probe()).toEqual(a);
  expect(checks).toBe(3);
  const noCache = runtimeAdapterFactory({ discover, discoveryTtlMs: 0 }).codexNativeFork!;
  await Promise.all([noCache(), noCache()]);
  await noCache();
  expect(checks).toBe(5);
});

test("reports nothing installed on an empty PATH (V1 3 active runtimes)", async () => {
  const result = await discoverRuntimes({ env: env(), ...hermetic });
  expect(result.map((r) => [r.id, r.installed, r.path])).toEqual([
    ["claude", false, null],
    ["codex", false, null],
    ["agy", false, null],
  ]);
});

test("finds fake binaries, reads versions and login state without leaking account data", async () => {
  fakeBinary(
    bin,
    "claude",
    `case "$1" in
  --version) echo "2.1.325 (Claude Code)" ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai","email":"someone@example.com","orgName":"Secret Org"}' ;;
esac`,
  );
  fakeBinary(bin, "codex", `echo "codex-cli 0.171.0"`);
  fakeBinary(bin, "dsh", `[ "$DSH_TELEMETRY_DISABLED" = "1" ] && echo "dsh 0.2.2-rc.5" || exit 9`);
  // The claude.ai sign-in Claude Code recorded itself; Bosun reads its presence, never runs `auth status`.
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u-1", emailAddress: "someone@example.com" } }));
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "auth.json"), '{"tokens":{"access_token":"fake-token-should-never-be-read"}}');
  mkdirSync(join(home, ".dsh"));
  writeFileSync(join(home, ".dsh", "settings.yaml"), "{}\n");

  const result = await discoverRuntimes({ env: env(), ...hermetic });
  const byId = Object.fromEntries(result.map((r) => [r.id, r]));

  expect(byId.claude).toMatchObject({
    installed: true,
    path: join(bin, "claude"),
    version: "2.1.325",
    login: { state: "logged_in", method: "claude.ai" },
    error: null,
  });
  expect(byId.codex).toMatchObject({ version: "0.171.0", login: { state: "logged_in", method: "auth.json" } });
  // Hidden runtimes are skipped by default, and still reachable when explicitly requested via `only`.
  expect(byId.dsh).toBeUndefined();
  const explicitDsh = (await discoverRuntimes({ env: env(), ...hermetic, only: "dsh" }))[0];
  expect(explicitDsh).toMatchObject({
    version: "0.2.2-rc.5",
    login: { state: "logged_out", detail: "configured, no credentials file" },
  });

  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain("someone@example.com");
  expect(serialized).not.toContain("Secret Org");
  expect(serialized).not.toContain("fake-token-should-never-be-read");
});

test("version and login probes keep the supplied home and strip launch overrides", async () => {
  fakeBinary(bin, "claude", "exit 9");
  fakeBinary(bin, "dsh", "exit 9");
  const runs: string[][] = [];
  const run: Runner = async (argv, options) => {
    runs.push([...argv]);
    expect(options?.env).toEqual({
      PATH: bin, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: "1",
    });
    return {
      exitCode: 0, timedOut: false, stderr: "",
      stdout: argv[1] === "auth" ? '{"loggedIn":true,"authMethod":"claude.ai"}' : "1.2.3",
    };
  };
  const result = await discoverRuntimes({ ...hermetic, run, env: env({
    DSH_HOME: home, CLAUDE_CONFIG_DIR: "/ignored", CLAUDE_CODE_SESSION_ID: "fixture", CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
    ANTHROPIC_API_KEY: "fixture", OPENAI_API_KEY: "fixture", DEEPSEEK_API_KEY: "fixture", BOSUN_RELAY_TOKEN: "fixture",
  }) });
  // Bosun never runs a runtime's own login command (T3 Code / Orca, #126).
  expect(runs.some(argv => argv.includes("auth"))).toBe(false);
  expect(runs).toContainEqual([join(bin, "claude"), "--version"]);
  expect(result.find(({ id }) => id === "claude")?.login).toMatchObject({ state: "unknown" });
});

test("login states: logged out, credential files, env overrides", async () => {
  fakeBinary(bin, "claude", `case "$1" in --version) echo 2.0.0 ;; auth) echo '{"loggedIn":false}' ;; esac`);
  fakeBinary(bin, "codex", "echo 0.1.0");
  fakeBinary(bin, "dsh", "echo 0.2.0");
  const codexHome = join(root, "codex-home");
  const dshHome = join(root, "dsh-home");
  mkdirSync(dshHome);
  writeFileSync(join(dshHome, ".credentials.yaml"), "refs: {}\n");

  const result = await discoverRuntimes({ env: env({ CODEX_HOME: codexHome, DSH_HOME: dshHome }), ...hermetic });
  const byId = Object.fromEntries(result.map((r) => [r.id, r.login.state]));
  // No recorded claude.ai sign-in and no credentials file: unknown, never a Bosun-made "logged out".
  // The Antigravity CLI's sign-in is never read from files: discovery leaves it unknown for the inventory's ACP check.
  expect(byId).toEqual({ claude: "unknown", codex: "logged_out", agy: "unknown" });
  const dshOnly = await discoverRuntimes({ env: env({ CODEX_HOME: codexHome, DSH_HOME: dshHome }), ...hermetic, only: "dsh" });
  expect(dshOnly[0]?.login.state).toBe("logged_in");
});

test("claude without `auth status` falls back to the credentials file", async () => {
  fakeBinary(bin, "claude", `[ "$1" = "--version" ] && echo 1.0.0 || exit 1`);
  let result = await discoverRuntimes({ env: env(), ...hermetic });
  expect(result[0]?.login.state).toBe("unknown");

  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", ".credentials.json"), "{}");
  result = await discoverRuntimes({ env: env(), ...hermetic });
  expect(result[0]?.login).toMatchObject({ state: "logged_in", method: "credentials file" });
});

test("claude's sign-in is read from the one home the launch uses, with no fall-through", async () => {
  fakeBinary(bin, "claude", "echo 2.0.0");
  const account = JSON.stringify({ oauthAccount: { accountUuid: "u-1" } });
  writeFileSync(join(home, ".claude.json"), account);
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", ".credentials.json"), "{}");
  const configDir = join(root, "policy");
  mkdirSync(configDir);
  const login = async (claudeLaunchPolicy?: { configDir: string }, extra: Env = {}) =>
    (await discoverRuntimes({ env: env(extra), ...hermetic, ...(claudeLaunchPolicy && { claudeLaunchPolicy }) }))[0]!.login;

  // The policy's directory is unreadable and has no credentials file: ~ holds both, and neither is looked at.
  writeFileSync(join(configDir, ".claude.json"), "{ not json");
  expect(await login({ configDir })).toMatchObject({ state: "unknown", method: null });
  // The credentials file counts only in that same directory.
  writeFileSync(join(configDir, ".credentials.json"), "{}");
  expect(await login({ configDir })).toMatchObject({ state: "logged_in", method: "credentials file" });
  writeFileSync(join(configDir, ".claude.json"), account);
  expect(await login({ configDir })).toMatchObject({ state: "logged_in", method: "claude.ai" });

  // Without a policy the launch uses ~, and an inherited CLAUDE_CONFIG_DIR does not reach it.
  rmSync(join(configDir, ".claude.json"));
  rmSync(join(configDir, ".credentials.json"));
  expect(await login(undefined, { CLAUDE_CONFIG_DIR: configDir })).toMatchObject({ state: "logged_in", method: "claude.ai" });
});

test("a failing or hanging --version is reported, not thrown", async () => {
  fakeBinary(bin, "codex", "exit 3");
  fakeBinary(bin, "claude", "/bin/sleep 5");
  const result = await discoverRuntimes({ env: env(), ...hermetic, timeoutMs: 300 });
  const byId = Object.fromEntries(result.map((r) => [r.id, r]));
  expect(byId.codex).toMatchObject({ installed: true, version: null, error: "--version exited with 3" });
  expect(byId.claude).toMatchObject({ installed: true, version: null, error: "--version timed out" });
});

test("searches PATH first, then extra dirs, then app candidates", async () => {
  const extra = join(root, "extra");
  const app = join(root, "Codex.app", "Contents", "Resources");
  fakeBinary(extra, "claude", "echo 9.9.9");
  const codexAppPath = fakeBinary(app, "codex", "echo 0.2.2");
  // A non-executable file on PATH is skipped.
  writeFileSync(join(bin, "claude"), "not executable");

  const seen: string[][] = [];
  const recording: Runner = async (argv) => {
    seen.push([...argv]);
    return { exitCode: 0, stdout: "1.2.3\n", stderr: "", timedOut: false };
  };
  const result = await discoverRuntimes({
    env: env(),
    run: recording,
    extraDirs: [extra],
    extraCandidates: { codex: [codexAppPath] },
  });
  expect(result.find((r) => r.id === "claude")?.path).toBe(join(extra, "claude"));
  expect(result.find((r) => r.id === "codex")?.path).toBe(codexAppPath);
  // Every spawn is an argv array whose first element is the absolute binary.
  expect(seen).toContainEqual([codexAppPath, "--version"]);
  expect(seen.every((argv) => argv[0]!.startsWith("/"))).toBe(true);
});

test("findBinary honours PATH order and ignores directories", () => {
  const a = join(root, "a");
  const b = join(root, "b");
  fakeBinary(b, "claude", "true");
  mkdirSync(join(a, "claude"), { recursive: true });
  expect(findBinary("claude", { PATH: `${a}:${b}` }, [])).toBe(join(b, "claude"));
  expect(findBinary("claude", { PATH: "" }, [])).toBeNull();
});

test("reads fish_user_paths from fish_variables", () => {
  const config = join(home, ".config", "fish");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, "fish_variables"),
    "# This file contains fish universal variable definitions.\n" +
      "SETUVAR --export fish_user_paths:\\x2fopt\\x2ftools\\x2fbin\\x1e\\x2fhome\\x2fme\\x2fbin\n",
  );
  expect(fishUserPaths({ HOME: home })).toEqual(["/opt/tools/bin", "/home/me/bin"]);
  expect(fishUserPaths({ HOME: join(root, "nowhere") })).toEqual([]);
});

test("parseVersion", () => {
  expect(parseVersion("2.1.325 (Claude Code)\n")).toBe("2.1.325");
  expect(parseVersion("codex-cli 0.171.0")).toBe("0.171.0");
  expect(parseVersion("dsh 0.2.2-rc.5\nmore")).toBe("0.2.2-rc.5");
  expect(parseVersion("\n")).toBeNull();
  expect(parseVersion("dev build")).toBe("dev build");
});

test("the Codex CLI bundled in the ChatGPT app is a fallback candidate", () => {
  expect(defaultExtraCandidates({ HOME: "/Users/fixture" }).codex).toEqual([
    CODEX_APP_BINARY,
    `/Users/fixture${CODEX_APP_BINARY}`,
  ]);
});
