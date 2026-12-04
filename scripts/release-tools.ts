// Packaging needs exclusive staging directories and executable metadata from node:fs.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import manifest from "../apps/client/nsh.json" with { type: "json" };

export const repo = join(import.meta.dir, "..");
export const client = join(repo, "apps/client");
export const appId = "dev.bosun.client";
export const clientVersion = manifest.version;
export const clientBuild = manifest.build;
export const stableTag = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

export function command(argv: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; capture?: boolean } = {}): string {
  const result = Bun.spawnSync(argv, {
    cwd: options.cwd, env: options.env, stdin: "ignore", stderr: "inherit",
    stdout: options.capture ? "pipe" : "inherit",
  });
  if (!result.success) throw new Error(`${argv[0]} failed (exit ${result.exitCode}).`);
  return result.stdout?.toString().trim() ?? "";
}

export function git(args: string[], cwd = repo): string {
  return command(["git", ...args], { cwd, capture: true });
}

export function checkNsh(): void {
  if (!/^nsh 0\.6\.1 \(2f51d86\)$/.test(command(["nsh", "--version"], { capture: true }))) {
    throw new Error("Packaging requires NSH 0.6.1 (2f51d86).");
  }
}

export async function checkNativeRunner(path: string): Promise<void> {
  const binary = Buffer.from(await Bun.file(path).arrayBuffer());
  // These module names are stored in the native runner, independently of the JS bundle.
  for (const name of ["native", "local-store", "editor", "pdf-preview", "attachment-export", "power"]) {
    if (!binary.includes(`bosun/${name}`)) throw new Error(`Native runner is missing bosun/${name}.`);
  }
}

export async function stageOutput(output: string, write: (staging: string) => Promise<void>): Promise<void> {
  output = resolve(output);
  // Reserve the destination so two invocations cannot target the same path.
  mkdirSync(output, { mode: 0o755 });
  try {
    const staging = mkdtempSync(join(dirname(output), ".bosun-packaging-"));
    try {
      await write(staging);
      // The temporary workspace starts private. Make the finished directory readable.
      chmodSync(staging, 0o755);
      renameSync(staging, output);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } catch (error) {
    rmdirSync(output);
    throw error;
  }
}

export function requireFile(path: string): void {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.size === 0) throw new Error(`Expected a nonempty file: ${path}`);
}
