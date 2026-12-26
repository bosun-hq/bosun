#!/usr/bin/env bun
/**
 * Builds the iOS app: the shared web UI (`apps/web`) inside the native shell of `apps/ios`.
 *
 *   bun scripts/build-ios-app.ts simulator --out DIR [--api-origin https://...] [--test SIMULATOR_UDID] [--web DIR]
 *   bun scripts/build-ios-app.ts device --out DIR --version X.Y.Z --build N --channel production|staging --api-origin https://...
 *
 * Both leave an unsigned `Bosun.app` in DIR. The device build is signed by `scripts/package-ios-release.py`.
 * Without `--api-origin` the app uses the default address of the web UI. `--web` takes a page that is already built,
 * with its address in it, instead of building one.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveBosunApiOrigin } from "../apps/web/vite.config.ts";
import { defaultStagingRelayUrl } from "../packages/identity/src/staging-relay-default";
import { writeIosIconSet } from "./app-icons";

const root = resolve(import.meta.dir, "..");
export const IOS_BUNDLE_ID = "dev.bosun.client";

export type IosChannel = "development" | "production" | "staging";

export interface IosBuild {
  sdk: "iphonesimulator" | "iphoneos";
  channel: IosChannel;
  out: string;
  version: string;
  build: string;
  apiOrigin?: string;
  /** The simulator on which to run the app's tests after the build. It may still be starting. */
  test?: string;
  /** A built page to use instead of building one. */
  web?: string;
}

export function parseIosBuild(argv: string[], env: Record<string, string | undefined> = process.env): IosBuild {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      out: { type: "string" }, version: { type: "string" }, build: { type: "string" },
      channel: { type: "string" }, "api-origin": { type: "string" }, test: { type: "string" }, web: { type: "string" },
    },
  });
  const [target] = positionals;
  if (positionals.length !== 1 || (target !== "simulator" && target !== "device") || !values.out) {
    throw new Error("Usage: bun scripts/build-ios-app.ts simulator|device --out DIR [options]");
  }
  const manifest = JSON.parse(readFileSync(join(root, "apps/client/nsh.json"), "utf8")) as { version: string; build: number };
  const version = values.version ?? manifest.version;
  const build = values.build ?? String(manifest.build);
  if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version)) throw new Error("--version must be MAJOR.MINOR.PATCH.");
  if (!/^[1-9]\d*$/.test(build)) throw new Error("--build must be a positive integer.");
  const channel = values.channel ?? "development";
  if (target === "simulator" ? channel !== "development" : channel !== "production" && channel !== "staging") {
    throw new Error("A device build needs --channel production or staging, and a simulator build has none.");
  }
  if (target === "device" && values.test) throw new Error("--test needs a simulator build.");
  if (target === "device" && values.web !== undefined) throw new Error("--web needs a simulator build.");
  // The same rules that the web build applies to the address it compiles in.
  const origin = resolveBosunApiOrigin(values["api-origin"] ?? env.VITE_BOSUN_API_ORIGIN);
  if (values.web !== undefined && origin) throw new Error("--web cannot be combined with a service address: the page has its own.");
  if (target === "device" && !origin) throw new Error("A device build needs --api-origin.");
  if (channel === "production" && origin!.host === new URL(defaultStagingRelayUrl).host) {
    throw new Error("A production build cannot use the staging service.");
  }
  return {
    sdk: target === "simulator" ? "iphonesimulator" : "iphoneos",
    channel: channel as IosChannel, out: resolve(values.out), version, build,
    ...(origin ? { apiOrigin: origin.httpsOrigin } : {}),
    ...(values.test ? { test: values.test } : {}),
    ...(values.web !== undefined ? { web: resolve(values.web) } : {}),
  };
}

export function xcodeSettings({ channel, version, build }: IosBuild): string[] {
  return [
    `BOSUN_APP_ID=${IOS_BUNDLE_ID}${channel === "development" ? ".dev" : ""}`,
    `BOSUN_DISPLAY_NAME=${{ development: "Bosun Dev", staging: "Bosun Staging", production: "Bosun Codes" }[channel]}`,
    // Only the production app shares its Keychain entries with earlier production versions.
    ...(channel === "production" ? ["BOSUN_KEYCHAIN_PREFIX=dev.bosun"] : []),
    `MARKETING_VERSION=${version}`,
    `CURRENT_PROJECT_VERSION=${build}`,
  ];
}

function run(argv: string[], cwd: string, env: Record<string, string | undefined> = process.env): void {
  const { exitCode } = Bun.spawnSync(argv, { cwd, env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  if (exitCode !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} failed (exit ${exitCode}).`);
}

/** Assembles the Xcode project in a directory of its own, so that a build leaves nothing in the repository. */
export function prepareIosProject(work: string, { apiOrigin, web: built }: Pick<IosBuild, "apiOrigin" | "web">): string {
  const project = join(work, "project");
  cpSync(join(root, "apps/ios"), project, { recursive: true });
  const web = join(project, "Generated/web");
  mkdirSync(web, { recursive: true });
  if (built) {
    cpSync(built, web, { recursive: true });
  } else {
    run([process.execPath, "x", "vite", "build", "--outDir", web, "--emptyOutDir"], join(root, "apps/web"), {
      ...process.env, VITE_BOSUN_API_ORIGIN: apiOrigin ?? "",
    });
  }
  if (!existsSync(join(web, "index.html"))) throw new Error("The web build has no index.html.");
  // The app is its own copy of the page and receives notifications from Apple.
  for (const file of ["sw.js", "manifest.webmanifest"]) rmSync(join(web, file));
  writeIosIconSet(join(project, "Generated/Icons.xcassets"));
  return project;
}

export function buildIosApp(options: IosBuild): string {
  const app = join(options.out, "Bosun.app");
  if (existsSync(app)) throw new Error(`${app} already exists.`);
  const work = mkdtempSync(join(tmpdir(), "bosun-ios-"));
  try {
    const project = prepareIosProject(work, options);
    run(["xcodegen", "generate", "--spec", "project.yml"], project);
    const configuration = options.channel === "development" ? "Debug" : "Release";
    const simulator = options.test ? `id=${options.test}` : "generic/platform=iOS Simulator";
    const xcodebuild = [
      "xcodebuild", "-project", "Bosun.xcodeproj", "-scheme", "Bosun", "-configuration", configuration,
      "-derivedDataPath", join(work, "derived"), ...xcodeSettings(options),
    ];
    if (options.sdk === "iphoneos") {
      run([...xcodebuild, "-destination", "generic/platform=iOS", "CODE_SIGNING_ALLOWED=NO", "build"], project);
    } else {
      run([...xcodebuild, "-destination", simulator,
        options.test ? "build-for-testing" : "build"], project);
    }
    mkdirSync(options.out, { recursive: true });
    const products = join(work, "derived/Build/Products");
    if (options.test) {
      run(["xcrun", "simctl", "bootstatus", options.test, "-b"], project);
      run([...xcodebuild, "-destination", simulator, "-resultBundlePath", join(options.out, "Tests.xcresult"),
        // A test that hangs on a busy machine ends as a failure, not with the job's time limit.
        "-test-timeouts-enabled", "YES", "-default-test-execution-time-allowance", "600", "test-without-building"], project);
    }
    renameOrCopy(join(products, `${configuration}-${options.sdk}/Bosun.app`), app);
    return app;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The system's temporary directory can be on another disk. */
function renameOrCopy(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  }
}

if (import.meta.main) {
  console.log(buildIosApp(parseIosBuild(process.argv.slice(2))));
}
