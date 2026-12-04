import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Runner } from "../exec.ts";
import { terminalDirectory, verifyTerminalDirectory } from "../terminal/cwd.ts";
import { FileProjectRegistry, projectsFile } from "./registry.ts";

let home: string;
let state: string;
let checkout: string;
let file: string;
const allow = () => {};
const noGit: Runner = async () => ({ exitCode: 128, stdout: "", stderr: "", timedOut: false });
const open = (run: Runner = noGit) => new FileProjectRegistry(file, { env: { HOME: home, BOSUN_HOME: state }, run });

function selected(path = checkout) {
  const pin = terminalDirectory(path);
  if (!pin) throw new Error("Expected a pinnable test directory");
  return pin;
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-picked-")));
  state = join(home, ".bosun");
  checkout = join(home, "work", "picked-folder");
  file = projectsFile(state);
  mkdirSync(checkout, { recursive: true });
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("pins a canonical non-Git root and deduplicates concurrent canonical aliases", async () => {
  const alias = join(home, "alias");
  symlinkSync(checkout, alias);
  const pick = selected();
  const registry = open();
  const results = await Promise.all([
    registry.addPickedDirectory(alias, pick, allow),
    open().addPickedDirectory(checkout, pick, allow),
  ]);
  expect(results).toContainEqual({ ok: true, project: "prj_picked-folder", duplicate: false });
  expect(results).toContainEqual({ ok: true, project: "prj_picked-folder", duplicate: true });
  expect(registry.list()).toMatchObject([{ id: "prj_picked-folder", path: checkout, source: "picked" }]);
  const pin = registry.terminalDirectory("prj_picked-folder");
  expect(pin).toEqual(pick);
  expect(verifyTerminalDirectory(pin!)).toBe(true);
});

test("rejects unsafe paths with code-only errors", async () => {
  const ordinaryFile = join(home, "ordinary-file");
  const credentialRoot = join(home, "work", ".env.local");
  const credentialAlias = join(home, "credential-alias");
  const unsafeAlias = join(home, "work", ".netrc");
  writeFileSync(ordinaryFile, "");
  mkdirSync(credentialRoot);
  mkdirSync(state);
  symlinkSync(credentialRoot, credentialAlias);
  symlinkSync(checkout, unsafeAlias);
  const registry = open();
  const pick = selected();
  const cases = [
    ["", "not_absolute"],
    ["work/picked-folder", "not_absolute"],
    ["~/work/picked-folder", "not_absolute"],
    [join(home, "missing"), "not_found"],
    [ordinaryFile, "not_directory"],
    [credentialRoot, "not_readable"],
    [credentialAlias, "not_readable"],
    [unsafeAlias, "not_readable"],
    [state, "inside_bosun_home"],
    [home, "too_broad"],
    ["/", "too_broad"],
  ] as const;
  for (const [path, reason] of cases) {
    expect(await registry.addPickedDirectory(path, pick, allow)).toEqual({ ok: false, reason });
  }
  if (process.getuid?.() !== 0) {
    chmodSync(checkout, 0o000);
    try {
      expect(await registry.addPickedDirectory(checkout, pick, allow)).toEqual({ ok: false, reason: "not_readable" });
    } finally {
      chmodSync(checkout, 0o700);
    }
  }
  expect(await Bun.file(file).exists()).toBe(false);
});

test("rejects a replacement after selection and preserves the pin on an explicit duplicate pick", async () => {
  const registry = open();
  const pick = selected();
  expect(await registry.addPickedDirectory(checkout, pick, allow)).toMatchObject({ ok: true });
  const before = readFileSync(file, "utf8");
  renameSync(checkout, checkout + "-moved");
  mkdirSync(checkout);
  expect(await registry.addPickedDirectory(checkout, pick, allow)).toEqual({ ok: false, reason: "not_found" });
  expect(await registry.addPickedDirectory(checkout, selected(), allow)).toEqual({
    ok: true, project: "prj_picked-folder", duplicate: true,
  });
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(verifyTerminalDirectory(registry.terminalDirectory("prj_picked-folder")!)).toBe(false);
});

test("revalidates both the opened directory and the selected alias after awaiting Git", async () => {
  const replacement = join(home, "work", "replacement");
  const alias = join(home, "alias");
  mkdirSync(replacement);
  symlinkSync(checkout, alias);
  const pick = selected();
  const retargeted = open(async (...args) => {
    rmSync(alias);
    symlinkSync(replacement, alias);
    return noGit(...args);
  });
  expect(await retargeted.addPickedDirectory(alias, pick, allow)).toEqual({ ok: false, reason: "not_found" });
  const replaced = open(async (...args) => {
    renameSync(checkout, checkout + "-moved");
    mkdirSync(checkout);
    return noGit(...args);
  });
  expect(await replaced.addPickedDirectory(checkout, pick, allow)).toEqual({ ok: false, reason: "not_found" });
  expect(await Bun.file(file).exists()).toBe(false);
});

test("does not commit a folder replaced at the authorization boundary", async () => {
  const registry = open();
  const pick = selected();
  const result = await registry.addPickedDirectory(checkout, pick, writing => {
    if (!writing) return;
    renameSync(checkout, checkout + "-moved");
    mkdirSync(checkout);
  });
  expect(result).toEqual({ ok: false, reason: "not_found" });
  expect(await Bun.file(file).exists()).toBe(false);
});

test("denies before probing Git when authorization fails and rechecks it before a write", async () => {
  let gitStarted = false;
  const registry = open(async (...args) => {
    gitStarted = true;
    return noGit(...args);
  });
  const deny = () => { throw new Error("test authorization denied"); };
  const pick = selected();
  await expect(registry.addPickedDirectory(checkout, pick, deny)).rejects.toThrow("test authorization denied");
  expect(gitStarted).toBe(false);
  await expect(registry.addPickedDirectory(checkout, pick, () => {
    if (gitStarted) deny();
  })).rejects.toThrow("test authorization denied");
  expect(gitStarted).toBe(true);
  expect(await Bun.file(file).exists()).toBe(false);
});
