import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../apps/client/nsh.json" with { type: "json" };
import { packageMacos, parseMacosArgs, resolveStagingService } from "./package-macos";
import { productionRelayEndpoint } from "./package-client-relay";
import { signMacosBosund } from "./macos-signing";
import { desktopRelease, releaseInputs, releaseRunner } from "./package-macos-release";

const pin = "AB".repeat(20);
const otherPin = "CD".repeat(20);
const appId = "dev.bosun.client";
const requirement = `identifier "${appId}" and certificate leaf = H"${pin.toLowerCase()}"`;
let repo: string;
let dist: string;
let calls: string[][];
let identityListing: string;
let storageMode: string | undefined;
const production = "wss://release.example.test/ws";
const originalProduction = process.env.BOSUN_PRODUCTION_RELAY_URL;

beforeEach(async () => {
  repo = mkdtempSync(join(tmpdir(), "bosun-package-macos-"));
  const client = join(repo, "apps", "client");
  mkdirSync(client, { recursive: true });
  await Bun.write(join(client, "nsh.json"), JSON.stringify(manifest));
  await Bun.write(join(client, "App.tsx"), "// Local development entry\n");
  process.env.BOSUN_PRODUCTION_RELAY_URL = production;
  dist = join(repo, "dist");
  calls = [];
  storageMode = undefined;
  identityListing = `  1) ${otherPin} "Developer ID Application: Other Team"
  2) ${pin} "Developer ID Application: Bosun"
     2 valid identities found`;
});

afterEach(() => {
  if (originalProduction === undefined) delete process.env.BOSUN_PRODUCTION_RELAY_URL;
  else process.env.BOSUN_PRODUCTION_RELAY_URL = originalProduction;
  rmSync(repo, { recursive: true, force: true });
});

async function mockRun(argv: string[], _cwd?: string, env?: NodeJS.ProcessEnv): Promise<string> {
  calls.push(argv);
  const [program, verb] = argv;
  if (program === "/usr/bin/security") return identityListing;
  if (program === "nsh") {
    storageMode = env?.BOSUN_RELEASE_STORAGE;
    const staging = argv[argv.indexOf("--out") + 1]!;
    const appName = argv[argv.indexOf("--name") + 1];
    const resources = join(staging, `${appName}.app`, "Contents", "Resources", "nsh");
    mkdirSync(resources, { recursive: true });
    await Bun.write(join(resources, "app.json"), JSON.stringify({
      id: argv[argv.indexOf("--id") + 1], schemes: ["bosun"],
    }));
    await Bun.write(join(resources, "capabilities.json"), JSON.stringify({
      clipboard: true,
      network: { hosts: ["release.example.test"], http: ["*"] },
      process: { env: ["BOSUN_CLIENT_ACCOUNT_URL"] },
    }));
  }
  if (program === "/usr/bin/plutil" && verb === "-convert") {
    const nsArgs = calls.find(([executable]) => executable === "nsh")!;
    return JSON.stringify({
      CFBundleIdentifier: nsArgs[nsArgs.indexOf("--id") + 1],
      CFBundleURLTypes: [{ CFBundleURLSchemes: ["bosun"] }],
    });
  }
  if (verb === "--display") return `designated => ${requirement}\n`;
  return "";
}

test("a source checkout uses the development app ID for NSH storage", () => {
  expect(manifest.id).toBe("dev.bosun.client.dev");
});

test.each([undefined, "-", "Developer ID Application: Bosun"])("rejects an invalid pin %s before packaging", async (invalid) => {
  await expect(packageMacos(repo, false, invalid, mockRun)).rejects.toThrow("40-digit SHA-1 fingerprint");
  expect(calls).toEqual([]);
  expect(existsSync(dist)).toBe(false);
});

test("fails closed when another valid certificate is available", async () => {
  identityListing = `  1) ${otherPin} "Developer ID Application: Other Team"`;
  await expect(packageMacos(repo, false, pin, mockRun)).rejects.toThrow("identity is unavailable");
  expect(calls).toEqual([["/usr/bin/security", "find-identity", "-v", "-p", "codesigning"]]);
  expect(existsSync(dist)).toBe(false);
});

