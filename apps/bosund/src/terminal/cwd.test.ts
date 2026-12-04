import { expect, test } from "bun:test";
import { constants, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bosunPaths } from "../config.ts";
import { addProject, FileProjectRegistry, projectsPath } from "../projects/index.ts";
import { folderProbeRoot } from "../projects/folder-probe.ts";
import { makeRepo } from "../projects/testkit.ts";
import { probeTerminalDirectory, terminalDirectory, terminalDirectoryName, verifyDirectoryName, verifyTerminalDirectory, withTerminalCwd } from "./cwd.ts";

test("folder probe roots are lexical and reserve a separate lane for Bosun state", () => {
  const root = (path: string) => folderProbeRoot(path, "/Users/fixture", "/Users/fixture/Desktop/bosun-state");
  expect(root("/Users/fixture/Desktop/one")).toBe(root("/Users/fixture/desktop/two"));
  expect(root("/Users/fixture/Desktop/bosun-state/worktrees")).toBe("state");
  expect(root("/Users/fixture/Desktop-backup")).toBe("other");
  expect(root("/Users/fixture/Documents/one")).not.toBe(root("/Users/fixture/Downloads/one"));
  expect(root("/Users/fixture/Library/Mobile Documents/com~apple~CloudDocs/one")).toBe(
    root("/Users/fixture/Library/Mobile Documents/com~apple~CloudDocs/two"));
  expect(root("/Volumes/one/project")).toBe(root("/Volumes/one/other"));
  expect(root("/Volumes/one/project")).not.toBe(root("/Volumes/two/project"));
});

