import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PTY_WRITE_BYTES, projectTerminalEnvironment, spawnLocalPty } from "./process.ts";
import { isRunning, jobGroups, jobPids, waitForShellExit, writeJobShell } from "./session-fixture.ts";

const env = { PATH: "/usr/bin:/bin", TERM: "xterm-256color" };

test("PTY passes byte input, reports resize and cwd, and delivers output before exit", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bosun-pty-")));
  const output: number[] = [];
  const pty = spawnLocalPty(
    ["/bin/sh", "-c", "test -t 0 && test -t 1 || exit 90; read -r line; pwd; stty size; printf '%s\\377' \"$line\"; exit 23"],
    cwd, env,
    { cols: 80, rows: 24, onData(bytes) { output.push(...bytes); return true; } },
  );

  try {
    expect(pty.resize(101, 37)).toBe(true);
    expect(pty.write(new Uint8Array(0))).toBe(true);
    expect(() => pty.write(new Uint8Array(MAX_PTY_WRITE_BYTES + 1))).toThrow(RangeError);
    expect(pty.write(new TextEncoder().encode("fixture\n"))).toBe(true);
    expect(await pty.exited).toEqual({ code: 23, signal: null });
    expect(new TextDecoder().decode(Uint8Array.from(output))).toContain(`${cwd}\r\n37 101\r\nfixture`);
    expect(output.at(-1)).toBe(255);
    expect(pty.resize(80, 24)).toBe(false);
  } finally {
    await pty.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("PTY queues a bounded burst while its child is slow and delivers each byte once", async () => {
  const ready = Promise.withResolvers<void>();
  const output: Buffer[] = [];
  let received = 0;
  const marker = Buffer.from("raw-ready\n");
  const size = 64 * 1024;
  const input = Buffer.from(Uint8Array.from({ length: size }, (_, i) => i % 256));
  const pty = spawnLocalPty([
    "/bin/sh", "-c", `stty raw -echo && printf 'raw-ready\\n' && sleep 0.2 && dd bs=1 count=${size} 2>/dev/null`,
  ], "/tmp", env, {
    cols: 91, rows: 33,
    onData(bytes) {
      output.push(Buffer.from(bytes));
      received += bytes.length;
      if (received >= marker.length) ready.resolve();
      return true;
    },
  });

  try {
    const deadline = AbortSignal.timeout(3000);
    const expired = new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
    });
    await Promise.race([ready.promise, expired]);
    for (let offset = 0; offset < input.length; offset += MAX_PTY_WRITE_BYTES) {
      expect(pty.write(input.subarray(offset, offset + MAX_PTY_WRITE_BYTES))).toBe(true);
    }
    expect(pty.write(Uint8Array.of(255))).toBe(false);
    expect(await Promise.race([pty.exited, expired])).toEqual({ code: 0, signal: null });
    expect(Buffer.concat(output)).toEqual(Buffer.concat([marker, input]));
  } finally {
    await pty.close();
  }
});

test("discarded PTY input and resize cannot run after new attachment actions", async () => {
  const ready = Promise.withResolvers<void>();
  const output: Buffer[] = [];
  const pty = spawnLocalPty([
    "/bin/sh", "-c", "stty raw -echo && printf '!'; dd bs=1 count=2 2>/dev/null; stty size",
  ], "/tmp", env, {
    cols: 91, rows: 33,
    onData(bytes) {
      output.push(Buffer.from(bytes));
      if (bytes.includes(33)) ready.resolve();
      return true;
    },
  });

  try {
    const deadline = AbortSignal.timeout(3000);
    const expired = new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
    });
    await Promise.race([ready.promise, expired]);
    expect(pty.write(Uint8Array.of(65))).toBe(true);
    expect(pty.write(Uint8Array.of(66))).toBe(true);
    expect(pty.resize(101, 37)).toBe(true);
    pty.clearQueuedActions();
    expect(pty.write(Uint8Array.of(67))).toBe(true);
    expect(await Promise.race([pty.exited, expired])).toEqual({ code: 0, signal: null });
    expect(Buffer.concat(output).toString()).toBe("!AC33 91\n");
  } finally {
    await pty.close();
  }
});

test("repeated close reaps an active shell and rejects subsequent input", async () => {
  const pty = spawnLocalPty(
    ["/bin/sh", "-c", "read -r line"], "/tmp", env,
    { cols: 80, rows: 24, onData: () => true },
  );
  expect(pty.close()).toBe(pty.close());
  expect((await pty.exited).signal).toBe("SIGHUP");
  expect(pty.write(Uint8Array.of(10))).toBe(false);
});

