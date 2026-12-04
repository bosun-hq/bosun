import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TerminalSupervisor } from "./supervisor.ts";
import { isRunning, jobGroups, waitForShellExit, writeJobShell } from "./session-fixture.ts";

test.each(["legacy ready frame", "no ready frame"])(
  "a worker with %s is reaped and a compatible supervisor can start",
  async behavior => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-supervisor-startup-")));
    const failed = Promise.withResolvers<void>();
    const old = new TerminalSupervisor(home, () => {}, failed.resolve, [process.execPath, "-e", `
      import { slotLock } from ${JSON.stringify(join(import.meta.dir, "../enrollment.ts"))};
      import { bosunPaths } from ${JSON.stringify(join(import.meta.dir, "../config.ts"))};
      if (!slotLock(bosunPaths(process.argv[1]), "terminal")) process.exit(78);
      process.on("disconnect", () => {});
      if (${JSON.stringify(behavior)} === "legacy ready frame") process.send({ kind: "ready" });
      setTimeout(() => process.exit(79), 10_000);
    `]);
    let replacement: TerminalSupervisor | undefined;
    try {
      expect(await old.request({ kind: "discard", terminal: "fixture" })).toEqual({ kind: "unavailable" });
      expect(await old.ready()).toBe(false);
      await failed.promise;
      expect(await old.exited).toBe(137);
      replacement = new TerminalSupervisor(home, () => {}, () => {});
      expect(await replacement.ready()).toBe(true);
      expect(await replacement.request({ kind: "discard", terminal: "fixture" })).toEqual({ kind: "stale" });
    } finally {
      await old.stop();
      await replacement?.stop();
      rmSync(home, { recursive: true, force: true });
    }
  },
  12_000,
);

test("terminal supervisor keeps its lock after a daemon crash until both job groups exit", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-supervisor-")));
  const fixtureShell = writeJobShell(home);
  const parent = Bun.spawn([process.execPath, "-e", `
    import { TerminalSupervisor } from "./supervisor.ts";
    import { terminalDirectory } from "./cwd.ts";
    import { jobPids } from "./session-fixture.ts";

    const home = process.argv[1];
    const supervisor = new TerminalSupervisor(home, () => {}, () => {});
    if (!await supervisor.ready()) process.exit(77);
    const terminal = "fixture";
    const attachment = "fixture";
    const check = value => {
      if (value.kind !== "ok" && value.kind !== "range") process.exit(78);
      return value;
    };
    check(await supervisor.request({
      kind: "open", terminal, directory: terminalDirectory(home), cols: 80, rows: 24,
      fixtureAccount: { homedir: home, shell: process.argv[2], username: "fixture" },
    }));
    check(await supervisor.request({ kind: "attach", terminal, attachment, after: 0 }));
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = check(await supervisor.request({ kind: "read", terminal, attachment, after: 0, bytes: 8192 }));
      const pids = jobPids(new TextDecoder().decode(result.data));
      if (pids) {
        console.log(pids.join(" "));
        await supervisor.exited;
        break;
      }
      await Bun.sleep(20);
    }
    await supervisor.stop();
  `, home, fixtureShell], { cwd: import.meta.dir, env: {}, stdout: "pipe", stderr: "ignore" });

  let replacement: TerminalSupervisor | undefined;
  const reader = parent.stdout.getReader();
  try {
    const { value } = await reader.read();
    const pids = new TextDecoder().decode(value).trim().split(" ").map(Number);
    expect(pids).toHaveLength(3);
    expect(pids.map(isRunning)).toEqual([true, true, true]);
    expect(jobGroups(pids)).toEqual(pids);
    const start = performance.now();
    parent.kill("SIGKILL");
    await parent.exited;
    replacement = new TerminalSupervisor(home, () => {}, () => {});
    const ready = replacement.ready();
    await waitForShellExit(pids[0]!);
    expect(isRunning(pids[0]!)).toBe(false);
    expect(pids.slice(1).map(isRunning)).toEqual([true, true]);
    expect(await Promise.race([ready, Bun.sleep(250).then(() => false)])).toBe(false);
    expect(await ready).toBe(true);
    expect(pids.map(isRunning)).toEqual([false, false, false]);
    expect(performance.now() - start).toBeGreaterThanOrEqual(3900);
  } finally {
    reader.releaseLock();
    if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGTERM");
    await parent.exited;
    await replacement?.stop();
    rmSync(home, { recursive: true, force: true });
  }
}, 12_000);

test("terminal account lookup ignores inherited login environment", () => {
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { terminalAccount } from "./account.ts";
    const account = terminalAccount();
    if (account.shell === "/fixture/nonexistent" || account.homedir === "/fixture/home" ||
        account.username === "fixture" || !account.shell.startsWith("/") || !account.homedir.startsWith("/")) {
      process.exit(70);
    }
  `], {
    cwd: import.meta.dir,
    env: { SHELL: "/fixture/nonexistent", USER: "fixture", LOGNAME: "fixture", HOME: "/fixture/home" },
    stdout: "ignore", stderr: "ignore",
  });
  expect(child.exitCode).toBe(0);
});
