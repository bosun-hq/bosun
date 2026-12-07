import { expect, test } from "bun:test";
import { dlopen } from "bun:ffi";
import { spawn as spawnNode } from "node:child_process";
import { chmodSync, closeSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { openClaudeAdapter } from "./adapters/claude/adapter.ts";
import { fakeQueryFn, sdk } from "./adapters/claude/fake-query.ts";
import { AppServer, CodexAdapterError } from "./adapters/codex/rpc.ts";
import { openCodexAdapter } from "./adapters/codex/index.ts";
import { openPeer } from "./adapters/dsh/launch.ts";
import { runArgv } from "./exec.ts";
import { projectLaunch, spawnNodeProject, spawnProject } from "./project-spawn.ts";
import { runBoundedGh } from "./prs/github.ts";
import { spawnLocalPty } from "./terminal/process.ts";

function projectCwdCalls(file: string, body: string): number {
  const source = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true);
  type Source = "bun" | "node" | "runner";
  const functions = new Map<string, { source: Source; name: string }>();
  const namespaces = new Map<string, Source>([["Bun", "bun"]]);
  for (const declaration of source.statements) {
    if (!ts.isImportDeclaration(declaration) || !ts.isStringLiteral(declaration.moduleSpecifier)) continue;
    const module = declaration.moduleSpecifier.text;
    const kind = module === "bun" ? "bun" : /^(?:node:)?child_process$/.test(module) ? "node"
      : /(?:^|\/)exec(?:\.ts)?$/.test(module) ? "runner" : undefined;
    if (!kind) continue;
    const bindings = declaration.importClause?.namedBindings;
    if (declaration.importClause?.name) namespaces.set(declaration.importClause.name.text, kind);
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, kind);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        functions.set(binding.name.text, { source: kind, name: (binding.propertyName ?? binding.name).text });
      }
    }
  }
  const identify = (callee: ts.Expression) => {
    if (ts.isIdentifier(callee)) return functions.get(callee.text);
    if ((!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) ||
        !ts.isIdentifier(callee.expression)) return;
    const kind = namespaces.get(callee.expression.text);
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text
      : ts.isStringLiteral(callee.argumentExpression) ? callee.argumentExpression.text : undefined;
    if (kind && name) return { source: kind, name };
  };
  function canSetProjectCwd(options: ts.Expression): boolean {
    if (ts.isParenthesizedExpression(options) || ts.isAsExpression(options) || ts.isSatisfiesExpression(options)) {
      return canSetProjectCwd(options.expression);
    }
    if (ts.isConditionalExpression(options)) return canSetProjectCwd(options.whenTrue) || canSetProjectCwd(options.whenFalse);
    if (ts.isBinaryExpression(options) && options.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return canSetProjectCwd(options.right);
    }
    if (ts.isArrayLiteralExpression(options) || ts.isStringLiteral(options) || options.kind === ts.SyntaxKind.NullKeyword) return false;
    // A named options object or unknown spread could include a cwd; require an explicit exception.
    if (!ts.isObjectLiteralExpression(options)) return true;
    return options.properties.some(property => {
      if (ts.isSpreadAssignment(property)) return canSetProjectCwd(property.expression);
      if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) return false;
      const { name } = property;
      if (ts.isComputedPropertyName(name)) return true;
      return (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === "cwd" &&
        !(ts.isPropertyAssignment(property) && ts.isStringLiteral(property.initializer) && property.initializer.text === "/");
    });
  }
  let found = 0;
  const walk = (node: ts.Node) => {
    if (ts.isTaggedTemplateExpression(node)) {
      const target = identify(node.tag);
      if (target?.source === "bun" && target.name === "$") found++;
    }
    if (ts.isCallExpression(node)) {
      const target = identify(node.expression);
      let options: ts.Expression | undefined;
      if (target?.source === "bun" && (target.name === "spawn" || target.name === "spawnSync")) {
        options = node.arguments[1] ?? node.arguments[0];
      } else if (target?.source === "node") {
        if (["spawn", "spawnSync", "execFile", "execFileSync", "fork"].includes(target.name)) {
          options = node.arguments[2] ?? node.arguments[1];
        } else if (target.name === "exec" || target.name === "execSync") options = node.arguments[1];
      } else if (target?.source === "runner" && target.name === "runArgv") {
        options = node.arguments[1];
      }
      if (target?.source === "bun" && target.name === "$" || options && canSetProjectCwd(options)) found++;
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return found;
}

test("spawn guard sees Node, Bun and shared runner aliases with project cwd or spread options", () => {
  expect(projectCwdCalls("fixture.ts", `
    import {spawn as launch, execFile, execSync, fork} from "node:child_process";
    import * as childProcess from "node:child_process";
    import {spawn as bunSpawn, $ as shell} from "bun";
    import {runArgv as run} from "./exec.ts";
    launch(argv[0], argv.slice(1), {...options});
    childProcess.spawnSync(argv[0], [], {...(cwd && {cwd})});
    execFile(argv[0], {cwd: "/fixture"});
    execSync("git status", {cwd});
    fork("worker.ts", [], {cwd});
    Bun.spawn({cmd: argv, ...options});
    bunSpawn(argv, {cwd});
    Bun.$\`git status\`.cwd(cwd);
    shell\`git status\`.cwd(cwd);
    run(argv, {cwd: "/fixture"});
    Bun.spawn(argv, {cwd: "/"});
    fork("worker.ts", {cwd: "/"});
    run(argv, {cwd: "/"});
    run(argv, {timeoutMs: 2000});
  `)).toBe(10);
});

test("daemon spawn sites with a possible project cwd are confined to project-spawn", async () => {
  const accepted: Record<string, number> = {
    "project-spawn.ts": 4,
  };
  const violations: string[] = [];
  for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: import.meta.dir })) {
    if (file.includes(".test.") || /(^|\/)(fake[^/]*|testing|testkit\.ts)(\/|$)/.test(file)) continue;
    const count = projectCwdCalls(file, await Bun.file(join(import.meta.dir, file)).text());
    if (count !== (accepted[file] ?? 0)) violations.push(`${file}: ${count}`);
  }
  expect(violations).toEqual([]);
});

