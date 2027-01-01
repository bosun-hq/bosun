import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, readFileSync, renameSync, rmSync } from "node:fs"; // no Bun equivalents
import { join } from "node:path";
import { RUNTIME_IDS } from "@bosun/identity";
import { classify, commandBlock, type InstalledCli, sourceEligible, updatesDisabled } from "./detect.ts";
import { hostFs } from "./host-fs.ts";
import { MAX_METADATA_BYTES, readBoundedBeneath, readManifest, readReceiptTap } from "./read-beneath.ts";
import { type RuntimeUpdateFields } from "./sources.ts";
import { RUNTIME_UPDATE_FIELDS } from "./testkit.ts";
import { CLAUDE_PACKAGE, directory, executable, file, link, machine, type Machine, statAs } from "./testkit.ts";

const fields = RUNTIME_UPDATE_FIELDS;
let m: Machine;
beforeEach(() => { m = machine(); });
afterEach(() => m.cleanup());
/** macOS's `admin` group. */
const ADMIN = 80;
const on = (platform: NodeJS.Platform) => ({
  ...m.fs,
  platform,
  // Linux symlinks always carry mode 0777; when simulating macOS on Linux, give non-overridden links a macOS mode.
  lstat: (path: string) => {
    const stat = m.fs.lstat(path);
    return platform === "darwin" && stat.isSymbolicLink() && !m.overrides.has(path) && (stat.mode & 0o777) === 0o777
      ? statAs(stat, { mode: (stat.mode & ~0o777) | 0o755 })
      : stat;
  },
});

function npmClaude(version = "2.1.0"): InstalledCli {
  m.nodeInstall(m.prefix);
  return { command: "claude", path: m.npmInstall(CLAUDE_PACKAGE, "claude", version), version };
}

function brewCodex(version = "0.174.0"): InstalledCli {
  return { command: "codex", path: m.caskInstall("codex", "codex", version), version };
}

test("the rows cover every runtime of this writer, with one route per runtime, kind and channel", () => {
  expect(Object.keys(fields).sort()).toEqual(RUNTIME_IDS.filter(id => id !== "devin").sort());
  for (const [runtime, row] of Object.entries(fields)) {
    const keys = row.updates.map(update => `${runtime} ${update.kind} ${update.channel}`);
    expect(new Set(keys).size).toBe(keys.length);
  }
});

