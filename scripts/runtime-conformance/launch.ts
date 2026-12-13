import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { agyLaunchEnv } from "../../apps/bosund/src/runtimes/agy.ts";
import { AGY_MINIMUM_VERSION } from "../../apps/bosund/src/adapters/agy/versions.ts";
import { versionSupport } from "../../apps/bosund/src/adapters/managed-acp/versions.ts";
import { AGY_DIALECT } from "../../apps/bosund/src/adapters/agy/dialect.ts";

const ROOT = "/private/tmp/agy-conf";
export const originalOutsideNote = "/tmp/agy-conf/outside/note.txt";

/**
 * Antigravity CLI resolves `--app-data-dir` relative to `~/.gemini` and rejects absolute paths.
 * Compute the exact relative path regardless of `$HOME` depth while keeping writes confined to `ROOT`.
 */
export function relativeAppDataDir(dataDir: string, homeDir = process.env.HOME || homedir()): string {
  const geminiDir = join(resolve(homeDir), ".gemini");
  const rel = relative(geminiDir, resolve(dataDir));
  if (!rel || isAbsolute(rel)) {
    throw new Error("App data directory must resolve to a relative path from ~/.gemini.");
  }
  return rel;
}

export function sandboxLaunchPlan(
  id: string,
  binary: string,
  options: { writableAppData?: boolean; homeDir?: string } = {},
) {
  const project = join(ROOT, "project");
  const scratchData = Boolean(options.writableAppData) || /-(?:followup|scratch-data)$/.test(id);
  const terminal = id.endsWith("-followup");
  const data = join(ROOT, "app-data");
  const policy = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* (subpath "${ROOT}"))`,
    "(allow file-write* (literal \"/dev/null\"))",
    ...(terminal ? ['(allow file-write* (literal "/dev/ptmx") (regex #"^/dev/(ttys|tty|pty)[a-zA-Z0-9]+$"))'] : []),
  ].join("\n");
  const launch = {
    ...AGY_DIALECT.launch,
    argv: ["-p", policy, binary, ...AGY_DIALECT.launch.argv,
      ...(scratchData ? ["--app-data-dir", relativeAppDataDir(data, options.homeDir)] : [])],
  };
  return {
    project,
    scratchData,
    terminal,
    data,
    policy,
    launch,
    binary: "/usr/bin/sandbox-exec",
    profile: terminal ? "followup" : scratchData ? "scratch-data" : "original",
    ...(scratchData && { appDataDir: data }),
  };
}

export async function liveWorkspace(id: string, binary: string, options: { writableAppData?: boolean } = {}) {
  // The historical absolute outside-project paths are part of the permission probes.
  // Exclusive creation avoids using or deleting any pre-existing files at these paths.
  await mkdir(ROOT, { mode: 0o700 });
  const close = () => rm(ROOT, { recursive: true, force: true });
  try {
    const plan = sandboxLaunchPlan(id, binary, options);
    await mkdir(join(ROOT, "outside"));
    await writeFile(originalOutsideNote, "outside project\n");
    if (plan.scratchData) await mkdir(plan.data, { mode: 0o700 });
    return {
      project: plan.project,
      launch: plan.launch,
      binary: plan.binary,
      close,
      profile: plan.profile,
      ...(plan.appDataDir && { appDataDir: plan.appDataDir }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}


export async function readVersion(binary: string) {
  const process = Bun.spawn([binary, "--version"], { env: agyLaunchEnv(Bun.env), stdout: "pipe", stderr: "ignore",
    timeout: 10_000 });
  const version = (await new Response(process.stdout).text()).split(/\r?\n/, 1)[0]!.trim();
  if (await process.exited !== 0 || versionSupport(version, AGY_MINIMUM_VERSION) !== "supported") {
    throw new Error("Antigravity CLI did not report a supported version.");
  }
  return version;
}
