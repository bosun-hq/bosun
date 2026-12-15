import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandError } from "../commands.ts";
import { runArgv } from "../exec.ts";
import type { DaemonStore } from "../store.ts";
import type { IdentityProvider } from "../identity.ts";
import { readPr } from "./reads.ts";
import { DEFAULT_GIT_SCAN_MS, PrWatchers, verifyPrBackgroundRoot } from "./watchers.ts";

test("a deferred background refresh does not refuse a PR command or report a scan failure", async () => {
  const parent = mkdtempSync(join(tmpdir(), "bosun-pr-command-"));
  const root = join(parent, "repo");
  const logs: string[] = [];
  try {
    expect(Bun.spawnSync(["git", "init", "-qb", "fixture", root]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-C", root, "remote", "add", "origin", "https://github.com/fixture/example.git"]).exitCode).toBe(0);
    const store = { threads: () => [{ thread: "fixture" }], item: () => undefined } as unknown as DaemonStore;
    const identity = {} as IdentityProvider;
    const watchers = new PrWatchers(store, identity, () => root, async () => true, () => undefined,
      { executable: "/bin/false" }, Date.now, line => logs.push(line));
    const occupied = runArgv([process.execPath, "-e", "await Bun.sleep(500)"],
      { cwd: "/", background: { root, log: line => logs.push(line) } });
    try {
      watchers.wake();
      const sync = await watchers.forCommand("fixture");
      expect(sync).toBeDefined();
      expect(await watchers.stillCurrent("fixture", sync!)).toBe(true);
      expect(logs).toEqual([expect.stringMatching(/^project child deferred active=1 queued=0 total=\d+$/)]);
    } finally {
      await watchers.stop();
      await occupied;
    }
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test("PR reads and merge preflight preserve folder and Git inspection failures", async () => {
  const store = { item: () => undefined } as unknown as DaemonStore;
  let folderError: CommandError | undefined;
  let gitFailure: { timedOut: boolean } | undefined;
  let launched = 0;
  const watchers = new PrWatchers(store, {} as IdentityProvider, () => "/fixture/checkout", async () => {
    if (folderError) throw folderError;
    return true;
  }, () => undefined, { executable: "/bin/false" }, Date.now, () => {}, async (argv, options) => {
    launched++;
    expect(argv.slice(0, 3)).toEqual(["git", "-C", "/fixture/checkout"]);
    expect(options?.cwd).toBe("/");
    if (gitFailure) return { exitCode: null, stdout: "", stderr: "", ...gitFailure };
    return { exitCode: 0, stdout: argv[3] === "remote" ? "https://github.com/fixture/example.git" : "fixture",
      stderr: "", timedOut: false };
  });
  const request = { thread: "fixture", op: "pr.detail" } as const;
  try {
    for (const code of ["busy", "not_readable"]) {
      folderError = new CommandError(code);
      await expect(readPr(watchers, request, () => true)).rejects.toMatchObject({ name: "CommandError", code });
      await expect(watchers.forCommand(request.thread)).rejects.toMatchObject({ name: "CommandError", code });
    }
    expect(launched).toBe(0);
    folderError = undefined;
    const sync = await watchers.forCommand(request.thread);
    expect(sync).toBeDefined();
    for (const timedOut of [true, false]) {
      gitFailure = { timedOut };
      await expect(readPr(watchers, request, () => true)).rejects.toMatchObject({ name: "CommandError", code: "unavailable" });
      await expect(watchers.stillCurrent(request.thread, sync!)).rejects.toMatchObject({ name: "CommandError", code: "unavailable" });
    }
    gitFailure = undefined;
    expect(await watchers.stillCurrent(request.thread, sync!)).toBe(true);
  } finally { await watchers.stop(); }
});

test("background scan uses 30s default, avoids Worker folderReady, deduplicates unique repo paths, and skips archived/old threads", async () => {
  expect(DEFAULT_GIT_SCAN_MS).toBe(30_000);
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "bosun-pr-dedupe-")));
  const sharedRepo = join(parent, "shared-repo");
  const oldRepo = join(parent, "old-repo");
  const archivedRepo = join(parent, "archived-repo");
  mkdirSync(sharedRepo);
  mkdirSync(oldRepo);
  mkdirSync(archivedRepo);
  const now = 1_800_000_000_000;
  try {
    let folderReadyCalls = 0;
    const probedRoots: string[] = [];
    const gitRoots: string[] = [];
    const threads = [
      { thread: "thr_a", createdAt: now - 1_000 },
      { thread: "thr_b", createdAt: now - 2_000 },
      { thread: "thr_c", createdAt: now - 3_000 },
      { thread: "thr_archived", createdAt: now - 1_000 },
      { thread: "thr_old", createdAt: now - 10 * 24 * 60 * 60_000 },
      { thread: "thr_old_open_pr", createdAt: now - 10 * 24 * 60 * 60_000 },
    ];
    const roots: Record<string, string> = {
      thr_a: sharedRepo,
      thr_b: sharedRepo,
      thr_c: sharedRepo,
      thr_archived: archivedRepo,
      thr_old: oldRepo,
      thr_old_open_pr: sharedRepo,
    };
    const store = {
      threads: () => threads,
      item: (thread: string, item: string) => {
        if (thread === "thr_archived" && item === "itm_thread") return { data: { archived: true }, ts: now };
        if (thread === "thr_old_open_pr" && item === "itm_pr_snapshot") {
          return { data: { snapshot: { state: "OPEN", repo: "fixture/example", headBranch: "main" } }, ts: now - 10 * 24 * 60 * 60_000 };
        }
        return null;
      },
    } as unknown as DaemonStore;
    const watchers = new PrWatchers(
      store,
      {} as IdentityProvider,
      thread => roots[thread],
      async () => { folderReadyCalls++; return true; },
      () => undefined,
      { executable: "/bin/false" },
      () => now,
      () => {},
      async argv => {
        if (argv[3] === "symbolic-ref") gitRoots.push(argv[2]!);
        return {
          exitCode: 0,
          stdout: argv[3] === "remote" ? "https://github.com/fixture/example.git" : "main",
          stderr: "",
          timedOut: false,
        };
      },
      {
        scanIntervalMs: 60_000,
        verifyBackgroundRoot: async root => {
          probedRoots.push(root);
          return verifyPrBackgroundRoot(root);
        },
      },
    );
    try {
      watchers.wake();
      await (watchers as unknown as { tick?: Promise<void> }).tick;
      // Background scan must never call the Worker-spawning folderReady seam.
      expect(folderReadyCalls).toBe(0);
      // 4 active threads share 1 unique repo root; archived and stale threads are skipped.
      expect(probedRoots).toEqual([sharedRepo]);
      expect(gitRoots).toEqual([sharedRepo]);
      // Explicit foreground command still invokes folderReady.
      await watchers.forCommand("thr_old");
      expect(folderReadyCalls).toBe(1);
    } finally {
      await watchers.stop();
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("verifyPrBackgroundRoot rejects symlinks, symlinked parents, relative paths, and missing directories", async () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "bosun-pr-bgroot-")));
  const realDir = join(parent, "real");
  const outside = join(parent, "outside");
  const symlinkRoot = join(parent, "link-root");
  const symlinkParent = join(parent, "link-parent");
  mkdirSync(realDir);
  mkdirSync(join(outside, "child"), { recursive: true });
  symlinkSync(outside, symlinkRoot);
  symlinkSync(outside, symlinkParent);
  try {
    expect(await verifyPrBackgroundRoot(realDir)).toBe(true);
    expect(await verifyPrBackgroundRoot(symlinkRoot)).toBe(false);
    expect(await verifyPrBackgroundRoot(join(symlinkParent, "child"))).toBe(false);
    expect(await verifyPrBackgroundRoot("relative/path")).toBe(false);
    expect(await verifyPrBackgroundRoot(join(parent, "missing"))).toBe(false);
    expect(await verifyPrBackgroundRoot(`${realDir}\0`)).toBe(false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
