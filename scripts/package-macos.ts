// Node's fs API provides exclusive staging directories and atomic rename.
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { appId, clientBuild } from "./release-tools";
import { stagingRelayEndpoints } from "@bosun/identity";
import { sha256 } from "./bosund-artifact";
import { codesign, identityVariable, signingIdentity } from "./macos-signing";
import { productionRelayEndpoint, stagingBlobEndpoint, withProductionClient } from "./package-client-relay";

const plutil = "/usr/bin/plutil";

async function runCommand(argv: string[], cwd?: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const proc = Bun.spawn(argv, {
    cwd,
    env,
    stdin: "ignore",
    stdout: cwd ? "inherit" : "pipe",
    stderr: "inherit",
  });
  const output = proc.stdout ? await new Response(proc.stdout).text() : "";
  const code = await proc.exited;
  if (code !== 0) throw new Error(`${basename(argv[0]!)} failed (exit ${code}).`);
  return output;
}

export async function packageMacos(
  repo: string,
  fixture: boolean,
  pin: string | undefined,
  run = runCommand,
  stagingRelay?: string,
  stagingLiveRelay?: string,
  stagingService?: { build: number; commit: string; blobOrigin?: string },
): Promise<string> {
  if (process.env.NSH_RUNTIME) throw new Error("Unset NSH_RUNTIME to build the Bosun native runner.");
  if (fixture && stagingRelay !== undefined) throw new Error("Choose either the scripted fixture or staging.");
  if (stagingLiveRelay !== undefined && stagingRelay === undefined) throw new Error("--live-relay requires --staging.");
  const relay = stagingRelay === undefined ? undefined : stagingRelayEndpoints(stagingRelay, stagingLiveRelay);
  const endpoint = relay?.account;
  if (stagingService?.blobOrigin !== undefined && !endpoint) throw new Error("--blob-origin requires --staging.");
  const blobHost = stagingService?.blobOrigin === undefined ? undefined : stagingBlobEndpoint(stagingService.blobOrigin).hostname;
  const identity = fixture ? null : await signingIdentity(pin, run);
  if (endpoint && !identity?.developerId) throw new Error("Bosun Staging requires a Developer ID Application identity.");
  if (stagingService && (!endpoint || !identity?.developerId || !/^[a-f0-9]{40}$/.test(stagingService.commit) ||
      !Number.isSafeInteger(stagingService.build) || stagingService.build < 1)) throw new Error("Invalid staging service release inputs.");
  const production = fixture || endpoint ? undefined : productionRelayEndpoint();
  const id = endpoint ? `${appId}.staging` : fixture ? `${appId}.fixture` : appId;
  const name = endpoint ? "Bosun Staging" : fixture ? "BosunFixture" : "Bosun";
  const dist = join(repo, "dist");
  mkdirSync(dist, { recursive: true });
  const staging = mkdtempSync(join(dist, endpoint ? ".staging-macos-" : fixture ? ".fixture-macos-" : ".macos-"));
  const app = join(staging, `${name}.app`);
  const client = join(repo, "apps", "client");
  const entry = endpoint ? `.BosunStaging-${basename(staging).slice(1)}.tsx` : fixture ? "DemoApp.tsx" : undefined;
  let generated: string | undefined;
  try {
    if (endpoint && entry) {
      const path = join(client, entry);
      // Only a release with `stagingService` gets Contents/Helpers/bosund below. The client is told when it has none.
      writeFileSync(path, `import { mountClient } from "./ClientApp";\nmountClient(${JSON.stringify(endpoint.href)}, ${JSON.stringify(relay?.live)}, true${stagingService ? "" : ", false"});\n`, { flag: "wx" });
      generated = path;
    }
    const build = (directory: string) => run([
      "nsh", "package", "--target", "macos", "--out", staging, "--name", name, "--id", id,
      ...(entry ? [entry] : []),
    ], directory, {
      ...process.env,
      BOSUN_RELEASE_STORAGE: fixture || endpoint ? "0" : "1",
      BOSUN_STAGING_STORAGE: endpoint ? "1" : "0",
    });
    if (production) await withProductionClient(client, production, build);
    else await build(client);
    const plist = join(app, "Contents", "Info.plist");
    const metadata = JSON.parse(await run([plutil, "-convert", "json", "-o", "-", "--", plist]));
    if (metadata.CFBundleIdentifier !== id) throw new Error("Unexpected macOS bundle identifier.");

    if (fixture || endpoint) {
      if (Object.hasOwn(metadata, "CFBundleURLTypes")) {
        await run([plutil, "-remove", "CFBundleURLTypes", "--", plist]);
      }
      const resources = join(app, "Contents", "Resources", "nsh");
      const manifestPath = join(resources, "app.json");
      const manifest = await Bun.file(manifestPath).json();
      if (manifest.id !== id) throw new Error("Unexpected NSH bundle identifier.");
      delete manifest.schemes;
      if (endpoint) {
        const stagingCapabilities = {
          network: { hosts: [endpoint.hostname, ...(blobHost && blobHost !== endpoint.hostname ? [blobHost] : [])] },
          process: { env: [] },
        };
        // NSH loads the runtime grant from the sidecar beside bundle.nshc.
        // app.json is separate package metadata and must advertise the same scope.
        const capabilitiesPath = join(resources, "capabilities.json");
        const runtime = await Bun.file(capabilitiesPath).json();
        await Bun.write(capabilitiesPath, JSON.stringify({ ...runtime, ...stagingCapabilities }));
        manifest.capabilities = { ...manifest.capabilities, ...stagingCapabilities };
      }
      await Bun.write(manifestPath, JSON.stringify(manifest));
    }

    if (stagingService && identity && endpoint) {
      const helpers = join(app, "Contents", "Helpers");
      mkdirSync(helpers, { recursive: true });
      const target = join(helpers, "bosund");
      const built = join(staging, "bosund-arm64");
      await run([process.execPath, "scripts/build-bosund.ts", "darwin-arm64", built, "--staging-helper"], repo, {
        ...process.env, BOSUN_BUILD_COMMIT: stagingService.commit,
        [identityVariable]: identity.fingerprint,
      });
      renameSync(built, target);
      rmSync(`${built}.build.json`);
      for (const [key, type, value] of [
        ["BosunBuildCommit", "-string", stagingService.commit],
        ["BosunBuildNumber", "-integer", String(stagingService.build)],
        ["BosunStagingAccountURL", "-string", endpoint.href],
        ...(relay?.live ? [["BosunStagingLiveRelayURL", "-string", relay.live]] : []),
      ]) await run([plutil, "-insert", key!, type!, value!, "--", plist]);
      await run([plutil, "-insert", "BosunHelperSHA256", "-string", await sha256(target), "--", plist]);
    }

    const verify = [codesign, "--verify", "--deep", "--strict"];
    if (identity) {
      // The leaf pin keeps the requirement stable for the lifetime of the selected certificate.
      const requirement = `identifier "${id}" and certificate leaf = H"${identity.fingerprint.toLowerCase()}"`;
      await run([
        codesign, "--force", "--sign", identity.fingerprint, "--identifier", id,
        "--options", "runtime", "--preserve-metadata=entitlements",
        identity.developerId ? "--timestamp" : "--timestamp=none",
        `-r=designated => ${requirement}`, "--", app,
      ]);
      // A certificate test rejects ad hoc and wrong-signer signatures even if their embedded DR matches.
      verify.push(`-R=${requirement}`);
      await run([...verify, "--", app]);
      const embedded = await run([codesign, "--display", "-r-", "--", app]);
      if (embedded.trim() !== `designated => ${requirement}`) {
        throw new Error("Unexpected macOS designated requirement.");
      }
    } else {
      await run([codesign, "--force", "--sign", "-", "--preserve-metadata=entitlements", "--timestamp=none", "--", app]);
      await run([...verify, "--", app]);
    }

    const output = join(dist, basename(staging).slice(1));
    renameSync(staging, output);
    return join(output, `${name}.app`);
  } finally {
    if (generated) rmSync(generated, { force: true });
    rmSync(staging, { recursive: true, force: true });
  }
}