test.each(["", "https://release.example.test/ws", "wss://release.example.test", "wss://release.example.test/ws?x",
  "wss://localhost/ws", "wss://user@release.example.test/ws", "wss://bosun-relay.douni.one/ws",
])("rejects an invalid production relay endpoint %s", (value) => {
  expect(() => productionRelayEndpoint(value)).toThrow("BOSUN_PRODUCTION_RELAY_URL");
});

test("requires a production relay before running NSH", async () => {
  delete process.env.BOSUN_PRODUCTION_RELAY_URL;
  await expect(packageMacos(repo, false, pin, mockRun)).rejects.toThrow("BOSUN_PRODUCTION_RELAY_URL");
  expect(calls.every(argv => argv[0] !== "nsh")).toBe(true);
  expect(existsSync(dist)).toBe(false);
});

test("stages the default client with the pinned Developer ID and verifies both requirements before exposing it", async () => {
  const client = join(repo, "apps", "client");
  let compiledDirectory: string | undefined;
  const app = await packageMacos(repo, false, pin.toLowerCase(), async (argv, cwd, env) => {
    if (argv[0] === "nsh") {
      compiledDirectory = cwd;
      expect(cwd).toStartWith(join(repo, "apps", ".bosun-release-client-"));
      expect(await Bun.file(join(cwd!, "App.tsx")).text()).toContain(`mountClient("${production}");`);
      const scoped = await Bun.file(join(cwd!, "nsh.json")).json();
      expect(scoped.capabilities).toEqual({ ...manifest.capabilities, network: { hosts: ["release.example.test"] } });
      expect(scoped.capabilities.network.hosts).not.toContain("127.0.0.1");
      expect(scoped.capabilities.network.hosts).not.toContain("localhost");
      expect(await Bun.file(join(client, "nsh.json")).json()).toEqual(manifest);
    }
    if (argv[0] === "/usr/bin/codesign") {
      expect(readdirSync(dist)).toEqual([expect.stringMatching(/^\.macos-/)]);
    }
    return mockRun(argv, cwd, env);
  });
  expect(existsSync(compiledDirectory!)).toBe(false);
  expect(await Bun.file(join(client, "App.tsx")).text()).toBe("// Local development entry\n");
  expect(app).toMatch(/\/macos-[^/]+\/Bosun\.app$/);
  expect(existsSync(app)).toBe(true);
  expect(storageMode).toBe("1");
  const [, pack, plist, sign, verify, display] = calls;
  expect(pack?.slice(6)).toEqual(["--name", "Bosun", "--id", appId]);
  const stagedApp = join(pack![5]!, "Bosun.app");
  expect(plist?.at(-1)).toBe(join(stagedApp, "Contents", "Info.plist"));
  expect(sign).toEqual([
    "/usr/bin/codesign", "--force", "--sign", pin, "--identifier", appId,
    "--options", "runtime", "--preserve-metadata=entitlements", "--timestamp",
    `-r=designated => ${requirement}`, "--", stagedApp,
  ]);
  expect(verify).toEqual(["/usr/bin/codesign", "--verify", "--deep", "--strict", `-R=${requirement}`, "--", stagedApp]);
  expect(display).toEqual(["/usr/bin/codesign", "--display", "-r-", "--", stagedApp]);
});

test("supports the explicitly pinned self-signed identity without a timestamp service", async () => {
  identityListing = `  1) ${pin} "Bosun Internal Test Signing"`;
  await packageMacos(repo, false, pin, mockRun);
  expect(calls.find((argv) => argv.includes("--sign"))).toContain("--timestamp=none");
});

test.each([
  ["-convert", "Unexpected macOS bundle identifier."],
  ["--force", "fixture signing failed"],
  ["--verify", "fixture certificate requirement failed"],
  ["--display", "Unexpected macOS designated requirement."],
])("cleans only the current staging directory when %s fails", async (verb, error) => {
  mkdirSync(join(dist, "macos-existing"), { recursive: true });
  await expect(packageMacos(repo, false, pin, async (argv) => {
    const output = await mockRun(argv);
    if (argv[1] !== verb) return output;
    if (verb === "-convert") return JSON.stringify({ CFBundleIdentifier: "dev.bosun.client.fixture" });
    if (verb === "--display") return `designated => identifier "${appId}"`;
    throw new Error(error);
  })).rejects.toThrow(error);
  expect(readdirSync(dist)).toEqual(["macos-existing"]);
});

