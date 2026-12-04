import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandError } from "../commands.ts";
import { runArgv } from "../exec.ts";
import type { DaemonStore } from "../store.ts";
import type { IdentityProvider } from "../identity.ts";
import { readPr } from "./reads.ts";
import { PrWatchers } from "./watchers.ts";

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