describe("detection", () => {
  test("a global npm install and a Homebrew cask are recognised, with their prefixes", () => {
    const npm = npmClaude();
    const detected = classify(fields.claude, npm, m.host());
    expect(detected).toMatchObject({ kind: "npm_global", prefix: m.prefix, root: join(m.prefix, "lib", "node_modules", CLAUDE_PACKAGE) });
    expect(sourceEligible(detected, m.host())).toBe(true);
    expect(commandBlock(npm, detected, m.host())).toBeUndefined();

    const brew = brewCodex();
    const cask = classify(fields.codex, brew, m.host());
    expect(cask).toMatchObject({ kind: "homebrew", prefix: m.brew, root: join(m.brew, "Caskroom", "codex") });
    expect(cask.row).toMatchObject({ channel: "latest", pinnable: false });
    expect(sourceEligible(cask, m.host())).toBe(true);
    expect(commandBlock(brew, cask, m.host())).toBeUndefined();
  });

  test("the two Claude casks are told apart by channel", () => {
    for (const [token, channel] of [["claude-code", "stable"], ["claude-code@latest", "latest"]] as const) {
      const path = m.caskInstall(token, `claude-${channel}`, "2.1.0");
      expect(classify(fields.claude, { command: `claude-${channel}`, path, version: "2.1.0" }, m.host()).row?.channel).toBe(channel);
    }
  });

  test("an application bundle, a system package and a verified native layout", () => {
    const app = executable(join(m.root, "Codex.app", "Contents", "Resources", "node_modules", "x", "codex"));
    expect(classify(fields.codex, { command: "codex", path: app, version: "1.0.0" }, m.host()).kind).toBe("app_bundle");
    const candidate = executable(join(m.root, "apps", "dsh"));
    expect(classify(fields.dsh, { command: "dsh", path: candidate, version: "1.0.0" },
      m.host({ appCandidates: [candidate] })).kind).toBe("app_bundle");

    const system = executable(join(m.root, "usr", "bin", "codex"));
    const cli = { command: "codex", path: system, version: "1.0.0" };
    expect(classify(fields.codex, cli, m.host()).kind).toBe("unknown");
    m.overrides.set(system, { uid: 0 });
    expect(classify(fields.codex, cli, m.host()).kind).toBe("system_package");

    const target = executable(join(m.home, ".local", "share", "claude", "versions", "2.1.0"));
    const launcher = link(join(m.home, ".local", "bin", "claude"), target);
    const native = { command: "claude", path: launcher, version: "2.1.0" };
    // The shipped layout is not verified yet, so it stays unknown.
    expect(classify(fields.claude, native, m.host()).kind).toBe("unknown");
    const verified: RuntimeUpdateFields = { ...fields.claude, updates: fields.claude.updates.map(row =>
      "native" in row.artifact ? { ...row, artifact: { ...row.artifact, verified: true } } : row) };
    const detected = classify(verified, native, m.host());
    expect(detected).toMatchObject({ kind: "native", root: join(m.home, ".local", "share", "claude", "versions") });
    expect(commandBlock(native, detected, m.host({ extraDirs: [join(m.home, ".local", "bin")] }))).toBeUndefined();
  });

  test.each(["installs/node/22.1.0", "versions/node/v22.1.0", "node-versions/v22.1.0", "data/shims"])(
    "a version-managed prefix (%s) is unknown", layout => {
      const prefix = join(m.root, layout);
      const path = m.npmInstall(CLAUDE_PACKAGE, "claude", "2.1.0", prefix);
      const host = m.host({ extraDirs: [join(m.root, "data", "shims")] });
      expect(classify(fields.claude, { command: "claude", path, version: "2.1.0" }, host))
        .toMatchObject({ kind: "unknown", reason: "version_managed" });
    });

  test("a copy inside a project or a project's node_modules is not an installation", () => {
    const inProject = executable(join(m.root, "work", "bin", "claude"));
    const cli = { command: "claude", path: inProject, version: "2.1.0" };
    expect(classify(fields.claude, cli, m.host({ projectRoots: [join(m.root, "work")] })))
      .toMatchObject({ kind: "unknown", reason: "ambiguous_copy" });
    const local = executable(join(m.root, "other", "node_modules", ".bin", "claude"));
    expect(classify(fields.claude, { ...cli, path: local }, m.host())).toMatchObject({ reason: "ambiguous_copy" });
  });

  test("a link chain over 8 hops and a link another user could replace are unknown", () => {
    const npm = npmClaude();
    let path = npm.path;
    for (let hop = 0; hop < 7; hop++) path = link(join(m.root, "hops", `${hop}`), path);
    expect(classify(fields.claude, { ...npm, path }, m.host()).kind).toBe("npm_global");
    path = link(join(m.root, "hops", "last"), path);
    expect(classify(fields.claude, { ...npm, path }, m.host()).kind).toBe("unknown");

    const darwin = { ...m.fs, platform: "darwin" as const };
    m.overrides.set(npm.path, { mode: 0o120775 });
    expect(classify(fields.claude, npm, m.host({ fs: darwin })).kind).toBe("unknown");
    // Linux reports every link as 0777, so there only the owner counts.
    expect(classify(fields.claude, npm, m.host({ fs: { ...m.fs, platform: "linux" } })).kind).toBe("npm_global");
    m.overrides.set(npm.path, { uid: 4321 });
    expect(classify(fields.claude, npm, m.host({ fs: darwin })).kind).toBe("unknown");
  });

  test("a change to the manifest, the version or the binary is seen at once", () => {
    const npm = npmClaude();
    expect(classify(fields.claude, npm, m.host()).kind).toBe("npm_global");
    expect(classify(fields.claude, { ...npm, version: "2.2.0" }, m.host()).kind).toBe("unknown");
    file(join(m.prefix, "lib", "node_modules", CLAUDE_PACKAGE, "package.json"), JSON.stringify({ name: CLAUDE_PACKAGE, version: "2.2.0" }));
    expect(classify(fields.claude, { ...npm, version: "2.2.0" }, m.host()).kind).toBe("npm_global");
    rmSync(npm.path);
    executable(npm.path);
    expect(classify(fields.claude, { ...npm, version: "2.2.0" }, m.host()).kind).toBe("unknown");
  });

  test("only the manifest and the receipt are opened, and no process is started", () => {
    const spawn = spyOn(Bun, "spawn");
    const spawnSync = spyOn(Bun, "spawnSync");
    const npm = npmClaude();
    const brew = brewCodex();
    // Present configuration files: checked for existence, never opened.
    file(join(m.home, ".npmrc"), "//registry.npmjs.org/:_authToken=secret");
    file(join(m.prefix, "etc", "npmrc"), "x");
    file(join(m.brew, "etc", "homebrew", "brew.env"), "x");
    for (const [row, cli] of [[fields.claude, npm], [fields.codex, brew]] as const) {
      const detected = classify(row, cli, m.host());
      sourceEligible(detected, m.host());
      commandBlock(cli, detected, m.host());
    }
    expect(new Set(m.opened)).toEqual(new Set([
      join(m.prefix, "lib", "node_modules", CLAUDE_PACKAGE, "package.json"),
      join(m.brew, "Caskroom", "codex", ".metadata", "INSTALL_RECEIPT.json"),
    ]));
    expect(spawn).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
    spawn.mockRestore();
    spawnSync.mockRestore();
  });
});