test("strips URL handlers from the scripted fixture, reseals it ad hoc, and verifies it without contacting Keychain", async () => {
  const app = await packageMacos(repo, true, undefined, mockRun);
  expect(app).toMatch(/\/fixture-macos-[^/]+\/BosunFixture\.app$/);
  expect(existsSync(app)).toBe(true);
  expect(await Bun.file(join(app, "Contents", "Resources", "nsh", "app.json")).json()).toEqual({ id: `${appId}.fixture` });
  expect(storageMode).toBe("0");
  expect(calls).toHaveLength(5);
  const [pack, , strip, reseal, verify] = calls;
  expect(pack?.slice(6)).toEqual(["--name", "BosunFixture", "--id", `${appId}.fixture`, "DemoApp.tsx"]);
  const stagedApp = join(pack![5]!, "BosunFixture.app");
  expect(strip).toEqual(["/usr/bin/plutil", "-remove", "CFBundleURLTypes", "--", join(stagedApp, "Contents", "Info.plist")]);
  expect(reseal).toEqual([
    "/usr/bin/codesign", "--force", "--sign", "-", "--preserve-metadata=entitlements", "--timestamp=none", "--", stagedApp,
  ]);
  expect(verify).toEqual(["/usr/bin/codesign", "--verify", "--deep", "--strict", "--", stagedApp]);
});

test("a signed staging app fixes the endpoint and selects isolated native and NSH storage", async () => {
  const client = join(repo, "apps", "client");
  mkdirSync(client, { recursive: true });
  const endpoint = "wss://relay-staging.example.test/ws";
  const live = "wss://relay-staging.example.test:8443";
  const id = `${appId}.staging`;
  const stagingRequirement = requirement.replace(appId, id);
  const app = await packageMacos(repo, false, pin, async (argv, cwd, env) => {
    if (argv[0] === "nsh") {
      expect(env?.BOSUN_RELEASE_STORAGE).toBe("0");
      expect(env?.BOSUN_STAGING_STORAGE).toBe("1");
      expect(await Bun.file(join(client, argv.at(-1)!)).text()).toContain(`mountClient("${endpoint}", "${live}", true, false);`);
    }
    const output = await mockRun(argv, cwd, env);
    return argv[1] === "--display" ? `designated => ${stagingRequirement}\n` : output;
  }, endpoint, live);
  expect(app).toMatch(/\/staging-macos-[^/]+\/Bosun Staging\.app$/);
  expect(readdirSync(client).sort()).toEqual(["App.tsx", "nsh.json"]);
  expect(await Bun.file(join(app, "Contents", "Resources", "nsh", "app.json")).json()).toEqual({
    id, capabilities: { network: { hosts: ["relay-staging.example.test"] }, process: { env: [] } },
  });
  expect(await Bun.file(join(app, "Contents", "Resources", "nsh", "capabilities.json")).json()).toEqual({
    clipboard: true,
    network: { hosts: ["relay-staging.example.test"] },
    process: { env: [] },
  });
  expect(calls.find(argv => argv.includes("--sign"))).toContain(`-r=designated => ${stagingRequirement}`);
});

test("a signed staging app grants only its relay host even though the development manifest grants loopback", async () => {
  const endpoint = "wss://relay-staging.example.test/ws";
  const live = "wss://relay-staging.example.test:8443";
  expect(manifest.capabilities.network.hosts).toContain("127.0.0.1");
  const app = await packageMacos(repo, false, pin, async (argv, cwd, env) => {
    const output = await mockRun(argv, cwd, env);
    if (argv[0] === "nsh") {
      // NSH writes the development manifest's capabilities, loopback included, into the packaged sidecar.
      const resources = join(argv[argv.indexOf("--out") + 1]!, "Bosun Staging.app", "Contents", "Resources", "nsh");
      await Bun.write(join(resources, "capabilities.json"), JSON.stringify(manifest.capabilities));
      await Bun.write(join(resources, "app.json"), JSON.stringify({ id: `${appId}.staging`, capabilities: manifest.capabilities }));
    }
    return argv[1] === "--display" ? `designated => ${requirement.replace(appId, `${appId}.staging`)}\n` : output;
  }, endpoint, live);
  const resources = join(app, "Contents", "Resources", "nsh");
  for (const file of ["capabilities.json", "app.json"]) {
    const json = await Bun.file(join(resources, file)).json();
    const capabilities = file === "app.json" ? json.capabilities : json;
    expect(capabilities.network).toEqual({ hosts: ["relay-staging.example.test"] });
    expect(capabilities.process).toEqual({ env: [] });
  }
});

