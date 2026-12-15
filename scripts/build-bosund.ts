import { chmodSync, copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { WATCHDOG_CHECK_ARG } from "../apps/bosund/src/event-loop-watchdog.ts";
import { VERSION } from "../apps/bosund/src/version";
import { sha256 } from "./bosund-artifact";
import { identityVariable, signingIdentity, signMacosBosund } from "./macos-signing";
import { command } from "./release-tools";

type BuildTarget = "darwin-arm64" | "linux-x64";

const rustTargets: Record<BuildTarget, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
};

const args = process.argv.slice(2);
const target = args[0];
if (target !== "darwin-arm64" && target !== "linux-x64") throw new Error("Unsupported bosund build target");

let output: string | undefined;
let stagingHelper = false;
if (args.length === 2 && args[1] === "--staging-helper") {
  if (target !== "darwin-arm64") throw new Error("Invalid bosund build mode");
  stagingHelper = true;
} else if (args.length === 2) {
  const maybeOutput = args[1];
  if (!maybeOutput || maybeOutput.startsWith("--")) throw new Error("Invalid bosund build mode");
  output = maybeOutput;
} else if (args.length === 3) {
  const maybeOutput = args[1];
  if (!maybeOutput || maybeOutput.startsWith("--") || args[2] !== "--staging-helper" || target !== "darwin-arm64") {
    throw new Error("Invalid bosund build mode");
  }
  output = maybeOutput;
  stagingHelper = true;
} else if (args.length > 3) {
  throw new Error("Invalid bosund build mode");
}

const repo = join(import.meta.dir, "..");
const binary = output ? resolve(output) : join(repo, "apps", "bosund", "dist", `bosun-${target}`);
const manifest = `${binary}.build.json`;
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

const isNativeHost = target === `${process.platform}-${process.arch}`;
const useExplicitTarget = !isNativeHost || process.env.BOSUN_CARGO_EXPLICIT_TARGET === "1";
const rustTarget = rustTargets[target];
const configuredTargetDir = process.env.CARGO_TARGET_DIR?.trim();
const targetBase = configuredTargetDir
  ? resolve(configuredTargetDir)
  : join(repo, "crates", "bosund", "target");
const builtBinary = useExplicitTarget
  ? join(targetBase, rustTarget, "release", "bosund")
  : join(targetBase, "release", "bosund");

const cargoEnv: NodeJS.ProcessEnv = {
  ...process.env,
  BOSUN_VERSION: VERSION,
  ...(commit ? { BOSUN_BUILD_COMMIT: commit } : {}),
  ...(configuredTargetDir ? { CARGO_TARGET_DIR: targetBase } : {}),
};
delete cargoEnv.CARGO_BUILD_TARGET;

const cargoArgs = [
  "cargo", "build", "--release", "--locked",
  "--manifest-path", join(repo, "crates", "bosund", "Cargo.toml"),
  "--bin", "bosund",
  ...(useExplicitTarget ? ["--target", rustTarget] : []),
];
const build = Bun.spawnSync(cargoArgs, {
  cwd: repo,
  env: cargoEnv,
  stdin: "ignore",
  stdout: "inherit",
  stderr: "inherit",
});
if (build.exitCode !== 0) throw new Error("Bosund compilation failed");

mkdirSync(dirname(binary), { recursive: true });
if (resolve(builtBinary) !== binary) {
  rmSync(binary, { force: true });
  copyFileSync(builtBinary, binary);
}
chmodSync(binary, 0o755);

if (target === "darwin-arm64" && process.platform === "darwin") {
  const archs = command(["/usr/bin/lipo", "-archs", binary], { capture: true });
  if (archs !== "arm64") {
    throw new Error(`Expected an arm64 macOS bosund executable, got ${JSON.stringify(archs)}.`);
  }
  if (identity) {
    const id = stagingHelper ? "dev.bosun.bosund.staging" : "dev.bosun.bosund";
    await signMacosBosund(binary, id, identity.fingerprint, run);
  }
}

if (isNativeHost) {
  const watchdog = Bun.spawnSync([binary, WATCHDOG_CHECK_ARG], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  if (watchdog.exitCode !== 0) throw new Error("Compiled event loop watchdog check failed");
  const versionOutput = command([binary, "version"], { capture: true });
  if (versionOutput !== `bosun ${VERSION}`) {
    throw new Error(`Unexpected bosund version output: expected "bosun ${VERSION}", got ${JSON.stringify(versionOutput)}.`);
  }
}

await Bun.write(manifest, JSON.stringify({
  version: VERSION,
  target,
  sha256: await sha256(binary),
  runtime: "rust",
  ...(commit && { commit }),
}));
