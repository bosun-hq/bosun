import { expect, test } from "bun:test";
// Bun has no equivalent for temporary directories and directory snapshots.
import { chmod, mkdir, mkdtemp, readdir, realpath, readlink, rename, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canonicalBytes, ed25519PublicKey, sha256 } from "@bosun/crypto";
import { b64u, buildRecord, LIMIT_RESUME_TEXT, genesisHash, openRecord, type RecordBody } from "@bosun/protocol";
import { readCodexQuota } from "../../inventory/runtimes-probe.ts";
import { accountId, codexAccountKey } from "../../inventory/accounts.ts";
import { SqliteEventLog } from "../../eventlog.ts";
import { serveTaskMcp } from "../../subtasks/mcp.ts";
import type { ChildObservation } from "../../run-progress.ts";
import type { AdapterSink, DeltaFrame, QuotaSnapshot, RuntimeAdapter, StartRunInput, UserInput } from "../types.ts";
import { ChildTranscript } from "./child-transcript.ts";
import { CODEX_IDLE_RELEASE_MS, openCodexAdapter } from "./index.ts";
import { codexLaunch, createCodexBunPath, findInstalledBun } from "./launch.ts";
import { digest } from "./records.ts";

function harness(scenario: string) {
  const records: RecordBody[] = [];
  const frames: DeltaFrame[] = [];
  const quota: QuotaSnapshot[] = [];
  const observations: ChildObservation[] = [];
  const sink: AdapterSink = { record: body => records.push(body), frame: frame => frames.push(frame),
    quota: snapshot => quota.push(snapshot), childProgress: event => observations.push(event) };
  return {
    records, frames, quota, observations, sink, thread: "bosun-test-thread", runtimeGen: "generation-" + scenario, cwd: import.meta.dir,
    argv: [process.execPath, import.meta.dir + "/fake-app-server.ts", scenario],
  };
}

function message(item = "message-1", text = "hello"): UserInput {
  return { item, text, origin: "user", from: "device-fixture" };
}

async function start(adapter: RuntimeAdapter, input: UserInput = message(), delivery: StartRunInput["delivery"] = "new") {
  const run = "bosun-run:" + input.item;
  const result = await adapter.startRun({ run, trigger: delivery === "queue" ? "queue" : "user", delivery, message: input });
  if (!result.ok) throw new Error("Unexpected start rejection: " + result.code);
  return { run, done: result.done };
}