test("a single-endpoint staging app is built without a helper and tells the client so", async () => {
  mkdirSync(join(repo, "apps", "client"), { recursive: true });
  const endpoint = "wss://relay-staging.example.test/ws";
  const app = await packageMacos(repo, false, pin, async (argv, cwd, env) => {
    if (argv[0] === "nsh") {
      expect(await Bun.file(join(cwd!, argv.at(-1)!)).text()).toContain(`mountClient("${endpoint}", undefined, true, false);`);
    }
    const output = await mockRun(argv, cwd, env);
    return argv[1] === "--display" ? `designated => ${requirement.replace(appId, `${appId}.staging`)}\n` : output;
  }, endpoint);
  expect(existsSync(join(app, "Contents", "Helpers"))).toBe(false);
  expect(calls.some(argv => argv[1] === "scripts/build-bosund.ts")).toBe(false);
});

test("the staging packager rejects the production relay before signing", async () => {
  await expect(packageMacos(repo, false, pin, mockRun, "wss://release.example.test/ws")).rejects.toThrow("staging");
  expect(calls).toEqual([]);
});

test.each([false, true])("staging embeds the matching signed helper before sealing the app (split: %s)", async (split) => {
  const commit = "a".repeat(40);
  const relay = "wss://relay-staging.example.test/ws";
  const live = split ? "wss://relay-staging.example.test:8443" : undefined;
  mkdirSync(join(repo, "apps", "client"), { recursive: true });
  const app = await packageMacos(repo, false, pin, async (argv, cwd, env) => {
    if (argv[1] === "scripts/build-bosund.ts") {
      expect(env?.BOSUN_BUILD_COMMIT).toBe(commit);
      expect(env?.BOSUN_MACOS_SIGNING_IDENTITY).toBe(pin);
      expect(argv[2]).toBe("darwin-arm64");
      expect(argv[4]).toBe("--staging-helper");
      await Bun.write(argv[3]!, "signed fixture");
      await Bun.write(`${argv[3]}.build.json`, "{}");
      return "";
    }
    if (argv[0] === "nsh") {
      expect(await Bun.file(join(repo, "apps", "client", argv.at(-1)!)).text()).toContain(`mountClient("${relay}", ${JSON.stringify(live)}, true);`);
    }
    const output = await mockRun(argv, cwd, env);
    return argv[1] === "--display" ? `designated => ${requirement.replace(appId, `${appId}.staging`)}\n` : output;
  }, relay, live, { build: 14, commit });
  expect(await Bun.file(join(app, "Contents", "Helpers", "bosund")).text()).toBe("signed fixture");
  expect(calls.filter(argv => argv.includes("--sign")).map(argv => argv[argv.indexOf("--identifier") + 1]))
    .toEqual([`${appId}.staging`]);
  const fields = calls.filter(argv => argv[1] === "-insert").map(argv => [argv[2], argv[4]]);
  expect(fields).toEqual([["BosunBuildCommit", commit], ["BosunBuildNumber", "14"],
    ["BosunStagingAccountURL", relay], ...(live ? [["BosunStagingLiveRelayURL", live]] : []),
    ["BosunHelperSHA256", Bun.CryptoHasher.hash("sha256", "signed fixture", "hex")]]);
});

test.each(["dev.bosun.bosund", "dev.bosun.bosund.staging"])("requires allow-jit in the signed daemon %s", async (id) => {
  const binary = join(repo, "bosund");
  const requirement = `identifier "${id}" and certificate leaf = H"${pin.toLowerCase()}"`;
  await expect(signMacosBosund(binary, id, pin, async (argv) => {
    calls.push(argv);
    if (argv[1] === "--verify") throw new Error("signed fixture does not satisfy the entitlement requirement");
    const entitlements = argv[argv.indexOf("--entitlements") + 1]!;
    expect(await Bun.file(entitlements).text()).toMatch(/<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/);
    return "";
  })).rejects.toThrow("enable allow-jit");
  expect(calls).toEqual([
    ["/usr/bin/codesign", "--force", "--sign", pin, "--identifier", id, "--options", "runtime",
      "--entitlements", join(import.meta.dir, "bosund-macos.entitlements"), "--timestamp",
      `-r=designated => ${requirement}`, "--", binary],
    ["/usr/bin/codesign", "--verify", "--strict",
      `-R=${requirement} and entitlement["com.apple.security.cs.allow-jit"] exists`, "--", binary],
  ]);
});