describe("bounded reads", () => {
  const packageRoot = () => directory(join(m.root, "package"));
  const manifest = (content: string | Uint8Array) => file(join(packageRoot(), "package.json"), content);
  const read = () => readManifest(m.fs, packageRoot());
  const good = JSON.stringify({ name: "x", version: "1.0.0" });

  test("a plain file is read, up to exactly 64 KiB", () => {
    manifest(good);
    expect(read()).toEqual({ name: "x", version: "1.0.0" });
    manifest(`${good.slice(0, -1)},"pad":"${"a".repeat(MAX_METADATA_BYTES - good.length - 9)}"}`);
    expect(Bun.file(join(packageRoot(), "package.json")).size).toBe(MAX_METADATA_BYTES);
    expect(read()).toEqual({ name: "x", version: "1.0.0" });
  });

  test.each([
    ["64 KiB + 1", () => manifest(`${good}${" ".repeat(MAX_METADATA_BYTES + 1 - good.length)}`)],
    ["invalid UTF-8", () => manifest(Uint8Array.of(...new TextEncoder().encode('{"name":"'), 0xff, ...new TextEncoder().encode('","version":"1.0.0"}')))],
    ["a duplicated name", () => manifest('{"name":"y","name":"x","version":"1.0.0"}')],
    ["a duplicated version", () => manifest('{"name":"x","version":"1.0.0","version":"1.0.0"}')],
    ["a wrong type", () => manifest('{"name":"x","version":1}')],
    ["a missing field", () => manifest('{"name":"x"}')],
    ["an array", () => manifest("[]")],
    ["a directory", () => directory(join(packageRoot(), "package.json"))],
    ["a link", () => link(join(packageRoot(), "package.json"), file(join(m.root, "elsewhere.json"), good))],
    ["a FIFO", () => { packageRoot(); Bun.spawnSync(["mkfifo", join(packageRoot(), "package.json")]); }],
  ])("%s fails without blocking", (_name, arrange) => {
    arrange();
    expect(read()).toBeUndefined();
  });

  test("a group-writable root or ancestor, and a linked root, fail", () => {
    manifest(good);
    chmodSync(packageRoot(), 0o775);
    expect(read()).toBeUndefined();
    chmodSync(packageRoot(), 0o755);
    chmodSync(m.root, 0o770);
    expect(read()).toBeUndefined();
    chmodSync(m.root, 0o700);
    expect(read()).toEqual({ name: "x", version: "1.0.0" });
    expect(readManifest(m.fs, link(join(m.root, "alias"), packageRoot()))).toBeUndefined();
  });

  test("a file swapped between the check and the open fails", () => {
    manifest(good);
    const path = join(packageRoot(), "package.json");
    const fs = { ...m.fs, open: (opened: string) => {
      file(join(m.root, "other.json"), good);
      renameSync(join(m.root, "other.json"), path);
      return hostFs.open(opened);
    } };
    expect(readBoundedBeneath(fs, packageRoot(), ["package.json"])).toBeUndefined();
    const differentDevice = { ...m.fs, fstat: (descriptor: number) => statAs(hostFs.fstat(descriptor), { dev: -1 }) };
    expect(readBoundedBeneath(differentDevice, packageRoot(), ["package.json"])).toBeUndefined();
  });

  test.each([
    ["a duplicated source.tap", '{"source":{"tap":"homebrew/cask","tap":"homebrew/cask"}}'],
    ["a duplicated source", '{"source":{"tap":"other/tap"},"source":{"tap":"homebrew/cask"}}'],
    ["a tap that is not a string", '{"source":{"tap":1}}'],
    ["versions that is not an object", '{"source":{"tap":"homebrew/cask","versions":"x"}}'],
  ])("a receipt with %s is ambiguous", (_name, content) => {
    file(join(packageRoot(), ".metadata", "INSTALL_RECEIPT.json"), content);
    expect(readReceiptTap(m.fs, packageRoot(), [".metadata", "INSTALL_RECEIPT.json"])).toBeUndefined();
  });

  test("a linked .metadata leaves the cask without a source", () => {
    const brew = brewCodex();
    const metadata = join(m.brew, "Caskroom", "codex", ".metadata");
    renameSync(metadata, join(m.root, "metadata"));
    link(metadata, join(m.root, "metadata"));
    const detected = classify(fields.codex, brew, m.host());
    expect(detected.kind).toBe("homebrew");
    expect(sourceEligible(detected, m.host())).toBe(false);
  });

  test("a bad manifest leaves the copy unknown", () => {
    const npm = npmClaude();
    const path = join(m.prefix, "lib", "node_modules", CLAUDE_PACKAGE, "package.json");
    const real = readFileSync(path, "utf8");
    rmSync(path);
    link(path, file(join(m.root, "real.json"), real));
    expect(classify(fields.claude, npm, m.host()).kind).toBe("unknown");
  });

  test("a standard Homebrew Caskroom, writable by the admin group, has a readable receipt on macOS", () => {
    const brew = brewCodex();
    const caskroom = join(m.brew, "Caskroom");
    chmodSync(caskroom, 0o775);
    m.overrides.set(caskroom, { gid: ADMIN });
    const darwin = m.host({ fs: on("darwin") });
    expect(sourceEligible(classify(fields.codex, brew, darwin), darwin)).toBe(true);
    const linux = m.host({ fs: on("linux") });
    expect(sourceEligible(classify(fields.codex, brew, linux), linux)).toBe(false);
  });
});

