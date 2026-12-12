import { expect, test } from "bun:test";
import { link, mkdir, mkdtemp, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { nativeReadState, PROJECT_READ_WORKER, serveProjectRead } from "./project-read.ts";
import { LIST_ROOT, READ_TEXT, projectEntryIdentity, readArguments } from "./project-read-worker.ts";

test.each([
  [READ_TEXT, { path: "" }],
  [READ_TEXT, { path: "/README.md" }],
  [READ_TEXT, { path: "../README.md" }],
  [READ_TEXT, { path: "docs/.ENV.local" }],
  [READ_TEXT, { path: ".git/HEAD" }],
  [READ_TEXT, { path: "README.md", _meta: {} }],
  [LIST_ROOT, { path: "." }],
  ["git", {}],
])("rejects an out-of-scope %s request", (tool, args) => {
  expect(readArguments(tool, args)).toBeUndefined();
});

test("a fresh project reader retires each launch and cannot reopen after shutdown", async () => {
  const reader = serveProjectRead(process.execPath, tmpdir(), async () => undefined);
  if (!reader) throw new Error("project reader was not created");
  const first = reader.config.args.at(-1)!;
  try {
    expect(await Bun.file(first).exists()).toBe(true);
    const second = reader.renew().args.at(-1)!;
    expect(second).not.toBe(first);
    expect(await Bun.file(first).exists()).toBe(false);
    expect(await Bun.file(second).exists()).toBe(true);
    reader.close();
    expect(await Bun.file(second).exists()).toBe(false);
    expect(() => reader.renew()).toThrow();
  } finally {
    reader.close();
  }
});

test("retains the opaque native state and independently rejects unsupported deny rules", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "bosun-project-read-state-")));
  try {
    const path = join(dir, "denied.md");
    await Bun.write(path, "inert");
    const launcher = await realpath(process.execPath);
    const state = {
      permissionProfile: { type: "managed", file_system: {
        type: "restricted",
        entries: [{ path: { type: "path", path }, access: "deny" }],
      }, network: "restricted" },
      sandboxCwd: pathToFileURL(dir).href, useMxc: false, useLegacyLandlock: false,
      preservedFutureField: { marker: true },
    };
    const metadata = (sandbox: unknown, codexExecutable = launcher) => ({
      "codex/sandbox-state": sandbox, "codex/sandbox-launcher": { codexExecutable },
    });
    const admitted = nativeReadState(metadata(state), launcher, dir);
    expect(admitted?.state).toBe(state);
    expect(admitted?.denies).toEqual([{ path, identity: projectEntryIdentity(await stat(path, { bigint: true })) }]);
    expect(nativeReadState(metadata(state, "/usr/bin/env"), launcher, dir)).toBeUndefined();
    expect(nativeReadState(metadata(state), launcher, join(dir, "other"))).toBeUndefined();
    expect(nativeReadState(metadata({ ...state, useMxc: undefined }), launcher, dir)).toBeUndefined();
    for (const type of ["disabled", "external", "unknown"]) {
      expect(nativeReadState(metadata({ ...state, permissionProfile: { type } }), launcher, dir)).toBeUndefined();
    }
    const glob = structuredClone(state);
    glob.permissionProfile.file_system.entries[0]!.path = { type: "glob_pattern", path: "**/denied.md" };
    expect(nativeReadState(metadata(glob), launcher, dir)).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the worker lists only readable direct entries and rejects links, denies and replaced roots", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "bosun-project-read-worker-")));
  const cwd = join(dir, "project");
  await mkdir(cwd);
  try {
    const file = join(cwd, "README.md");
    const deny = join(cwd, "protected.md");
    await Bun.write(file, "inert read fixture");
    await Bun.write(deny, "inert native deny fixture");
    await Bun.write(join(cwd, ".env"), "inert credential-path fixture");
    await Bun.write(join(dir, "outside"), "inert outside fixture");
    await link(join(dir, "outside"), join(cwd, "hardlink"));
    await symlink(join(dir, "outside"), join(cwd, "symlink"));
    await mkdir(join(cwd, "docs"));
    await Bun.write(join(cwd, "docs", "content.md"), "inert nested read");
    const { dev, ino } = await stat(cwd, { bigint: true });
    const root = { path: cwd, dev: String(dev), ino: String(ino) };
    const denies = [{ path: deny, identity: projectEntryIdentity(await stat(deny, { bigint: true })) }];
    async function invoke(tool: string, args: unknown, ino = root.ino, protectedEntries = denies) {
      const process = Bun.spawn([globalThis.process.execPath, "--no-env-file", "--config=/dev/null",
        resolve(import.meta.dir, "../../cli.ts"), PROJECT_READ_WORKER], {
        cwd, stdin: new Blob([JSON.stringify({ root: { ...root, ino }, tool, args, denies: protectedEntries })]),
        stdout: "pipe", stderr: "ignore",
      });
      return { text: await new Response(process.stdout).text(), code: await process.exited };
    }
    expect(await invoke(READ_TEXT, { path: "README.md" })).toEqual({ text: "inert read fixture", code: 0 });
    expect(await invoke(READ_TEXT, { path: "docs/content.md" })).toEqual({ text: "inert nested read", code: 0 });
    for (const path of [".env", "protected.md", "hardlink", "symlink", "../outside"]) {
      expect(await invoke(READ_TEXT, { path })).toEqual({ text: "", code: 1 });
    }
    expect(await invoke(READ_TEXT, { path: "README.md" }, "0")).toEqual({ text: "", code: 1 });
    // A protected directory identity applies before traversal, independently
    // of the string path check.
    const protectedDirectory = [{ path: join(dir, "policy-entry"),
      identity: projectEntryIdentity(await stat(join(cwd, "docs"), { bigint: true })) }];
    expect(await invoke(READ_TEXT, { path: "docs/content.md" }, root.ino, protectedDirectory))
      .toEqual({ text: "", code: 1 });
    const listing = await invoke(LIST_ROOT, {}, root.ino, protectedDirectory);
    expect(listing.code).toBe(0);
    expect(JSON.parse(listing.text).entries).not.toContainEqual({ name: "docs", kind: "directory" });
    const result = await invoke(LIST_ROOT, {});
    expect(result.code).toBe(0);
    expect(JSON.parse(result.text)).toEqual({
      entries: [{ name: "README.md", kind: "file" }, { name: "docs", kind: "directory" }], truncated: false,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