test("the notarization wrapper accepts a combined endpoint and requires a clean staging build", () => {
  const account = "wss://relay-staging.example.test/ws";
  const live = "wss://relay-staging.example.test:8443";
  const args = ["out", "--staging", account, "--live-relay", live];
  const commit = "a".repeat(40);
  const readGit = (argv: string[]) => argv[0] === "status" ? "" : commit;
  expect(releaseInputs(["out"], "14", () => { throw new Error("production needs no staging inputs"); })).toEqual({ output: "out" });
  expect(releaseInputs(args, "14", readGit)).toEqual({ output: "out", staging: { account, live, commit, build: 14 } });
  expect(releaseInputs(["out", "--staging", account], undefined, readGit)).toEqual({
    output: "out", staging: { account, commit, build: manifest.build },
  });
  expect(() => releaseInputs(args, "14", () => "dirty")).toThrow("clean checkout");
  expect(() => releaseInputs(["out", "--staging", "wss://production.example.test/ws", "--live-relay", live], "14", readGit))
    .toThrow("staging");
});

const blobOrigin = "https://s3-bosun-staging-production.6ah33l.apps.douni.one";
const blobHost = new URL(blobOrigin).hostname;
const stagingAccount = "wss://relay-staging.example.test/ws";
const stagingCommit = "a".repeat(40);
const stagingGit = (argv: string[]) => argv[0] === "status" ? "" : stagingCommit;

test("the optional signed staging grant adds exactly the selected blob host", async () => {
  const release = releaseInputs([
    "out", "--staging", stagingAccount, "--blob-origin", blobOrigin, "--live-relay", "wss://relay-staging.example.test:8443",
  ], "52", stagingGit);
  expect(release.staging).toMatchObject({ account: stagingAccount, blobOrigin, build: 52, commit: stagingCommit });

  const pack = async (staging: NonNullable<typeof release.staging>) => packageMacos(repo, false, pin, async (argv, cwd, env) => {
    if (argv[1] === "scripts/build-bosund.ts") {
      await Bun.write(argv[3]!, "signed fixture");
      await Bun.write(`${argv[3]}.build.json`, "{}");
      return "";
    }
    if (argv[0] === "nsh") expect(argv.join(" ")).not.toContain(staging.blobOrigin ?? blobOrigin);
    const output = await mockRun(argv, cwd, env);
    return argv[1] === "--display" ? `designated => ${requirement.replace(appId, `${appId}.staging`)}\n` : output;
  }, staging.account, staging.live, staging);
  const hosts = async (app: string) => {
    const resources = join(app, "Contents", "Resources", "nsh");
    const sidecar = await Bun.file(join(resources, "capabilities.json")).json();
    const manifest = await Bun.file(join(resources, "app.json")).json();
    expect(manifest.capabilities.network).toEqual(sidecar.network);
    expect(sidecar.process).toEqual({ env: [] });
    expect(manifest.capabilities.process).toEqual({ env: [] });
    return sidecar.network;
  };

  expect(await hosts(await pack(release.staging!))).toEqual({ hosts: ["relay-staging.example.test", blobHost] });
  const noBlob = releaseInputs(["out", "--staging", stagingAccount], "52", stagingGit).staging!;
  expect(await hosts(await pack(noBlob))).toEqual({ hosts: ["relay-staging.example.test"] });
  expect(await Bun.file(join(repo, "apps", "client", "nsh.json")).json()).toEqual(manifest);
});

