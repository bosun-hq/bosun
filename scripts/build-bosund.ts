import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WATCHDOG_CHECK_ARG } from "../apps/bosund/src/event-loop-watchdog.ts";
import { VERSION } from "../apps/bosund/src/version";
import { sha256 } from "./bosund-artifact";
import { identityVariable, signingIdentity, signMacosBosund } from "./macos-signing";
import { command } from "./release-tools";

const [target, output, mode, ...extra] = process.argv.slice(2);
if (target !== "darwin-arm64" && target !== "linux-x64") throw new Error("Unsupported bosund build target");
const stagingHelper = mode === "--staging-helper" && target === "darwin-arm64";
if (mode !== undefined && (!stagingHelper || extra.length)) throw new Error("Invalid bosund build mode");

const cwd = join(import.meta.dir, "../apps/bosund");
const binary = output ? resolve(output) : join(cwd, "dist", `bosun-${target}`);
const manifest = `${binary}.build.json`;
const watchdogEntry = "src/event-loop-watchdog-worker.ts";
const usageEntry = "src/inventory/usage-worker.ts";
const commit = process.env.BOSUN_BUILD_COMMIT;
if (commit !== undefined && !/^[a-f0-9]{40}$/.test(commit)) throw new Error("Invalid bosund build commit");
rmSync(manifest, { force: true });
// The pinned release workflow provides this identity when building its standalone daemon.
const pin = target === "darwin-arm64" ? process.env[identityVariable] : undefined;
const run = async (argv: string[]) => command(argv, { capture: true });
const identity = pin !== undefined || stagingHelper ? await signingIdentity(pin, run) : undefined;
if (identity && (!identity.developerId || process.platform !== "darwin")) {
  throw new Error("Building a signed macOS daemon requires a Developer ID Application identity on macOS.");
}
const graphDir = mkdtempSync(join(tmpdir(), "bosun-build-modules-"));
const graphPath = join(graphDir, "modules.json");
try {
  const build = Bun.spawnSync([
    process.execPath, "build", "--compile", `--target=bun-${target}`, `--metafile=${graphPath}`,
    ...(commit ? [`--define=BOSUN_BUILD_COMMIT=${JSON.stringify(commit)}`] : []),
    // Internal terminal sessions start in a project directory.
    "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
    "src/cli.ts", "src/files/worker.ts", "src/adapters/claude/history-worker.ts", "src/projects/folder-worker.ts",
    watchdogEntry, usageEntry,
    "--outfile", binary,
  ], { cwd, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error("Bosund compilation failed");
  const graph = await Bun.file(graphPath).json() as { outputs: Record<string, { entryPoint?: string }> };
  if (!Object.values(graph.outputs).some(({ entryPoint }) => entryPoint === watchdogEntry)) {
    throw new Error("Compiled event loop watchdog entry is missing");
  }
  if (!Object.values(graph.outputs).some(({ entryPoint }) => entryPoint === usageEntry)) {
    throw new Error("Compiled usage worker entry is missing");
  }
  if (identity) {
    const id = stagingHelper ? "dev.bosun.bosund.staging" : "dev.bosun.bosund";
    await signMacosBosund(binary, id, identity.fingerprint, run);
  }
  if (target === `${process.platform}-${process.arch}`) {
    const watchdog = Bun.spawnSync([binary, WATCHDOG_CHECK_ARG], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    if (watchdog.exitCode !== 0) throw new Error("Compiled event loop watchdog check failed");
  }
} finally {
  rmSync(graphDir, { force: true, recursive: true });
}
await Bun.write(manifest, JSON.stringify({ version: VERSION, target, sha256: await sha256(binary), ...(commit && { commit }) }));
