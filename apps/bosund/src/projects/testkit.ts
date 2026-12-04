// Fixtures for the project tests: scratch repositories and fake runtime session files.
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { runArgv } from "../exec.ts";

/** A scratch repository (fixture setup only; the code under test runs git by argv itself). */
export async function makeRepo(dir: string, remote: string | null, branch = "main"): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const git = async (...args: string[]) => {
    const r = await runArgv(["git", "-C", dir, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  await git("init", "-q", "-b", branch);
  if (remote) await git("remote", "add", "origin", remote);
}

/** Writes JSONL records to `file` and sets its modification time. */
export function writeSession(file: string, records: unknown[], mtimeMs: number): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}