test("a FIFO open holds only its root's slot and a queued probe gets busy", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-blocked-open-")));
  const desktop = join(root, "Desktop");
  const state = join(root, "state");
  const pipes = [join(desktop, "first"), join(desktop, "second")];
  let probes: Promise<unknown>[] = [];
  try {
    mkdirSync(desktop);
    mkdirSync(state);
    expect(Bun.spawnSync(["mkfifo", ...pipes]).exitCode).toBe(0);
    const file = join(root, "readable");
    await Bun.write(file, "fixture");
    let opened = 0;
    probes = pipes.map((pipe, index) => probeTerminalDirectory(join(desktop, "project-" + index), () => {
      opened++;
      return open(pipe, "r");
    }, folderProbeRoot(pipe, root, state)));
    expect(await readFile(file, "utf8")).toBe("fixture");
    expect((await probeTerminalDirectory(root, undefined, "other")).status).toBe("ready");
    expect((await probeTerminalDirectory(state, undefined, "state")).status).toBe("ready");
    expect(await Promise.all(probes)).toEqual([{ status: "folder_access" }, { status: "busy" }]);
    expect(opened).toBe(1);
  } finally {
    const writers = await Promise.all(pipes.map(pipe => open(pipe, constants.O_RDWR | constants.O_NONBLOCK).catch(() => undefined)));
    await Promise.allSettled(probes);
    if (writers.some(Boolean)) expect((await probeTerminalDirectory(root)).status).toBe("ready");
    await Promise.all(writers.map(writer => writer?.close()));
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test("project registration pins the root and normal registry changes preserve the pin", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-terminal-registry-")));
  try {
    const path = join(root, "checkout");
    await makeRepo(path, null);
    const paths = bosunPaths(join(root, "state"));
    const file = projectsPath(paths);
    const registry = new FileProjectRegistry(file);
    const id = "prj_checkout";
    const legacy = { id, path };
    mkdirSync(paths.home, { mode: 0o700 });
    writeFileSync(file, JSON.stringify({ projects: [legacy] }), { mode: 0o600 });
    expect(registry.resolve(id)).toEqual(legacy);
    expect(registry.terminalDirectory(id)).toBeUndefined();
    await registry.refreshLegacyProjects();
    expect(await registry.addCandidate(path, () => {})).toEqual({ id, duplicate: true });
    expect(registry.terminalDirectory(id)).toBeUndefined();
    writeFileSync(file, JSON.stringify({ projects: [{ ...legacy, terminalIdentity: { device: 1 } }] }));
    expect(registry.resolve(id)).toEqual(legacy);
    expect(registry.terminalDirectory(id)).toBeUndefined();

    await addProject(paths, path, id);
    const pinned = new FileProjectRegistry(file).terminalDirectory(id)!;
    expect(pinned).toBeDefined();
    expect(verifyTerminalDirectory(pinned)).toBe(true);
    await registry.rename(id, "Renamed");
    await registry.touch(id);
    await registry.refresh(id);
    writeFileSync(join(path, "modified"), "ordinary filesystem change");
    expect(registry.terminalDirectory(id)).toEqual(pinned);
    expect(verifyTerminalDirectory(pinned)).toBe(true);

    await registry.remove(id);
    expect(await registry.addCandidate(path, () => {})).toEqual({ id: "prj_checkout-2", duplicate: false });
    expect(registry.terminalDirectory(id)).toBeUndefined();
    expect(registry.terminalDirectory("prj_checkout-2")).toEqual(terminalDirectory(path));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["EIO", "EMFILE"])("a transient %s does not persist a legacy pin failure", async code => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-transient-pin-")));
  try {
    const path = join(root, "checkout");
    mkdirSync(path);
    const file = join(root, "projects.json");
    const legacy = { id: "prj_checkout", path };
    await Bun.write(file, JSON.stringify({ projects: [legacy] }));
    const registry = new FileProjectRegistry(file, {
      probeDirectory: path => probeTerminalDirectory(path, async () => { throw Object.assign(new Error(), { code }); }),
    });
    await registry.pinLegacyTerminalProject(legacy.id);
    expect(await Bun.file(file).json()).toEqual({ projects: [legacy] });
    expect(await registry.add(path)).toMatchObject({ ok: false, reason: "not_readable" });
    expect(await Bun.file(file).json()).toEqual({ projects: [legacy] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a replacement directory or symlink cannot be entered using the original identity", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-terminal-cwd-")));
  try {
    const path = join(root, "checkout");
    const original = join(root, "original");
    mkdirSync(path);
    const expected = terminalDirectory(path)!;
    expect(expected).toBeDefined();
    expect(verifyTerminalDirectory(expected)).toBe(true);
    expect(terminalDirectoryName(path)).toEqual(expected);
    // A different generation of the same device and inode is also ineligible.
    const recycled = { ...expected, birthtimeNs: (BigInt(expected.birthtimeNs) - 1n).toString() };
    expect(verifyTerminalDirectory(recycled)).toBe(false);
    expect(verifyDirectoryName(recycled)).toBe(false);
    renameSync(path, original);
    mkdirSync(path);
    const spawn = () => { throw new Error("Unexpected launch"); };
    expect(verifyTerminalDirectory(expected)).toBe(false);
    expect(verifyDirectoryName(expected)).toBe(false);
    expect(() => withTerminalCwd(expected, spawn)).toThrow("Registered terminal directory is unavailable");
    rmSync(path, { recursive: true });
    symlinkSync(original, path);
    expect(terminalDirectoryName(path)).toBeUndefined();
    const alias = join(root, "alias");
    symlinkSync(root, alias);
    expect(terminalDirectoryName(join(alias, "original"))).toBeUndefined();
    expect(() => withTerminalCwd(expected, spawn)).toThrow("Registered terminal directory is unavailable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local registration does not pin a checkout swapped during Git discovery", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-terminal-register-race-")));
  try {
    const path = join(root, "checkout");
    mkdirSync(path);
    const registry = new FileProjectRegistry(join(root, "state", "projects.json"), {
      async run() {
        renameSync(path, join(root, "original"));
        mkdirSync(path);
        return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
      },
    });
    expect(await registry.add(path)).toMatchObject({ ok: false, reason: "not_found" });
    expect(registry.resolve("prj_checkout")).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a PTY spawn inherits the verified directory even if the path changes inside spawn", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-terminal-cwd-race-")));
  const checkout = join(root, "checkout");
  const moved = join(root, "moved");
  mkdirSync(checkout);
  const child = Bun.spawn([process.execPath, "-e", `
    import { mkdirSync, renameSync } from "node:fs";
    import { terminalDirectory } from "./cwd.ts";
    import { openVerifiedTerminal } from "./process.ts";
    const [checkout, moved, home] = Bun.argv.slice(1);
    const expected = terminalDirectory(checkout);
    const realSpawn = Bun.spawn;
    Bun.spawn = (...args) => {
      renameSync(checkout, moved);
      mkdirSync(checkout);
      return realSpawn(...args);
    };
    const before = process.cwd();
    const output = [];
    const pty = openVerifiedTerminal(expected, {
      cols: 80, rows: 24, onData(bytes) { output.push(Buffer.from(bytes)); return true; },
    }, { homedir: home, shell: "/bin/sh", username: "fixture" });
    const timeout = setTimeout(() => void pty.close(), 3000);
    try {
      if (process.cwd() !== before) throw new Error("Supervisor cwd was not restored");
      pty.write(new TextEncoder().encode("echo; /bin/pwd -P; exit 29\\n"));
      const exit = await pty.exited;
      process.stdout.write(Buffer.concat(output));
      process.exitCode = exit.code ?? 1;
    } finally {
      clearTimeout(timeout);
      await pty.close();
    }
  `, "--", checkout, moved, root], { cwd: import.meta.dir, env: {}, stdout: "pipe", stderr: "pipe" });
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(29);
    expect(stdout.split("\r\n")).toContain(moved);
    expect(stdout.split("\r\n")).not.toContain(checkout);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});