export interface MacosCliArgs {
  fixture: boolean;
  stagingRelay?: string;
  stagingLiveRelay?: string;
  allowDirty: boolean;
}

const cliUsage = "Usage: bun run package:macos [--fixture | --staging <relay-url> [--live-relay <origin>] [--allow-dirty]]";

export function parseMacosArgs(args: readonly string[]): MacosCliArgs {
  if (args.length === 0) return { fixture: false, allowDirty: false };
  if (args.length === 1 && args[0] === "--fixture") return { fixture: true, allowDirty: false };
  const stagingRelay = args[1];
  if (args[0] !== "--staging" || args.length < 2 || !stagingRelay || stagingRelay.startsWith("--")) {
    throw new Error(cliUsage);
  }
  let stagingLiveRelay: string | undefined;
  let allowDirty = false;
  for (let i = 2; i < args.length; i++) {
    const token = args[i];
    if (token === "--allow-dirty") {
      if (allowDirty) throw new Error(cliUsage);
      allowDirty = true;
    } else if (token === "--live-relay") {
      const value = args[++i];
      if (stagingLiveRelay !== undefined || !value || value.startsWith("--")) throw new Error(cliUsage);
      stagingLiveRelay = value;
    } else {
      throw new Error(cliUsage);
    }
  }
  return {
    fixture: false,
    stagingRelay,
    ...(stagingLiveRelay !== undefined ? { stagingLiveRelay } : {}),
    allowDirty,
  };
}

export async function resolveStagingService(
  repo: string,
  requestedBuild: string | undefined,
  allowDirty: boolean,
  run = runCommand,
): Promise<{ build: number; commit: string } | undefined> {
  if (requestedBuild === undefined) return undefined;
  if (!allowDirty && (await run(["git", "-C", repo, "status", "--porcelain"])).trim()) {
    throw new Error("Build the staging service from a clean checkout of the release commit.");
  }
  return {
    build: /^[1-9][0-9]*$/.test(requestedBuild) ? Number(requestedBuild) : NaN,
    commit: (await run(["git", "-C", repo, "rev-parse", "HEAD"])).trim(),
  };
}

if (import.meta.main) {
  try {
    if (process.platform !== "darwin") throw new Error("The Bosun app must be packaged on macOS.");
    const { fixture, stagingRelay, stagingLiveRelay, allowDirty } = parseMacosArgs(process.argv.slice(2));
    const repo = join(import.meta.dir, "..");
    const requestedBuild = stagingRelay !== undefined ? process.env.BOSUN_STAGING_BUILD_NUMBER ?? String(clientBuild) : undefined;
    const stagingService = await resolveStagingService(repo, requestedBuild, allowDirty, runCommand);
    const app = await packageMacos(repo, fixture, process.env[identityVariable], runCommand, stagingRelay, stagingLiveRelay, stagingService);
    console.log(`${stagingRelay ? "Bosun Staging" : fixture ? "Bosun fixture" : "Bosun app"}: ${app}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