async function until<T>(read: () => T | undefined): Promise<T> {
  const until = Date.now() + 2_000;
  while (Date.now() < until) {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for fixture event");
}

const ended = (records: RecordBody[]) => records.find(r => r.kind === "run" && r.status !== "running");

test.each(["first", "last", "foreign"])("idle writer retries only its own closing rejection (thread/closed %s)", async order => {
  const h = harness("writer-close-" + order);
  const adapter = await openCodexAdapter(h);
  try {
    expect((await (await start(adapter)).done).status).toBe("completed");
    await adapter.releaseIdleWriter!();
    const next = await adapter.startRun({ run: "next", trigger: "user", delivery: "new", message: message("next-message") });
    if (order === "foreign") {
      expect(next).toMatchObject({ ok: false, code: "runtime_error" });
      expect(h.records.some(row => row.run === "next")).toBe(false);
      return;
    }
    if (!next.ok) throw new Error("writer did not resume");
    expect((await next.done).status).toBe("completed");
    const messages = h.records.filter(row => row.kind === "user_message" && row.item === "next-message");
    expect([...new Set(messages.map(row => row.native?.turn))]).toEqual(["turn-fixture-2"]);
    expect(messages.filter(row => row.native?.item)).toHaveLength(1);
    expect(h.records.some(row => row.kind === "error")).toBe(false);
  } finally {
    await adapter.close();
  }
});

test.skipIf(process.platform !== "darwin")("a replaced launcher retires project reads without blocking later turns", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "bosun-reader-launch-")));
  const executable = join(root, "fixture");
  try {
    await Bun.write(executable, '#!/bin/sh\nexec "$TEST_BUN" "$TEST_SERVER" reader-replaced\n');
    await chmod(executable, 0o700);
    const { sink, thread, runtimeGen } = harness("reader-replaced");
    const adapter = await openCodexAdapter({
      cwd: root, executable, sink, thread, runtimeGen, mode: "approval_required", approvalPolicy: "untrusted",
      projectReadVersion: "0.172.0", projectReadRoot: () => ({ path: root, dev: "1", ino: "1" }),
      env: { HOME: root, CODEX_HOME: root, TEST_BUN: process.execPath, TEST_SERVER: join(import.meta.dir, "fake-app-server.ts") },
    });
    try {
      expect((await (await start(adapter)).done).status).toBe("completed");
      await Bun.write(executable + ".new", "#!/bin/sh\nexit 1\n");
      await chmod(executable + ".new", 0o700);
      await rename(executable + ".new", executable);
      for (const item of ["second", "third"]) {
        await adapter.releaseIdleWriter!();
        expect((await (await start(adapter, message(item))).done).status).toBe("completed");
      }
    } finally {
      await adapter.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["start", "resume", "disabled"])("attaches Codex guidance with the internal task server on %s", async scenario => {
  const h = harness("task-guidance-" + scenario);
  const call = async () => ({ content: [] });
  const endpoint = scenario === "disabled" ? undefined : serveTaskMcp(call, true);
  try {
    const adapter = await openCodexAdapter({
      ...h,
      ...(scenario === "resume" && { resume: "thread-fixture" }),
      ...(endpoint && { taskMcp: { http: endpoint.http, call, resultSchema: true } }),
    });
    try {
      expect(adapter.nativeThreadId).toBe("thread-fixture");
      expect(JSON.stringify(h.records)).not.toContain("Bosun orchestration v1");
    } finally {
      await adapter.close();
    }
  } finally {
    await endpoint?.close();
  }
});

test.each(["structured", "unstructured", "parent"] as const)(
  "provides result completion context only to a structured Codex child (%s)", async scenario => {
    const h = harness("task-result-turn-" + scenario);
    const child = scenario !== "parent";
    const resultSchema = scenario === "structured" ? {
      type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false,
    } : undefined;
    const call = async () => ({ content: [] });
    const endpoint = serveTaskMcp(call, resultSchema);
    try {
      const adapter = await openCodexAdapter({
        ...h, childThread: child, taskMcp: { http: endpoint.http, call, ...(resultSchema !== undefined && { resultSchema }) },
      });
      try {
        for (const item of ["first", "follow-up"]) {
          const input = message(item, "Complete the QA check and submit its result.");
          const { done } = await start(adapter, child ? { ...input, origin: "agent", from: "parent-fixture" } : input);
          expect(await done).toMatchObject({ status: "completed" });
        }
        expect(JSON.stringify(h.records)).not.toContain("mcp__bosun__submit_task_result");
      } finally {
        await adapter.close();
      }
    } finally {
      await endpoint.close();
    }
  },
);

test.each(["accepted", "unsupported", "uncertain"] as const)("classifies Codex injection as %s using native RPC evidence", async status => {
  const h = harness("inject-" + status);
  const adapter = await openCodexAdapter(h);
  try {
    expect(await adapter.injectHandoff!("<bosun_runtime_handoff>fixture</bosun_runtime_handoff>")).toBe(status);
    expect(h.records).toHaveLength(0);
  } finally {
    await adapter.close();
  }
});

test("passes model, effort and speed overrides on the same native thread", async () => {
  const adapter = await openCodexAdapter(harness("settings"));
  try {
    const native = adapter.nativeThreadId;
    const start = async (item: string, settings: NonNullable<StartRunInput["settings"]>) => {
      const result = await adapter.startRun({ run: "run-" + item, trigger: "user", delivery: "new", message: message(item), settings });
      if (!result.ok) throw new Error(result.code);
      expect((await result.done).status).toBe("completed");
      expect(adapter.nativeThreadId).toBe(native);
      expect(adapter.route?.model).toBe(settings.model);
    };
    await start("first", { model: "first-model", effort: "high", fast: true });
    await start("second", { model: "second-model", effort: "low", fast: false });
  } finally {
    await adapter.close();
  }
});

test("snapshots Codex's default launch without changing the shared home", () => {
  const { argv, env } = codexLaunch({
    cwd: "/fixture/project", executable: "/fixture/bin/codex",
    env: { HOME: "/fixture/user", PATH: "/fixture/bin", CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "parent" },
  });
  expect({ argv, env }).toMatchInlineSnapshot(`
    {
      "argv": [
        "/fixture/bin/codex",
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        "--listen",
        "stdio://",
        "-c",
        "analytics.enabled=false",
        "-c",
        "feedback.enabled=false",
        "-c",
        "otel.exporter="none"",
        "-c",
        "otel.trace_exporter="none"",
        "-c",
        "otel.metrics_exporter="none"",
        "-c",
        "otel.log_user_prompt=false",
        "-c",
        "features.hooks=false",
        "-c",
        "web_search=disabled",
        "-c",
        "allow_login_shell=false",
        "-c",
        "shell_environment_policy.inherit=none",
        "-c",
        "sandbox_workspace_write.network_access=false",
        "-c",
        "sandbox_workspace_write.exclude_tmpdir_env_var=true",
        "-c",
        "sandbox_workspace_write.exclude_slash_tmp=true",
      ],
      "env": {
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE": "Bosun",
        "HOME": "/fixture/user",
        "NO_PROXY": "127.0.0.1",
        "PATH": "/fixture/bin",
        "no_proxy": "127.0.0.1",
      },
    }
  `);
});

test("the Codex app-server bypasses the proxy for its local broker and keeps existing proxy settings", () => {
  const launch = (proxyEnv: Record<string, string>) => codexLaunch({
    cwd: "/fixture/project", env: { HOME: "/fixture/user", ...proxyEnv },
  }).env;
  expect(launch({ HTTPS_PROXY: "http://proxy.example.test:8080", NO_PROXY: ".company.test", no_proxy: "localhost" }))
    .toMatchObject({ HTTPS_PROXY: "http://proxy.example.test:8080", NO_PROXY: ".company.test,127.0.0.1", no_proxy: "localhost,127.0.0.1" });
  expect(launch({ no_proxy: ".company.test" })).toMatchObject({ NO_PROXY: ".company.test,127.0.0.1", no_proxy: ".company.test,127.0.0.1" });
  expect(launch({ NO_PROXY: "127.0.0.1" })).toMatchObject({ NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" });
  expect(launch({ NO_PROXY: "*" })).toMatchObject({ NO_PROXY: "*", no_proxy: "*" });
});

test("approve-once finds only the installed Bun, including upgrades across warm and resumed turns", async () => {
  const root = await mkdtemp(join(tmpdir(), "bosun-codex-bun-"));
  let adapter: RuntimeAdapter | undefined;
  try {
    const home = join(root, "test home");
    const project = join(root, "project");
    const projectBin = join(project, "bin");
    const bunInstall = join(home, ".local", "share", "mise", "installs", "bun");
    const bunBin = join(bunInstall, "1.4.3", "bin");
    const bun = join(bunBin, "bun");
    const preferredBin = join(home, ".bun", "bin");
    await Promise.all([mkdir(bunBin, { recursive: true }), mkdir(projectBin, { recursive: true }),
      mkdir(preferredBin, { recursive: true })]);
    await Bun.write(join(project, ".git"), "gitdir: synthetic-worktree\n");
    await Bun.write(join(project, "expected-cwd"), await realpath(project));
    await Bun.write(join(projectBin, "bun"), "#!/bin/sh\nexit 99\n");
    await chmod(join(projectBin, "bun"), 0o755);
    await symlink(join(projectBin, "bun"), join(preferredBin, "bun"));
    const global = join(bunInstall, "global");
    await symlink("1.4.3", global, "dir");
    await symlink(join(projectBin, "bun"), join(bunBin, "bosun-fixture-sibling"));
    const install = async (file: string, version: string) => {
      await mkdir(dirname(file), { recursive: true });
      await Bun.write(file, [
        "#!/bin/sh",
        '[ "$#" = 1 ] && [ "$1" = "test" ] && [ "$(/bin/pwd -P)" = "$(cat expected-cwd)" ] || exit 98',
        '[ -z "${BOSUN_SYNTHETIC_PRIVATE+x}" ] || exit 97',
        "command -v bosun-fixture-sibling >/dev/null 2>&1 && exit 96",
        "printf 'fixture %s passed\\n' " + version,
        "printf 'fixture stderr\\n' >&2",
        "",
      ].join("\n"));
      await chmod(file, 0o755);
    };
    await install(bun, "1.4.3");
    const report = join(root, "path.json");
    const env = { HOME: home, PATH: ":bin:" + projectBin, BOSUN_SYNTHETIC_PRIVATE: "fixture",
      BOSUN_CODEX_FIXTURE_REPORT: report };
    const installed = await realpath(bun);
    expect(findInstalledBun(project, env)).toBe(installed);
    expect(findInstalledBun(root, env)).not.toBe(installed);

    const approve = async (h: ReturnType<typeof harness>, current: RuntimeAdapter, id: string, version: string) => {
      const previous = h.records.length;
      const { done } = await start(current, message(id, "bun test"));
      const request = await until(() => h.records.slice(previous).find(r => r.kind === "approval_request" && r.status === "waiting"));
      expect(request.data.command).toEqual({ shell: "bun test" });
      expect(await current.resolveApproval({ request: request.item, bind: String(request.data.bind),
        decision: "approve_once", scope: "once", by: "device-fixture" })).toEqual({ ok: true });
      expect((await done).status).toBe("completed");
      expect(h.records.slice(previous).find(r => r.kind === "command" && r.status === "completed")?.data).toMatchObject({
        command: { shell: "bun test" }, exitCode: 0, output: "fixture " + version + " passed\nfixture stderr\n",
      });
    };

    const h = harness("bun-test");
    adapter = await openCodexAdapter({ ...h, cwd: project, env, approvalPolicy: "untrusted" });
    const { cwd, path } = await Bun.file(report).json() as { cwd: string; path: string };
    expect(cwd).toBe(project);
    const [bin, fallback, ...baseline] = path.split(":");
    expect(baseline).toContain("/usr/local/bin");
    expect(baseline).not.toContain(bunBin);
    expect(baseline.every(dir => dir.startsWith("/"))).toBe(true);
    expect(await readdir(bin!)).toEqual(["bun"]);
    expect((await stat(bin!)).mode & 0o777).toBe(0o700);
    const link = join(bin!, "bun");
    expect(await readlink(link)).toBe(installed);
    await approve(h, adapter, "run-bun", "1.4.3");

    const upgraded = join(bunInstall, "1.4.4", "bin", "bun");
    await install(upgraded, "1.4.4");
    const next = join(bunInstall, "global-next");
    await symlink("1.4.4", next, "dir");
    await rename(next, global);
    await rm(join(bunInstall, "1.4.3"), { recursive: true });
    await approve(h, adapter, "warm-bun", "1.4.4");
    expect(await readlink(link)).toBe(await realpath(upgraded));

    // A canonical installation-shaped path nested inside a Git project is never exposed.
    await Bun.write(join(home, ".git"), "gitdir: synthetic-worktree\n");
    expect(findInstalledBun(project, env)).not.toBe(await realpath(upgraded));
    await rm(join(home, ".git"));
    await rm(join(fallback!, "bun"));
    expect(await adapter.startRun({ run: "missing-fallback", trigger: "user", delivery: "new",
      message: message("missing-fallback", "bun test") })).toMatchObject({
      ok: false, failure: { class: "runtime_unavailable" },
    });
    const native = adapter.nativeThreadId!;
    await adapter.close();
    await expect(stat(dirname(bin!))).rejects.toMatchObject({ code: "ENOENT" });
    const resume = harness("bun-test-resume");
    adapter = await openCodexAdapter({ ...resume, cwd: project, env, approvalPolicy: "untrusted", resume: native });
    await approve(resume, adapter, "resumed-bun", "1.4.4");
  } finally {
    await adapter?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing or removed Bun shadows a rejected baseline Bun and preserves baseline commands", async () => {
  expect(createCodexBunPath(tmpdir(), { HOME: "relative" })).toBeUndefined();
  const root = await mkdtemp(join(tmpdir(), "bosun-codex-bun-fallback-"));
  let bin: ReturnType<typeof createCodexBunPath>;
  try {
    const installed = join(root, ".bun", "bin", "bun");
    const baselineBin = join(root, "baseline");
    await Promise.all([mkdir(dirname(installed), { recursive: true }), mkdir(baselineBin)]);
    await Bun.write(installed, "#!/bin/sh\nexit 0\n");
    await Bun.write(join(baselineBin, "bun"), "#!/bin/sh\nexit 99\n");
    await Bun.write(join(baselineBin, "bosun-fixture-docker"), "#!/bin/sh\nprintf '%s' 'normal baseline command'\n");
    await chmod(installed, 0o755);
    await chmod(join(baselineBin, "bun"), 0o777);
    await chmod(join(baselineBin, "bosun-fixture-docker"), 0o755);

    const env = { HOME: root, PATH: ":./bin" };
    bin = createCodexBunPath(import.meta.dir, env);
    expect(bin).toBeDefined();
    const [isolated, fallback, ...baseline] = bin!.path.split(":");
    expect(await readdir(isolated!)).toEqual(["bun"]);
    expect(await readdir(fallback!)).toEqual(["bun"]);
    expect(baseline).toContain("/usr/local/bin");
    const shell = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
    const run = (command: string, dirs: string[]) =>
      Bun.spawnSync([shell, "-c", command], { env: { PATH: dirs.join(":") } });
    const search = [isolated!, fallback!, baselineBin, ...baseline];
    expect(run("bun", [baselineBin, ...baseline]).exitCode).toBe(99);
    expect(run("bun", search).exitCode).toBe(0);
    await rm(installed);
    // Even a dangling link before the next refresh must stop at the private stub.
    expect(run("bun", search).exitCode).toBe(127);
    env.HOME = "relative"; // Keep the refresh hermetic if the test host has a system Bun.
    bin!.refresh();
    expect(await readdir(isolated!)).toEqual([]);
    expect(run("bun", search).exitCode).toBe(127);
    expect(run("bosun-fixture-docker", search).stdout.toString()).toBe("normal baseline command");
    if (process.platform === "darwin") {
      const native = Bun.spawnSync([shell, "-fc", 'printf "%s" "$PATH"'], { env: {} });
      expect(baseline).toEqual(native.stdout.toString().split(":"));
    }
    await rm(join(fallback!, "bun"));
    expect(() => bin!.refresh()).toThrow();
  } finally {
    bin?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed private PATH allocation overrides native shell defaults before approving bun", async () => {
  const root = await mkdtemp(join(tmpdir(), "bosun-codex-bun-closed-"));
  const previousTemp = process.env.TMPDIR;
  let adapter: RuntimeAdapter | undefined;
  try {
    process.env.TMPDIR = join(root, "unavailable");
    const h = harness("bun-test");
    const report = join(root, "path.json");
    adapter = await openCodexAdapter({ ...h, env: { HOME: root, BOSUN_CODEX_FIXTURE_REPORT: report },
      approvalPolicy: "untrusted" });
    expect((await Bun.file(report).json()).path).toBe("/dev/null");
    const { done } = await start(adapter, message("run-closed-bun", "bun test"));
    const request = await until(() => h.records.find(r => r.kind === "approval_request" && r.status === "waiting"));
    expect(request.data.command).toEqual({ shell: "bun test" });
    expect(await adapter.resolveApproval({ request: request.item, bind: String(request.data.bind),
      decision: "approve_once", scope: "once", by: "device-fixture" })).toEqual({ ok: true });
    expect((await done).status).toBe("completed");
    expect(h.records.find(r => r.kind === "command" && r.status === "failed")?.data).toMatchObject({
      command: { shell: "bun test" }, exitCode: 127,
    });
  } finally {
    if (previousTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTemp;
    await adapter?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the private Bun search path requires trusted parents and a protected executable", async () => {
  const root = await mkdtemp(join(tmpdir(), "bosun-codex-bun-owner-"));
  const previousTemp = process.env.TMPDIR;
  let rejected: ReturnType<typeof createCodexBunPath>;
  let accepted: ReturnType<typeof createCodexBunPath>;
  try {
    const home = join(root, "home");
    const project = join(root, "project");
    const temp = join(root, "tmp-parent");
    const privateTemp = join(temp, "owned");
    const bunDir = join(home, ".bun", "bin");
    const bun = join(bunDir, "bun");
    await Promise.all([mkdir(bunDir, { recursive: true }), mkdir(project), mkdir(privateTemp, { recursive: true })]);
    await Bun.write(bun, "#!/bin/sh\nexit 0\n");
    const env = { HOME: home };
    const file = await realpath(bun);

    await chmod(bun, 0o777);
    expect(findInstalledBun(project, env)).not.toBe(file);
    await chmod(bun, 0o755);
    await chmod(dirname(bunDir), 0o777);
    expect(findInstalledBun(project, env)).not.toBe(file);
    await chmod(dirname(bunDir), 0o755);
    expect(findInstalledBun(project, env)).toBe(file);

    await chmod(temp, 0o777);
    process.env.TMPDIR = privateTemp;
    rejected = createCodexBunPath(project, env);
    expect(rejected).toBeUndefined();

    await chmod(temp, 0o1777);
    accepted = createCodexBunPath(project, env);
    expect(accepted).toBeDefined();
    const [bin] = accepted!.path.split(":");
    expect(await readdir(bin!)).toEqual(["bun"]);
    expect(await readlink(join(bin!, "bun"))).toBe(file);
  } finally {
    if (previousTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTemp;
    rejected?.close();
    accepted?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("Bun and its search path reject additional macOS write grants", async () => {
  const root = await mkdtemp(join(tmpdir(), "bosun-codex-bun-acl-"));
  const previousTemp = process.env.TMPDIR;
  let rejected: ReturnType<typeof createCodexBunPath>;
  let accepted: ReturnType<typeof createCodexBunPath>;
  const acl = (args: readonly string[]) => {
    expect(Bun.spawnSync(["/bin/chmod", ...args], { env: {} }).exitCode).toBe(0);
  };
  try {
    const home = join(root, "home");
    const project = join(root, "project");
    const temp = join(root, "tmp-parent");
    const privateTemp = join(temp, "owned");
    const bun = join(home, ".bun", "bin", "bun");
    await Promise.all([mkdir(dirname(bun), { recursive: true }), mkdir(project), mkdir(privateTemp, { recursive: true })]);
    await Bun.write(bun, "#!/bin/sh\nexit 0\n");
    await chmod(bun, 0o755);
    const env = { HOME: home };
    const file = await realpath(bun);

    acl(["+a", "everyone allow write", bun]);
    expect((await stat(bun)).mode & 0o777).toBe(0o755);
    expect(findInstalledBun(project, env)).not.toBe(file);
    acl(["-N", bun]);
    acl(["+a", "everyone allow read", bun]);
    acl(["+a", "everyone deny delete", home]);
    expect(findInstalledBun(project, env)).toBe(file);

    await chmod(temp, 0o755);
    process.env.TMPDIR = privateTemp;
    acl(["+a", "everyone allow add_file,delete_child", temp]);
    expect((await stat(temp)).mode & 0o777).toBe(0o755);
    rejected = createCodexBunPath(project, env);
    expect(rejected).toBeUndefined();
    acl(["-N", temp]);
    accepted = createCodexBunPath(project, env);
    expect(accepted).toBeDefined();
    expect(await readdir(accepted!.path.split(":")[0]!)).toEqual(["bun"]);
  } finally {
    if (previousTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTemp;
    rejected?.close();
    accepted?.close();
    Bun.spawnSync(["/bin/chmod", "-N", join(root, "home")], { env: {} });
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves provider routing while applying the existing credential and parent-session policy", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-codex-env-"));
  const report = join(home, "child-env.json");
  const inherited = {
    HOME: home, CODEX_HOME: "",
    OPENAI_API_KEY: "fixture-openai", CODEX_API_KEY: "fixture-codex", CODEX_ACCESS_TOKEN: "fixture-token",
    OPENAI_BASE_URL: "https://fixture.example.test", OPENAI_ORG_ID: "fixture-org", OPENAI_PROJECT_ID: "fixture-project",
    ANTHROPIC_AUTH_TOKEN: "fixture", DSH_AUTH_TOKEN: "fixture", BOSUN_RELAY_TOKEN: "fixture",
    CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "parent", CLAUDE_CODE_ENTRYPOINT: "parent",
    CLAUDE_CODE_SESSION_SOCKET: "parent", CLAUDE_CODE_MESSAGE_SOCKET: "parent",
    CLAUDE_AGENT_SDK_VERSION: "parent", CLAUDE_PID: "123",
    CODEX_CI: "1", CODEX_SANDBOX: "parent", CODEX_SANDBOX_NETWORK_DISABLED: "1",
    CODEX_SESSION_ID: "parent", CODEX_THREAD_ID: "parent", CODEX_TOOL_CALL_ID: "parent",
    T3CODE_THREAD_ID: "parent", ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--fixture",
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "parent",
  };
  const expected = {
    HOME: home, CODEX_HOME: "", CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Bosun",
    OPENAI_BASE_URL: inherited.OPENAI_BASE_URL, OPENAI_ORG_ID: inherited.OPENAI_ORG_ID,
    OPENAI_PROJECT_ID: inherited.OPENAI_PROJECT_ID, ANTHROPIC_AUTH_TOKEN: inherited.ANTHROPIC_AUTH_TOKEN,
    DSH_AUTH_TOKEN: inherited.DSH_AUTH_TOKEN, BOSUN_RELAY_TOKEN: inherited.BOSUN_RELAY_TOKEN,
  };
  const fixtureEnv = { ...inherited, BOSUN_CODEX_FIXTURE_REPORT: report, BOSUN_CODEX_FIXTURE_KEYS: Object.keys(inherited).join(",") };
  const original = Object.fromEntries(Object.keys(fixtureEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, fixtureEnv);
  try {
    for (const allowApiKey of [false, true]) {
      const adapter = await openCodexAdapter({ ...harness("launch"), allowApiKey });
      try {
        expect(await Bun.file(report).json()).toEqual(allowApiKey
          ? { ...expected, OPENAI_API_KEY: "fixture-openai", CODEX_API_KEY: "fixture-codex" }
          : expected);
      } finally {
        await adapter.close();
      }
    }
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
});

test("Bosun leaves an existing ~/.codex untouched", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-codex-home-"));
  const dotCodex = join(home, ".codex");
  try {
    await mkdir(dotCodex);
    const config = join(dotCodex, "config.toml");
    const original = "# fixture\n";
    await Bun.write(config, original);
    const before = await stat(config);
    const adapter = await openCodexAdapter({ ...harness("failure"), env: { HOME: home } });
    try {
      const { done } = await start(adapter);
      expect((await done).status).toBe("failed");
    } finally {
      await adapter.close();
    }
    expect(await readdir(dotCodex)).toEqual(["config.toml"]);
    expect(await Bun.file(config).text()).toBe(original);
    expect(await stat(config)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("records each distinct startup configuration warning once per Codex session", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-codex-warning-"));
  try {
    for (const profile of ["first", "second"]) {
      const h = harness("shared-warnings");
      const adapter = await openCodexAdapter({ ...h, env: { HOME: home, CODEX_HOME: join(home, profile) } });
      try {
        const warnings = h.records.filter(record => record.kind === "notice" && record.data.level === "warning");
        expect(warnings.map(record => record.data)).toMatchObject([
          { code: "configWarning", text: "Deprecated option", details: "Use the replacement option." },
          { code: "configWarning", text: "An unrecognized configuration setting was ignored." },
          { code: "configWarning", text: "Deprecated option", details: "Remove a different option." },
          { code: "warning", text: "An experimental feature is enabled." },
        ]);
        expect(warnings.every(record => record.native?.thread === adapter.nativeThreadId)).toBe(true);
      } finally {
        await adapter.close();
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("shares a server across projects for the same home and keeps each thread's run isolated", async () => {
  const h = harness("shared");
  const other = harness("shared");
  const home = await mkdtemp(join(tmpdir(), "bosun-codex-shared-"));
  const dotCodex = join(home, ".codex");
  const accountAlias = join(home, "account-alias");
  let first: RuntimeAdapter | undefined;
  let second: RuntimeAdapter | undefined;
  let separate: RuntimeAdapter | undefined;
  try {
    await mkdir(dotCodex);
    await symlink(dotCodex, accountAlias, "dir");
    [first, second] = await Promise.all([
      openCodexAdapter({ ...h, env: { HOME: home, PWD: h.cwd, PATH: "/fixture/a" } }),
      openCodexAdapter({ ...other, cwd: home, env: { HOME: home, CODEX_HOME: accountAlias, PWD: home, PATH: "/fixture/b" } }),
    ]);
    separate = await openCodexAdapter({ ...other, env: { HOME: home, CODEX_HOME: home } });
    const serverPid = (adapter: RuntimeAdapter) => adapter.nativeThreadId?.split("-")[1];
    expect(serverPid(first)).toBe(serverPid(second));
    expect(serverPid(first)).not.toBe(serverPid(separate));
    expect(first.nativeThreadId).not.toBe(second.nativeThreadId);
    await expect(openCodexAdapter({ ...h, env: { HOME: home }, resume: first.nativeThreadId! }))
      .rejects.toMatchObject({ code: "thread_already_open" });
    await expect(openCodexAdapter({ ...h, env: { HOME: home, OPENAI_API_KEY: "fixture" }, allowApiKey: true }))
      .rejects.toMatchObject({ code: "codex_launch_conflict" });
    const one = await start(first, message("first"));
    const two = await start(second, message("second"));
    expect(await second.steer({ expectedRun: two.run, message: message("warning", "warn") })).toEqual({ ok: true });
    await until(() => h.records.find(record => record.data.code === "configWarning"));
    expect([...h.records, ...other.records].filter(record => record.data.code === "configWarning")).toHaveLength(1);
    expect(await first.interrupt({ run: one.run })).toEqual({ ok: true });
    expect(await first.interrupt({ run: one.run, force: true })).toMatchObject({ ok: false, code: "runtime_error" });
    await first.close();
    expect(await one.done).toEqual({ run: one.run, status: "cancelled" });
    expect(await second.steer({ expectedRun: two.run, message: message("follow-up", "finish") })).toEqual({ ok: true });
    expect(await two.done).toEqual({ run: two.run, status: "completed" });
    expect(h.records.every(record => record.native?.thread === first!.nativeThreadId)).toBe(true);
    expect(other.records.every(record => record.native?.thread === second!.nativeThreadId)).toBe(true);
  } finally {
    await Promise.all([first?.close(), second?.close(), separate?.close()]);
    await rm(home, { recursive: true, force: true });
  }
});

test.each([
  ["terminal event", "finish", (body: RecordBody) => body.kind === "run" && body.status === "completed"],
  ["response callback", "steer", (body: RecordBody) => body.kind === "user_message" && body.item === "fault-trigger"],
  ["shared warning", "warn", (body: RecordBody) => body.kind === "notice" && body.data.code === "configWarning"],
  ["reverse request", "request-input", (body: RecordBody) => body.kind === "question" && body.status === "waiting"],
] as const)("isolates a failed %s handler and releases only its native thread", async (_, input, throwsOn) => {
  const broken = harness("shared");
  const healthy = harness("shared");
  const first = await openCodexAdapter({ ...broken, sink: {
    ...broken.sink,
    record(body) {
      if (throwsOn(body)) throw new Error("fixture sink failure");
      broken.sink.record(body);
    },
  } });
  let second: RuntimeAdapter | undefined;
  let reopened: RuntimeAdapter | undefined;
  try {
    second = await openCodexAdapter(healthy);
    const one = await start(first, message("first"));
    const two = await start(second, message("second"));
    await first.steer({ expectedRun: one.run, message: message("fault-trigger", input) });
    expect(await one.done).toMatchObject({ run: one.run, status: "failed",
      failure: { message: "Bosun could not process a Codex thread event" } });
    expect(ended(broken.records)?.status).toBe("failed");
    expect(await first.steer({ expectedRun: one.run, message: message("closed") })).toEqual({ ok: false, code: "closed" });
    await first.close();
    // The fake only permits resume after receiving unsubscribe for the native thread.
    reopened = await openCodexAdapter({ ...broken, resume: first.nativeThreadId! });
    expect(reopened.nativeThreadId).toBe(first.nativeThreadId);

    expect(second.activeRunId).toBe(two.run);
    expect(await second.steer({ expectedRun: two.run, message: message("follow-up", "finish") })).toEqual({ ok: true });
    expect(await two.done).toEqual({ run: two.run, status: "completed" });
  } finally {
    await Promise.all([first.close(), second?.close(), reopened?.close()]);
  }
});

test("reports native writer-lock conflicts and leaves the other thread usable", async () => {
  const running = harness("shared");
  const adapter = await openCodexAdapter(running);
  try {
    for (const resume of ["thread-locked", "thread-locked-client"]) {
      const h = harness("shared");
      await expect(openCodexAdapter({ ...h, resume })).rejects.toMatchObject({
        code: "thread_writer_conflict", message: "This thread is open in another Codex client. Close it there, then try again.",
      });
      expect(h.records).toMatchObject([{
        kind: "notice", status: "completed", native: { provider: "codex", thread: resume },
        data: { code: "thread_writer_conflict", level: "warning" },
      }]);
      expect(JSON.stringify(h.records)).not.toContain("secret-fixture");
    }
    const { run, done } = await start(adapter);
    expect(await adapter.steer({ expectedRun: run, message: message("done", "finish") })).toEqual({ ok: true });
    expect(await done).toEqual({ run, status: "completed" });
  } finally {
    await adapter.close();
  }
});

test("Codex preserves four textless items without using their delivery gap or the turn duration", async () => {
  const h = harness("textless-reasoning-timing");
  const adapter = await openCodexAdapter(h);
  try {
    const { done } = await start(adapter);
    expect((await done).status).toBe("completed");
    const thoughts = h.records.filter(record => record.kind === "reasoning" && record.status === "completed");
    const promptAt = Date.parse("2026-11-30T02:07:00.263Z");
    expect(thoughts.map(record => record.ts - promptAt)).toEqual([10_405, 19_810, 29_251, 31_880]);
    expect(thoughts.map(record => record.data)).toEqual(Array.from({ length: 4 }, () => ({ summary: [], text: null })));
    expect(h.records.find(record => record.item === "codex:answer")?.ts).toBe(promptAt + 32_248);
  } finally {
    await adapter.close();
  }
});

test("Codex child reasoning has no duration when only item delivery boundaries are reported", () => {
  const h = harness("child-timing");
  const transcript = new ChildTranscript("child", "parent-turn", h.sink, () => 1);
  const scope = { threadId: "child", turnId: "child-turn" };
  const item = { type: "reasoning", id: "thought", summary: [], content: [], startedAtMs: 7_348 };
  transcript.receive({ method: "turn/started", params: { ...scope, turn: { id: scope.turnId, rootTurnId: "parent-turn" } } });
  transcript.receive({ method: "item/started", params: { ...scope, item, startedAtMs: 7_348 } });
  transcript.receive({ method: "item/completed", params: { ...scope, item: { ...item, completedAtMs: 7_349 }, completedAtMs: 7_349 } });
  expect(h.records.map(({ status, data }) => ({ status, data }))).toEqual([
    { status: "running", data: { summary: [], text: null } },
    { status: "completed", data: { summary: [], text: null } },
  ]);
});

test("persists recorded Codex reasoning when the completion is empty or absent", async () => {
  const h = harness("reasoning-observations");
  const adapter = await openCodexAdapter(h);
  try {
    const { done } = await start(adapter, message());
    expect((await done).status).toBe("completed");
    expect(h.records.find(record => record.item === "codex:thought" && record.status === "running")?.data.durationMs).toBeUndefined();
    expect(h.records.filter(record => record.kind === "reasoning" && record.status === "completed").map(record => [record.item, record.data])).toEqual([
      ["codex:thought", { summary: ["First section", "Second section"], text: null }],
      ["codex:summary-only", { summary: ["Completed summary"], text: null }],
      ["codex:textless", { summary: [], text: null }],
      ["codex:last", { summary: [], text: ["Text without item/completed"] }],
    ]);
    expect(h.frames.some(frame => frame.text === "Late delta")).toBe(false);
  } finally {
    await adapter.close();
  }
});

test.each([
  ["cancel", "0.171.0", "cancel"],
  ["decline", "0.171.0", "decline"],
  ["verified", "0.172.0", "decline"],
  ["verified", "0.174.0", "decline"],
  ["cancel", "0.173.0", "cancel"],
  ["cancel", "0.174.0-beta", "cancel"],
  ["cancel", "0.174.01", "cancel"],
] as const)(
  "keeps per-action decline distinct from stopping a Codex child turn (%s, %s)", async (scenario, version, decision) => {
    const h = harness(`outside-command-${scenario}-${version}`);
    const adapter = await openCodexAdapter({ ...h, childThread: true, approvalPolicy: "untrusted" });
    try {
      const { run, done } = await start(adapter);
      const row = await until(() => h.records.find(record => record.kind === "approval_request" && record.status === "waiting"));
      const command = { request: row.item, bind: String(row.data.bind), decision, scope: "once" as const, by: "device-fixture" };
      const choices = ["approve_once", ...(scenario === "decline" ? ["decline"] : []), "cancel",
        ...(scenario === "verified" ? ["decline"] : [])];
      expect(row.data.choices).toEqual(choices);
      if (decision === "cancel") {
        expect(await adapter.resolveApproval({ ...command, decision: "decline" })).toEqual({ ok: false, code: "choice_not_offered" });
      }
      expect(await adapter.resolveApproval(command)).toEqual({ ok: true });
      expect(await done).toMatchObject({ run, status: decision === "cancel" ? "interrupted" : "completed" });
      expect(h.records.findLast(record => record.item === row.item)).toMatchObject({
        status: decision === "cancel" ? "cancelled" : "declined", data: { resolution: { decision } },
      });
      const reply = h.records.find(record => record.kind === "assistant_message" && record.status === "completed");
      if (decision === "decline") expect(reply?.data.text).toBe("Continued after tool refusal");
      else expect(reply).toBeUndefined();
    } finally {
      await adapter.close();
    }
  },
);

test("normalizes streamed output, provenance, images, work items, subagents and usage", async () => {
  const h = harness("mapping");
  const log = new SqliteEventLog(":memory:");
  const thread = "bosun-test-thread";
  const writer = { deviceId: "fixture-writer", signingSeed: new Uint8Array(32).fill(1) };
  const threadKey = { id: "fixture-key", key: new Uint8Array(32).fill(2) };
  let prev = genesisHash();
  const receipts: string[][] = [];
  const adapter = await openCodexAdapter({ ...h, childThread: true,
    taskMcp: {
      call: async () => ({ content: [] }), receipt: (...fields) => receipts.push(fields),
      http: { url: "http://127.0.0.1:1/mcp", headers: { Authorization: "fixture" } },
    },
    sink: {
    frame: h.sink.frame,
    quota: snapshot => h.quota.push(snapshot),
    record(body) {
      h.sink.record(body);
      const seq = (log.head(thread)?.seq ?? 0) + 1;
      const { envelope, hash } = buildRecord({ thread, epoch: 1, seq, prev, body, threadKey, writer });
      log.appendRecord({ thread, epoch: 1, seq, payload: canonicalBytes(envelope) });
      prev = hash;
    },
  } });
  try {
    const account = accountId("codex", codexAccountKey("fixture-user", "fixture-account"));
    expect(await adapter.activeAccount!()).toBe(account);
    const { run, done } = await start(adapter, {
      ...message(), origin: "agent", from: "parent-fixture",
      refs: [{ ref: "ref_fixture" }],
      images: [{ path: "/fixture/image.png", mime: "image/png" }],
      attachments: [{ id: "image-fixture", name: "image.png", mime: "image/png", size: 42 }],
    }, "queue");
    expect(await done).toEqual({ run, status: "completed" });
    expect(h.frames).toEqual([
      { kind: "delta", item: "codex:agent", part: "text", idx: 0, text: "你" },
      { kind: "delta", item: "codex:agent", part: "text", idx: 1, text: "好" },
    ]);
    const byKind = (kind: RecordBody["kind"]) => h.records.filter(r => r.kind === kind);
    expect(new Set(byKind("user_message").map(record => record.item))).toEqual(new Set(["message-1"]));
    expect(h.records[0]?.kind).toBe("user_message");
    expect(h.records[1]).toMatchObject({ kind: "run", item: run, native: { turn: "turn-fixture-1" } });
    expect(byKind("user_message").at(-1)).toMatchObject({ item: "message-1", run, native: { item: "user-message-1" },
      data: { origin: "agent", from: "parent-fixture", delivery: "queue", text: "hello",
        refs: [{ ref: "ref_fixture" }], attachments: [{ id: "image-fixture", mime: "image/png" }] } });
    expect(byKind("assistant_message")).toHaveLength(1);
    expect(byKind("assistant_message")[0]).toMatchObject({ status: "completed", data: { text: "你好", phase: "final" } });
    expect(byKind("reasoning")[0]?.data.summary).toEqual(["fixture summary"]);
    expect(byKind("command")[0]?.data).toMatchObject({ command: { shell: "printf 'fixture'" }, exitCode: 0, outputBytes: 80_000, outputTruncated: true });
    expect(new TextEncoder().encode(String(byKind("command")[0]?.data.output))).toHaveLength(65_536);
    expect(byKind("file_change")[0]?.data).toMatchObject({ changes: [{ path: "fixture.txt", kind: "update" }] });
    expect(byKind("tool_call").map(r => r.data.name)).toEqual(["read", "task_status", "read"]);
    expect(byKind("tool_call")[1]?.data.output).toEqual([{ type: "text", text: "{}" }]);
    expect(receipts).toEqual([[run, "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa"]]);
    expect(byKind("plan").some(r => r.status === "completed" && Array.isArray(r.data.steps))).toBe(true);
    expect(byKind("subagent").map(r => [r.status, r.data.nativeChild])).toEqual([
      ["pending", "child-v1"], ["running", "child-v2"], ["completed", "child-v2"],
    ]);
    expect(byKind("subagent")[1]?.item).toBe(byKind("subagent")[2]?.item);
    expect(byKind("subagent")[2]?.data.model).toBe("child-model");
    expect(byKind("question")[0]?.data).toMatchObject({ questions: [{ prompt: "Next step?", options: [{ label: "Continue" }] }], delivery: "follow_up" });
    expect(byKind("notice").some(r => r.data.code === "runtime_status")).toBe(false);
    expect(byKind("compaction")).toHaveLength(1);
    expect(byKind("usage")).toHaveLength(1);
    expect(byKind("usage")[0]?.data).toMatchObject({ model: "fixture-model", input: 20, basis: "turn_delta", last: { inputTokens: 10 } });
    expect(ended(h.records)?.data).toMatchObject({ trigger: "queue", steerSemantics: "same_turn" });
    expect(h.quota).toMatchObject([
      { runtime: "codex", account, window: "fixture:primary", windowMinutes: 300, status: "allowed", utilization: 0.25, resetsAt: 2_000_000_000_000 },
      { runtime: "codex", account, window: "fixture:secondary", windowMinutes: 10_080, status: "rejected", utilization: 1, resetsAt: null },
    ]);
    const decoder = new TextDecoder();
    const persisted = log.readRecords(thread).map(row => {
      const opened = openRecord(JSON.parse(decoder.decode(row.payload)), {
        thread, writer: { deviceId: writer.deviceId, publicKey: ed25519PublicKey(writer.signingSeed) },
        threadKeys: () => threadKey.key,
      });
      if (!opened.supported) throw new Error("Unexpected unsupported fixture record");
      return opened.body;
    });
    expect(persisted).toEqual(h.records);
    expect(persisted.filter(record => record.kind === "assistant_message")).toHaveLength(1);
  } finally {
    await adapter.close();
    log.close();
  }
});

test("steers with a native precondition and waits for actual interrupt completion", async () => {
  const h = harness("steer");
  const adapter = await openCodexAdapter(h);
  try {
    const { run, done } = await start(adapter);
    expect(await adapter.steer({ message: message("bad"), expectedRun: "wrong" })).toEqual({ ok: false, code: "stale_run" });
    expect(await adapter.steer({ message: message("race", "race"), expectedRun: run })).toEqual({ ok: false, code: "stale_run" });
    expect(await adapter.steer({ message: message("not-steerable", "not-steerable"), expectedRun: run })).toEqual({ ok: false, code: "stale_run" });
    expect(h.records.some(r => r.item === "race" || r.item === "not-steerable" || r.kind === "error")).toBe(false);
    expect(await adapter.steer({ message: message("good", "steer"), expectedRun: run })).toEqual({ ok: true });
    expect(h.records.find(r => r.item === "good")).toMatchObject({ run, data: { delivery: "steer" } });
    expect(await adapter.interrupt({ run })).toEqual({ ok: true });
    expect(await adapter.steer({ message: message("interrupted-steer"), expectedRun: run })).toEqual({ ok: false, code: "stale_run" });
    expect(h.records.some(r => r.item === "interrupted-steer")).toBe(false);
    expect(h.records.some(r => r.data.code === "interrupt_requested")).toBe(true);
    expect(ended(h.records)).toBeUndefined();
    expect(adapter.activeRunId).toBe(run);
    expect(await done).toEqual({ run, status: "interrupted" });
    expect(adapter.activeRunId).toBeNull();
  } finally {
    await adapter.close();
  }
});

test("force stops only a previously interrupted run", async () => {
  const h = harness("force");
  const adapter = await openCodexAdapter(h);
  try {
    const { run, done } = await start(adapter);
    expect(await adapter.interrupt({ run, force: true })).toEqual({ ok: false, code: "stale_run" });
    expect(await adapter.interrupt({ run })).toEqual({ ok: true });
    expect(await adapter.interrupt({ run, force: true })).toEqual({ ok: true });
    expect(await done).toEqual({ run, status: "interrupted" });
    expect(ended(h.records)?.status).toBe("interrupted");
  } finally {
    await adapter.close();
  }
});

test("binds the full native approval and invalidates a displayed patch on change", async () => {
  const h = harness("approvals");
  const adapter = await openCodexAdapter({ ...h, approvalPolicy: "on-request" });
  const waiting = (type: string, previous?: string) => h.records.find(
    r => r.kind === "approval_request" && r.status === "waiting" && r.data.type === type && r.item !== previous,
  );
  try {
    await start(adapter);
    const shell = await until(() => waiting("command"));
    const { request, type, action, choices, scope, native, runtimeGen, bind } = shell.data;
    expect(bind).toBe(digest({ request, type, action, choices, scope, native, runtimeGen }));
    const changedAction = { ...(action as object), command: { shell: "printf 'changed'" } };
    expect(bind).not.toBe(digest({ request, type, action: changedAction, choices, scope, native, runtimeGen }));
    expect(shell.data).toMatchObject({ command: { shell: "printf 'fixture'" }, cwd: "/fixture" });
    expect(native).toMatchObject({ requestId: "shell-1", thread: adapter.nativeThreadId, item: "cmd" });
    expect(action).toMatchObject({ command: { shell: "printf 'fixture'" }, cwd: "/fixture", env: { FIXTURE: "1" },
      policyAmendment: { command: ["printf"] } });
    const command = { request: shell.item, bind: String(bind), decision: "approve_session" as const, scope: "session" as const, by: "device-fixture" };
    expect(await adapter.resolveApproval({ ...command, bind: "invalid" })).toEqual({ ok: false, code: "bind_mismatch" });
    expect(await adapter.resolveApproval({ ...command, scope: "once" })).toEqual({ ok: false, code: "scope_not_offered" });
    expect(await adapter.resolveApproval(command)).toEqual({ ok: true });
    expect(await adapter.resolveApproval(command)).toEqual({ ok: false, code: "unknown_request" });
    const patch = await until(() => waiting("file_change"));
    const changed = await until(() => waiting("file_change", patch.item));
    const expectedDiffHash = b64u(sha256(new TextEncoder().encode("@@ -1 +1 @@\n-before\n+after-2")));
    expect(changed.data.action).toMatchObject({ changes: [{ path: "fixture.txt", kind: "update", diffSha256: expectedDiffHash }], grantRoot: null });
    expect(changed.data.changes).toEqual([{
      path: "fixture.txt", kind: "update", additions: 1, deletions: 1,
      diff: "@@ -1 +1 @@\n-before\n+after-2",
    }]);
    expect(changed.data.bind).not.toBe(patch.data.bind);
    expect(h.records.find(r => r.item === patch.item && r.status === "cancelled")?.data.reason).toBe("action_changed");
    const decision = { request: changed.item, bind: String(changed.data.bind), decision: "decline" as const, scope: "once" as const, by: "device-fixture" };
    expect(await adapter.resolveApproval({ ...decision, request: patch.item })).toEqual({ ok: false, code: "unknown_request" });
    expect(await adapter.resolveApproval({ ...decision, bind: String(patch.data.bind) })).toEqual({ ok: false, code: "bind_mismatch" });
    expect(await adapter.resolveApproval(decision)).toEqual({ ok: true });
    const permissions = await until(() => waiting("permissions"));
    expect(await adapter.resolveApproval({ ...decision, decision: "approve_once", request: permissions.item, bind: String(permissions.data.bind) })).toEqual({ ok: true });
    const question = await until(() => h.records.find(r => r.kind === "question" && r.status === "waiting"));
    expect(question.data).toMatchObject({ questions: [{ id: "env", prompt: "Which environment?",
      options: [{ label: "staging", description: "Synthetic" }] }] });
    const answer = { item: question.item, request: question.item, origin: "user" as const,
      bind: String(question.data.bind), by: "device-fixture",
      answer: { env: { selected: ["staging"], other: null, note: null } } };
    expect(await adapter.answer({ ...answer, bind: "wrong" })).toEqual({ ok: false, code: "stale_question" });
    expect(await adapter.answer({ ...answer, item: "another-item" })).toEqual({ ok: false, code: "stale_question" });
    expect(await adapter.answer({ ...answer, answer: { env: { selected: ["unoffered"], other: null, note: null } } }))
      .toEqual({ ok: false, code: "invalid_answer" });
    expect(await adapter.answer(answer)).toEqual({ ok: true });
    expect(await until(() => ended(h.records))).toMatchObject({ status: "completed" });
    expect(h.records.find(r => r.item === shell.item && r.status === "completed")?.data.resolution).toMatchObject({
      decision: "approve_session", by: "device-fixture",
    });
    expect(h.records.find(r => r.item === changed.item && r.status === "declined")).toBeDefined();
    expect(h.records.find(r => r.item === question.item && r.status === "completed")?.data.answer).toEqual(answer.answer);
  } finally {
    await adapter.close();
  }
});

test("only reports live usage after Codex replays a resumed thread's prior total", async () => {
  const h = harness("resume-with-usage");
  const adapter = await openCodexAdapter({ ...h, resume: "thread-fixture" });
  try {
    const run = await start(adapter);
    await run.done;
    const records = h.records.filter(record => record.kind === "usage");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ run: run.run, data: {
      model: "fixture-served-model", input: 40, cachedInput: 15, output: 8, reasoning: 1,
      basis: "turn_delta", last: { cacheWriteInputTokens: 2 }, total: { cacheWriteInputTokens: 14 },
    } });
  } finally {
    await adapter.close();
  }
});

test("cancels approvals and questions on runtime loss and resumes without replaying history", async () => {
  const crash = harness("crash");
  const first = await openCodexAdapter({ ...crash, approvalPolicy: "on-request" });
  try {
    const { done } = await start(first);
    const previous = await until(() => crash.records.find(r => r.kind === "approval_request" && r.status === "waiting"));
    const question = await until(() => crash.records.find(r => r.kind === "question" && r.status === "waiting"));
    expect(await done).toMatchObject({ status: "failed", failure: { class: "transport_error" } });
    expect(await until(() => ended(crash.records))).toMatchObject({
      status: "failed", data: { failure: { class: "transport_error", retryable: true } },
    });
    expect(crash.records.find(r => r.item === previous.item && r.status === "cancelled")?.data.reason).toBe("runtime_restarted");
    const h = harness("resume");
    const second = await openCodexAdapter({ ...h, previousPending: [previous, question], resume: first.nativeThreadId! });
    try {
      expect(second.runtimeGen).not.toBe(first.runtimeGen);
      expect(h.records).toMatchObject([
        { item: previous.item, status: "cancelled", data: { reason: "runtime_restarted" } },
        { item: question.item, status: "cancelled", data: { reason: "runtime_restarted" } },
      ]);
      expect(await second.resolveApproval({
        request: previous.item, bind: String(previous.data.bind), decision: "approve_once", scope: "once", by: "device-fixture",
      })).toEqual({ ok: false, code: "unknown_request" });
      const next = await start(second, message("next-message"));
      await next.done;
      expect(h.records.find(r => r.kind === "usage")?.data).toMatchObject({ input: 7, basis: "last_request", total: { inputTokens: 100 } });
      const third = await start(second, message("third-message"));
      await third.done;
      const usage = h.records.find(r => r.kind === "usage" && r.run === third.run);
      expect(usage?.data).toMatchObject({ input: 9, basis: "turn_delta", total: { inputTokens: 109 } });
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }
});

test("the default approval policy declines a reverse request without publishing a grant", async () => {
  const h = harness("policy");
  const adapter = await openCodexAdapter(h);
  try {
    await start(adapter);
    expect(await until(() => ended(h.records))).toMatchObject({ status: "completed" });
    expect(h.records.some(r => r.kind === "approval_request")).toBe(false);
  } finally {
    await adapter.close();
  }
});

test("maps provider failures and retry notices without exposing native error text", async () => {
  const h = harness("failure");
  const adapter = await openCodexAdapter({ ...h, readQuota: readCodexQuota });
  try {
    await start(adapter);
    expect(await until(() => ended(h.records))).toMatchObject({ status: "failed", data: {
      failure: { class: "usage_limit", retryable: true, resetAt: 2_000_000_000_000,
        window: { kind: "five_hour", minutes: 300, bucket: "codex", slot: "primary" } },
    } });
    expect(h.records.find(r => r.kind === "error" && r.data.willRetry === true)).toBeDefined();
    expect(JSON.stringify(h.records)).not.toContain("secret-fixture");
  } finally {
    await adapter.close();
  }
});

test("discards Codex quota read across a user change within the same workspace", async () => {
  const workspaceRouting = { chatgptAccountId: "workspace" };
  const first = { account: { type: "chatgpt" }, userId: "first", workspaceRouting };
  const second = { ...first, userId: "second" };
  const replies = [first, { accountId: "workspace", rateLimits: { primary: { usedPercent: 25 } } }, second];
  expect(await readCodexQuota({ request: async () => replies.shift()! })).toEqual({ account: second, rateLimits: null });
  expect(replies).toHaveLength(0);
});

test("an interrupt racing native completion leaves the completed run intact without an error item", async () => {
  const h = harness("interrupt-race");
  const adapter = await openCodexAdapter(h);
  try {
    const { run, done } = await start(adapter);
    expect(await adapter.interrupt({ run })).toEqual({ ok: false, code: "stale_run" });
    expect(await done).toEqual({ run, status: "completed" });
    expect(ended(h.records)?.status).toBe("completed");
    expect(h.records.some(record => record.kind === "error")).toBe(false);
  } finally {
    await adapter.close();
  }
});

test("keeps a queue item editable on definitive rejection or locks it after uncertain dispatch", async () => {
  for (const scenario of ["rejected-start", "unconfirmed-start", "lost-start-result"]) {
    const h = harness(scenario);
    const adapter = await openCodexAdapter(h);
    try {
      const run = "bosun-queued-run";
      const result = await adapter.startRun({ run, delivery: "queue", trigger: "queue", message: message() });
      if (scenario === "rejected-start") {
        expect(result).toMatchObject({ ok: false, code: "runtime_error", failure: { class: "validation_error" } });
        expect(h.records.some(record => record.kind === "run" || record.kind === "user_message")).toBe(false);
      } else {
        if (!result.ok) throw new Error("Dispatch was rejected: " + result.code);
        if (scenario === "unconfirmed-start") {
          expect(await result.done).toMatchObject({ run, status: "failed",
            failure: { class: "transport_error", retryable: false } });
          expect(h.records.some(record => record.kind === "user_message")).toBe(false);
        } else {
          expect(await result.done).toEqual({ run, status: "completed" });
          expect(h.records.find(record => record.kind === "user_message")).toMatchObject({ item: message().item, run });
        }
      }
    } finally {
      await adapter.close();
    }
  }
});

test("declines the native secret prompt without publishing its content as a question", async () => {
  const h = harness("native-secret");
  const adapter = await openCodexAdapter(h);
  try {
    const { done } = await start(adapter);
    expect(await done).toMatchObject({ status: "completed" });
    expect(h.records.find(record => record.kind === "notice")?.data.code).toBe("native_secret_unsupported");
    expect(h.records.some(record => record.kind === "question")).toBe(false);
    expect(JSON.stringify(h.records)).not.toContain("Synthetic credential?");
  } finally {
    await adapter.close();
  }
});

test("cancels unsupported MCP elicitation and records a notice without form data", async () => {
  const h = harness("mcp-elicitation");
  const adapter = await openCodexAdapter(h);
  try {
    const { run, done } = await start(adapter);
    // The fixture completes its turn only after receiving the native cancel response.
    expect(await done).toEqual({ run, status: "completed" });
    expect(h.records.filter(record => record.kind === "notice")).toMatchObject([{
      run, native: { requestId: "mcp-input-1", turn: "turn-fixture-1" },
      data: { code: "mcp_elicitation_unsupported", level: "warning" },
    }]);
    expect(h.records.some(record => record.kind === "question")).toBe(false);
    const persisted = JSON.stringify(h.records);
    for (const formData of ["fixture-mcp-server", "Fixture form prompt", "fixtureField", "fixture form value"]) {
      expect(persisted).not.toContain(formData);
    }
  } finally {
    await adapter.close();
  }
});

test.each(["wrong-thread", "wrong-turn", "write", "arguments", "orphan", "ambiguous", "unconfigured"])(
  "fails closed on target discovery elicitation with %s",
  async variant => {
    const h = harness("target-discovery-" + variant);
    const adapter = await openCodexAdapter({
      ...h, approvalPolicy: "untrusted",
      ...(variant !== "unconfigured" && { taskMcp: {
        http: { url: "http://127.0.0.1:1/mcp", headers: { Authorization: "fixture" } },
        call: async () => { throw new Error("Unexpected broker tool call"); },
      } }),
    });
    try {
      const { run, done } = await start(adapter);
      expect(await done).toEqual({ run, status: "completed" });
      expect(h.records.some(record => record.kind === "approval_request" || record.kind === "question")).toBe(false);
    } finally {
      await adapter.close();
    }
  },
);


test.each(["foreign", "unproven", "plugin", "mismatch", "malformed", "orphan", "wrong-thread", "wrong-turn", "ambiguous", "unrelated", "ended"])(
  "fails closed on %s Codex spawn consent",
  async variant => {
    const h = harness("spawn-consent-" + variant);
    const call = async (): Promise<never> => { throw new Error("Unexpected broker tool call"); };
    const endpoint = serveTaskMcp(call);
    try {
      const adapter = await openCodexAdapter({ ...h, approvalPolicy: "untrusted", taskMcp: { http: endpoint.http, call } });
      try {
        expect((await (await start(adapter)).done).status).toBe("completed");
        expect(h.records.filter(record => record.kind === "approval_request")).toHaveLength(0);
      } finally {
        await adapter.close();
      }
    } finally {
      await endpoint.close();
    }
  },
);

test.each([
  ["send_to_task", { task: "tsk_fixture", text: "Synthetic follow-up", delivery: "queue" }],
  ["task_status", { tasks: ["tsk_fixture"] }],
  ["cancel_task", { task: "tsk_fixture", reason: "Synthetic cancellation" }],
] as const)("binds once-only Codex consent to the exact %s invocation", async (tool, input) => {
  const h = harness("spawn-consent-action-" + tool);
  const calls: unknown[] = [];
  const call = async (name: string, args: unknown) => {
    calls.push({ name, args });
    return { content: [{ type: "text" as const, text: "fixture accepted" }] };
  };
  const endpoint = serveTaskMcp(call);
  try {
    const adapter = await openCodexAdapter({
      ...h, argv: [...h.argv, JSON.stringify(input)], approvalPolicy: "untrusted", taskMcp: { http: endpoint.http, call },
    });
    try {
      const { done } = await start(adapter);
      const card = await until(() => h.records.find(record => record.kind === "approval_request" && record.status === "waiting"));
      expect(card.data.action).toEqual({ server: "bosun", name: tool, input });
      expect(calls).toEqual([]);
      const approve = { request: card.data.request as string, bind: card.data.bind as string,
        decision: "approve_once" as const, scope: "once" as const, by: "fixture-client" };
      expect(await adapter.resolveApproval(approve)).toEqual({ ok: false, code: "unknown_request" });
      expect(await adapter.resolveApproval({ ...approve, reauthorize() {} })).toEqual({ ok: true });
      expect((await done).status).toBe("completed");
      expect(calls).toEqual([{ name: tool, args: input }]);
    } finally { await adapter.close(); }
  } finally { await endpoint.close(); }
});

test("rejects a cancellation whose requested arguments differ from the live call", async () => {
  const h = harness("spawn-consent-action-cancel_task-mismatch");
  const call = async (): Promise<never> => { throw new Error("Unexpected broker tool call"); };
  const endpoint = serveTaskMcp(call);
  try {
    const adapter = await openCodexAdapter({ ...h, argv: [...h.argv, '{"task":"tsk_fixture"}'],
      approvalPolicy: "untrusted", taskMcp: { http: endpoint.http, call } });
    try {
      expect((await (await start(adapter)).done).status).toBe("completed");
      expect(h.records.filter(record => record.kind === "approval_request")).toHaveLength(0);
    } finally { await adapter.close(); }
  } finally { await endpoint.close(); }
});

test("rechecks the live spawn endpoint on approval and keeps attachment keys out of records", async () => {
  const h = harness("spawn-consent-switched");
  const fileKey = "[synthetic attachment marker]";
  const input = { target: "dev_test", project: "prj_fixture", runtime: "codex", text: "Inspect the fixture" };
  const call = async (): Promise<never> => { throw new Error("Unexpected broker tool call"); };
  const endpoint = serveTaskMcp(call);
  try {
    const adapter = await openCodexAdapter({
      ...h, argv: [...h.argv, JSON.stringify(input)], approvalPolicy: "untrusted", taskMcp: { http: endpoint.http, call },
    });
    try {
      const { done } = await start(adapter);
      const card = await until(() => h.records.find(record => record.kind === "approval_request" && record.status === "waiting"));
      expect(card.data.action).toMatchObject({ server: "bosun", name: "spawn_task", input: {
        target: input.target, project: input.project, digest: expect.any(String),
        attachments: [{ id: "attachment", name: "fixture.txt" }],
      } });
      expect(await adapter.resolveApproval({ request: card.data.request as string, bind: card.data.bind as string,
        decision: "approve_once", scope: "once", by: "fixture-client" })).toEqual({ ok: false, code: "unknown_request" });
      expect((await done).status).toBe("completed");
      expect(h.records.some(record => record.kind === "approval_request" && record.status === "cancelled" &&
        record.data.reason === "endpoint_unverified")).toBe(true);
      expect(JSON.stringify(h.records)).not.toContain(fileKey);
    } finally {
      await adapter.close();
    }
  } finally {
    await endpoint.close();
  }
});

test("supports Codex consent for spawn_tasks (redacting nested fileKey & reconstructing peers), send_to_peer, and read_peer_inbox", async () => {
  const fileKey = "[synthetic nested batch fileKey secret]";
  const t1 = "tsk_11111111-1111-4111-8111-111111111111";
  const t2 = "tsk_22222222-2222-4222-8222-222222222222";
  const batchInput = {
    tasks: [
      {
        target: "dev_fixture", project: "prj_fixture", runtime: "codex", text: "Worker A", clientKey: "a", peers: ["b"],
        attachments: [{ id: "att_batch_1", name: "spec.txt", mime: "text/plain", size: 12, fileKey }],
      },
      {
        target: "dev_fixture", project: "prj_fixture", runtime: "codex", text: "Worker B", clientKey: "b", peers: ["a"],
      },
    ],
  };
  const batchOutput = {
    tasks: [
      { task: t1, attempt: t1 + ".a1", state: "requested", peers: [t2], clientKey: "a" },
      { task: t2, attempt: t2 + ".a1", state: "requested", peers: [t1], clientKey: "b" },
    ],
  };

  // 1. spawn_tasks native consent, nested fileKey redaction, and terminal output reconstruction
  {
    const h = harness("spawn-consent-action-spawn_tasks");
    const calls: { name: string; args: unknown }[] = [];
    const call = async (name: string, args: unknown) => {
      calls.push({ name, args });
      return { content: [{ type: "text" as const, text: JSON.stringify(batchOutput) }] };
    };
    const endpoint = serveTaskMcp(call);
    try {
      const adapter = await openCodexAdapter({
        ...h, argv: [...h.argv, JSON.stringify(batchInput)], approvalPolicy: "untrusted", taskMcp: { http: endpoint.http, call },
      });
      try {
        const { done } = await start(adapter);
        const card = await until(() => h.records.find(record => record.kind === "approval_request" && record.status === "waiting"));
        expect(card.data.action).toMatchObject({ server: "bosun", name: "spawn_tasks", input: { digest: expect.any(String) } });
        expect(JSON.stringify(card)).not.toContain(fileKey);
        expect(await adapter.resolveApproval({
          request: card.data.request as string, bind: card.data.bind as string,
          decision: "approve_once", scope: "once", by: "fixture-client", reauthorize() {},
        })).toEqual({ ok: true });
        expect((await done).status).toBe("completed");
        expect(calls).toEqual([{ name: "spawn_tasks", args: batchInput }]);
        expect(JSON.stringify(h.records)).not.toContain(fileKey);
        const completedTool = h.records.find(record => record.kind === "tool_call" && record.status === "completed" && record.data.name === "spawn_tasks");
        expect(completedTool?.data.output).toEqual({ content: [{ type: "text", text: JSON.stringify(batchOutput) }] });
      } finally { await adapter.close(); }
    } finally { await endpoint.close(); }
  }

  // 2. send_to_peer and read_peer_inbox native consent (never rejected with mcp_elicitation_unsupported)
  for (const [tool, input] of [
    ["send_to_peer", { to: t2, message: "schema ready" }],
    ["read_peer_inbox", { markRead: true }],
  ] as const) {
    const h = harness(`spawn-consent-action-${tool}`);
    const calls: { name: string; args: unknown }[] = [];
    const call = async (name: string, args: unknown) => {
      calls.push({ name, args });
      return { content: [{ type: "text" as const, text: "{}" }] };
    };
    const endpoint = serveTaskMcp(call);
    try {
      const adapter = await openCodexAdapter({
        ...h, argv: [...h.argv, JSON.stringify(input)], approvalPolicy: "untrusted", taskMcp: { http: endpoint.http, call },
      });
      try {
        const { done } = await start(adapter);
        const card = await until(() => h.records.find(record => record.kind === "approval_request" && record.status === "waiting"));
        expect(card.data.action).toEqual({ server: "bosun", name: tool, input });
        expect(await adapter.resolveApproval({
          request: card.data.request as string, bind: card.data.bind as string,
          decision: "approve_once", scope: "once", by: "fixture-client", reauthorize() {},
        })).toEqual({ ok: true });
        expect((await done).status).toBe("completed");
        expect(calls).toEqual([{ name: tool, args: input }]);
        expect(h.records.some(record => record.kind === "notice" && record.data.code === "mcp_elicitation_unsupported")).toBe(false);
      } finally { await adapter.close(); }
    } finally { await endpoint.close(); }
  }
});

test("adopts a continuation from native history only with its durable client message id", async () => {
  const h = harness("history");
  const adapter = await openCodexAdapter({ ...h, resume: "thread-fixture" });
  try {
    const input: StartRunInput = {
      run: "recovering-run", trigger: "limit_resume", delivery: "new", resumes: "paused-run",
      message: { item: "unmatched-client-id", text: LIMIT_RESUME_TEXT, origin: "agent", from: "bosun" },
    };
    if (!adapter.adoptContinue) throw new Error("Codex must expose continuation history");
    expect(await adapter.adoptContinue(input)).toBeNull();
    expect(h.records).toEqual([]);
    const recovered = await adapter.adoptContinue({ ...input, message: { ...input.message, item: "continue-client-id" } });
    expect(await recovered?.done).toEqual({ run: "recovering-run", status: "completed", native: true });
    expect(h.records.map(record => [record.kind, record.status, record.native?.turn])).toEqual([
      ["run", "running", "matching-turn"], ["run", "completed", "matching-turn"],
    ]);
  } finally {
    await adapter.close();
  }
});


test("rechecks authority immediately after account verification and before either native write", async () => {
  const h = harness("inject-accepted");
  const adapter = await openCodexAdapter(h);
  try {
    if (!adapter.activeAccount || !adapter.injectHandoff) throw new Error("Missing Codex account and handoff support");
    const account = await adapter.activeAccount();
    expect(await adapter.injectHandoff("<bosun_runtime_handoff>fixture</bosun_runtime_handoff>", account, () => false))
      .toBe("unsupported");
    const result = await adapter.startRun({ run: "revoked-run", trigger: "user",
      delivery: "new", message: message(), account, canDispatch: () => false });
    expect(result).toMatchObject({ ok: false, failure: { class: "runtime_unavailable" } });
    const resumed = await adapter.startRun({ run: "revoked-resume", trigger: "limit_resume", resumes: "paused-run",
      delivery: "new", message: message(), account, canDispatch: () => false });
    expect(resumed).toMatchObject({ ok: false, failure: { class: "runtime_unavailable" } });
    expect(h.records).toEqual([]);
  } finally {
    await adapter.close();
  }
});

test("a Codex exit during handoff account verification leaves injection unattempted", async () => {
  const h = harness("account-exit-on-read");
  const adapter = await openCodexAdapter(h);
  try {
    if (!adapter.injectHandoff) throw new Error("Missing Codex handoff support");
    const result = await adapter.injectHandoff("<bosun_runtime_handoff>fixture</bosun_runtime_handoff>", null);
    expect(result).toBe("unsupported");
    expect(h.records).toEqual([]);
  } finally {
    await adapter.close();
  }
});

test("a Codex exit during bound account verification leaves the native turn unattempted", async () => {
  const h = harness("account-exit-on-read");
  const adapter = await openCodexAdapter(h);
  try {
    const result = await adapter.startRun({ run: "unattempted-run", trigger: "user",
      delivery: "new", message: message(), account: null });
    expect(result).toEqual({ ok: false, code: "closed" });
    expect(h.records).toEqual([]);
  } finally {
    await adapter.close();
  }
});

test("reports a definitively lost Codex session separately from a writer conflict", async () => {
  const h = harness("missing-session");
  await expect(openCodexAdapter({ ...h, resume: "thread-fixture" })).rejects.toThrow("Native session not found");
  expect(h.records).toEqual([]);
});

test("a v2 child and a receiverless parent wait produce a single timeline item", async () => {
  const h = harness("child-card-wait");
  const adapter = await openCodexAdapter(h);
  try {
    const { run, done } = await start(adapter);
    expect(await done).toEqual({ run, status: "completed" });
    const children = h.records.filter(record => record.kind === "subagent");
    expect(children.map(record => [record.item, record.status])).toEqual([
      ["codex:child:worker", "running"], ["codex:child:worker", "completed"],
    ]);
    expect(children.at(-1)).toMatchObject({ run, data: {
      nativeChild: "worker", parent: adapter.nativeThreadId, lastActivity: "completed",
      agentPath: "/root/worker", model: "child-model", reasoningEffort: "low",
    } });
    expect(h.observations.map(({ nativeId, status }) => [nativeId, status])).toEqual([
      ["worker", "running"], ["worker", "completed"],
    ]);
  } finally {
    await adapter.close();
  }
});

test.each(["codex:child:worker", "codex:original-spawn"])("a v1 wait reuses the persisted card %s after resume", async (item) => {
  const h = harness("child-card-resume");
  const saved: RecordBody = {
    kind: "subagent", item, run: "original-run", status: "pending", ts: 1,
    native: { provider: "codex", thread: "thread-fixture" },
    data: { origin: "native", nativeChild: "worker", parent: "thread-fixture", title: "Inspect the fixture", model: "child-model",
      ...(item === "codex:original-spawn" && { tool: "spawnAgent", nativeChildren: ["worker"] }) },
  };
  const adapter = await openCodexAdapter({ ...h, resume: "thread-fixture", sink: {
    ...h.sink, subagentRecord: (session, child) => session === saved.native!.thread && child === "worker" ? saved : undefined,
  } });
  try {
    const { run, done } = await start(adapter);
    expect(await done).toEqual({ run, status: "completed" });
    const children = h.records.filter(record => record.kind === "subagent");
    expect(children).toMatchObject([{
      item: saved.item, run: saved.run, status: "completed", native: { item: "wait" },
      data: { nativeChild: "worker", title: "Inspect the fixture", model: "child-model", result: "Fixture result" },
    }]);
    expect(children[0]?.data.nativeChildren).toBeUndefined();
    expect(h.observations.map(({ nativeId, status }) => [nativeId, status])).toEqual([["worker", "completed"]]);
  } finally {
    await adapter.close();
  }
});

test("a v1 result preserves notFound only for a worker this session already observed", async () => {
  const h = harness("child-card-not-found");
  const adapter = await openCodexAdapter(h);
  try {
    const { run, done } = await start(adapter);
    expect(await done).toEqual({ run, status: "completed" });
    const children = h.records.filter(record => record.kind === "subagent");
    expect(children.map(record => record.item)).toEqual(["codex:child:worker", "codex:child:worker"]);
    expect(children.at(-1)?.data.agentsStates).toEqual({ worker: { status: "notFound" } });
    expect(h.observations.map(observation => observation.nativeId)).toEqual(["worker"]);
  } finally {
    await adapter.close();
  }
});

test("an update during the pre-resume account read prevents opening a thread owned by the old account", async () => {
  const h = harness("account-resume-switch");
  const account = accountId("codex", codexAccountKey("fixture-user", "fixture-account"));
  await expect(openCodexAdapter({ ...h, resume: "thread-fixture",
    expectedSession: { account, state: codexLaunch(h).key },
  }).then(adapter => adapter.close())).rejects.toThrow("Native session not found");
});

test("child progress follows per-agent evidence and skips uncorrelated command exits", async () => {
  const h = harness("progress");
  const adapter = await openCodexAdapter(h);
  try {
    const { run, done } = await start(adapter);
    expect(await done).toEqual({ run, status: "completed" });
    expect(h.observations.map(({ type, nativeId, status }) => [type, nativeId, status])).toEqual([
      ["subagent", "a", "pending"], ["subagent", "b", "pending"],
      ["subagent", "a", "running"], ["subagent", "b", "failed"],
      ["subagent", "a", "running"], ["subagent", "a", "completed"],
    ]);
    expect(h.observations.every(event => event.run === run && event.session === adapter.nativeThreadId &&
      event.generation === adapter.runtimeGen)).toBe(true);
    expect(JSON.stringify(h.observations)).not.toContain("fixture content");
    const children = new Map(h.records.filter(record => record.kind === "subagent").map(record => [record.item, record]));
    expect([...children.keys()]).toEqual(["codex:child:a", "codex:child:b"]);
    expect(children.get("codex:child:a")).toMatchObject({ run, status: "completed", data: {
      nativeChild: "a", title: "Inspect the fixture", result: "fixture content",
      model: "child-model", reasoningEffort: "low", agentsStates: { a: { status: "completed" } },
    } });
    expect(children.get("codex:child:b")).toMatchObject({ run, status: "failed", data: {
      nativeChild: "b", title: "Inspect the fixture", result: "fixture error",
    } });
  } finally {
    await adapter.close();
  }
});

test("Codex billing evidence from the same RPC connection is required before turn/start", async () => {
  const h = harness("settings");
  let verified = false;
  const adapter = await openCodexAdapter({
    ...h,
    authorizeBilling: evidence => {
      expect(evidence).toMatchObject({ provider: "fixture-override" });
      verified = true;
      return false;
    },
    attestBilling: async ({ rpc, cwd, thread, model, operation }) => {
      expect(cwd).toBe(h.cwd);
      expect(thread).toBe("thread-fixture");
      expect(model).toBe("fixture-model");
      expect(operation).toBe("start");
      await rpc.request("config/read", { cwd, includeLayers: false });
      return {
        mode: "subscription", account: accountId("codex", "fixture"),
        provider: "fixture-override", endpoint: "https://provider.example.test",
      };
    },
  });
  try {
    expect(await adapter.startRun({ run: "run_fixture", trigger: "user", delivery: "new", message: message(),
      settings: { model: "fixture-model", effort: null, fast: false },
    })).toMatchObject({ ok: false, code: "runtime_unavailable" });
    expect(verified).toBe(true);
    expect(h.records).toHaveLength(0);
  } finally {
    await adapter.close();
  }
});

test("interrupting a turn during Codex billing verification makes the steer stale", async () => {
  const h = harness("steer");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const adapter = await openCodexAdapter({
    ...h,
    authorizeBilling: () => true,
    attestBilling: async ({ operation }) => {
      if (operation === "steer") {
        entered.resolve();
        await release.promise;
      }
      return { mode: "subscription", account: accountId("codex", "fixture"),
        provider: "openai", endpoint: "https://chatgpt.com/backend-api/codex" };
    },
  });
  try {
    const { run, done } = await start(adapter);
    const steering = adapter.steer({ message: message("stale-billing-steer"), expectedRun: run });
    await entered.promise;
    expect(await adapter.interrupt({ run })).toEqual({ ok: true });
    await done;
    release.resolve();
    expect(await steering).toEqual({ ok: false, code: "stale_run" });
    expect(h.records.some(row => row.item === "stale-billing-steer")).toBe(false);
  } finally {
    release.resolve();
    await adapter.close();
  }
});

test.each([
  ["rejected-start", "refused"],
  ["unconfirmed-start", "unknown"],
  ["lost-start-result", "accepted"],
] as const)("reports the delivery of a receipt-required turn (%s)", async (scenario, delivery) => {
  const h = harness(scenario);
  const adapter = await openCodexAdapter(h);
  try {
    const result = await adapter.startRun({
      run: "run-delivery", trigger: "user", delivery: "new", requireNativeReceipt: true, message: message(),
    });
    expect(result.delivery).toBe(delivery);
    expect(new Set(h.records.filter(record => record.kind === "user_message").map(record => record.item)).size).toBe(delivery === "accepted" ? 1 : 0);
  } finally {
    await adapter.close();
  }
});

test("exposes 5-min default idleReleaseMs (configurable) and resumes cleanly after idle close", async () => {
  expect(CODEX_IDLE_RELEASE_MS).toBe(5 * 60_000);
  const h = harness("writer-close-first");
  const first = await openCodexAdapter(h);
  try {
    expect(first.idleReleaseMs).toBe(5 * 60_000);
    const nativeId = first.nativeThreadId;
    expect(nativeId).toBeTruthy();
    expect((await (await start(first, message("idle-1", "first"))).done).status).toBe("completed");
    await first.close();
    expect(first.isClosed).toBe(true);

    const resumed = await openCodexAdapter({
      ...harness("resume"), resume: nativeId!, runtimeGen: "generation-resumed", idleReleaseMs: 1_500,
    });
    try {
      expect(resumed.idleReleaseMs).toBe(1_500);
      expect(resumed.nativeThreadId).toBe(nativeId);
      expect((await (await start(resumed, message("idle-2", "second"))).done).status).toBe("completed");
    } finally {
      await resumed.close();
    }
  } finally {
    await first.close();
  }
});
