// Without --staging this packages the stable release: the desktop app from apps/desktop with the Rust daemon inside.
// With --staging it packages the legacy client for signed demos and QA.
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { stagingRelayEndpoints } from "@bosun/identity";
import { sha256 } from "./bosund-artifact";
import { packageDesktopGpui, validateHttpsOrigin, type PackageOptions } from "./package-desktop-gpui";
import { packageMacos } from "./package-macos";
import { stagingBlobEndpoint } from "./package-client-relay";
import { appId, checkNativeRunner, checkNsh, clientBuild, clientVersion, command, git, repo, stageOutput, stableTag } from "./release-tools";

const identityName = "BOSUN_MACOS_SIGNING_IDENTITY";
const profileName = "BOSUN_MACOS_NOTARY_PROFILE";

const originName = "BOSUN_PRODUCTION_API_ORIGIN";

/** The stable desktop build: production service and storage, signed with the pinned identity. */
export function desktopRelease(outDir: string, pin: string, origin: string | undefined, daemon: string | undefined,
  desktopVersion: string): PackageOptions {
  if (!origin?.trim()) throw new Error(`Set ${originName} to the HTTPS origin of the production account service.`);
  const apiOrigin = validateHttpsOrigin(origin, originName);
  if (!apiOrigin.startsWith("https://")) throw new Error(`${originName} must use https://.`);
  if (desktopVersion !== clientVersion) {
    throw new Error(`apps/desktop/Cargo.toml (${desktopVersion}) must match the release version ${clientVersion}.`);
  }
  return {
    repoRoot: repo, target: "macos", outDir, dryRun: false, codesign: pin, embedBosunCli: true,
    ...(daemon && { bosunCliBin: daemon }),
    apiOrigin, releaseStorage: true, version: clientVersion, buildNumber: String(clientBuild),
    releaseChannel: "stable", releaseLabel: clientVersion, bundleId: appId, appName: "Bosun",
  };
}

interface StagingRelease {
  account: string;
  live?: string;
  blobOrigin?: string;
  build: number;
  commit: string;
}

export function releaseInputs(argv: readonly string[], buildNumber: string | undefined, readGit = git): {
  output: string;
  staging?: StagingRelease;
} {
  const [output, mode, account] = argv;
  if (output && argv.length === 1) return { output };
  const usage = "Usage: bun scripts/package-macos-release.ts <new-output-directory> [--staging <account-url> [--live-relay <origin>] [--blob-origin <https-origin>]]";
  if (!output || mode !== "--staging" || !account) throw new Error(usage);
  let live: string | undefined;
  let blobOrigin: string | undefined;
  for (let i = 3; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!value || value.startsWith("--")) throw new Error(usage);
    if (flag === "--live-relay" && live === undefined) live = value;
    else if (flag === "--blob-origin" && blobOrigin === undefined) blobOrigin = stagingBlobEndpoint(value).origin;
    else throw new Error(usage);
  }
  const endpoint = stagingRelayEndpoints(account, live);
  buildNumber ??= String(clientBuild);
  const build = /^[1-9][0-9]*$/.test(buildNumber) ? Number(buildNumber) : NaN;
  if (!Number.isSafeInteger(build)) throw new Error("Set BOSUN_STAGING_BUILD_NUMBER to the allocated staging release number.");
  if (readGit(["status", "--porcelain"])) throw new Error("Build the staging service from a clean checkout of the release commit.");
  const commit = readGit(["rev-parse", "HEAD"]);
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Could not verify the staging source commit.");
  return {
    output,
    staging: {
      account: endpoint.account.href,
      ...(endpoint.live && { live: endpoint.live }),
      ...(blobOrigin && { blobOrigin }),
      build,
      commit,
    },
  };
}

export async function releaseRunner(contents: string, metadata: Record<string, unknown>, staging?: StagingRelease): Promise<string> {
  if (metadata.CFBundleIdentifier !== (staging ? `${appId}.staging` : appId) ||
      metadata.CFBundleShortVersionString !== clientVersion || metadata.CFBundleVersion !== String(clientBuild)) {
    throw new Error("Unexpected macOS app metadata.");
  }
  const name = metadata.CFBundleExecutable;
  if (typeof name !== "string" || (staging ? !/^[A-Za-z][A-Za-z0-9 ._-]{0,127}$/.test(name) : name !== "bosun-desktop")) {
    throw new Error("Unexpected macOS app executable.");
  }
  if (staging && (metadata.BosunBuildCommit !== staging.commit || metadata.BosunBuildNumber !== staging.build ||
      metadata.BosunStagingAccountURL !== staging.account || metadata.BosunStagingLiveRelayURL !== staging.live ||
      metadata.BosunHelperSHA256 !== await sha256(join(contents, "Helpers", "bosund")))) {
    throw new Error("The staging helper does not match the signed app metadata.");
  }
  return join(contents, "MacOS", name);
}