describe("a group-writable directory above a manifest or receipt", () => {
  const receipt = '{"source":{"tap":"homebrew/cask"}}';
  const relative = [".metadata", "INSTALL_RECEIPT.json"] as const;
  const root = () => join(m.root, "Caskroom", "codex");
  /** The installation directory, an ancestor of it and a directory below it. */
  const places = () => [root(), join(m.root, "Caskroom"), join(root(), ".metadata")];
  const arrange = () => file(join(root(), ...relative), receipt);
  const widen = (path: string, mode: number, change: { gid?: number; uid?: number }) => {
    chmodSync(path, mode);
    m.overrides.set(path, change);
  };
  const read = (platform: NodeJS.Platform) => readReceiptTap(on(platform), root(), relative);

  test.each([0, 1, 2])("on macOS the admin group may write it (place %d)", place => {
    arrange();
    widen(places()[place]!, 0o775, { gid: ADMIN });
    expect(read("darwin")).toBe("homebrew/cask");
  });

  test.each([0, 1, 2])("on macOS another group may not (place %d)", place => {
    arrange();
    for (const gid of [0, 20, 81, 800]) {
      widen(places()[place]!, 0o775, { gid });
      expect(read("darwin")).toBeUndefined();
    }
  });

  test.each([0, 1, 2])("world-writable is refused, the admin group or not (place %d)", place => {
    arrange();
    for (const mode of [0o777, 0o757]) {
      widen(places()[place]!, mode, { gid: ADMIN });
      expect(read("darwin")).toBeUndefined();
    }
  });

  test.each([0, 1, 2])("ownership still counts (place %d)", place => {
    arrange();
    widen(places()[place]!, 0o775, { gid: ADMIN, uid: 4321 });
    expect(read("darwin")).toBeUndefined();
  });

  test.each(["linux", "freebsd", "win32"] as const)("%s has no exception", platform => {
    arrange();
    expect(read(platform)).toBe("homebrew/cask");
    for (const place of places()) {
      widen(place, 0o775, { gid: ADMIN });
      expect(read(platform)).toBeUndefined();
      chmodSync(place, 0o755);
    }
  });

  test("the same holds for an npm manifest", () => {
    const npm = npmClaude();
    const lib = join(m.prefix, "lib");
    widen(lib, 0o775, { gid: ADMIN });
    expect(classify(fields.claude, npm, m.host({ fs: on("darwin") })).kind).toBe("npm_global");
    expect(classify(fields.claude, npm, m.host({ fs: on("linux") })).kind).toBe("unknown");
  });

  test("an npm install under Homebrew's Node is recognised but still has no known source", () => {
    // Homebrew links `node` into its Cellar, so the manager cannot be verified whatever the directory rule says.
    m.nodeInstall(m.brew);
    rmSync(join(m.brew, "bin", "node"));
    link(join(m.brew, "bin", "node"), executable(join(m.brew, "Cellar", "node", "26.0.0", "bin", "node")));
    const cli = { command: "claude", path: m.npmInstall(CLAUDE_PACKAGE, "claude", "2.1.0", m.brew), version: "2.1.0" };
    widen(join(m.brew, "lib"), 0o775, { gid: ADMIN });
    const host = m.host({ fs: on("darwin") });
    const detected = classify(fields.claude, cli, host);
    expect(detected).toMatchObject({ kind: "npm_global", prefix: m.brew });
    expect(sourceEligible(detected, host)).toBe(false);
  });
});

