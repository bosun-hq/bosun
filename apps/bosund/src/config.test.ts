import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, chownSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { bosunHome, bosunPaths, ensureHome, loadOrCreateConfig, readConfig } from "./config.ts";
import { SqliteEventLog } from "./eventlog.ts";

let root: string;
const mode = (path: string) => statSync(path).mode & 0o777;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "bosun-home-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("staging on macOS and Linux uses separate default state and accepts a custom state directory", () => {
  expect(bosunHome({ HOME: root })).toBe(join(root, ".bosun"));
  const staging = { HOME: root, BOSUN_STAGING_LOCAL: "1" };
  expect(bosunHome(staging, "darwin")).toBe(join(root, ".bosun-staging"));
  expect(bosunHome(staging, "linux")).toBe(join(root, ".bosun-staging"));
  const custom = join(root, "custom-stage");
  expect(bosunHome({ ...staging, BOSUN_HOME: custom })).toBe(custom);
});

test("fresh state, config, and SQLite sidecars are owner-only", async () => {
  const paths = bosunPaths(bosunHome({ HOME: root }));
  expect(await readConfig(paths)).toBeNull();
  expect(existsSync(paths.home)).toBe(false);
  const config = await loadOrCreateConfig(paths);
  expect(config.device.placeholder).toBe(true);
  expect(mode(paths.home)).toBe(0o700);
  expect(mode(paths.logsDir)).toBe(0o700);
  expect(mode(paths.config)).toBe(0o600);
  const log = new SqliteEventLog(paths.stateDb);
  try {
    for (const suffix of ["", "-wal", "-shm"]) expect(mode(paths.stateDb + suffix)).toBe(0o600);
  } finally {
    log.close();
  }
});

test("confined legacy SQLite state keeps its data when modes are narrowed", async () => {
  const paths = bosunPaths(bosunHome({ HOME: root, BOSUN_HOME: join(root, "custom", "state") }));
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const log = new SqliteEventLog(paths.stateDb);
  const payload = new Uint8Array([0, 255, 2, 1]);
  log.appendRecord({ thread: "offline", epoch: 0, seq: 1, payload });
  const files = ["", "-wal", "-shm"].map(suffix => paths.stateDb + suffix);
  try {
    for (const file of files) chmodSync(file, 0o644);
    expect(await readConfig(paths)).toBeNull();
    for (const file of files) expect(mode(file)).toBe(0o644);
    ensureHome(paths);
    for (const file of files) expect(mode(file)).toBe(0o600);
    expect(mode(paths.home)).toBe(0o700);
    expect(log.readRecords("offline")[0]?.payload).toEqual(payload);
  } finally {
    log.close();
  }
  const reopened = new SqliteEventLog(paths.stateDb);
  try {
    expect(reopened.readRecords("offline")[0]?.payload).toEqual(payload);
    for (const file of files) expect(mode(file)).toBe(0o600);
  } finally {
    reopened.close();
  }
});

test("both writable SQLite entry points refuse an exposed state directory before opening it", async () => {
  const paths = bosunPaths(join(root, "exposed"));
  mkdirSync(paths.home, { mode: 0o755 });
  chmodSync(paths.home, 0o755);
  const errors: string[] = [];
  const io = {
    env: { HOME: root, BOSUN_HOME: paths.home },
    platform: process.platform,
    out: (_text: string) => { throw new Error("unexpected output"); },
    err: (text: string) => { errors.push(text); },
    run: () => { throw new Error("unexpected subprocess"); },
  };
  for (const command of ["daemon", "status"]) expect(await main([command], io)).toBe(1);
  expect(errors).toHaveLength(2);
  for (const error of errors) expect(error).toContain("unsafe BOSUN_HOME directory");
  expect(mode(paths.home)).toBe(0o755);
  expect(existsSync(paths.stateDb)).toBe(false);
});

test("stable ancestor aliases work, while home and logs symlinks are refused", () => {
  const owner = join(root, "owner");
  mkdirSync(owner, { mode: 0o700 });
  const alias = join(root, "alias");
  symlinkSync(owner, alias);
  const relativeHome = bosunPaths(join(alias, "state"));
  ensureHome(relativeHome);
  expect(mode(join(owner, "state"))).toBe(0o700);

  expect(() => ensureHome(bosunPaths(alias))).toThrow("unsafe BOSUN_HOME directory");
  const paths = bosunPaths(join(root, "private"));
  mkdirSync(paths.home, { mode: 0o700 });
  symlinkSync(owner, paths.logsDir);
  expect(() => ensureHome(paths)).toThrow("unsafe BOSUN_HOME logs");
  expect(existsSync(paths.stateDb)).toBe(false);
});

test("an alias through a writable nonsticky ancestor cannot create state", () => {
  const writable = join(root, "writable");
  mkdirSync(writable);
  chmodSync(writable, 0o777);
  const target = join(writable, "target");
  mkdirSync(target, { mode: 0o700 });
  const alias = join(root, "alias");
  symlinkSync(target, alias);
  const paths = bosunPaths(join(alias, "state"));
  expect(() => ensureHome(paths)).toThrow("unsafe BOSUN_HOME directory");
  expect(existsSync(join(target, "state"))).toBe(false);
});

test("indirect, irregular, and writable state files fail closed without altering targets", () => {
  const outside = join(root, "outside");
  writeFileSync(outside, "outside fixture", { mode: 0o644 });
  chmodSync(outside, 0o644);
  for (const [suffix, prepare] of [
    ["", (path: string) => symlinkSync(outside, path)],
    ["-wal", (path: string) => linkSync(outside, path)],
    ["-shm", (path: string) => mkdirSync(path)],
    ["-journal", (path: string) => {
      writeFileSync(path, "fixture");
      chmodSync(path, 0o666);
    }],
  ] as const) {
    const paths = bosunPaths(mkdtempSync(join(root, "case-")));
    prepare(paths.stateDb + suffix);
    expect(() => ensureHome(paths)).toThrow(`unsafe BOSUN_HOME state.db${suffix}`);
  }
  expect(readFileSync(outside, "utf8")).toBe("outside fixture");
  expect(mode(outside)).toBe(0o644);
});

test("rejects a symlinked machine key before altering a confined legacy database", () => {
  const paths = bosunPaths(root);
  const key = join(root, "real-key");
  writeFileSync(key, "private fixture", { mode: 0o600 });
  symlinkSync(key, join(root, "machine-key.json"));
  writeFileSync(paths.stateDb, "legacy fixture");
  chmodSync(paths.stateDb, 0o644);
  expect(() => ensureHome(paths)).toThrow("unsafe BOSUN_HOME machine-key.json");
  expect(mode(paths.stateDb)).toBe(0o644);
  expect(readFileSync(key, "utf8")).toBe("private fixture");
});

test.skipIf(process.getuid?.() !== 0)("rejects a foreign-owned state file in a private home", () => {
  const paths = bosunPaths(root);
  writeFileSync(paths.stateDb, "foreign fixture", { mode: 0o600 });
  chownSync(paths.stateDb, 65534, 65534);
  expect(() => ensureHome(paths)).toThrow("unsafe BOSUN_HOME state.db");
  expect(readFileSync(paths.stateDb, "utf8")).toBe("foreign fixture");
});