test("closing a reaped PTY leaves a separate live terminal untouched", async () => {
  const ended = spawnLocalPty(["/bin/sh", "-c", "exit 23"], "/tmp", env,
    { cols: 80, rows: 24, onData: () => true });
  let live: ReturnType<typeof spawnLocalPty> | undefined;
  const deadline = Promise.withResolvers<never>();
  const alarm = setTimeout(() => deadline.reject(new Error("PTY fixture did not complete")), 3_000);
  const beforeDeadline = <T>(event: Promise<T>) => Promise.race([event, deadline.promise]);
  try {
    const exit = await beforeDeadline(ended.exited);
    expect(exit).toEqual({ code: 23, signal: null });

    const ready = Promise.withResolvers<void>();
    const decoder = new TextDecoder();
    let output = "";
    live = spawnLocalPty(
      ["/bin/sh", "-c", "printf 'ready\\n'; IFS= read -r line && [ \"$line\" = 'still running' ] && printf 'shell acknowledged input\\n'"],
      "/tmp", env, {
        cols: 80, rows: 24,
        onData(bytes) {
          output += decoder.decode(bytes, { stream: true });
          if (output.includes("ready")) ready.resolve();
          return true;
        },
      },
    );
    await beforeDeadline(ready.promise);
    expect(await beforeDeadline(ended.close())).toEqual(exit);
    expect(await beforeDeadline(ended.close())).toEqual(exit);
    expect(live.write(new TextEncoder().encode("still running\n"))).toBe(true);
    expect(await beforeDeadline(live.exited)).toEqual({ code: 0, signal: null });
    expect(output).toContain("shell acknowledged input");
  } finally {
    clearTimeout(alarm);
    await Promise.all([ended.close(), live?.close()]);
  }
}, 10_000);

test("output backpressure closes the session", async () => {
  const pty = spawnLocalPty(
    ["/bin/sh", "-c", "printf fixture; read -r line"], "/tmp", env,
    { cols: 80, rows: 24, onData: () => false },
  );
  try {
    expect((await pty.exited).signal).toBe("SIGHUP");
  } finally {
    await pty.close();
  }
});

test("close escalates through HUP and TERM before killing an uncooperative shell", async () => {
  const ready = Promise.withResolvers<void>();
  const pty = spawnLocalPty(
    ["/bin/sh", "-c", "trap '' HUP TERM; printf ready; while :; do sleep 1; done"],
    "/tmp", env,
    { cols: 80, rows: 24, onData() { ready.resolve(); return true; } },
  );

  try {
    await ready.promise;
    const start = performance.now();
    const exit = pty.close();
    await pty.cleanupStarted;
    expect(performance.now() - start).toBeLessThan(2_000);
    expect((await exit).signal).toBe("SIGKILL");
    expect(performance.now() - start).toBeGreaterThanOrEqual(3900);
  } finally {
    await pty.close();
  }
}, 10000);

test("close escalates across foreground and background groups after the shell exits", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bosun-pty-jobs-")));
  const ready = Promise.withResolvers<[number, number, number]>();
  const decoder = new TextDecoder();
  const unrelated = Bun.spawn(["/bin/sleep", "20"], { stdout: "ignore", stderr: "ignore" });
  let output = "";
  const pty = spawnLocalPty([writeJobShell(cwd)], cwd, env, {
    cols: 80, rows: 24,
    onData(bytes) {
      output += decoder.decode(bytes, { stream: true });
      const pids = jobPids(output);
      if (pids) ready.resolve(pids);
      return true;
    },
  });

  try {
    const pids = await ready.promise;
    const groups = jobGroups(pids);
    expect(groups).toEqual(pids);
    expect(new Set(groups).size).toBe(3);

    const start = performance.now();
    const closed = pty.close();
    await waitForShellExit(pids[0]);
    expect(isRunning(pids[0])).toBe(false);
    expect(pids.slice(1).map(isRunning)).toEqual([true, true]);
    expect(await closed).toEqual({ code: null, signal: "SIGHUP" });
    expect(pids.map(isRunning)).toEqual([false, false, false]);
    expect(isRunning(unrelated.pid)).toBe(true);
    expect(performance.now() - start).toBeGreaterThanOrEqual(3900);
  } finally {
    unrelated.kill();
    await unrelated.exited;
    await pty.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10_000);

test("PTY rejects dimensions outside the supported range", () => {
  expect(() => spawnLocalPty(["/bin/sh"], "/tmp", env, {
    cols: 501, rows: 24, onData: () => true,
  })).toThrow(RangeError);
});

test("terminal environment has seven writer-controlled entries", () => {
  const account = { homedir: "/fixture/home", username: "fixture", shell: "/bin/sh" };
  const dirtyEnv = { BOSUN_TOKEN: "fixture", OPENAI_API_KEY: "fixture", PATH: "/fixture/bin" };
  const probe = Bun.spawnSync([process.execPath, "-e", `
    import { projectTerminalEnvironment } from "./process.ts";
    console.log(JSON.stringify(projectTerminalEnvironment(${JSON.stringify(account)}, "/fixture/project")));
  `], { cwd: import.meta.dir, env: dirtyEnv });

  expect(probe.exitCode).toBe(0);
  expect(JSON.parse(probe.stdout.toString())).toEqual({
    HOME: "/fixture/home",
    USER: "fixture",
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    PWD: "/fixture/project",
  });
});

test("the login child sees only the supplied environment even in a Bun project", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bosun-pty-env-")));
  writeFileSync(join(cwd, ".env"), "BOSUN_TEST_TOKEN=fixture\n");
  writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./missing-preload.ts"]\n');
  const expected = projectTerminalEnvironment({ homedir: cwd, username: "fixture", shell: "/bin/sh" }, cwd);
  let output = "";
  const decoder = new TextDecoder();
  const pty = spawnLocalPty(["/usr/bin/env"], cwd, expected, {
    cols: 80, rows: 24,
    onData(bytes) { output += decoder.decode(bytes, { stream: true }); return true; },
  });
  try {
    expect(await pty.exited).toEqual({ code: 0, signal: null });
    expect(output.trimEnd().split(/\r?\n/).sort()).toEqual(
      Object.entries(expected).map(([key, value]) => `${key}=${value}`).sort(),
    );
  } finally {
    await pty.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