test.each([
  "http://storage.example.test", "https://*.example.test", "https://storage.example.test:443",
  "https://storage.example.test:8443", "https://storage.example.test/", "https://storage.example.test/anything",
  "https://storage.example.test/?query=1", "https://storage.example.test#fragment",
  "https://staging.example.test@storage.example.test", "https://%73torage.example.test",
  "https://storage.example.test.", "https://localhost", "https://store.localhost", "https://127.1", "https://[::1]",
  "https://-storage.example.test", "https://storage.example.test\n",
])("rejects invalid staging blob origin %s before using signing inputs", (origin) => {
  expect(() => releaseInputs(["out", "--staging", stagingAccount, "--blob-origin", origin], "52", () => {
    throw new Error("should not check git");
  })).toThrow("--blob-origin requires a canonical HTTPS DNS origin");
});

test("rejects the blob grant outside staging and rejects missing or duplicate staging inputs", async () => {
  for (const input of [
    ["out", "--blob-origin", blobOrigin],
    ["out", "--staging", stagingAccount, "--blob-origin"],
    ["out", "--staging", stagingAccount, "--blob-origin", blobOrigin, "--blob-origin", blobOrigin],
  ]) expect(() => releaseInputs(input, "52", stagingGit)).toThrow("Usage:");

  const release = { build: 52, commit: stagingCommit, blobOrigin };
  await expect(packageMacos(repo, false, pin, mockRun, undefined, undefined, release))
    .rejects.toThrow("--blob-origin requires --staging");
  await expect(packageMacos(repo, false, pin, mockRun, stagingAccount, undefined, { ...release, blobOrigin: "https://*" }))
    .rejects.toThrow("--blob-origin requires a canonical HTTPS DNS origin");
  expect(calls).toEqual([]);
});

test("the notarization wrapper rejects a changed helper or release metadata", async () => {
  const account = "wss://relay-staging.example.test/ws";
  const live = "wss://relay-staging.example.test:8443";
  const commit = "b".repeat(40);
  const staging = { account, live, commit, build: 15 };
  const contents = join(repo, "Contents");
  const helper = join(contents, "Helpers", "bosund");
  await Bun.write(helper, "signed helper fixture");
  const metadata = {
    CFBundleIdentifier: `${appId}.staging`, CFBundleShortVersionString: manifest.version,
    CFBundleVersion: String(manifest.build), CFBundleExecutable: "Bosun Staging",
    BosunBuildCommit: commit, BosunBuildNumber: 15, BosunStagingAccountURL: account, BosunStagingLiveRelayURL: live,
    BosunHelperSHA256: Bun.CryptoHasher.hash("sha256", "signed helper fixture", "hex"),
  };
  expect(await releaseRunner(contents, metadata, staging)).toBe(join(contents, "MacOS", "Bosun Staging"));
  await expect(releaseRunner(contents, { ...metadata, BosunBuildNumber: 14 }, staging)).rejects.toThrow("signed app metadata");
  await expect(releaseRunner(contents, { ...metadata, CFBundleExecutable: "../bosund" }, staging)).rejects.toThrow("app executable");
  await Bun.write(helper, "changed helper fixture");
  await expect(releaseRunner(contents, metadata, staging)).rejects.toThrow("signed app metadata");
});

test("the stable release packages the new desktop app for the production service", async () => {
  const pin = "A".repeat(40);
  const origin = "https://api.example.test";
  const release = desktopRelease("/out", pin, origin, "/daemon", manifest.version);
  expect(release).toMatchObject({
    target: "macos", codesign: pin, embedBosunCli: true, bosunCliBin: "/daemon", apiOrigin: origin,
    releaseStorage: true, version: manifest.version, buildNumber: String(manifest.build),
    releaseChannel: "stable", releaseLabel: manifest.version, bundleId: appId,
  });
  expect(() => desktopRelease("/out", pin, undefined, undefined, manifest.version)).toThrow("BOSUN_PRODUCTION_API_ORIGIN");
  expect(() => desktopRelease("/out", pin, "http://127.0.0.1:1", undefined, manifest.version)).toThrow("https://");
  expect(() => desktopRelease("/out", pin, origin, undefined, "9.9.9")).toThrow("must match the release version");
  const metadata = { CFBundleIdentifier: appId, CFBundleShortVersionString: manifest.version,
    CFBundleVersion: String(manifest.build), CFBundleExecutable: "bosun-desktop" };
  expect(await releaseRunner("Contents", metadata)).toBe(join("Contents", "MacOS", "bosun-desktop"));
  // The old client's executable must not ship as the stable release.
  await expect(releaseRunner("Contents", { ...metadata, CFBundleExecutable: "Bosun" })).rejects.toThrow("app executable");
  const cargo = Bun.TOML.parse(await Bun.file(join(import.meta.dir, "../apps/desktop/Cargo.toml")).text()) as
    { workspace: { package: { version: string } } };
  expect(cargo.workspace.package.version).toBe(manifest.version);
});