async function packageRelease({ output, staging: release }: ReturnType<typeof releaseInputs>): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Build the macOS release on a Mac.");
  // The desktop app is cross-compiled elsewhere. The legacy client starts its own runner.
  if (release && process.arch !== "arm64") throw new Error("Build the staging client on Apple Silicon.");
  if (!stableTag.test(`v${clientVersion}`)) throw new Error("Invalid client version.");
  if (process.env.NSH_RUNTIME) throw new Error("Unset NSH_RUNTIME to build the Bosun native runner.");
  if (release) checkNsh();
  const pin = process.env[identityName]?.trim().toUpperCase();
  const profile = process.env[profileName]?.trim();
  const keychain = process.env.BOSUN_MACOS_NOTARY_KEYCHAIN?.trim();
  if (!pin || !/^[0-9A-F]{40}$/.test(pin) || !profile) {
    throw new Error(`Set ${identityName} and ${profileName}. See docs/packaging.md.`);
  }
  const identities = command(["/usr/bin/security", "find-identity", "-v", "-p", "codesigning"], { capture: true });
  if (!identities.split("\n").some((line) => line.trimStart().match(/^\d+\)\s+([0-9A-F]{40})\s+"Developer ID Application: /)?.[1] === pin)) {
    throw new Error("The approved Developer ID Application certificate is unavailable.");
  }

  await stageOutput(output, async (staging) => {
    let app: string;
    if (release) {
      app = await packageMacos(repo, false, pin, undefined, release.account, release.live, release);
    } else {
      const cargo = Bun.TOML.parse(await Bun.file(join(repo, "apps/desktop/Cargo.toml")).text()) as
        { workspace: { package: { version: string } } };
      const work = mkdtempSync(join(dirname(staging), ".bosun-desktop-"));
      try {
        app = await packageDesktopGpui(desktopRelease(work, pin, process.env[originName], process.env.BOSUN_CLI_BIN,
          cargo.workspace.package.version));
      } catch (error) {
        rmSync(work, { recursive: true, force: true });
        throw error;
      }
    }
    try {
      const contents = join(app, "Contents");
      const metadata = JSON.parse(command(["/usr/bin/plutil", "-convert", "json", "-o", "-", "--",
        join(contents, "Info.plist")], { capture: true }));
      const runner = await releaseRunner(contents, metadata, release);
      if (command(["/usr/bin/lipo", "-archs", runner], { capture: true }) !== "arm64") {
        throw new Error("Expected an Apple Silicon executable.");
      }
      if (command(["/usr/bin/lipo", "-archs", join(contents, "Helpers", release ? "bosund" : "bosun")], { capture: true }) !== "arm64") {
        throw new Error("Expected an Apple Silicon daemon helper.");
      }
      if (release) await checkNativeRunner(runner);
      const zip = join(staging, release ? `bosun-staging-${release.build}-macos-arm64.zip` : `bosun-client-${clientVersion}-macos-arm64.zip`);
      const zipApp = () => command(["/usr/bin/ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", app, zip]);
      zipApp();
      const notarization = JSON.parse(command(["/usr/bin/xcrun", "notarytool", "submit", zip,
        "--keychain-profile", profile, ...(keychain ? ["--keychain", keychain] : []),
        "--wait", "--timeout", "30m", "--output-format", "json"], { capture: true }));
      if (notarization.status !== "Accepted") throw new Error("Apple notarization did not accept the app.");
      command(["/usr/bin/xcrun", "stapler", "staple", app]);
      command(["/usr/bin/xcrun", "stapler", "validate", app]);
      command(["/usr/sbin/spctl", "--assess", "--type", "execute", app]);
      rmSync(zip);
      zipApp();
    } finally {
      rmSync(dirname(app), { recursive: true, force: true });
    }
  });
}

if (import.meta.main) await packageRelease(releaseInputs(process.argv.slice(2), process.env.BOSUN_STAGING_BUILD_NUMBER));