describe("command evidence", () => {
  const block = (row: RuntimeUpdateFields, cli: InstalledCli, host = m.host()) => commandBlock(cli, classify(row, cli, host), host);

  test("a runtime under one prefix and npm under another is not that manager's copy", () => {
    const runtime = join(m.root, "other-node");
    executable(join(runtime, "bin", "node"));
    m.nodeInstall(m.prefix);
    const cli = { command: "claude", path: m.npmInstall(CLAUDE_PACKAGE, "claude", "2.1.0", runtime), version: "2.1.0" };
    const host = m.host({ extraDirs: [join(runtime, "bin")] });
    expect(block(fields.claude, cli, host)).toBe("manager_unverified");
    // npm's own configuration is what counts for the source, so the lookup itself stays eligible.
    expect(sourceEligible(classify(fields.claude, cli, host), host)).toBe(true);
    file(join(runtime, "lib", "node_modules", "npm", "npmrc"), "prefix=x");
    expect(sourceEligible(classify(fields.claude, cli, host), host)).toBe(true);
  });

  test("a node that is a link out of the prefix is not verified", () => {
    const cli = npmClaude();
    rmSync(join(m.prefix, "bin", "node"));
    link(join(m.prefix, "bin", "node"), executable(join(m.root, "elsewhere", "node")));
    expect(block(fields.claude, cli)).toBe("manager_unverified");
    expect(sourceEligible(classify(fields.claude, cli, m.host()), m.host())).toBe(false);
  });

  test("two copies are ambiguous, wherever the second one sits in the search order", () => {
    const cli = npmClaude();
    const extra = join(m.root, "extra");
    const second = executable(join(extra, "claude"));
    expect(block(fields.claude, cli, m.host({ extraDirs: [extra] }))).toBe("ambiguous_copy");
    expect(block(fields.claude, cli, m.host({ candidates: [second] }))).toBe("ambiguous_copy");
    // Two links to one file are one copy.
    link(join(m.root, "alias", "claude"), cli.path);
    expect(block(fields.claude, cli, m.host({ extraDirs: [join(m.root, "alias")] }))).toBeUndefined();
  });

  test("a prefix the daemon cannot write needs elevation", () => {
    const cli = npmClaude();
    chmodSync(join(m.prefix, "bin"), 0o555);
    expect(block(fields.claude, cli)).toBe("needs_elevation");
    chmodSync(join(m.prefix, "bin"), 0o755);
    m.overrides.set(join(m.prefix, "lib", "node_modules", CLAUDE_PACKAGE), { uid: 0 });
    expect(block(fields.claude, cli)).toBe("needs_elevation");
  });

  test("a second Homebrew holding the cask, or another first brew, blocks the command", () => {
    const cli = brewCodex();
    const other = join(m.root, "brew2");
    const prefixes = { brewPrefixes: [m.brew, other] };
    expect(block(fields.codex, cli, m.host(prefixes))).toBeUndefined();
    executable(join(other, "bin", "brew"));
    expect(block(fields.codex, cli, m.host(prefixes))).toBeUndefined();
    directory(join(other, "Caskroom", "codex"));
    expect(block(fields.codex, cli, m.host(prefixes))).toBe("manager_unverified");

    rmSync(join(other, "Caskroom"), { recursive: true });
    const env = { ...m.env, PATH: `${join(other, "bin")}:${m.env.PATH}` };
    expect(block(fields.codex, cli, m.host({ env, ...prefixes }))).toBe("manager_unverified");
  });

  test("DISABLE_UPDATES counts unless empty, 0 or false", () => {
    for (const value of ["1", "true", "yes"]) expect(updatesDisabled(fields.claude, { DISABLE_UPDATES: value })).toBe(true);
    for (const value of ["", "0", "false", undefined]) expect(updatesDisabled(fields.claude, { DISABLE_UPDATES: value })).toBe(false);
    expect(updatesDisabled(fields.codex, { DISABLE_UPDATES: "1" })).toBe(false);
  });
});

