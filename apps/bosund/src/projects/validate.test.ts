import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateProjectPath } from "./validate.ts";

let root: string;
let home: string;
let env: Record<string, string>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-validate-")));
  home = join(root, "home");
  mkdirSync(join(home, "work", "pay-gateway"), { recursive: true });
  env = { HOME: home, BOSUN_HOME: join(home, ".bosun") };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("accepts an absolute directory and returns its canonical path", () => {
  expect(validateProjectPath(join(home, "work", "pay-gateway"), { env })).toEqual({ ok: true, path: join(home, "work", "pay-gateway") });
  expect(validateProjectPath(join(home, "work", "pay-gateway", "..", "pay-gateway"), { env })).toMatchObject({ ok: true, path: join(home, "work", "pay-gateway") });
});

test("expands ~ against HOME", () => {
  expect(validateProjectPath("~/work/pay-gateway", { env })).toEqual({ ok: true, path: join(home, "work", "pay-gateway") });
});

test("refuses relative paths unless a base is given", () => {
  expect(validateProjectPath("work/pay-gateway", { env })).toMatchObject({ ok: false, reason: "not_absolute" });
  expect(validateProjectPath("pay-gateway", { env, cwd: join(home, "work") })).toEqual({ ok: true, path: join(home, "work", "pay-gateway") });
});

test("resolves symlinks so one directory registers once", () => {
  symlinkSync(join(home, "work", "pay-gateway"), join(home, "pg"));
  expect(validateProjectPath(join(home, "pg"), { env })).toEqual({ ok: true, path: join(home, "work", "pay-gateway") });
});

test("rejects empty, missing, file and NUL paths", () => {
  writeFileSync(join(home, "notes.txt"), "x");
  expect(validateProjectPath("", { env })).toMatchObject({ ok: false, reason: "empty" });
  expect(validateProjectPath("   ", { env })).toMatchObject({ ok: false, reason: "empty" });
  expect(validateProjectPath(join(home, "missing"), { env })).toMatchObject({ ok: false, reason: "not_found" });
  expect(validateProjectPath(join(home, "notes.txt"), { env })).toMatchObject({ ok: false, reason: "not_directory" });
  expect(validateProjectPath(`${home}\0/x`, { env })).toMatchObject({ ok: false });
});

test("rejects the root, the home directory and its parent as too broad", () => {
  expect(validateProjectPath("/", { env })).toMatchObject({ ok: false, reason: "too_broad" });
  expect(validateProjectPath(home, { env })).toMatchObject({ ok: false, reason: "too_broad" });
  expect(validateProjectPath("~", { env })).toMatchObject({ ok: false, reason: "too_broad" });
  expect(validateProjectPath(root, { env })).toMatchObject({ ok: false, reason: "too_broad" });
});

test("rejects Bosun's own state directory", () => {
  mkdirSync(join(home, ".bosun", "logs"), { recursive: true });
  expect(validateProjectPath(join(home, ".bosun"), { env })).toMatchObject({ ok: false, reason: "inside_bosun_home" });
  expect(validateProjectPath(join(home, ".bosun", "logs"), { env })).toMatchObject({ ok: false, reason: "inside_bosun_home" });
});

test("rejects a project containing the state path, even before the state directory exists", () => {
  const project = join(home, "work", "pay-gateway");
  symlinkSync(project, join(home, "alias"));
  const nested = { ...env, BOSUN_HOME: join(home, "alias", "missing", "state") };
  expect(validateProjectPath(project, { env: nested })).toMatchObject({ ok: false, reason: "inside_bosun_home" });
});

test.skipIf(process.getuid?.() === 0)("rejects an unreadable directory", () => {
  const locked = join(home, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  try {
    expect(validateProjectPath(locked, { env })).toMatchObject({ ok: false, reason: "not_readable" });
  } finally {
    chmodSync(locked, 0o700);
  }
});
