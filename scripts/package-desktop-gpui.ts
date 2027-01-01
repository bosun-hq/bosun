#!/usr/bin/env bun
/**
 * Packager for the native GPUI Desktop app (`bosun-desktop`).
 *
 * Builds `apps/desktop/crates/bosun-desktop` in release mode and assembles:
 *  - macOS: `dist/Bosun.app` bundle (`Contents/MacOS/bosun-desktop`, `Contents/Info.plist`,
 *           `Contents/Resources/web-dist`, `Contents/Resources/AppIcon.icns`,
 *           `Contents/Resources/bosun.build.json`, bundled signed Rust daemon
 *           `Contents/Helpers/bosun`, optional codesign).
 *  - Linux: `dist/bosun-desktop-linux-<arch>.tar.gz` containing `bosun-desktop` + desktop metadata.
 *
 * Usage:
 *   bun scripts/package-desktop-gpui.ts [--target macos|linux] [--out dist] [--api-origin https://...]
 *     [--cli-release-url https://...] [--cli-version 0.1.4-rc.7] [--bosun-cli-bin PATH]
 *     [--embed-bosun-cli | --no-embed-bosun-cli] [--dry-run] [--codesign [identity]]
 *
 * With --compile-only it stops after the Rust build. CI runs that beside the build of the daemon, and the packaging
 * that follows finds the binary up to date. Give both the same --api-origin and --release-storage.
 */

import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { sha256 } from "./bosund-artifact.ts";
import { codesign } from "./macos-signing.ts";

export const SIPS_BIN = "/usr/bin/sips";
export const ICONUTIL_BIN = "/usr/bin/iconutil";

export const MACOS_ICONSET_ENTRIES = [
  { name: "icon_16x16.png", size: 16 },
  { name: "icon_16x16@2x.png", size: 32 },
  { name: "icon_32x32.png", size: 32 },
  { name: "icon_32x32@2x.png", size: 64 },
  { name: "icon_128x128.png", size: 128 },
  { name: "icon_128x128@2x.png", size: 256 },
  { name: "icon_256x256.png", size: 256 },
  { name: "icon_256x256@2x.png", size: 512 },
  { name: "icon_512x512.png", size: 512 },
  { name: "icon_512x512@2x.png", size: 1024 },
] as const;

