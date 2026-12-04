import { expect, test } from "bun:test";
// Bun does not provide temporary directory, mode, or directory metadata APIs.
import { chmod, lstat, mkdir, mkdtemp, readdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { accountId, claudeAccountKey } from "../inventory/accounts.ts";
import { withLoginShellPath } from "../login-shell-path.ts";
import { discoverRuntimes } from "../runtimes.ts";
import { fixture, until } from "../testing/e2e.ts";
import { runtimeAdapterFactory } from "./factory.ts";

const reportLaunch = (runtime: "claude" | "codex") =>
  "await Bun.write(process.env.BOSUN_FIXTURE_REPORT_DIR + '/" + runtime + ".json', " +
  "JSON.stringify({ argv: process.argv.slice(2), executable: process.argv[1], cwd: process.cwd(), " +
  "home: process.env.HOME, path: process.env.PATH, configDir: process.env.CLAUDE_CONFIG_DIR, " +
  "codexHome: process.env.CODEX_HOME, hasCodexCredentials: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']" +
  ".some(key => Object.hasOwn(process.env, key)) }));\n";

const claude = String.raw`
if (process.argv[2] === "--version") {
  console.log("Claude Code 2.1.326");
  process.exit(0);
}
if (process.argv[2] === "auth" && process.argv[3] === "status") {
  console.log(JSON.stringify({ loggedIn: true, accountUuid: "fixture-account", authMethod: "fixture" }));
  process.exit(0);
}
` + reportLaunch("claude") + String.raw`
const decoder = new TextDecoder();
let input = "";
const send = message => console.log(JSON.stringify(message));
for await (const chunk of Bun.stdin.stream()) {
  input += decoder.decode(chunk, { stream: true });
  const lines = input.split("\n");
  input = lines.pop();
  for (const line of lines) {
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.type === "control_request" && message.request.subtype === "initialize") {
      send({ type: "control_response", response: {
        subtype: "success", request_id: message.request_id,
        response: { commands: [], agents: [], models: [], output_style: "default", available_output_styles: [],
          account: {}, hooks_applied: true, hook_on_failure_supported: true },
      } });
    } else if (message.type === "user") {
      send({
        type: "result", subtype: "success", result: "fixture", is_error: false,
        session_id: message.session_id, duration_ms: 1, duration_api_ms: 0,
        num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {}, permission_denials: [], uuid: crypto.randomUUID(),
      });
    } else {
      throw new Error("Unexpected Claude launch fixture message");
    }
  }
}
`;

async function executable(path: string, source: string) {
  await Bun.write(path, "#!/usr/bin/env bun\n" + source);
  await chmod(path, 0o700);
}

async function loginShell(home: string): Promise<string> {
  const shell = join(home, "fixture-shell");
  await Bun.write(shell, '#!/bin/sh\nexport PATH="$HOME/login bin:$PATH"\nexec /bin/sh -c "$4"\n');
  await chmod(shell, 0o700);
  return shell;
}

async function snapshot(path: string): Promise<unknown> {
  const stat = await lstat(path, { bigint: true });
  // Reading another provider's configuration is allowed, so omit atime.
  const metadata = { mode: stat.mode, inode: stat.ino, mtime: stat.mtimeNs, ctime: stat.ctimeNs };
  if (stat.isDirectory()) {
    const entries = [];
    for (const name of (await readdir(path)).sort()) entries.push([name, await snapshot(join(path, name))]);
    return { metadata, entries };
  }
  if (stat.isSymbolicLink()) return { metadata, target: await readlink(path) };
  return { metadata, content: await Bun.file(path).bytes() };
}

async function providerTrees(home: string) {
  const names = (await readdir(home)).filter(name => name === ".claude" || name === ".claude.json" || name === ".codex").sort();
  return Promise.all(names.map(async name => [name, await snapshot(join(home, name))]));
}

for (const populated of [true, false]) {
  test(`provider launches preserve ${populated ? "existing" : "absent"} Claude and Codex home state`, async () => {
    const scratch = await mkdtemp(join(await realpath(tmpdir()), "bosun-launch-home-"));
    try {
      const home = join(scratch, "home");
      const cwd = join(scratch, "project");
      const bin = join(home, "login bin");
      const daemonBin = join(scratch, "daemon-bin");
      const codexHome = join(home, populated ? ".codex/profile" : ".codex");
      const reports = join(scratch, "reports");
      const parentConfigDir = join(scratch, "inherited-claude");
      for (const path of [home, cwd, bin, daemonBin, reports]) await mkdir(path);
      if (populated) {
        for (const [name, content] of [
          [".claude.json", '{"projects":{}}\n'],
          [".claude/settings.json", '{"permissions":{"allow":["Read"]}}\n'],
          [".claude/plugins/installed_plugins.json", '{"version":2,"plugins":{}}\n'],
          [".codex/profile/config.toml", 'approval_policy = "untrusted"\n'],
          [".codex/profile/auth.json", '{"auth_mode":"chatgpt"}\n'],
          [".codex/profile/sessions/fixture.jsonl", '{"type":"session_meta"}\n'],
        ] as const) {
          const file = join(home, name);
          await mkdir(dirname(file), { recursive: true });
          await Bun.write(file, content);
        }
      }
      const shell = await loginShell(home);
      await symlink(process.execPath, join(daemonBin, "bun"));
      await executable(join(bin, "claude"), claude);
      const codexFixture = await Bun.file(join(import.meta.dir, "codex/fake-app-server.ts")).text();
      await executable(join(bin, "codex"),
        'if (process.argv[2] === "--version") { console.log("codex-cli 0.172.0"); process.exit(0); }\n' +
        reportLaunch("codex") + 'process.argv[2] = "failure";\n' + codexFixture);
      const before = await providerTrees(home);

      const child = Bun.spawn([process.execPath, join(import.meta.dir, "launch-home.fixture.ts"), shell, cwd], {
        cwd,
        env: {
          HOME: home, PATH: daemonBin, TMPDIR: scratch, BOSUN_FIXTURE_REPORT_DIR: reports, CLAUDE_CONFIG_DIR: parentConfigDir,
          ...(populated && { CODEX_HOME: codexHome }),
          OPENAI_API_KEY: "fixture", CODEX_API_KEY: "fixture", CODEX_ACCESS_TOKEN: "fixture",
        },
        stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      if (exitCode !== 0) throw new Error("Provider launch fixture failed (" + exitCode + "): " + stderr);
      expect(JSON.parse(stdout)).toEqual([
        { runtime: "claude", status: "completed", nativeThread: expect.any(String), state: join(home, ".claude") },
        { runtime: "codex", status: "failed", failure: "usage_limit", nativeThread: "thread-fixture", state: codexHome },
      ]);
      expect(await Bun.file(join(reports, "claude.json")).json()).toMatchObject({
        argv: expect.arrayContaining(["--setting-sources=user,project,local"]), cwd, home,
      });
      expect(await Bun.file(join(reports, "claude.json")).json()).not.toHaveProperty("configDir");
      const codex = await Bun.file(join(reports, "codex.json")).json() as { argv: string[]; path: string };
      const shellPath = codex.argv.find(arg => arg.startsWith("shell_environment_policy.set.PATH="));
      expect(shellPath).toStartWith(`shell_environment_policy.set.PATH="${bin}:`);
      expect(codex).toMatchObject({
        argv: expect.arrayContaining([
          "app-server", "thread_unload_delay_secs=0", "allow_login_shell=false", "shell_environment_policy.inherit=none",
          "analytics.enabled=false", "feedback.enabled=false", 'otel.exporter="none"',
        ]),
        executable: join(bin, "codex"), cwd, home, hasCodexCredentials: false,
      });
      expect(codex.path).toStartWith(`${bin}:`);
      if (populated) expect(codex).toHaveProperty("codexHome", codexHome);
      else expect(codex).not.toHaveProperty("codexHome");
      expect(await providerTrees(home)).toEqual(before);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }, 15_000);
}

test("a proven legacy Claude binding resumes the same native session and saves the effective store", async () => {
  const f = await fixture();
  try {
    const cwd = await realpath(f.project.path);
    const home = join(cwd, "provider-home");
    const state = join(home, ".claude");
    const oldState = join(cwd, "parent-profile");
    const reports = join(cwd, "reports");
    const bin = join(home, "login bin");
    for (const dir of [home, reports, bin]) await mkdir(dir);
    await symlink(process.execPath, join(bin, "bun"));
    await executable(join(bin, "claude"), claude);
    const shell = await loginShell(home);
    const env = { HOME: home, PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: oldState, BOSUN_FIXTURE_REPORT_DIR: reports };
    const claudeEnv = await withLoginShellPath(env, () => ({ shell, homedir: home, username: "fixture" }));
    // Claude Code's own record of its signed-in account; Bosun reads it and never runs `claude auth status`.
    await Bun.write(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "fixture-account" } }));
    const session = crypto.randomUUID();
    await Bun.write(join(state, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), session + ".jsonl"), JSON.stringify({
      type: "user", uuid: crypto.randomUUID(), parentUuid: null, sessionId: session, cwd, timestamp: new Date().toISOString(),
      message: { role: "user", content: "fixture" },
    }) + "\n");

    const openAdapter = runtimeAdapterFactory({
      claude: { env: claudeEnv },
      discover: () => discoverRuntimes({ env, nativeEnv: claudeEnv, extraDirs: [], extraCandidates: {} }),
    });
    const { store } = await f.bosund({ openAdapter });
    const thread = await f.createThread("claude");
    const account = accountId("claude", claudeAccountKey("fixture-account"));
    store.setNativeSession(thread, "claude", {
      native: session, account, state: oldState, model: null, position: null, turns: 3, initialized: true,
    });

    const result = await f.client.call({ op: "send", thread, text: "fixture", delivery: "new" });
    expect(result.outcome).toBe("accepted");
    await until(() => store.items(thread, "run", "completed").length === 1, 3000, "resumed fixture turn");
    expect(await Bun.file(join(reports, "claude.json")).json()).toMatchObject({
      argv: expect.arrayContaining([`--resume=${session}`]), cwd, home, path: claudeEnv.PATH,
    });
    expect(store.nativeSession(thread, "claude")).toMatchObject({ native: session, state, account, turns: 4 });
    expect(store.items(thread, "notice").some(item => item.data.code === "session_restarted")).toBe(false);
  } finally {
    await f.cleanup();
  }
}, 15_000);