test("background launches cap siblings and count a timed-out child", async () => {
  const logs: string[] = [];
  const background = { root: "/fixture/checkout", log: (line: string) => logs.push(line) };
  const first = runArgv([process.execPath, "-e", "await Bun.sleep(10_000)"], { cwd: "/", timeoutMs: 100, background });
  expect(await runArgv(["/bin/pwd"], { cwd: "/", background })).toMatchObject({ deferred: true, timedOut: false });
  expect(await first).toMatchObject({ exitCode: null, timedOut: true });
  expect(logs).toEqual([
    expect.stringMatching(/^project child deferred active=1 queued=0 total=\d+$/),
    expect.stringMatching(/^project child timed out active=1 total=\d+$/),
  ]);
});

test("four blocked children retain their slots while the remaining slot serves the queue in order", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-git-queue-")));
  try {
    const fifos = Array.from({ length: 4 }, (_, index) => join(root, String(index)));
    expect(Bun.spawnSync(["mkfifo", ...fifos]).exitCode).toBe(0);
    const module = new URL("./exec.ts", import.meta.url).href;
    const child = Bun.spawn([process.execPath, "-e", `
      import { constants, openSync, closeSync } from "node:fs";
      import { runArgv } from ${JSON.stringify(module)};
      const fifos = ${JSON.stringify(fifos)};
      const killed = new Set();
      const kill = process.kill.bind(process);
      // The readers really block in open. Simulate a kernel that queues
      // SIGKILL until those readers are allowed to return.
      process.kill = (pid, signal) => {
        if (pid < 0 && signal === "SIGKILL") { killed.add(pid); return true; }
        return kill(pid, signal);
      };
      const options = (root, queue = false) => ({ cwd: "/", background: { root, queue, log: () => {} } });
      try {
        const blocked = await Promise.all(fifos.map(path => runArgv([
          process.execPath, "-e", "require('node:fs').openSync(Bun.argv.at(-1), 'r')", path,
        ], { ...options(path), timeoutMs: 120 })));
        const held = await runArgv(["/bin/pwd"], options(fifos[0]));
        const completed = [];
        await Promise.all(["fifth", "sixth", "seventh"].map((name, index) =>
          runArgv([process.execPath, "-e", index ? "" : "await Bun.sleep(80)"], options(name, true))
            .then(result => { if (result.exitCode === 0) completed.push(name); })));
        for (const path of fifos) {
          closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
        }
        let recovered;
        for (let attempt = 0; attempt < 40; attempt++) {
          recovered = await runArgv(["/bin/pwd"], options(fifos[0]));
          if (!recovered.deferred) break;
          await Bun.sleep(10);
        }
        console.log(JSON.stringify({
          blocked: blocked.filter(result => result.timedOut).length, killed: killed.size,
          held: held.deferred === true, completed, recovered: recovered.exitCode === 0,
        }));
      } finally {
        for (const pid of killed) try { kill(pid, "SIGKILL"); } catch {}
      }
    `], { stdout: "pipe", stderr: "ignore" });
    expect(await new Response(child.stdout).json()).toEqual({
      blocked: 4, killed: 4, held: true, completed: ["fifth", "sixth", "seventh"], recovered: true,
    });
    expect(await child.exited).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux" || !Bun.which("cc") || !Bun.which("git"))(
  "native cwd setup blocks direct spawn but git -C returns while Git still waits", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-native-launch-")));
    const checkout = join(root, "checkout");
    mkdirSync(checkout);
    expect(Bun.spawnSync(["git", "init", "-q", checkout]).exitCode).toBe(0);
    const caller = join(root, "caller.ts");
    const shim = join(root, "shim.so");
    const source = join(root, "shim.c");
    const helper = new URL("./projects/git.ts", import.meta.url).href;
    try {
      await Bun.write(source, `
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static void block(const char *path) {
  const char *target = getenv("FIXTURE_CHECKOUT");
  if (!target || strcmp(path, target)) return;
  int fd = open(getenv("FIXTURE_ENTERED"), O_CREAT | O_WRONLY, 0600);
  if (fd >= 0) close(fd);
  for (int i = 0; i < 1000 && access(getenv("FIXTURE_RELEASE"), F_OK); i++) usleep(10000);
}
int chdir(const char *path) {
  block(path);
  return ((int (*)(const char *))dlsym(RTLD_NEXT, "chdir"))(path);
}
int posix_spawn_file_actions_addchdir_np(posix_spawn_file_actions_t *actions, const char *path) {
  block(path);
  return ((int (*)(posix_spawn_file_actions_t *, const char *))
    dlsym(RTLD_NEXT, "posix_spawn_file_actions_addchdir_np"))(actions, path);
}
`);
      expect(Bun.spawnSync(["cc", "-shared", "-fPIC", "-o", shim, source, "-ldl"]).exitCode).toBe(0);
      await Bun.write(caller, `
import { projectGit } from ${JSON.stringify(helper)};
const cwd = process.env.FIXTURE_CHECKOUT;
const args = ["rev-parse", "--show-toplevel"];
const options = process.argv[2] === "direct" ? {cmd: ["git", ...args], cwd} : {cmd: projectGit(cwd, args), cwd: "/"};
const child = Bun.spawn({...options, stdout: "pipe"});
await Bun.write(process.env.FIXTURE_RETURNED, "");
const output = await new Response(child.stdout).text();
process.exit(await child.exited === 0 && output.trim() === cwd ? 0 : 1);
`);
      for (const mode of ["direct", "helper"]) {
        const base = join(root, mode);
        const entered = base + ".entered";
        const release = base + ".release";
        const returned = base + ".returned";
        const parent = Bun.spawn([process.execPath, caller, mode], {
          env: { LD_PRELOAD: shim, FIXTURE_CHECKOUT: checkout, FIXTURE_ENTERED: entered, FIXTURE_RELEASE: release, FIXTURE_RETURNED: returned },
          stdin: "ignore", stdout: "ignore", stderr: "ignore",
        });
        try {
          for (let i = 0; !existsSync(entered) && i < 300; i++) await Bun.sleep(10);
          expect(existsSync(entered)).toBe(true);
          if (mode === "helper") {
            for (let i = 0; !existsSync(returned) && i < 100; i++) await Bun.sleep(10);
          }
          expect(existsSync(returned)).toBe(mode === "helper");
        } finally { await Bun.write(release, ""); }
        expect(await parent.exited).toBe(0);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 15_000,
);

test("the watchdog logs while the daemon event loop is still blocked", async () => {
  const entry = JSON.stringify(new URL("./event-loop-watchdog.ts", import.meta.url).href);
  const child = Bun.spawn([process.execPath, "-e", `
    import { startEventLoopWatchdog, watchSynchronousPhase } from ${entry};
    const stop = startEventLoopWatchdog(100);
    await Bun.sleep(250);
    process.stdout.write("blocking\\n");
    watchSynchronousPhase("child_spawn", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400));
    await Bun.sleep(100);
    process.stdout.write("recovered\\n");
    stop();
  `], { stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(output).toMatch(/^blocking\n[^\n]*main event loop stalled threshold_ms=100 phase=child_spawn\n[^\n]*main event loop slow phase=child_spawn duration_ms=\d+\n[^\n]*main event loop recovered duration_ms=\d+\nrecovered\n$/);
});

test("watchdog startup failures leave the daemon free to start and fail the packaging check", async () => {
  const entry = JSON.stringify(new URL("./event-loop-watchdog.ts", import.meta.url).href);
  const child = Bun.spawn([process.execPath, "-e", `
    import { checkEventLoopWatchdog, startEventLoopWatchdog } from ${entry};
    globalThis.Worker = class { constructor() { throw new Error("fixture unavailable"); } };
    startEventLoopWatchdog()();
    await checkEventLoopWatchdog().then(() => process.exit(1), () => {});
    console.log("continued");
  `], { stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(output).toMatch(/event loop watchdog unavailable\ncontinued\n$/);
});


test("project spawn preserves executable lookup, argv, cwd, environment, PID, detached PGID, and FD_CLOEXEC", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-exec-")));
  const script = join(root, "inspect.ts");
  try {
    await Bun.write(script, "console.log(JSON.stringify([process.cwd(), process.env, process.pid, Bun.argv.at(-2), Bun.argv.at(-1)]));");
    const child = spawnProject({
      cmd: [process.execPath, "--no-env-file", script, "--dash-arg", "exact argument"],
      cwd: root, env: { SYNTHETIC_TOKEN: "fixture", PWD: "/logical" }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    await child.launched;
    const stdout = await new Response(child.stdout).json();
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toEqual([root, { SYNTHETIC_TOKEN: "fixture", PWD: "/logical" }, child.pid, "--dash-arg", "exact argument"]);

    // Verify PATH lookup and non-leaked status fd 3 (closed via FD_CLOEXEC on execve).
    const fdCheck = await runArgv(["/bin/sh", "-c", "pwd -P; exec 3>&- 2>/dev/null || true; (test -e /dev/fd/3 && echo LEAKED || echo CLOSED)"], {
      cwd: root, env: { PATH: "/usr/bin:/bin" },
    });
    expect(fdCheck.exitCode).toBe(0);
    expect(fdCheck.stdout.trim().split("\n")).toEqual([root, "CLOSED"]);

    const pathResult = await runArgv(["pwd", "-P"], { cwd: root, env: { PATH: "/usr/bin:/bin" } });
    expect(pathResult.exitCode).toBe(0);
    expect(pathResult.stdout.trim()).toBe(root);

    // Verify detached process-group leadership is preserved across execve.
    const detached = spawnProject({
      cmd: ["/bin/sh", "-c", "ps -o pid=,pgid= -p $$"],
      cwd: root, env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true,
    });
    await detached.launched;
    const [pidText, pgidText] = (await new Response(detached.stdout).text()).trim().split(/\s+/);
    expect(await detached.exited).toBe(0);
    expect(Number(pidText)).toBe(detached.pid);
    expect(Number(pgidText)).toBe(detached.pid);

    // Verify projectLaunch puts `--` before caller-controlled command/arguments and never invokes a shell.
    const spec = projectLaunch(["--weird-cmd", "; echo pwn"], root, "/usr/bin:/bin", 3);
    expect(spec.cwd).toBe("/");
    expect(spec.argv.slice(-3)).toEqual(["--", "--weird-cmd", "; echo pwn"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "project exec restores blocking stdout for a native writer", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-blocking-stdout-")));
    const fd = openSync("/dev/null", fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
    const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
    });
    try {
      const flags = () => libc.symbols.fcntl(fd, 3, 0); // F_GETFL
      expect(flags() & fsConstants.O_NONBLOCK).toBe(fsConstants.O_NONBLOCK);
      const child = spawnProject({ cmd: ["/usr/bin/true"], cwd: root, stdout: fd, blockingStdout: true });
      await child.launched;
      expect(await child.exited).toBe(0);
      expect(flags() & fsConstants.O_NONBLOCK).toBe(0);
    } finally {
      libc.close();
      closeSync(fd);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf((process.platform !== "darwin" && process.platform !== "linux") || !Bun.which("cc"))(
  "exec wrapper matches direct launch SIGPIPE, SIGXFSZ, and POSIX signal dispositions", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-signals-")));
    const source = join(root, "probe.c");
    const binary = join(root, "probe");
    try {
      await Bun.write(source, `
#include <signal.h>
#include <stdio.h>
int main(void) {
  for (int s = 1; s < 32; s++) {
    if (s == SIGKILL || s == SIGSTOP) continue;
    struct sigaction sa;
    if (sigaction(s, NULL, &sa) == 0) {
      if (sa.sa_handler == SIG_IGN) printf("IGN:%d\\n", s);
      else if (sa.sa_handler != SIG_DFL) printf("CUSTOM:%d\\n", s);
    }
  }
  sigset_t mask;
  if (sigprocmask(SIG_SETMASK, NULL, &mask) == 0) {
    for (int s = 1; s < 32; s++) {
      if (sigismember(&mask, s)) printf("BLOCKED:%d\\n", s);
    }
  }
  puts("OK");
  return 0;
}
`);
      expect(Bun.spawnSync(["cc", "-o", binary, source]).exitCode).toBe(0);

      const directBun = Bun.spawn([binary], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const directBunOut = await new Response(directBun.stdout).text();
      expect(await directBun.exited).toBe(0);
      expect(directBunOut.trim()).toBe("OK");

      const wrappedBun = spawnProject({ cmd: [binary], cwd: root, stdout: "pipe", stderr: "pipe" });
      await wrappedBun.launched;
      const wrappedBunOut = await new Response(wrappedBun.stdout).text();
      const wrappedBunErr = await new Response(wrappedBun.stderr).text();
      expect(await wrappedBun.exited).toBe(0);
      expect(wrappedBunErr).toBe("");
      expect(wrappedBunOut).toBe(directBunOut);

      const readNode = (child: ReturnType<typeof spawnNode>) => new Promise<{ out: string; code: number | null }>(
        (resolve, reject) => {
          let out = "";
          child.stdout?.on("data", chunk => { out += String(chunk); });
          child.once("error", reject);
          child.once("close", code => resolve({ out, code }));
        },
      );
      const directNode = await readNode(spawnNode(binary, [], { cwd: root, stdio: ["ignore", "pipe", "pipe"] }));
      const wrappedNode = await readNode(spawnNodeProject(binary, [], { cwd: root, stdio: ["ignore", "pipe", "pipe"] }));
      expect(directNode).toEqual({ out: "OK\n", code: 0 });
      expect(wrappedNode).toEqual(directNode);

      // Confirm PTY child also receives default SIGPIPE/SIGXFSZ dispositions.
      let ptyOut = "";
      const decoder = new TextDecoder();
      const pty = spawnLocalPty([binary], root, { PATH: "/usr/bin:/bin", TERM: "xterm-256color" }, {
        cols: 80, rows: 24,
        onData(bytes) { ptyOut += decoder.decode(bytes, { stream: true }); return true; },
      });
      try {
        expect(await pty.exited).toEqual({ code: 0, signal: null });
        expect(ptyOut.replace(/\r\n/g, "\n").trim()).toBe("OK");
      } finally {
        await pty.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("missing or invalid cwd and missing executables preserve native spawn refusals", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-spawn-refusal-")));
  const missingDir = join(root, "does-not-exist");
  const regularFile = join(root, "not-a-directory");
  const unreadableDir = join(root, "unreadable");
  const nonExecutable = join(root, "non-executable");
  const missingBinary = join(root, "missing-binary");
  const isRoot = process.getuid?.() === 0;
  try {
    writeFileSync(regularFile, "fixture");
    mkdirSync(unreadableDir, { mode: 0o000 });
    writeFileSync(nonExecutable, "#!/bin/sh\necho ok\n", { mode: 0o644 });

    const cases: { name: string; cmd: string[]; cwd: string; expected: string; detached?: boolean }[] = [
      { name: "missing cwd", cmd: ["/bin/pwd"], cwd: missingDir, expected: "ENOENT" },
      { name: "non-directory cwd", cmd: ["/bin/pwd"], cwd: regularFile, expected: "ENOTDIR" },
      ...(!isRoot ? [{ name: "unreadable cwd", cmd: ["/bin/pwd"], cwd: unreadableDir, expected: "EACCES" }] : []),
      { name: "missing absolute executable", cmd: [missingBinary], cwd: root, expected: "ENOENT" },
      { name: "missing absolute executable detached", cmd: [missingBinary], cwd: root, expected: "ENOENT", detached: true },
      { name: "missing PATH executable", cmd: ["bosun-definitely-missing-cmd-xyz"], cwd: root, expected: "ENOENT" },
      { name: "missing PATH executable detached", cmd: ["bosun-definitely-missing-cmd-xyz"], cwd: root, expected: "ENOENT", detached: true },
      { name: "non-executable binary", cmd: [nonExecutable], cwd: root, expected: "EACCES" },
    ];

    for (const item of cases) {
      // 1. Direct Bun.spawn control
      let directCode: string | undefined;
      try {
        Bun.spawn(item.cmd, { cwd: item.cwd, env: { PATH: "/usr/bin:/bin" }, ...(item.detached && { detached: true }) });
      } catch (error) {
        directCode = (error as NodeJS.ErrnoException).code;
      }
      expect(directCode, `${item.name} direct Bun.spawn`).toBe(item.expected);

      // 2. spawnProject preserves native errno without leaking ExperimentalWarning to stderr
      const proc = spawnProject({
        cmd: item.cmd, cwd: item.cwd, env: { PATH: "/usr/bin:/bin" },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
        ...(item.detached && { detached: true }),
      });
      let wrappedError: NodeJS.ErrnoException | undefined;
      try {
        await proc.launched;
      } catch (error) {
        wrappedError = error as NodeJS.ErrnoException;
      }
      const stderr = await new Response(proc.stderr).text();
      await proc.exited;
      expect(wrappedError?.code, `${item.name} spawnProject`).toBe(item.expected);
      expect(wrappedError?.syscall, `${item.name} spawnProject syscall`).toBe("spawn");
      expect(wrappedError?.errno, `${item.name} spawnProject errno`).toBe(-(constants.errno as Record<string, number>)[item.expected]!);
      expect(stderr, `${item.name} stderr`).toBe("");

      // 3. runArgv returns exitCode: null with diagnostic stderr (never silent 126/127)
      const execResult = await runArgv(item.cmd, { cwd: item.cwd, env: { PATH: "/usr/bin:/bin" } });
      expect(execResult.exitCode, `${item.name} runArgv exitCode`).toBeNull();
      expect(execResult.timedOut, `${item.name} runArgv timedOut`).toBe(false);
      expect(execResult.stderr, `${item.name} runArgv stderr`).toContain(item.expected);

      // 4. runBoundedGh rejects with native errno (preserves checkout gh_missing detection)
      let ghCode: string | undefined;
      try {
        await runBoundedGh(item.cmd, { PATH: "/usr/bin:/bin" }, 4096, 2_000, item.cwd);
      } catch (error) {
        ghCode = (error as NodeJS.ErrnoException).code;
      }
      expect(ghCode, `${item.name} runBoundedGh`).toBe(item.expected);

      // 5. spawnNodeProject emits native error event and suppresses fake 126/127 exit
      const nodeResult = await new Promise<{ error?: NodeJS.ErrnoException; exited: boolean }>(resolve => {
        let exited = false;
        const child = spawnNodeProject(item.cmd[0]!, item.cmd.slice(1), {
          cwd: item.cwd, env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"],
        });
        child.once("exit", () => { exited = true; });
        child.once("error", error => {
          setTimeout(() => resolve({ error: error as NodeJS.ErrnoException, exited }), 30);
        });
      });
      expect(nodeResult.error?.code, `${item.name} spawnNodeProject`).toBe(item.expected);
      expect(nodeResult.error?.syscall, `${item.name} spawnNodeProject syscall`).toBe("spawn");
      expect(nodeResult.exited, `${item.name} spawnNodeProject suppressed fake exit`).toBe(false);
    }

    // 6. DSH openPeer preserves native ENOENT refusal and cleans up its temporary patch dir
    await expect(openPeer({
      binary: missingBinary, cwd: root, env: { PATH: "/usr/bin:/bin" }, onMessage: () => {}, onExit: () => {},
    })).rejects.toMatchObject({ code: "ENOENT" });
    await expect(openPeer({
      binary: "/bin/true", cwd: missingDir, env: { PATH: "/usr/bin:/bin" }, onMessage: () => {}, onExit: () => {},
    })).rejects.toMatchObject({ code: "ENOENT" });

    // 7. Local PTY rejects missing cwd cleanly without signaling readiness
    const pty = spawnLocalPty(["/bin/pwd"], missingDir, { PATH: "/usr/bin:/bin", TERM: "xterm-256color" }, {
      cols: 80, rows: 24, onData: () => true,
    });
    expect(await pty.ready).toBe(false);
    expect(await pty.exited).toEqual({ code: 1, signal: null });
  } finally {
    chmodSync(unreadableDir, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("Codex AppServer and adapter preserve runtime_unavailable on missing binary or invalid cwd", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-codex-refusal-")));
  const missingDir = join(root, "missing");
  const regularFile = join(root, "file");
  const unreadableDir = join(root, "unreadable");
  const missingBinary = join(root, "no-codex");
  const isRoot = process.getuid?.() === 0;
  try {
    writeFileSync(regularFile, "fixture");
    mkdirSync(unreadableDir, { mode: 0o000 });

    const refusalCases: [string, string[], string][] = [
      ["missing absolute binary", [missingBinary, "app-server"], root],
      ["missing PATH binary", ["bosun-missing-codex-xyz", "app-server"], root],
      ["missing cwd", [process.execPath, "-e", "process.exit(0)"], missingDir],
      ["non-directory cwd", [process.execPath, "-e", "process.exit(0)"], regularFile],
      ...(!isRoot ? [["unreadable cwd", [process.execPath, "-e", "process.exit(0)"], unreadableDir] as [string, string[], string]] : []),
    ];

    for (const [label, argv, cwd] of refusalCases) {
      const server = new AppServer(argv, cwd, { PATH: "/usr/bin:/bin" }, () => {}, () => {});
      try {
        let caught: unknown;
        try {
          await server.initialize();
        } catch (error) {
          caught = error;
        }
        expect(caught, label).toBeInstanceOf(CodexAdapterError);
        expect(caught, label).toMatchObject({
          code: "runtime_unavailable",
          failure: { class: "runtime_unavailable", retryable: false },
        });
      } finally {
        await server.close(true);
      }
    }

    // End-to-end through openCodexAdapter with missing executable and with invalid cwd.
    const sink = { record: () => {}, frame: () => {} };
    for (const opts of [
      { executable: missingBinary, cwd: root },
      { executable: process.execPath, argv: [process.execPath, "-e", "process.exit(0)"], cwd: missingDir },
    ]) {
      await expect(openCodexAdapter({
        thread: "thr_codex_refusal",
        runtimeGen: "gen_refusal",
        env: { HOME: root, CODEX_HOME: join(root, "codex-home"), PATH: "/usr/bin:/bin" },
        sink,
        ...opts,
      })).rejects.toMatchObject({
        code: "runtime_unavailable",
        failure: { class: "runtime_unavailable", retryable: false },
      });
    }

    // A valid executable that exits after execve must still classify as runtime_disconnected (transport_error).
    const immediateExit = new AppServer(["/bin/sh", "-c", "exit 0"], root, { PATH: "/usr/bin:/bin" }, () => {}, () => {});
    try {
      await expect(immediateExit.initialize()).rejects.toMatchObject({
        code: "runtime_disconnected",
        failure: { class: "transport_error", retryable: true },
      });
    } finally {
      await immediateExit.close(true);
    }
  } finally {
    chmodSync(unreadableDir, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test.skipIf(process.platform !== "linux" || !Bun.which("cc"))(
  "native cwd setup blocks direct spawn but never blocks the project launch caller", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-native-project-launch-")));
    const checkout = join(root, "checkout");
    mkdirSync(checkout);
    const caller = join(root, "caller.ts");
    const shim = join(root, "shim.so");
    const source = join(root, "shim.c");
    const helper = new URL("./project-spawn.ts", import.meta.url).href;
    try {
      await Bun.write(source, `
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static void block(const char *path) {
  const char *target = getenv("FIXTURE_CHECKOUT");
  if (!target || strcmp(path, target)) return;
  int fd = open(getenv("FIXTURE_ENTERED"), O_CREAT | O_WRONLY, 0600);
  if (fd >= 0) close(fd);
  for (int i = 0; i < 1000 && access(getenv("FIXTURE_RELEASE"), F_OK); i++) usleep(10000);
}
int chdir(const char *path) {
  block(path);
  return ((int (*)(const char *))dlsym(RTLD_NEXT, "chdir"))(path);
}
int posix_spawn_file_actions_addchdir_np(posix_spawn_file_actions_t *actions, const char *path) {
  block(path);
  return ((int (*)(posix_spawn_file_actions_t *, const char *))
    dlsym(RTLD_NEXT, "posix_spawn_file_actions_addchdir_np"))(actions, path);
}
`);
      expect(Bun.spawnSync(["cc", "-shared", "-fPIC", "-o", shim, source, "-ldl"]).exitCode).toBe(0);
      await Bun.write(caller, `
import { spawnProject } from ${JSON.stringify(helper)};
const cwd = process.env.FIXTURE_CHECKOUT!;
const options = { cmd: ["/bin/pwd", "-P"], cwd, stdout: "pipe" as const };
const child = process.argv[2] === "direct" ? Bun.spawn(options) : spawnProject(options);
await Bun.write(process.env.FIXTURE_RETURNED!, "");
if ("launched" in child) await child.launched;
const output = await new Response(child.stdout).text();
process.exit(await child.exited === 0 && output.trim() === cwd ? 0 : 1);
`);
      for (const mode of ["direct", "helper"]) {
        const base = join(root, mode);
        const entered = base + ".entered";
        const release = base + ".release";
        const returned = base + ".returned";
        const parent = Bun.spawn([process.execPath, caller, mode], {
          env: { LD_PRELOAD: shim, FIXTURE_CHECKOUT: checkout, FIXTURE_ENTERED: entered, FIXTURE_RELEASE: release, FIXTURE_RETURNED: returned },
          stdin: "ignore", stdout: "ignore", stderr: "ignore",
        });
        try {
          for (let i = 0; !existsSync(entered) && i < 300; i++) await Bun.sleep(10);
          expect(existsSync(entered)).toBe(true);
          if (mode === "helper") {
            for (let i = 0; !existsSync(returned) && i < 100; i++) await Bun.sleep(10);
          }
          expect(existsSync(returned)).toBe(mode === "helper");
        } finally { await Bun.write(release, ""); }
        expect(await parent.exited).toBe(0);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 15_000,
);


test("Claude adapter wires child-side spawnClaudeCodeProcess for both default and developmentPorts launches", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-claude-spawn-")));
  try {
    for (const developmentPorts of [false, true]) {
      let spawnHook: ((opts: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal: AbortSignal }) => ReturnType<typeof spawnNodeProject>) | undefined;
      const seenPortLaunch: unknown[] = [];
      let adapterRef: Awaited<ReturnType<typeof openClaudeAdapter>> | undefined;
      const { fn: query } = fakeQueryFn(async (q) => {
        spawnHook = q.options.spawnClaudeCodeProcess as typeof spawnHook;
        await q.nextInput();
        // Exercise the real spawn hook against a live child in `root`.
        const proc = spawnHook!({
          command: "/bin/sh",
          args: ["-c", "pwd -P; read -r line"],
          cwd: root,
          env: { PATH: "/usr/bin:/bin" },
          signal: new AbortController().signal,
        });
        const out = await new Promise<string>((resolve, reject) => {
          proc.stdout!.once("data", chunk => resolve(String(chunk)));
          proc.once("error", reject);
        });
        expect(out.trim()).toBe(root);
        seenPortLaunch.push(adapterRef!.portLaunch);
        proc.stdin!.end("\n");
        await new Promise<void>(resolve => proc.once("exit", () => resolve()));
        // Also verify missing binary emits native ENOENT through the hook.
        const missingErr = await new Promise<NodeJS.ErrnoException>(resolve => {
          const bad = spawnHook!({
            command: join(root, "missing-claude"),
            args: [],
            cwd: root,
            env: { PATH: "/usr/bin:/bin" },
            signal: new AbortController().signal,
          });
          bad.once("error", error => resolve(error as NodeJS.ErrnoException));
        });
        expect(missingErr.code).toBe("ENOENT");
        expect(missingErr.syscall).toBe("spawn");
        q.emit(sdk.init("sess_spawn"), sdk.result({ session: "sess_spawn" }));
      });
      const adapter = adapterRef = await openClaudeAdapter({
        thread: "thr_claude_spawn",
        cwd: root,
        runtimeGen: "gen_claude_spawn",
        executable: "/fake/bin/claude",
        developmentPorts,
        query,
        sink: { record: () => {}, frame: () => {} },
      });
      try {
        const started = await adapter.startRun({
          run: "run_1", trigger: "user", delivery: "new",
          message: { item: "itm_1", text: "hi", origin: "user", from: "dev" },
        });
        if (!started.ok) throw new Error(started.code);
        expect((await started.done).status).toBe("completed");
        expect(spawnHook).toBeFunction();
        expect(seenPortLaunch).toHaveLength(1);
        if (developmentPorts) expect(seenPortLaunch[0]).toBeDefined();
        else expect(seenPortLaunch[0]).toBeUndefined();
      } finally {
        await adapter.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