export function resolveMacosIconPng(repoRoot: string): string | null {
  const candidates = [
    join(repoRoot, "apps", "client", "assets", "brand", "app-icon-macos.png"),
    join(repoRoot, "assets", "brand", "app-icon-macos.png"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function runQuietTool(argv: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(argv, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    const detail = (stderr.trim() || stdout.trim()).slice(0, 600);
    throw new Error(
      `Command '${basename(argv[0]!)}' failed with exit code ${exitCode}${detail ? `: ${detail}` : "."}`,
    );
  }
}

/**
 * Generates a valid multi-resolution macOS `AppIcon.icns` from the approved 1024x1024 PNG artwork
 * using native `/usr/bin/sips` and `/usr/bin/iconutil`. Always cleans up its temp `.iconset`.
 */
export async function buildMacosAppIconIcns(
  sourcePng: string,
  destIcns: string,
  opts: { dryRun?: boolean; cwd?: string } = {},
): Promise<void> {
  const resolvedSource = resolve(sourcePng);
  const resolvedDest = resolve(destIcns);
  if (!existsSync(resolvedSource)) {
    throw new Error(`macOS app icon source PNG not found at ${resolvedSource}`);
  }
  if (opts.dryRun) {
    console.log(`[dry-run] generate ${resolvedDest} from ${resolvedSource} via ${SIPS_BIN} + ${ICONUTIL_BIN}`);
    return;
  }
  if (!existsSync(SIPS_BIN) || !existsSync(ICONUTIL_BIN)) {
    throw new Error(`Native macOS icon tools (${SIPS_BIN}, ${ICONUTIL_BIN}) are required to build AppIcon.icns.`);
  }
  const cwd = opts.cwd ?? dirname(resolvedDest);
  const tmpRoot = mkdtempSync(join(tmpdir(), "bosun-appicon-"));
  const iconsetDir = join(tmpRoot, "AppIcon.iconset");
  try {
    mkdirSync(iconsetDir, { recursive: true });
    for (const entry of MACOS_ICONSET_ENTRIES) {
      const outPng = join(iconsetDir, entry.name);
      await runQuietTool(
        [SIPS_BIN, "-s", "format", "png", "-z", String(entry.size), String(entry.size), resolvedSource, "--out", outPng],
        cwd,
      );
    }
    mkdirSync(dirname(resolvedDest), { recursive: true });
    await runQuietTool([ICONUTIL_BIN, "-c", "icns", iconsetDir, "-o", resolvedDest], cwd);
    if (!existsSync(resolvedDest)) {
      throw new Error(`iconutil succeeded but did not create ${resolvedDest}`);
    }
    const header = readFileSync(resolvedDest);
    if (header.length < 16 || header.subarray(0, 4).toString("ascii") !== "icns") {
      throw new Error(`Generated file at ${resolvedDest} is not a valid Apple ICNS archive.`);
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export interface PackageOptions {
  repoRoot: string;
  target: "macos" | "linux";
  outDir: string;
  dryRun: boolean;
  codesign: string | boolean;
  embedBosunCli: boolean;
  bosunCliBin?: string;
  apiOrigin?: string;
  cliReleaseUrl?: string;
  cliVersion?: string;
  version: string;
  buildNumber: string;
  releaseChannel: string;
  releaseLabel: string;
  /** Keep keys and data in the production namespace even though `apiOrigin` names the service. */
  releaseStorage?: boolean;
  bundleId: string;
  appName: string;
}

export function validateHttpsOrigin(raw: string, flagName: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${flagName} must be a valid https:// origin (got '${raw}').`);
  }
  const isLoopback =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`${flagName} must use https:// (plaintext http:// is only allowed on loopback; got '${raw}').`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== "/")) {
    throw new Error(`${flagName} must be an origin without path, credentials, query, or fragment (got '${raw}').`);
  }
  return parsed.origin;
}

export function validateHttpsReleaseUrl(raw: string, flagName: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (/(?:^|\/)\.\.(?:\/|$)/.test(trimmed)) {
    throw new Error(`${flagName} must not contain '..' path traversal segments.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${flagName} must be a valid https:// URL (got '${raw}').`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${flagName} must be an https:// URL without credentials, query, or fragment (got '${raw}').`);
  }
  return trimmed;
}

export interface DaemonManifest {
  runtime: "rust";
  target?: string;
  version?: string;
  sha256?: string;
  commit?: string;
  [key: string]: unknown;
}

export function bundledHelperManifestPath(appContentsDir: string): string {
  return join(appContentsDir, "Resources", "bosun.build.json");
}

const VALID_CLI_TARGETS = new Set(["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]);

export function verifyDaemonBinary(
  binaryPath: string,
  manifestPathOverride?: string,
): DaemonManifest {
  const resolved = resolve(binaryPath);
  if (!existsSync(resolved)) {
    throw new Error(`Bundled Bosun CLI binary not found at ${resolved}`);
  }
  const manifestPath = manifestPathOverride ? resolve(manifestPathOverride) : `${resolved}.build.json`;
  if (!existsSync(manifestPath)) {
    throw new Error(
      `Missing ${basename(manifestPath)} for ${resolved}. Build the daemon with 'bun scripts/build-bosund.ts darwin-arm64'.`,
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`Invalid JSON in ${manifestPath}`);
  }
  if (parsed.runtime !== "rust") {
    throw new Error(
      `Refusing '${resolved}' (runtime=${String(parsed.runtime ?? "unknown")}). The app ships the Rust daemon, runtime='rust'.`,
    );
  }
  if (parsed.target !== undefined) {
    if (typeof parsed.target !== "string" || !VALID_CLI_TARGETS.has(parsed.target)) {
      throw new Error(`Invalid target in ${manifestPath}: ${String(parsed.target)}`);
    }
  }
  if (parsed.sha256 !== undefined) {
    if (typeof parsed.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(parsed.sha256)) {
      throw new Error(`Invalid sha256 in ${manifestPath}: expected 64 lowercase hex chars.`);
    }
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(readFileSync(resolved));
    const actual = hasher.digest("hex");
    if (actual !== parsed.sha256) {
      throw new Error(
        `Manifest sha256 mismatch for ${resolved}: manifest has ${parsed.sha256}, actual binary is ${actual}.`,
      );
    }
  }
  return parsed as DaemonManifest;
}

export interface HelperSigningPlan {
  entitlementsPath: string;
  signArgv: string[];
  verifyArgv: string[];
}

/**
 * Builds the macOS codesign + verify commands for the bundled daemon (`Contents/Helpers/bosun`).
 * Uses the entitlements of every other daemon build (`scripts/macos-signing.ts`), and enforces
 * `--identifier dev.bosun.bosund` for local peer checks.
 */
export function buildHelperCodesignPlan(
  destCli: string,
  identity: string,
  repoRoot: string,
): HelperSigningPlan {
  const entitlementsPath = join(repoRoot, "scripts", "bosund-macos.entitlements");
  const trimmedId = identity.trim();
  const isAdHoc = trimmedId === "-";
  const isSha1Pin = /^[A-Fa-f0-9]{40}$/.test(trimmedId);
  const requirement = isSha1Pin
    ? `identifier "dev.bosun.bosund" and certificate leaf = H"${trimmedId.toLowerCase()}"`
    : `identifier "dev.bosun.bosund"`;

  const signArgv = isAdHoc
    ? [
        codesign,
        "--force",
        "--sign",
        "-",
        "--identifier",
        "dev.bosun.bosund",
        "--entitlements",
        entitlementsPath,
        "--timestamp=none",
        "--",
        destCli,
      ]
    : [
        codesign,
        "--force",
        "--sign",
        trimmedId,
        "--identifier",
        "dev.bosun.bosund",
        "--options",
        "runtime",
        "--entitlements",
        entitlementsPath,
        "--timestamp",
        ...(isSha1Pin ? [`-r=designated => ${requirement}`] : []),
        "--",
        destCli,
      ];

  const verifyArgv = [
    codesign,
    "--verify",
    "--strict",
    `-R=${requirement} and entitlement["com.apple.security.cs.allow-jit"] exists`,
    "--",
    destCli,
  ];
  return { entitlementsPath, signArgv, verifyArgv };
}

/**
 * Writes a refreshed `.build.json` manifest for the bundled `Contents/Helpers/bosun` binary
 * (placed under `Contents/Resources/bosun.build.json` for macOS `.app` bundles so `Contents/Helpers`
 * holds ONLY signed Mach-O code objects) AFTER any Mach-O codesigning so its `sha256` matches the
 * final signed helper byte-for-byte.
 */
export async function writeBundledHelperManifest(
  destCli: string,
  sourceManifest: DaemonManifest,
  manifestPath?: string,
): Promise<DaemonManifest & { sha256: string }> {
  const outPath = manifestPath ? resolve(manifestPath) : `${destCli}.build.json`;
  const digest = await sha256(destCli);
  const updated: DaemonManifest & { sha256: string } = {
    ...sourceManifest,
    runtime: "rust",
    sha256: digest,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
  return updated;
}

export function parseArgs(
  argv: string[],
  repoRoot: string,
  env: Record<string, string | undefined> = process.env,
): PackageOptions {
  let target: "macos" | "linux" = process.platform === "darwin" ? "macos" : "linux";
  let outDir = join(repoRoot, "dist");
  let dryRun = false;
  let codesign: string | boolean = false;
  let embedBosunCliExplicit: boolean | undefined;
  let bosunCliBin: string | undefined = env.BOSUN_CLI_BIN?.trim() || undefined;
  let apiOrigin: string | undefined =
    env.BOSUN_DEFAULT_API_ORIGIN?.trim() || env.VITE_BOSUN_API_ORIGIN?.trim() || undefined;
  let cliReleaseUrl: string | undefined = env.VITE_BOSUN_CLI_RELEASE_URL?.trim() || undefined;
  let cliVersion: string | undefined = env.VITE_BOSUN_CLI_VERSION?.trim() || undefined;
  let version = "0.1.7";
  let buildNumber = "60";
  let releaseChannel = "rc";
  let releaseLabel = "0.1.4-rc.7";
  let releaseStorage = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--embed-bosund" || arg === "--embed-bosun-cli") {
      embedBosunCliExplicit = true;
    } else if (arg === "--no-embed-bosund" || arg === "--no-embed-bosun-cli") {
      embedBosunCliExplicit = false;
    } else if (arg === "--bosun-cli-bin") {
      const val = argv[++i];
      if (!val) throw new Error("--bosun-cli-bin requires a binary path.");
      bosunCliBin = resolve(repoRoot, val);
    } else if (arg.startsWith("--bosun-cli-bin=")) {
      const val = arg.slice("--bosun-cli-bin=".length);
      if (!val) throw new Error("--bosun-cli-bin requires a binary path.");
      bosunCliBin = resolve(repoRoot, val);
    } else if (arg === "--api-origin") {
      const val = argv[++i];
      if (!val) throw new Error("--api-origin requires an https:// origin.");
      apiOrigin = val;
    } else if (arg.startsWith("--api-origin=")) {
      const val = arg.slice("--api-origin=".length);
      if (!val) throw new Error("--api-origin requires an https:// origin.");
      apiOrigin = val;
    } else if (arg === "--cli-release-url") {
      const val = argv[++i];
      if (!val) throw new Error("--cli-release-url requires an https:// release base URL.");
      cliReleaseUrl = val;
    } else if (arg.startsWith("--cli-release-url=")) {
      const val = arg.slice("--cli-release-url=".length);
      if (!val) throw new Error("--cli-release-url requires an https:// release base URL.");
      cliReleaseUrl = val;
    } else if (arg === "--cli-version") {
      const val = argv[++i];
      if (!val) throw new Error("--cli-version requires a version string.");
      cliVersion = val;
    } else if (arg.startsWith("--cli-version=")) {
      const val = arg.slice("--cli-version=".length);
      if (!val) throw new Error("--cli-version requires a version string.");
      cliVersion = val;
    } else if (arg === "--codesign") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        codesign = next;
        i++;
      } else {
        codesign = true;
      }
    } else if (arg === "--target") {
      const val = argv[++i];
      if (val !== "macos" && val !== "linux") {
        throw new Error(`Unsupported --target '${val}'. Expected 'macos' or 'linux'.`);
      }
      target = val;
    } else if (arg.startsWith("--target=")) {
      const val = arg.slice("--target=".length);
      if (val !== "macos" && val !== "linux") {
        throw new Error(`Unsupported --target '${val}'. Expected 'macos' or 'linux'.`);
      }
      target = val;
    } else if (arg === "--out") {
      const val = argv[++i];
      if (!val) throw new Error("--out requires a directory path.");
      outDir = resolve(repoRoot, val);
    } else if (arg === "--version") {
      const val = argv[++i];
      if (!val) throw new Error("--version requires a version string.");
      version = val;
    } else if (arg === "--build") {
      const val = argv[++i];
      if (!val) throw new Error("--build requires a numeric build string.");
      buildNumber = val;
    } else if (arg === "--channel") {
      const val = argv[++i];
      if (!val) throw new Error("--channel requires a release channel string.");
      releaseChannel = val;
    } else if (arg === "--release-storage") {
      releaseStorage = true;
    } else if (arg === "--release-label") {
      const val = argv[++i];
      if (!val) throw new Error("--release-label requires a release label string.");
      releaseLabel = val;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun scripts/package-desktop-gpui.ts [--target macos|linux] [--out dist] [--api-origin https://...] [--cli-release-url https://...] [--cli-version 0.1.4-rc.7] [--bosun-cli-bin PATH] [--embed-bosun-cli|--no-embed-bosun-cli] [--version 0.1.4] [--build 60] [--channel rc] [--release-label 0.1.4-rc.7] [--release-storage] [--compile-only] [--dry-run] [--codesign [identity]]",
      );
      process.exit(0);
    }
  }

  const normalizedApiOrigin = apiOrigin ? validateHttpsOrigin(apiOrigin, "--api-origin") : undefined;
  const normalizedCliReleaseUrl = cliReleaseUrl
    ? validateHttpsReleaseUrl(cliReleaseUrl, "--cli-release-url")
    : undefined;
  const embedBosunCli = embedBosunCliExplicit ?? target === "macos";

  return {
    repoRoot,
    target,
    outDir,
    dryRun,
    codesign,
    embedBosunCli,
    ...(bosunCliBin ? { bosunCliBin } : {}),
    ...(normalizedApiOrigin ? { apiOrigin: normalizedApiOrigin } : {}),
    ...(normalizedCliReleaseUrl ? { cliReleaseUrl: normalizedCliReleaseUrl } : {}),
    ...(cliVersion ? { cliVersion } : {}),
    version,
    buildNumber,
    releaseChannel,
    releaseLabel,
    ...(releaseStorage ? { releaseStorage } : {}),
    bundleId: "dev.bosun.client",
    appName: "Bosun",
  };
}

function escapePlistXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const appEntitlements = (repoRoot: string) => join(repoRoot, "scripts", "bosun-desktop-macos.entitlements");

/** Why the system asks for these folders. The background service carries the same texts. */
function folderUsage(): string {
  const text = readFileSync(join(import.meta.dir, "../crates/bosund/Info.plist"), "utf8");
  return [...text.matchAll(/ {2}<key>NS\w+FolderUsageDescription<\/key>\n.*\n| {2}<key>NSRemovableVolumesUsageDescription<\/key>\n.*\n/g)].join("");
}

export function buildInfoPlist(opts: PackageOptions, hasIcon: boolean): string {
  const iconEntry = hasIcon
    ? `  <key>CFBundleIconFile</key>\n  <string>AppIcon</string>\n`
    : "";
  const apiOriginEntry = opts.apiOrigin
    ? `  <key>BosunDefaultApiOrigin</key>\n  <string>${escapePlistXml(opts.apiOrigin)}</string>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${escapePlistXml(opts.appName)}</string>
  <key>CFBundleExecutable</key>
  <string>bosun-desktop</string>
  <key>CFBundleIdentifier</key>
  <string>${escapePlistXml(opts.bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${escapePlistXml(opts.appName)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${escapePlistXml(opts.version)}</string>
  <key>CFBundleVersion</key>
  <string>${escapePlistXml(opts.buildNumber)}</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key>
      <string>${escapePlistXml(opts.bundleId)}</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>bosun</string>
      </array>
    </dict>
  </array>
  <key>BosunReleaseChannel</key>
  <string>${escapePlistXml(opts.releaseChannel)}</string>
  <key>BosunReleaseLabel</key>
  <string>${escapePlistXml(opts.releaseLabel)}</string>
${apiOriginEntry}  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
  <key>NSLocalNetworkUsageDescription</key>
  <string>用来在本地网络里直接连接你的其他电脑。</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>语音输入时把你说的话变成文字，录音不离开这台电脑。</string>
${folderUsage()}  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
${iconEntry}</dict>
</plist>
`;
}

export function buildStepEnv(
  opts: PackageOptions,
  baseEnv: Record<string, string | undefined> = process.env,
): { webEnv: Record<string, string | undefined>; cargoEnv: Record<string, string | undefined> } {
  const webEnv: Record<string, string | undefined> = { ...baseEnv };
  const cargoEnv: Record<string, string | undefined> = { ...baseEnv };
  if (opts.apiOrigin) {
    webEnv.VITE_BOSUN_API_ORIGIN = opts.apiOrigin;
    cargoEnv.BOSUN_DEFAULT_API_ORIGIN = opts.apiOrigin;
  }
  if (opts.cliReleaseUrl) {
    webEnv.VITE_BOSUN_CLI_RELEASE_URL = opts.cliReleaseUrl;
  }
  if (opts.cliVersion) {
    webEnv.VITE_BOSUN_CLI_VERSION = opts.cliVersion;
  }
  // Same rule as `package-macos.ts` / `package-linux.ts`: a package built against the default
  // production service stores device keys and the local database in the production namespace
  // (`dev.bosun.*`); one built against a custom endpoint keeps the development namespace
  // (`dev.bosun.dev.*`). The stable release names its production service and passes `releaseStorage`.
  // Always set explicitly — `bosun-client-core` reads it with `option_env!`,
  // and an inherited or missing value would silently ship production builds on dev storage.
  cargoEnv.BOSUN_RELEASE_STORAGE = opts.apiOrigin && !opts.releaseStorage ? "0" : "1";
  // `desktopCargoBuild` names the target, so an inherited one must not move the output.
  delete cargoEnv.CARGO_BUILD_TARGET;
  return { webEnv, cargoEnv };
}

/**
 * The cargo command for `bosun-desktop` and the binary it writes. The macOS app is arm64 only,
 * so any other host, such as an Intel Mac, cross-compiles it.
 */
export function desktopCargoBuild(
  opts: Pick<PackageOptions, "repoRoot" | "target">,
  host = `${process.platform}-${process.arch}`,
  targetDir = process.env.CARGO_TARGET_DIR?.trim(),
): { argv: string[]; binary: string } {
  const desktop = join(opts.repoRoot, "apps", "desktop");
  const rustTarget = opts.target === "macos" && host !== "darwin-arm64" ? "aarch64-apple-darwin" : undefined;
  return {
    argv: [
      "cargo", "build", "--release", "--manifest-path", join(desktop, "Cargo.toml"), "--bin", "bosun-desktop",
      ...(rustTarget ? ["--target", rustTarget] : []),
    ],
    binary: join(
      targetDir ? resolve(opts.repoRoot, targetDir) : join(desktop, "target"),
      ...(rustTarget ? [rustTarget] : []),
      "release",
      "bosun-desktop",
    ),
  };
}

async function runStep(
  argv: string[],
  cwd: string,
  dryRun: boolean,
  env?: Record<string, string | undefined>,
): Promise<void> {
  if (dryRun) {
    console.log(`[dry-run] ${argv.join(" ")}`);
    return;
  }
  const proc = Bun.spawn(argv, {
    cwd,
    env: env as Record<string, string> | undefined,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`Command '${basename(argv[0]!)}' failed with exit code ${exitCode}.`);
  }
}

/** Builds `bosun-desktop` as `packageDesktopGpui` does, without packaging it. */
export async function compileDesktopGpui(opts: PackageOptions): Promise<void> {
  await runStep(desktopCargoBuild(opts).argv, opts.repoRoot, opts.dryRun, buildStepEnv(opts).cargoEnv);
}

export async function packageDesktopGpui(opts: PackageOptions): Promise<string> {
  const { binary: releaseBin } = desktopCargoBuild(opts);
  const webDistDir = join(opts.repoRoot, "apps", "web", "dist");
  const iconPng = resolveMacosIconPng(opts.repoRoot);
  const { webEnv } = buildStepEnv(opts);

  if (opts.bosunCliBin) {
    verifyDaemonBinary(opts.bosunCliBin);
  }

  // 1. Build the ONE shared Web UI bundle (`apps/web/dist`) with build-time API origin & CLI release settings.
  await runStep(
    ["bun", "run", "--cwd", join(opts.repoRoot, "apps", "web"), "build"],
    opts.repoRoot,
    opts.dryRun,
    webEnv,
  );

  // 2. Build the native desktop binary (`bosun-desktop`) with matching build-time BOSUN_DEFAULT_API_ORIGIN.
  await compileDesktopGpui(opts);

  if (opts.target === "macos") {
    const appDir = join(opts.outDir, `${opts.appName}.app`);
    const contentsDir = join(appDir, "Contents");
    const macosDir = join(contentsDir, "MacOS");
    const resourcesDir = join(contentsDir, "Resources");
    const webDestDir = join(resourcesDir, "web-dist");
    const helpersDir = join(contentsDir, "Helpers");
    const destIcns = join(resourcesDir, "AppIcon.icns");
    const destHelperManifest = bundledHelperManifestPath(contentsDir);
    if (!iconPng) {
      throw new Error(
        `Missing macOS app icon PNG (checked apps/client/assets/brand/app-icon-macos.png and assets/brand/app-icon-macos.png under ${opts.repoRoot}).`,
      );
    }
    const plistXml = buildInfoPlist(opts, true);

    if (opts.dryRun) {
      console.log(`[dry-run] assemble macOS bundle at ${appDir}`);
      if (opts.apiOrigin) {
        console.log(`[dry-run] default API origin: ${opts.apiOrigin}`);
      }
      console.log(`[dry-run] write ${join(contentsDir, "Info.plist")} (${plistXml.length} bytes)`);
      console.log(`[dry-run] copy ${releaseBin} -> ${join(macosDir, "bosun-desktop")}`);
      console.log(`[dry-run] bundle shared Web UI ${webDistDir} -> ${webDestDir}`);
      await buildMacosAppIconIcns(iconPng, destIcns, { dryRun: true, cwd: opts.repoRoot });
      if (opts.embedBosunCli) {
        const cliSource = opts.bosunCliBin ?? "bun scripts/build-bosund.ts darwin-arm64";
        console.log(`[dry-run] embed the Rust daemon (${cliSource}) -> ${join(helpersDir, "bosun")}`);
        console.log(`[dry-run] write helper manifest -> ${destHelperManifest}`);
      }
      if (opts.codesign) {
        const identity = typeof opts.codesign === "string" ? opts.codesign : "-";
        if (opts.embedBosunCli) {
          const plan = buildHelperCodesignPlan(join(helpersDir, "bosun"), identity, opts.repoRoot);
          console.log(`[dry-run] ${plan.signArgv.join(" ")}`);
          console.log(`[dry-run] ${plan.verifyArgv.join(" ")}`);
          console.log(`[dry-run] refresh ${destHelperManifest} sha256 after helper signing`);
        }
        const appRuntimeArgs = identity === "-" ? ["--timestamp=none"] : ["--options", "runtime", "--timestamp"];
        console.log(`[dry-run] ${codesign} --force ${appRuntimeArgs.join(" ")} --entitlements ${appEntitlements(opts.repoRoot)} --identifier ${opts.bundleId} --sign ${identity} -- ${appDir}`);
      }
      return appDir;
    }

    if (!existsSync(releaseBin)) {
      throw new Error(`Expected built binary at ${releaseBin}`);
    }
    if (!existsSync(join(webDistDir, "index.html"))) {
      throw new Error(`Expected built shared Web UI at ${webDistDir}`);
    }

    rmSync(appDir, { recursive: true, force: true });
    mkdirSync(macosDir, { recursive: true });
    mkdirSync(resourcesDir, { recursive: true });

    const destBin = join(macosDir, "bosun-desktop");
    copyFileSync(releaseBin, destBin);
    chmodSync(destBin, 0o755);
    cpSync(webDistDir, webDestDir, { recursive: true });
    // Generate multi-resolution Resources/AppIcon.icns and write Info.plist BEFORE codesigning.
    await buildMacosAppIconIcns(iconPng, destIcns, { cwd: opts.repoRoot });
    writeFileSync(join(contentsDir, "Info.plist"), plistXml, "utf8");

    let helperSourceManifest: DaemonManifest | undefined;
    if (opts.embedBosunCli) {
      let cliSourcePath = opts.bosunCliBin;
      if (!cliSourcePath) {
        cliSourcePath = join(opts.repoRoot, "crates", "bosund", "target", "release", "bosun-darwin-arm64");
        await runStep(["bun", join(opts.repoRoot, "scripts", "build-bosund.ts"), "darwin-arm64", cliSourcePath], opts.repoRoot, false);
      }
      helperSourceManifest = verifyDaemonBinary(cliSourcePath);
      mkdirSync(helpersDir, { recursive: true });
      const destCli = join(helpersDir, "bosun");
      copyFileSync(cliSourcePath, destCli);
      chmodSync(destCli, 0o755);
      // Keep Contents/Helpers restricted to signed Mach-O helper binaries only; place metadata
      // under Contents/Resources/bosun.build.json (refreshed with post-sign sha256 if codesigned).
      await writeBundledHelperManifest(destCli, helperSourceManifest, destHelperManifest);
    }

    if (opts.codesign) {
      const identity = typeof opts.codesign === "string" ? opts.codesign : "-";
      const appRuntimeArgs = identity === "-" ? ["--timestamp=none"] : ["--options", "runtime", "--timestamp"];
      if (opts.embedBosunCli && helperSourceManifest) {
        const destCli = join(helpersDir, "bosun");
        const plan = buildHelperCodesignPlan(destCli, identity, opts.repoRoot);
        if (!existsSync(plan.entitlementsPath)) {
          throw new Error(`Missing macOS helper entitlements at ${plan.entitlementsPath}`);
        }
        await runStep(plan.signArgv, opts.repoRoot, false);
        await runStep(plan.verifyArgv, opts.repoRoot, false);
        // Re-hash signed Mach-O helper into Contents/Resources/bosun.build.json BEFORE sealing Bosun.app.
        await writeBundledHelperManifest(destCli, helperSourceManifest, destHelperManifest);
      }
      await runStep(
        [codesign, "--force", ...appRuntimeArgs, "--entitlements", appEntitlements(opts.repoRoot), "--identifier", opts.bundleId, "--sign", identity, "--", appDir],
        opts.repoRoot,
        false,
      );
      await runStep([codesign, "--verify", "--deep", "--strict", "--", appDir], opts.repoRoot, false);
    }

    console.log(`Packaged macOS GPUI app bundle: ${appDir}`);
    return appDir;
  }

  // Linux tarball target
  const arch = process.arch;
  const stageDir = join(opts.outDir, `bosun-desktop-linux-${arch}`);
  const tarball = join(opts.outDir, `bosun-desktop-linux-${arch}.tar.gz`);

  if (opts.dryRun) {
    console.log(`[dry-run] bundle shared Web UI ${webDistDir} -> ${join(stageDir, "web-dist")}`);
    console.log(`[dry-run] assemble Linux package at ${tarball}`);
    return tarball;
  }

  if (!existsSync(releaseBin)) {
    throw new Error(`Expected built binary at ${releaseBin}`);
  }
  if (!existsSync(join(webDistDir, "index.html"))) {
    throw new Error(`Expected built shared Web UI at ${webDistDir}`);
  }

  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(join(stageDir, "bin"), { recursive: true });
  copyFileSync(releaseBin, join(stageDir, "bin", "bosun-desktop"));
  chmodSync(join(stageDir, "bin", "bosun-desktop"), 0o755);
  cpSync(webDistDir, join(stageDir, "web-dist"), { recursive: true });
  writeFileSync(
    join(stageDir, "bosun-desktop.desktop"),
    `[Desktop Entry]\nType=Application\nName=${opts.appName}\nExec=bosun-desktop\nCategories=Development;\nTerminal=false\n`,
    "utf8",
  );
  await runStep(["tar", "-czf", tarball, "-C", opts.outDir, basename(stageDir)], opts.repoRoot, false);
  rmSync(stageDir, { recursive: true, force: true });
  console.log(`Packaged Linux GPUI tarball: ${tarball}`);
  return tarball;
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, "..");
  const args = process.argv.slice(2);
  const opts = parseArgs(args.filter(arg => arg !== "--compile-only"), repoRoot);
  await (args.includes("--compile-only") ? compileDesktopGpui(opts) : packageDesktopGpui(opts));
}
