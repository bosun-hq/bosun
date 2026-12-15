import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "./config.ts";
import { probeRuntimes } from "./inventory/runtimes-probe.ts";
import { withLoginShellPath } from "./login-shell-path.ts";
import { discoverRuntimes } from "./runtimes.ts";

let root: string;
let home: string;
let loginBin: string;
let daemonBin: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-provider-path-")));
  home = join(root, "home");
  loginBin = join(home, "login bin");
  daemonBin = join(home, "daemon-bin");
  for (const dir of [loginBin, daemonBin]) mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function executable(path: string, script: string): string {
  writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  return path;
}

test("V1 discovery and inventory use the login-shell Claude and Codex binaries without probing DSH", async () => {
  const shell = executable(join(home, "fixture-shell"), `
    [ "$#" -eq 4 ] && [ "$1" = -i ] && [ "$2" = -l ] && [ "$3" = -c ] || exit 40
    [ "$(/bin/pwd -P)" = "$HOME" ] || exit 41
    [ -z "$BOSUN_DAEMON_ONLY" ] && [ -z "$ANTHROPIC_API_KEY" ] || exit 42
    printf 'profile startup output\n'
    export PATH="$HOME/login bin:relative::$HOME/login bin:/usr/bin:/bin"
    export HOME="$HOME/profile-home" ANTHROPIC_API_KEY=profile-fixture BOSUN_PROFILE_ONLY=fixture
    exec /bin/sh -c "$4"
  `);
  const loginClaude = executable(join(loginBin, "claude"), `
    [ "$0" = "$HOME/login bin/claude" ] || exit 43
    [ "$PATH" = "$HOME/login bin:/usr/bin:/bin:$HOME/daemon-bin" ] || exit 44
    [ "$BOSUN_DAEMON_ONLY" = fixture ] || exit 45
    [ -z "$BOSUN_PROFILE_ONLY" ] && [ -z "$ANTHROPIC_API_KEY" ] || exit 46
    case "$1" in
      --version) printf '2.1.326\n' ;;
      auth) printf '{"loggedIn":false}\n' ;;
      *) exit 47 ;;
    esac
  `);
  executable(join(daemonBin, "claude"), "echo 2.0.0");
  const codex = executable(join(loginBin, "codex"), `
    [ "$1" = --version ] && [ "$OPENAI_API_KEY" = daemon-fixture ] || exit 48
    echo 0.172.0
  `);
  executable(join(daemonBin, "codex"), "echo 0.170.0");
  executable(join(loginBin, "dsh"), "echo 1.0.0");
  const dsh = executable(join(daemonBin, "dsh"), "echo 2.0.0");
  const codexHome = join(home, "codex-profile");
  const env = {
    HOME: home, PATH: `${daemonBin}::relative:/bin`,
    BOSUN_DAEMON_ONLY: "fixture", ANTHROPIC_API_KEY: "daemon-fixture",
    CODEX_HOME: codexHome, OPENAI_API_KEY: "daemon-fixture",
  };
  const nativeEnv = await withLoginShellPath(env, () => ({ shell, homedir: home, username: "fixture" }));
  expect(nativeEnv).toEqual({ ...env, PATH: `${loginBin}:/usr/bin:/bin:${daemonBin}` });

  const options = { env, nativeEnv, extraDirs: [], extraCandidates: {} };
  const discovered = await discoverRuntimes(options);
  expect(discovered.find(runtime => runtime.id === "claude")).toMatchObject({
    path: loginClaude, version: "2.1.326", login: { state: "unknown" },
  });
  expect(discovered.find(runtime => runtime.id === "codex")).toMatchObject({ path: codex, version: "0.172.0" });

  expect(discovered.map(runtime => runtime.id)).toEqual(["claude", "codex", "agy"]);

  let accountProbe: { binary: string; env: Env } | undefined;
  const { runtimes } = await probeRuntimes({
    ...options,
    readCodexAccount: async (binary, probeEnv) => {
      accountProbe = { binary, env: probeEnv };
      return { account: { account: null }, rateLimits: null };
    },
  });
  expect(accountProbe?.binary).toBe(codex);
  expect(accountProbe?.env).toEqual(nativeEnv);
  expect(runtimes.find(runtime => runtime.id === "claude")).toMatchObject({
    path: loginClaude, version: "2.1.326", login: "unknown",
  });
  expect(runtimes.find(runtime => runtime.id === "codex")).toMatchObject({ path: codex, version: "0.172.0", login: "logged_out" });
  expect(runtimes.map(runtime => runtime.id)).toEqual(["claude", "codex", "agy"]);

  // A legacy DSH-specific lookup retains both the inherited path and ACP privacy policy.
  expect(await discoverRuntimes({ ...options, only: "dsh" })).toMatchObject([{
    id: "dsh", path: dsh, version: "2.0.0", privacy: { sessionLogUpload: false, telemetry: false },
  }]);
  expect((await probeRuntimes(options, undefined, "dsh")).runtimes).toMatchObject([
    { id: "dsh", path: dsh, version: "2.0.0" },
  ]);
});

test("keeps the inherited environment if the account shell is unavailable", async () => {
  const env = { HOME: home, PATH: daemonBin };
  const shell = join(home, "missing-shell");
  expect(await withLoginShellPath(env, () => ({ shell, homedir: home, username: "fixture" }))).toEqual(env);
});

test("does not start the account shell for an alternate HOME", async () => {
  const shell = executable(join(home, "fixture-shell"), 'touch "$HOME/started"\nexec /bin/sh -c "$4"');
  const env = { HOME: join(root, "alternate-home"), PATH: daemonBin };
  expect(await withLoginShellPath(env, () => ({ shell, homedir: home, username: "fixture" }))).toEqual(env);
  expect(existsSync(join(home, "started"))).toBe(false);
});