describe("the effective source", () => {
  const npmEligible = (env: Record<string, string | undefined> = {}, patch = {}) => {
    const host = m.host({ env: { ...m.env, ...env }, ...patch });
    return sourceEligible(classify(fields.claude, { command: "claude", path: join(m.prefix, "bin", "claude"), version: "2.1.0" }, host), host);
  };

  test.each([
    "npm_config_registry", "NPM_CONFIG_REGISTRY", "Npm_Config_Prefix", "npm_config_@scope:registry", "PREFIX", "NODE_OPTIONS",
  ])("%s in the environment makes the npm source unknown", name => {
    npmClaude();
    expect(npmEligible()).toBe(true);
    expect(npmEligible({ [name]: "x" })).toBe(false);
  });

  test.each(["home", "global", "builtin"])("a %s npm configuration file makes the source unknown", which => {
    npmClaude();
    const path = which === "home" ? join(m.home, ".npmrc") : which === "global" ? join(m.prefix, "etc", "npmrc")
      : join(m.prefix, "lib", "node_modules", "npm", "npmrc");
    expect(npmEligible()).toBe(true);
    // Any entry counts, a dangling link included.
    link(path, join(m.root, "nowhere"));
    expect(npmEligible()).toBe(false);
  });

  test("an unresolved home, or a failed lstat other than absence, makes the source unknown", () => {
    npmClaude();
    expect(npmEligible({ HOME: join(m.root, "missing") })).toBe(false);
    expect(npmEligible({ HOME: undefined })).toBe(false);
    const fs = { ...m.fs, lstat: (path: string) => {
      if (path === join(m.home, ".npmrc")) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return m.fs.lstat(path);
    } };
    expect(npmEligible({}, { fs })).toBe(false);
  });

  const brewEligible = (env: Record<string, string | undefined> = {}) => {
    const host = m.host({ env: { ...m.env, ...env } });
    return sourceEligible(classify(fields.codex, { command: "codex", path: join(m.brew, "bin", "codex"), version: "0.174.0" }, host), host);
  };

  test("a tap other than homebrew/cask is unknown", () => {
    m.caskInstall("codex", "codex", "0.174.0", { tap: "someone/tap" });
    expect(brewEligible()).toBe(false);
  });

  test.each(["HOMEBREW_NO_INSTALL_FROM_API", "HOMEBREW_API_DOMAIN"])("%s makes the cask source unknown", name => {
    brewCodex();
    expect(brewEligible()).toBe(true);
    expect(brewEligible({ [name]: "1" })).toBe(false);
  });

  test.each(["user", "prefix", "system", "xdg"])("a %s brew.env makes the source unknown", which => {
    brewCodex();
    const xdg = join(m.root, "config");
    const path = which === "user" ? join(m.home, ".homebrew", "brew.env")
      : which === "prefix" ? join(m.brew, "etc", "homebrew", "brew.env")
      : which === "system" ? m.host().brewSystemEnv : join(xdg, "homebrew", "brew.env");
    const env = which === "xdg" ? { XDG_CONFIG_HOME: xdg } : {};
    expect(brewEligible(env)).toBe(true);
    file(path, "");
    expect(brewEligible(env)).toBe(false);
  });
});
