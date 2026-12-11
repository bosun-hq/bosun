import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agyLaunchEnv } from "../../apps/bosund/src/runtimes/agy.ts";
import { AGY_MINIMUM_VERSION } from "../../apps/bosund/src/adapters/agy/versions.ts";
import { versionSupport } from "../../apps/bosund/src/adapters/managed-acp/versions.ts";
import { AGY_DIALECT } from "../../apps/bosund/src/adapters/agy/dialect.ts";

const ROOT = "/private/tmp/agy-conf";
export const originalOutsideNote = "/tmp/agy-conf/outside/note.txt";

export async function liveWorkspace(id: string, binary: string) {
  // The historical absolute outside-project paths are part of the permission probes.
  // Exclusive creation avoids using or deleting any pre-existing files at these paths.
  await mkdir(ROOT, { mode: 0o700 });
  const close = () => rm(ROOT, { recursive: true, force: true });
  try {
    const project = join(ROOT, "project");
    const scratchData = /-(?:followup|scratch-data)$/.test(id);
    const terminal = id.endsWith("-followup");
    await mkdir(join(ROOT, "outside"));
    await writeFile(originalOutsideNote, "outside project\n");
    const data = join(ROOT, "app-data");
    if (scratchData) await mkdir(data);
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
        ...(scratchData ? ["--app-data-dir", "../../../../" + data.slice(1)] : [])],
    };
    return { project, launch, binary: "/usr/bin/sandbox-exec", close, profile: terminal ? "followup" : scratchData ? "scratch-data" : "original" };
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
