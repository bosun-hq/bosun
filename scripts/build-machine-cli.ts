import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { WATCHDOG_CHECK_ARG } from "../apps/bosund/src/event-loop-watchdog.ts";
import { VERSION } from "../apps/bosund/src/version.ts";
import { sha256 } from "./bosund-artifact.ts";
import { identityVariable, signingIdentity, signMacosBosund } from "./macos-signing.ts";
import { command } from "./release-tools.ts";

export type MachineCliTarget = "darwin-arm64" | "linux-x64";

const SUPPORTED_TARGETS: readonly MachineCliTarget[] = ["darwin-arm64", "linux-x64"];

function parseTarget(raw: string | undefined): MachineCliTarget {
  if (raw === "darwin-arm64" || raw === "linux-x64") return raw;
  throw new Error(
    `Unsupported machine CLI build target: ${raw ?? "(missing)"}. Expected one of: ${SUPPORTED_TARGETS.join(", ")}`,
  );
}

/**
 * Compiles the standalone Bun TypeScript CLI + daemon (`apps/bosund/src/cli.ts`),
 * which includes full `bosun join` (`sponsor_invite`), `bosun login`, `bosun service`,
 * and `bosun daemon` support for both `linux-x64` and `darwin-arm64`.
 */
export async function buildMachineCli(options: {
  target: MachineCliTarget;
  output?: string;
  commit?: string;
}): Promise<{ binary: string; manifest: string; sha256: string; version: string }> {
  const { target } = options;
  const repo = join(import.meta.dir, "..");
  const cwd = join(repo, "apps", "bosund");
  const binary = options.output
    ? resolve(options.output)
    : join(cwd, "dist", `bosun-${target}`);
  const manifest = `${binary}.build.json`;
  const watchdogEntry = "src/event-loop-watchdog-worker.ts";
  const commit = options.commit ?? process.env.BOSUN_BUILD_COMMIT;
  if (commit !== undefined && !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error("Invalid BOSUN_BUILD_COMMIT (expected 40 lowercase hex chars)");
  }
  rmSync(manifest, { force: true });

  const pin = target === "darwin-arm64" ? process.env[identityVariable] : undefined;
  const run = async (argv: string[]) => command(argv, { capture: true });
  const identity = pin !== undefined ? await signingIdentity(pin, run) : undefined;
  if (identity && (!identity.developerId || process.platform !== "darwin")) {
    throw new Error("Building a signed macOS CLI requires a Developer ID Application identity on macOS.");
  }

  mkdirSync(dirname(binary), { recursive: true });
  const graphDir = mkdtempSync(join(tmpdir(), "bosun-cli-modules-"));
  const graphPath = join(graphDir, "modules.json");
  const stagedBinary = join(graphDir, `bosun-${target}`);
  try {
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        `--target=bun-${target}`,
        `--metafile=${graphPath}`,
        ...(commit ? [`--define=BOSUN_BUILD_COMMIT=${JSON.stringify(commit)}`] : []),
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        "src/cli.ts",
        "src/files/worker.ts",
        "src/adapters/claude/history-worker.ts",
        "src/projects/folder-worker.ts",
        watchdogEntry,
        "--outfile",
        stagedBinary,
      ],
      { cwd, stdout: "inherit", stderr: "inherit" },
    );
    if (build.exitCode !== 0) {
      throw new Error(`Bun standalone CLI compilation failed for ${target} (exit ${build.exitCode})`);
    }
    const graph = (await Bun.file(graphPath).json()) as {
      outputs: Record<string, { entryPoint?: string }>;
    };
    if (!Object.values(graph.outputs).some(({ entryPoint }) => entryPoint === watchdogEntry)) {
      throw new Error("Compiled event loop watchdog entry is missing from Bun CLI bundle");
    }
    rmSync(binary, { force: true });
    copyFileSync(stagedBinary, binary);
    chmodSync(binary, 0o755);

    if (identity) {
      await signMacosBosund(binary, "dev.bosun.bosund", identity.fingerprint, run);
    }

    if (target === `${process.platform}-${process.arch}`) {
      const watchdog = Bun.spawnSync([binary, WATCHDOG_CHECK_ARG], {
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      });
      if (watchdog.exitCode !== 0) {
        throw new Error("Compiled CLI event loop watchdog check failed");
      }
      const versionOutput = command([binary, "version"], { capture: true });
      if (versionOutput !== `bosun ${VERSION}`) {
        throw new Error(`Unexpected CLI version output: expected "bosun ${VERSION}", got ${JSON.stringify(versionOutput)}`);
      }
      const helpOutput = command([binary, "help"], { capture: true });
      if (!helpOutput.includes("bosun join")) {
        throw new Error("Compiled CLI help output does not include 'bosun join'");
      }
    }
  } finally {
    rmSync(graphDir, { recursive: true, force: true });
  }

  const digest = await sha256(binary);
  await Bun.write(
    manifest,
    JSON.stringify({
      version: VERSION,
      target,
      sha256: digest,
      runtime: "bun-standalone-ts",
      ...(commit ? { commit } : {}),
    }),
  );
  return { binary, manifest, sha256: digest, version: VERSION };
}

if (import.meta.main) {
  try {
    const [rawTarget, output, ...extra] = process.argv.slice(2);
    if (extra.length > 0 || rawTarget === "--help" || rawTarget === "-h") {
      console.log(
        "Usage: bun scripts/build-machine-cli.ts <darwin-arm64|linux-x64> [output-path]",
      );
      process.exit(rawTarget === "--help" || rawTarget === "-h" ? 0 : 1);
    }
    const target = parseTarget(rawTarget);
    const result = await buildMachineCli({ target, ...(output ? { output } : {}) });
    console.log(`Built Bosun CLI (${target} ${result.version}): ${result.binary} (${result.sha256})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
