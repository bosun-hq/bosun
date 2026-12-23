#!/usr/bin/env bun
/**
 * Packager for the native GPUI Desktop app (`bosun-desktop`).
 *
 * Builds `apps/desktop/crates/bosun-desktop` in release mode and assembles:
 *  - macOS: `dist/Bosun.app` bundle (`Contents/MacOS/bosun-desktop`, `Contents/Info.plist`,
 *           optional embedded `Contents/Helpers/bosund`, optional icon & codesign).
 *  - Linux: `dist/bosun-desktop-linux-<arch>.tar.gz` containing `bosun-desktop` + desktop metadata.
 *
 * Usage:
 *   bun scripts/package-desktop-gpui.ts [--target macos|linux] [--out dist] [--dry-run] [--codesign [identity]] [--embed-bosund]
 */

import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface PackageOptions {
  repoRoot: string;
  target: "macos" | "linux";
  outDir: string;
  dryRun: boolean;
  codesign: string | boolean;
  embedBosund: boolean;
  version: string;
  buildNumber: string;
  releaseChannel: string;
  releaseLabel: string;
  bundleId: string;
  appName: string;
}

export function parseArgs(argv: string[], repoRoot: string): PackageOptions {
  let target: "macos" | "linux" = process.platform === "darwin" ? "macos" : "linux";
  let outDir = join(repoRoot, "dist");
  let dryRun = false;
  let codesign: string | boolean = false;
  let embedBosund = false;
  let version = "0.1.4";
  let buildNumber = "60";
  let releaseChannel = "rc";
  let releaseLabel = "0.1.4-rc.7";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--embed-bosund") {
      embedBosund = true;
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
    } else if (arg === "--release-label") {
      const val = argv[++i];
      if (!val) throw new Error("--release-label requires a release label string.");
      releaseLabel = val;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun scripts/package-desktop-gpui.ts [--target macos|linux] [--out dist] [--version 0.1.4] [--build 60] [--channel rc] [--release-label 0.1.4-rc.7] [--dry-run] [--codesign [identity]] [--embed-bosund]",
      );
      process.exit(0);
    }
  }

  return {
    repoRoot,
    target,
    outDir,
    dryRun,
    codesign,
    embedBosund,
    version,
    buildNumber,
    releaseChannel,
    releaseLabel,
    bundleId: "dev.bosun.client",
    appName: "Bosun",
  };
}

export function buildInfoPlist(opts: PackageOptions, hasIcon: boolean): string {
  const iconEntry = hasIcon
    ? `  <key>CFBundleIconFile</key>\n  <string>AppIcon</string>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${opts.appName}</string>
  <key>CFBundleExecutable</key>
  <string>bosun-desktop</string>
  <key>CFBundleIdentifier</key>
  <string>${opts.bundleId}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${opts.appName}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${opts.version}</string>
  <key>CFBundleVersion</key>
  <string>${opts.buildNumber}</string>
  <key>BosunReleaseChannel</key>
  <string>${opts.releaseChannel}</string>
  <key>BosunReleaseLabel</key>
  <string>${opts.releaseLabel}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
  <key>NSLocalNetworkUsageDescription</key>
  <string>Connect directly to your paired Bosun machines on your local network.</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
${iconEntry}</dict>
</plist>
`;
}

async function runStep(argv: string[], cwd: string, dryRun: boolean): Promise<void> {
  if (dryRun) {
    console.log(`[dry-run] ${argv.join(" ")}`);
    return;
  }
  const proc = Bun.spawn(argv, {
    cwd,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`Command '${basename(argv[0]!)}' failed with exit code ${exitCode}.`);
  }
}

export async function packageDesktopGpui(opts: PackageOptions): Promise<string> {
  const manifestPath = join(opts.repoRoot, "apps", "desktop", "Cargo.toml");
  const releaseBin = join(opts.repoRoot, "apps", "desktop", "target", "release", "bosun-desktop");
  const webDistDir = join(opts.repoRoot, "apps", "web", "dist");
  const iconPng = join(opts.repoRoot, "assets", "brand", "app-icon-macos.png");
  const iconSvg = join(opts.repoRoot, "assets", "brand", "app-icon-macos.svg");

  // 1. Build the ONE shared Web UI bundle (`apps/web/dist`) embedded in the desktop package
  await runStep(["bun", "run", "--cwd", join(opts.repoRoot, "apps", "web"), "build"], opts.repoRoot, opts.dryRun);

  // 2. Build the native GPUI desktop binary (`bosun-desktop`)
  await runStep(
    ["cargo", "build", "--release", "--manifest-path", manifestPath, "--bin", "bosun-desktop"],
    opts.repoRoot,
    opts.dryRun,
  );

  if (opts.target === "macos") {
    const appDir = join(opts.outDir, `${opts.appName}.app`);
    const contentsDir = join(appDir, "Contents");
    const macosDir = join(contentsDir, "MacOS");
    const resourcesDir = join(contentsDir, "Resources");
    const webDestDir = join(resourcesDir, "web-dist");
    const helpersDir = join(contentsDir, "Helpers");
    const hasIcon = existsSync(iconPng);
    const plistXml = buildInfoPlist(opts, hasIcon);

    if (opts.dryRun) {
      console.log(`[dry-run] assemble macOS bundle at ${appDir}`);
      console.log(`[dry-run] write ${join(contentsDir, "Info.plist")} (${plistXml.length} bytes)`);
      console.log(`[dry-run] copy ${releaseBin} -> ${join(macosDir, "bosun-desktop")}`);
      console.log(`[dry-run] bundle shared Web UI ${webDistDir} -> ${webDestDir}`);
      if (hasIcon) {
        console.log(`[dry-run] copy icon ${iconPng} -> ${join(resourcesDir, "AppIcon.png")}`);
      } else if (existsSync(iconSvg)) {
        console.log(`[dry-run] found SVG brand mark at ${iconSvg} (copy to Resources)`);
      }
      if (opts.embedBosund) {
        console.log(`[dry-run] embed bosund helper into ${join(helpersDir, "bosund")}`);
      }
      if (opts.codesign) {
        const identity = typeof opts.codesign === "string" ? opts.codesign : "-";
        console.log(`[dry-run] codesign --force --deep --sign ${identity} ${appDir}`);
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
    writeFileSync(join(contentsDir, "Info.plist"), plistXml, "utf8");

    if (hasIcon) {
      copyFileSync(iconPng, join(resourcesDir, "AppIcon.png"));
    } else if (existsSync(iconSvg)) {
      copyFileSync(iconSvg, join(resourcesDir, "app-icon-macos.svg"));
    }

    if (opts.embedBosund) {
      const bosundManifest = join(opts.repoRoot, "crates", "bosund", "Cargo.toml");
      await runStep(
        ["cargo", "build", "--release", "--manifest-path", bosundManifest, "--bin", "bosund"],
        opts.repoRoot,
        false,
      );
      const bosundBin = join(opts.repoRoot, "crates", "bosund", "target", "release", "bosund");
      if (existsSync(bosundBin)) {
        mkdirSync(helpersDir, { recursive: true });
        const destHelper = join(helpersDir, "bosund");
        copyFileSync(bosundBin, destHelper);
        chmodSync(destHelper, 0o755);
      }
    }

    if (opts.codesign) {
      const identity = typeof opts.codesign === "string" ? opts.codesign : "-";
      await runStep(
        ["codesign", "--force", "--deep", "--options", "runtime", "--sign", identity, appDir],
        opts.repoRoot,
        false,
      );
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
  const opts = parseArgs(process.argv.slice(2), repoRoot);
  await packageDesktopGpui(opts);
}
