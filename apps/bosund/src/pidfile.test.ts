import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BosunPaths, bosunPaths } from "./config.ts";
import {
  type PidRecord,
  type ProcessIdentity,
  daemonPid,
  parsePidRecord,
  processIdentity,
  removeOwnPidFile,
  writePidFile,
} from "./pidfile.ts";

let root: string;
let paths: BosunPaths;
const children: Bun.Subprocess[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosun-pid-"));
  paths = bosunPaths(join(root, "bosun"));
  mkdirSync(paths.home, { recursive: true });
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  rmSync(root, { recursive: true, force: true });
});

function spawn(cmd: string[]): Bun.Subprocess {
  const child = Bun.spawn({ cmd, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  children.push(child);
  return child;
}

/** A process that looks like a source-run daemon: same executable as us, argv ending in `daemon`. */
function lookalikeDaemon(): Bun.Subprocess {
  return spawn([process.execPath, "-e", "await Bun.sleep(30000)", "daemon"]);
}

async function identityOf(pid: number): Promise<ProcessIdentity> {
  for (let i = 0; i < 50; i++) {
    const id = await processIdentity(pid);
    // Right after spawn the child may still be the forked parent image.
    if (id !== null && (pid === process.pid || id.exe !== realpathSync(process.execPath) || i > 5)) return id;
    await Bun.sleep(20);
  }
  throw new Error(`no identity for ${pid}`);
}

function writeRecord(record: PidRecord): void {
  writeFileSync(paths.pidFile, `${JSON.stringify(record)}\n`);
}

test("processIdentity reports this process's executable and a stable start time", async () => {
  const a = await processIdentity(process.pid);
  const b = await processIdentity(process.pid);
  expect(a).not.toBeNull();
  expect(a?.exe).toBe(realpathSync(process.execPath));
  expect(a?.startedAt).not.toBe("");
  expect(b).toEqual(a);
});

test("processIdentity tells another executable apart and returns null for a dead pid", async () => {
  const sleeper = spawn(["sleep", "30"]);
  const id = await identityOf(sleeper.pid);
  expect(id.exe).toMatch(/\/sleep$/);
  const dead = Bun.spawn({ cmd: ["true"] });
  await dead.exited;
  expect(await processIdentity(dead.pid)).toBeNull();
});

test("live self: the pid file this process writes is recognised", async () => {
  const record = await writePidFile(paths);
  expect(record.pid).toBe(process.pid);
  expect(statSync(paths.pidFile).mode & 0o777).toBe(0o600);
  expect(parsePidRecord(readFileSync(paths.pidFile, "utf8"))).toEqual(record);
  expect(await daemonPid(paths)).toBe(process.pid);
  expect(existsSync(paths.pidFile)).toBe(true);
});

test("recycled pid with a different executable is stale and removed", async () => {
  const self = await identityOf(process.pid);
  const sleeper = spawn(["sleep", "30"]);
  const other = await identityOf(sleeper.pid);
  // The record says "our executable, started then"; the pid now runs `sleep`.
  writeRecord({ pid: sleeper.pid, exe: self.exe, startedAt: other.startedAt, nonce: "n" });
  expect(await daemonPid(paths)).toBeNull();
  expect(existsSync(paths.pidFile)).toBe(false);
});

test("same executable with a different start time is stale and removed", async () => {
  // Codex's fixture: an unrelated `bun … daemon` holding the recycled pid.
  const lookalike = lookalikeDaemon();
  const current = await identityOf(lookalike.pid);
  expect(current.exe).toBe(realpathSync(process.execPath));
  writeRecord({ pid: lookalike.pid, exe: current.exe, startedAt: `${current.startedAt}-previous-boot`, nonce: "n" });
  expect(await daemonPid(paths)).toBeNull();
  expect(existsSync(paths.pidFile)).toBe(false);
});

test("the matching record of a live lookalike counts (identity, not argv, decides)", async () => {
  const lookalike = lookalikeDaemon();
  const current = await identityOf(lookalike.pid);
  writeRecord({ pid: lookalike.pid, ...current, nonce: "n" });
  expect(await daemonPid(paths)).toBe(lookalike.pid);
});

test("old-format, malformed and dead-pid files are stale and removed", async () => {
  for (const text of [`${process.pid}\n`, "1\n", "not json", "{}", '{"pid":1,"exe":"/x","startedAt":"t"}']) {
    writeFileSync(paths.pidFile, text);
    expect(await daemonPid(paths)).toBeNull();
    expect(existsSync(paths.pidFile)).toBe(false);
  }
  const dead = Bun.spawn({ cmd: ["true"] });
  await dead.exited;
  writeRecord({ pid: dead.pid, exe: "/x", startedAt: "t", nonce: "n" });
  expect(await daemonPid(paths)).toBeNull();
  expect(existsSync(paths.pidFile)).toBe(false);
});

test("an uninspectable own process keeps the conservative answer", async () => {
  const sleeper = spawn(["sleep", "30"]);
  writeRecord({ pid: sleeper.pid, exe: "/x", startedAt: "t", nonce: "n" });
  expect(await daemonPid(paths, { identity: async () => null })).toBe(sleeper.pid);
  expect(existsSync(paths.pidFile)).toBe(true);
});

test("removeOwnPidFile only removes the file written with that nonce", async () => {
  await writePidFile(paths, "mine");
  await removeOwnPidFile(paths, "someone-else");
  expect(existsSync(paths.pidFile)).toBe(true);
  await removeOwnPidFile(paths, "mine");
  expect(existsSync(paths.pidFile)).toBe(false);
});
