import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { codesign } from "./macos-signing.ts";
import {
  buildHelperCodesignPlan,
  buildInfoPlist,
  buildMacosAppIconIcns,
  buildStepEnv,
  bundledHelperManifestPath,
  desktopCargoBuild,
  ICONUTIL_BIN,
  MACOS_ICONSET_ENTRIES,
  packageDesktopGpui,
  parseArgs,
  resolveMacosIconPng,
  verifyDaemonBinary,
  writeBundledHelperManifest,
} from "./package-desktop-gpui.ts";

const temps: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("package-desktop-gpui.ts", () => {
  test("builds the macOS app for arm64 on every host and finds the binary cargo wrote", () => {
    const macos = { repoRoot: "/repo", target: "macos" } as const;
    const native = desktopCargoBuild(macos, "darwin-arm64", "");
    expect(native.argv).not.toContain("--target");
    expect(native.binary).toBe("/repo/apps/desktop/target/release/bosun-desktop");

    const intel = desktopCargoBuild(macos, "darwin-x64", "");
    expect(intel.argv.slice(-2)).toEqual(["--target", "aarch64-apple-darwin"]);
    expect(intel.binary).toBe("/repo/apps/desktop/target/aarch64-apple-darwin/release/bosun-desktop");

    const linux = desktopCargoBuild({ repoRoot: "/repo", target: "linux" }, "linux-x64", "");
    expect(linux.argv).not.toContain("--target");
    expect(linux.binary).toBe("/repo/apps/desktop/target/release/bosun-desktop");

    // The signed release builds in a temporary CARGO_TARGET_DIR.
    expect(desktopCargoBuild(macos, "darwin-arm64", "/signing/cargo").binary).toBe("/signing/cargo/release/bosun-desktop");
    expect(buildStepEnv(parseArgs(["--target", "macos"], "/repo", {}), { CARGO_BUILD_TARGET: "x86_64-apple-darwin" })
      .cargoEnv.CARGO_BUILD_TARGET).toBeUndefined();
  });

  test("parses build-time API origin, CLI release metadata, and defaults embedBosunCli=true on macOS", () => {
    const opts = parseArgs(
      [
        "--target",
        "macos",
        "--api-origin",
        "https://beta.example.test/",
        "--cli-release-url",
        "https://github.com/example/bosun/releases/download/v0.1.4-rc.7/",
        "--cli-version",
        "0.1.4-rc.7",
        "--dry-run",
      ],
      "/repo",
      {},
    );
    expect(opts.target).toBe("macos");
    expect(opts.embedBosunCli).toBe(true);
    expect(opts.apiOrigin).toBe("https://beta.example.test");
    expect(opts.cliReleaseUrl).toBe("https://github.com/example/bosun/releases/download/v0.1.4-rc.7");
    expect(opts.cliVersion).toBe("0.1.4-rc.7");

    const { webEnv, cargoEnv } = buildStepEnv(opts, {});
    expect(webEnv.VITE_BOSUN_API_ORIGIN).toBe("https://beta.example.test");
    expect(webEnv.VITE_BOSUN_CLI_RELEASE_URL).toBe(
      "https://github.com/example/bosun/releases/download/v0.1.4-rc.7",
    );
    expect(webEnv.VITE_BOSUN_CLI_VERSION).toBe("0.1.4-rc.7");
    expect(cargoEnv.BOSUN_DEFAULT_API_ORIGIN).toBe("https://beta.example.test");
    // A custom endpoint is not production: keys and data stay in the development namespace.
    expect(cargoEnv.BOSUN_RELEASE_STORAGE).toBe("0");
    // The default production package opts into production storage, whatever the shell exported.
    const { apiOrigin: _customOrigin, ...defaultEndpoint } = opts;
    const production = buildStepEnv(defaultEndpoint, { BOSUN_RELEASE_STORAGE: "0" });
    expect(production.cargoEnv.BOSUN_RELEASE_STORAGE).toBe("1");
    expect(production.cargoEnv.BOSUN_DEFAULT_API_ORIGIN).toBeUndefined();
    // The stable release names its production service and still uses production storage.
    const stable = buildStepEnv({ ...opts, releaseStorage: true }, {});
    expect(stable.cargoEnv.BOSUN_RELEASE_STORAGE).toBe("1");
    expect(stable.cargoEnv.BOSUN_DEFAULT_API_ORIGIN).toBe("https://beta.example.test");

    const plist = buildInfoPlist(opts, true);
    expect(plist).toContain("<key>BosunDefaultApiOrigin</key>");
    expect(plist).toContain("<string>https://beta.example.test</string>");
    expect(plist).toContain("<string>dev.bosun.client</string>");
    expect(plist).toContain("<string>0.1.7</string>");
    expect(plist).toContain("<string>60</string>");
    // What the system says when it asks for these, for the app and for the service, which has no bundle of its own.
    const daemon = readFileSync(join(import.meta.dir, "../crates/bosund/Info.plist"), "utf8");
    for (const place of ["DesktopFolder", "DocumentsFolder", "DownloadsFolder", "RemovableVolumes"]) {
      const text = new RegExp(`<key>NS${place}UsageDescription</key>\\n  <string>.+</string>`).exec(daemon)?.[0];
      expect(text).toBeDefined();
      expect(plist).toContain(text!);
    }
    expect(daemon).toContain("<key>NSAppleEventsUsageDescription</key>");
    // The browser page after a sign-in links back to the app.
    expect(plist).toMatch(/<key>CFBundleURLSchemes<\/key>\s*<array>\s*<string>bosun<\/string>/);
  });

  test("rejects plaintext non-loopback API origin and path-traversal CLI release URLs", () => {
    expect(() =>
      parseArgs(["--target", "macos", "--api-origin", "http://beta.example.test"], "/repo", {}),
    ).toThrow(/https:\/\//);

    expect(() =>
      parseArgs(
        ["--target", "macos", "--api-origin", "https://beta.example.test/extra"],
        "/repo",
        {},
      ),
    ).toThrow(/without path/);

    expect(() =>
      parseArgs(
        ["--target", "macos", "--cli-release-url", "https://example.test/releases/../escape"],
        "/repo",
        {},
      ),
    ).toThrow(/\.\./);

    // Loopback http:// is explicitly allowed for isolated local integration testing.
    const localOpts = parseArgs(
      ["--target", "macos", "--api-origin", "http://127.0.0.1:4321", "--no-embed-bosun-cli"],
      "/repo",
      {},
    );
    expect(localOpts.apiOrigin).toBe("http://127.0.0.1:4321");
    expect(localOpts.embedBosunCli).toBe(false);
  });

  test("refuses TypeScript, unverified, or stale-sha256 binaries and refreshes helper manifest after signing", async () => {
    const dir = makeTempDir("bosun-pkg-cli-");
    const tsBin = join(dir, "bosun-ts");
    writeFileSync(tsBin, "#!/bin/sh\necho ts\n", { mode: 0o755 });
    writeFileSync(`${tsBin}.build.json`, JSON.stringify({ runtime: "bun-standalone-ts", target: "darwin-arm64" }));
    expect(() => verifyDaemonBinary(tsBin)).toThrow(/Rust daemon/);

    const missingManifestBin = join(dir, "bosun-no-manifest");
    writeFileSync(missingManifestBin, "#!/bin/sh\necho x\n", { mode: 0o755 });
    expect(() => verifyDaemonBinary(missingManifestBin)).toThrow(/\.build\.json/);

    const validBin = join(dir, "bosun-darwin-arm64");
    writeFileSync(validBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    writeFileSync(
      `${validBin}.build.json`,
      JSON.stringify({
        runtime: "rust",
        target: "darwin-arm64",
        version: "0.1.4",
        sha256: "0".repeat(64),
      }),
    );
    expect(() => verifyDaemonBinary(validBin)).toThrow(/sha256 mismatch/);

    // Simulate helper signing mutating binary bytes, then refreshing bosun.build.json.
    const refreshed = await writeBundledHelperManifest(validBin, {
      runtime: "rust",
      target: "darwin-arm64",
      version: "0.1.4",
    });
    expect(refreshed.sha256).toMatch(/^[a-f0-9]{64}$/);
    const onDisk = JSON.parse(readFileSync(`${validBin}.build.json`, "utf8")) as {
      runtime: string;
      sha256: string;
    };
    expect(onDisk.runtime).toBe("rust");
    expect(onDisk.sha256).toBe(refreshed.sha256);
    expect(() => verifyDaemonBinary(validBin)).not.toThrow();
  });

  test("helper codesign plan preserves allow-jit entitlement, runtime hardening, and strict verification", () => {
    const repo = "/repo";
    const destCli = "/repo/dist/Bosun.app/Contents/Helpers/bosun";
    const sha1Pin = "A1B2C3D4E5F60718293A4B5C6D7E8F9012345678";

    const devPlan = buildHelperCodesignPlan(destCli, sha1Pin, repo);
    expect(devPlan.entitlementsPath).toBe("/repo/scripts/bosund-macos.entitlements");
    expect(devPlan.signArgv).toContain("--options");
    expect(devPlan.signArgv).toContain("runtime");
    expect(devPlan.signArgv).toContain("--entitlements");
    expect(devPlan.signArgv).toContain("/repo/scripts/bosund-macos.entitlements");
    expect(devPlan.signArgv).toContain("--identifier");
    expect(devPlan.signArgv).toContain("dev.bosun.bosund");
    expect(devPlan.signArgv).toContain("--timestamp");
    expect(devPlan.signArgv).toContain(
      `-r=designated => identifier "dev.bosun.bosund" and certificate leaf = H"${sha1Pin.toLowerCase()}"`,
    );
    expect(devPlan.verifyArgv).toContain(
      `-R=identifier "dev.bosun.bosund" and certificate leaf = H"${sha1Pin.toLowerCase()}" and entitlement["com.apple.security.cs.allow-jit"] exists`,
    );

    const adHocPlan = buildHelperCodesignPlan(destCli, "-", repo);
    expect(adHocPlan.signArgv).toContain("--entitlements");
    expect(adHocPlan.signArgv).toContain("/repo/scripts/bosund-macos.entitlements");
    expect(adHocPlan.signArgv).toContain("--timestamp=none");
    expect(adHocPlan.signArgv).not.toContain("runtime");
    expect(adHocPlan.verifyArgv).toContain(
      `-R=identifier "dev.bosun.bosund" and entitlement["com.apple.security.cs.allow-jit"] exists`,
    );
  });

  test("resolves approved macOS PNG artwork, wires CFBundleIconFile, and builds valid Resources/AppIcon.icns", async () => {
    const repoRoot = resolve(import.meta.dir, "..");
    const iconPng = resolveMacosIconPng(repoRoot);
    expect(iconPng).toBe(join(repoRoot, "apps", "client", "assets", "brand", "app-icon-macos.png"));

    const emptyRepo = makeTempDir("bosun-no-icon-repo-");
    expect(resolveMacosIconPng(emptyRepo)).toBeNull();
    await expect(
      buildMacosAppIconIcns(join(emptyRepo, "missing.png"), join(emptyRepo, "AppIcon.icns")),
    ).rejects.toThrow(/source PNG not found/);

    const opts = parseArgs(["--target", "macos", "--dry-run"], repoRoot, {});
    const plistWithIcon = buildInfoPlist(opts, true);
    expect(plistWithIcon).toContain("<key>CFBundleIconFile</key>\n  <string>AppIcon</string>");
    // Without either of these macOS refuses the microphone to voice input.
    expect(plistWithIcon).toContain("<key>NSMicrophoneUsageDescription</key>");
    expect(readFileSync(join(repoRoot, "scripts", "bosun-desktop-macos.entitlements"), "utf8"))
      .toMatch(/<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/);
    const plistWithoutIcon = buildInfoPlist(opts, false);
    expect(plistWithoutIcon).not.toContain("CFBundleIconFile");

    // Dry-run packaging on macOS plans AppIcon.icns and Resources/bosun.build.json BEFORE codesign,
    // keeps Contents/Helpers restricted to the signed `bosun` Mach-O binary (no bosun.build.json or
    // unsigned shell wrapper in Helpers), and never copies a loose SVG icon.
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    try {
      await packageDesktopGpui(parseArgs(["--target", "macos", "--dry-run", "--codesign", "-"], repoRoot, {}));
    } finally {
      console.log = origLog;
    }
    const icnsLogIdx = logs.findIndex(line => line.includes("AppIcon.icns") && line.includes("app-icon-macos.png"));
    const signLogIdx = logs.findIndex(line => line.includes("/usr/bin/codesign"));
    expect(icnsLogIdx).toBeGreaterThan(-1);
    expect(signLogIdx).toBeGreaterThan(icnsLogIdx);
    expect(logs.some(line => line.includes("--entitlements") && line.includes("bosun-desktop-macos.entitlements") && line.endsWith("Bosun.app"))).toBe(true);
    expect(logs.some(line => line.includes("app-icon-macos.svg"))).toBe(false);
    expect(logs.some(line => line.includes("Contents/Resources/bosun.build.json"))).toBe(true);
    expect(logs.some(line => line.includes("Contents/Helpers/bosun.build.json"))).toBe(false);
    expect(logs.some(line => line.includes("Contents/Helpers/bosund"))).toBe(false);
    expect(logs.some(line => line.includes("build-bosund.ts darwin-arm64"))).toBe(true);

    if (process.platform === "darwin" && iconPng) {
      const workDir = makeTempDir("bosun-icns-out-");
      const destIcns = join(workDir, "Resources", "AppIcon.icns");
      await buildMacosAppIconIcns(iconPng, destIcns, { cwd: repoRoot });

      expect(existsSync(destIcns)).toBe(true);
      const icnsBytes = readFileSync(destIcns);
      expect(icnsBytes.subarray(0, 4).toString("ascii")).toBe("icns");
      expect(icnsBytes.length).toBeGreaterThan(10_000);
      // No leftover .iconset directory in Resources.
      expect(readdirSync(join(workDir, "Resources"))).toEqual(["AppIcon.icns"]);

      // Validate the generated ICNS archive via Apple's native iconutil round-trip conversion.
      const extracted = join(workDir, "Verify.iconset");
      const proc = Bun.spawn([ICONUTIL_BIN, "-c", "iconset", destIcns, "-o", extracted], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      const extractedFiles = readdirSync(extracted);
      for (const entry of MACOS_ICONSET_ENTRIES) {
        expect(extractedFiles).toContain(entry.name);
      }

      // Also verify generated Info.plist passes macOS plutil -lint.
      const plistPath = join(workDir, "Info.plist");
      writeFileSync(plistPath, plistWithIcon, "utf8");
      const lint = Bun.spawn(["/usr/bin/plutil", "-lint", plistPath], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await lint.exited).toBe(0);
    }
  });

  test("ad-hoc codesign seals Bosun.app cleanly with only Mach-O bosun in Helpers and manifest in Resources", async () => {
    if (process.platform !== "darwin") return;
    const repoRoot = resolve(import.meta.dir, "..");
    const iconPng = resolveMacosIconPng(repoRoot);
    expect(iconPng).not.toBeNull();

    const workDir = makeTempDir("bosun-adhoc-bundle-");
    const appDir = join(workDir, "Bosun.app");
    const contentsDir = join(appDir, "Contents");
    const macosDir = join(contentsDir, "MacOS");
    const resourcesDir = join(contentsDir, "Resources");
    const helpersDir = join(contentsDir, "Helpers");
    mkdirSync(macosDir, { recursive: true });
    mkdirSync(join(resourcesDir, "web-dist"), { recursive: true });
    mkdirSync(helpersDir, { recursive: true });

    // Use a real native Mach-O executable copied into the temp bundle (never touches system files).
    const sampleMachO = "/usr/bin/true";
    const destAppBin = join(macosDir, "bosun-desktop");
    const destHelper = join(helpersDir, "bosun");
    copyFileSync(sampleMachO, destAppBin);
    chmodSync(destAppBin, 0o755);
    copyFileSync(sampleMachO, destHelper);
    chmodSync(destHelper, 0o755);
    writeFileSync(join(resourcesDir, "web-dist", "index.html"), "<!doctype html><title>Bosun</title>\n", "utf8");

    const opts = parseArgs(["--target", "macos"], repoRoot, {});
    await buildMacosAppIconIcns(iconPng!, join(resourcesDir, "AppIcon.icns"), { cwd: repoRoot });
    writeFileSync(join(contentsDir, "Info.plist"), buildInfoPlist(opts, true), "utf8");

    const helperManifest = bundledHelperManifestPath(contentsDir);
    expect(helperManifest).toBe(join(resourcesDir, "bosun.build.json"));

    // Bottom-up ad-hoc signing (NO --deep during signing):
    // 1. Sign Contents/Helpers/bosun with allow-jit entitlement & identifier dev.bosun.bosund
    // 2. Verify signed helper strictly
    // 3. Refresh Contents/Resources/bosun.build.json sha256 AFTER signing helper
    // 4. Sign outer Bosun.app without --deep
    // 5. Verify outer Bosun.app with codesign --verify --deep --strict
    const plan = buildHelperCodesignPlan(destHelper, "-", repoRoot);
    const runChecked = async (argv: string[]) => {
      const p = Bun.spawn(argv, { cwd: repoRoot, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [code, stdout, stderr] = await Promise.all([
        p.exited,
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
      ]);
      if (code !== 0) {
        throw new Error(`Command failed (${code}): ${argv.join(" ")}\n${stderr || stdout}`);
      }
    };

    await runChecked(plan.signArgv);
    await runChecked(plan.verifyArgv);
    const hostTarget = `darwin-${process.arch}`;
    const refreshed = await writeBundledHelperManifest(
      destHelper,
      { runtime: "rust", target: hostTarget, version: opts.version },
      helperManifest,
    );
    expect(() => verifyDaemonBinary(destHelper, helperManifest)).not.toThrow();
    expect(refreshed.sha256).toMatch(/^[a-f0-9]{64}$/);

    // Helpers directory MUST contain ONLY the signed Mach-O helper binary `bosun`!
    expect(readdirSync(helpersDir)).toEqual(["bosun"]);
    expect(existsSync(join(helpersDir, "bosun.build.json"))).toBe(false);
    expect(existsSync(join(helpersDir, "bosund"))).toBe(false);
    expect(existsSync(helperManifest)).toBe(true);

    // Sign outer Bosun.app WITHOUT --deep, then verify strictly WITH --verify --deep --strict!
    await runChecked([
      codesign,
      "--force",
      "--timestamp=none",
      "--identifier",
      opts.bundleId,
      "--sign",
      "-",
      "--",
      appDir,
    ]);
    await runChecked([codesign, "--verify", "--deep", "--strict", "--", appDir]);
  });
});