test("the signed staging packager rejects loopback accounts and mismatched live origins before signing", async () => {
  await expect(packageMacos(repo, false, pin, mockRun, "ws://127.0.0.1:7001/ws")).rejects.toThrow("remote WSS");
  await expect(packageMacos(repo, false, pin, mockRun, "wss://relay-staging.example.test/ws",
    "wss://other-staging.example.test:8443")).rejects.toThrow("staging live relay");
  expect(calls).toEqual([]);
});

test("CLI arg parsing defaults to strict clean staging builds and accepts opt-in --allow-dirty", () => {
  const relay = "wss://relay-staging.example.test/ws";
  const live = "wss://relay-staging.example.test:8443";
  expect(parseMacosArgs([])).toEqual({ fixture: false, allowDirty: false });
  expect(parseMacosArgs(["--fixture"])).toEqual({ fixture: true, allowDirty: false });
  expect(parseMacosArgs(["--staging", relay])).toEqual({ fixture: false, stagingRelay: relay, allowDirty: false });
  expect(parseMacosArgs(["--staging", relay, "--allow-dirty"])).toEqual({
    fixture: false, stagingRelay: relay, allowDirty: true,
  });
  expect(parseMacosArgs(["--staging", relay, "--live-relay", live])).toEqual({
    fixture: false, stagingRelay: relay, stagingLiveRelay: live, allowDirty: false,
  });
  expect(parseMacosArgs(["--staging", relay, "--live-relay", live, "--allow-dirty"])).toEqual({
    fixture: false, stagingRelay: relay, stagingLiveRelay: live, allowDirty: true,
  });
  expect(parseMacosArgs(["--staging", relay, "--allow-dirty", "--live-relay", live])).toEqual({
    fixture: false, stagingRelay: relay, stagingLiveRelay: live, allowDirty: true,
  });
  for (const invalid of [
    ["--allow-dirty"],
    ["--fixture", "--allow-dirty"],
    ["--staging"],
    ["--staging", "--allow-dirty"],
    ["--staging", relay, "--live-relay"],
    ["--staging", relay, "--live-relay", "--allow-dirty"],
    ["--staging", relay, "--allow-dirty", "--allow-dirty"],
    ["--staging", relay, "--live-relay", live, "--live-relay", live],
    ["--staging", relay, "--unknown"],
  ]) {
    expect(() => parseMacosArgs(invalid)).toThrow("Usage: bun run package:macos");
  }
});

test("staging service resolution enforces a clean checkout by default and allows dirty only with --allow-dirty", async () => {
  const commit = "c".repeat(40);
  const gitCalls: string[][] = [];
  const fakeGit = (dirty: boolean) => async (argv: string[]) => {
    gitCalls.push(argv);
    if (argv.includes("status")) return dirty ? " M scripts/package-macos.ts\n" : "";
    if (argv.includes("rev-parse")) return `${commit}\n`;
    throw new Error(`Unexpected command: ${argv.join(" ")}`);
  };

  expect(await resolveStagingService(repo, undefined, false, fakeGit(true))).toBeUndefined();
  expect(gitCalls).toEqual([]);

  await expect(resolveStagingService(repo, "14", false, fakeGit(true))).rejects.toThrow("clean checkout");
  expect(gitCalls).toEqual([["git", "-C", repo, "status", "--porcelain"]]);

  gitCalls.length = 0;
  expect(await resolveStagingService(repo, "14", false, fakeGit(false))).toEqual({ build: 14, commit });
  expect(gitCalls).toEqual([
    ["git", "-C", repo, "status", "--porcelain"],
    ["git", "-C", repo, "rev-parse", "HEAD"],
  ]);

  gitCalls.length = 0;
  expect(await resolveStagingService(repo, "14", true, fakeGit(true))).toEqual({ build: 14, commit });
  expect(gitCalls).toEqual([["git", "-C", repo, "rev-parse", "HEAD"]]);
});
