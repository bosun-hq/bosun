import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bosunPaths } from "./config.ts";
import { type ExecResult, type Runner, runArgv } from "./exec.ts";
import {
  type ServiceContext,
  daemonProgram,
  headlessServiceContext,
  installService,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderUnit,
  serviceStatus,
  serviceStatusContext,
  uninstallService,
  unitPath,
  UnitOperationInProgress,
  withStagingAppUnit,
} from "./service.ts";

let root: string;
let calls: string[][];

function fakeRun(responses: Record<string, Partial<ExecResult>> = {}): Runner {
  return async (argv) => {
    calls.push([...argv]);
    const key = argv.slice(0, 3).join(" ");
    const defaults = key.startsWith("launchctl print ") ? { exitCode: 113 }
      : key === "systemctl --user show" ? { stdout: "LoadState=not-found\n" }
      : {};
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...defaults, ...responses[key] };
  };
}

function ctx(platform: "launchd" | "systemd", run: Runner = fakeRun()): ServiceContext {
  return {
    platform,
    paths: bosunPaths(join(root, "bosun home")),
    env: { HOME: join(root, "home"), PATH: "/usr/bin" },
    program: ["/opt/bosun/bin/bosun", "daemon"],
    uid: 501,
    run,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosun-service-"));
  calls = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("launchd plist runs the daemon at load, keeps it alive and disables DSH telemetry", () => {
  const plist = renderLaunchdPlist({ ...ctx("launchd"), program: ["/Apps/A & B/bosun", "daemon"] });
  expect(plist).toContain("<string>dev.bosun.bosund</string>");
  expect(plist).toContain("<string>/Apps/A &amp; B/bosun</string>\n    <string>daemon</string>");
  expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
  expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
  expect(plist).toMatch(/<key>DSH_TELEMETRY_DISABLED<\/key>\s*<string>1<\/string>/);
  expect(plist).toContain(`<string>${join(root, "bosun home")}</string>`);
  expect(plist).toContain("/opt/homebrew/bin");
});

test("launchd plist is valid XML", async () => {
  if (process.platform !== "darwin") return;
  const file = join(root, "test.plist");
  await Bun.write(file, renderUnit(ctx("launchd")));
  const proc = Bun.spawnSync({ cmd: ["plutil", "-lint", file] });
  expect(proc.exitCode).toBe(0);
});

test("the staging app leaves a stale unit lock owned by a different uid intact", async () => {
  const config = ctx("launchd");
  config.uid = process.getuid!() + 1;
  config.env.BOSUN_STAGING_LOCAL = "1";
  config.env.BOSUN_STAGING_APP_MANAGED = "1";
  const lock = `${unitPath(config)}.bosun-lock`;
  mkdirSync(lock, { recursive: true, mode: 0o700 });
  await expect(withStagingAppUnit(config, async () => { throw new Error("unexpected unit operation"); }))
    .rejects.toBeInstanceOf(UnitOperationInProgress);
  expect(existsSync(lock)).toBeTrue();
  expect(calls).toEqual([]);
});

test("systemd unit restarts the daemon and is wanted by default.target", () => {
  const unit = renderSystemdUnit({ ...ctx("systemd"), program: ["/opt/my bosun/bosun", "daemon"] });
  expect(unit).toContain('ExecStart=:"/opt/my bosun/bosun" daemon');
  expect(unit).toContain("Restart=always");
  expect(unit).toContain("Type=exec");
  expect(unit).toContain("WantedBy=default.target");
  expect(unit).toContain("Environment=DSH_TELEMETRY_DISABLED=1");
  expect(unit).toContain(`Environment="BOSUN_HOME=${join(root, "bosun home")}"`);
});

test("managed services forward only the explicit development port opt-in", () => {
  const launchd = ctx("launchd");
  const systemd = ctx("systemd");
  for (const config of [launchd, systemd]) {
    expect(renderUnit(config)).not.toContain("BOSUN_DEV_PORTS");
    config.env.BOSUN_DEV_PORTS = "true";
    expect(renderUnit(config)).not.toContain("BOSUN_DEV_PORTS");
    config.env.BOSUN_DEV_PORTS = "1";
  }
  expect(renderUnit(launchd)).toMatch(/<key>BOSUN_DEV_PORTS<\/key>\s*<string>1<\/string>/);
  expect(renderUnit(systemd)).toContain("Environment=BOSUN_DEV_PORTS=1\n");
});

test("unit paths", () => {
  expect(unitPath(ctx("launchd"))).toBe(join(root, "home", "Library", "LaunchAgents", "dev.bosun.bosund.plist"));
  expect(unitPath(ctx("systemd"))).toBe(join(root, "home", ".config", "systemd", "user", "bosund.service"));
  expect(unitPath({ platform: "systemd", env: { HOME: "/h", XDG_CONFIG_HOME: "/x" } })).toBe(
    "/x/systemd/user/bosund.service",
  );
});

test("Linux staging lifecycle manages only the separate staging unit", async () => {
  const production = ctx("systemd");
  const { unitFile: productionFile } = await installService(production);
  const original = readFileSync(productionFile, "utf8");
  const staging = {
    ...production,
    env: { ...production.env, BOSUN_STAGING_LOCAL: "1" },
    paths: bosunPaths(join(production.env.HOME!, ".bosun-staging")),
  };
  expect(unitPath({ ...staging, systemUnits: { path: root, ownerUid: 0 } })).toBe(join(root, "bosund-staging-501.service"));
  await expect(installService({ ...staging, paths: production.paths })).rejects.toThrow("requires a staging state directory");
  calls = [];
  const { unitFile } = await installService(staging);
  const rendered = readFileSync(unitFile, "utf8");
  expect(unitFile).toBe(join(dirname(productionFile), "bosund-staging.service"));
  expect(rendered).toContain("Environment=BOSUN_STAGING_LOCAL=1");
  expect(rendered).not.toContain("Environment=BOSUN_LIVE_RELAY_URL=");
  expect(calls).toContainEqual(["systemctl", "--user", "enable", "--now", "--", "bosund-staging.service"]);
  staging.run = fakeRun({
    "systemctl --user show": {
      stdout: `LoadState=loaded\nFragmentPath=${unitFile}\nUnitFileState=enabled\nActiveState=active\n`,
    },
    "systemctl --user is-enabled": { stdout: "enabled\n" },
    "systemctl --user is-active": { stdout: "active\n" },
  });
  expect((await serviceStatus(staging)).running).toBe(true);
  expect(await uninstallService(staging)).toEqual({ unitFile, removed: true });
  expect(calls).toContainEqual(["systemctl", "--user", "disable", "--now", "--", "bosund-staging.service"]);
  expect(calls.flat()).not.toContain("bosund.service");
  expect(readFileSync(productionFile, "utf8")).toBe(original);
});

const launchdDisabled = ["launchctl", "print-disabled", "gui/501"];
const launchdQuery = ["launchctl", "print", "gui/501/dev.bosun.bosund"];
const systemdQuery = ["systemctl", "--user", "show", "--property=LoadState,FragmentPath,UnitFileState,ActiveState", "--", "bosund.service"];
const reload = ["systemctl", "--user", "daemon-reload"];

test("launchd install writes a private managed plist and bootstraps with argv arrays", async () => {
  const c = ctx("launchd");
  const { unitFile } = await installService(c);
  expect(readFileSync(unitFile, "utf8")).toBe(renderUnit(c));
  expect(statSync(unitFile).mode & 0o777).toBe(0o600);
  expect(statSync(c.paths.logsDir).mode & 0o777).toBe(0o700);
  expect(calls).toEqual([
    launchdQuery,
    launchdDisabled,
    ["launchctl", "bootstrap", "gui/501", unitFile],
  ]);

  calls = [];
  c.run = fakeRun({ [launchdQuery.join(" ")]: { stdout: `path = ${unitFile}\n`, exitCode: 0 } });
  expect(await uninstallService(c)).toEqual({ unitFile, removed: true });
  expect(existsSync(unitFile)).toBe(false);
  expect(calls).toEqual([launchdQuery, launchdDisabled, ["launchctl", "bootout", "gui/501/dev.bosun.bosund"]]);

  calls = [];
  expect(await uninstallService(c)).toEqual({ unitFile, removed: false });
  expect(calls).toEqual([]);
});

test("staging service install, status and uninstall select a separate launchd job", async () => {
  const production = ctx("launchd");
  const { unitFile: productionFile } = await installService(production);
  const original = readFileSync(productionFile, "utf8");
  expect(original).not.toContain("BOSUN_STAGING_LOCAL");
  const stagingHome = join(root, "existing staging");
  const staging = {
    ...production,
    paths: bosunPaths(stagingHome),
    env: { ...production.env, BOSUN_STAGING_LOCAL: "1" },
    run: fakeRun({ "/usr/bin/plutil -convert json": {
      stdout: JSON.stringify({ EnvironmentVariables: { BOSUN_HOME: production.paths.home } }),
    } }),
  };
  await expect(installService({ ...staging, paths: production.paths })).rejects.toThrow("requires a staging state directory");
  calls = [];
  const { unitFile } = await installService(staging);
  const query = ["launchctl", "print", "gui/501/dev.bosun.bosund.staging"];
  expect(unitFile).toBe(join(dirname(productionFile), "dev.bosun.bosund.staging.plist"));
  const installed = readFileSync(unitFile, "utf8");
  expect(installed).toContain(`<key>BOSUN_HOME</key>\n    <string>${stagingHome}</string>`);
  expect(installed).toContain("wss://relay-staging-preview.6ah33l.apps.douni.one/ws");
  expect(installed).not.toContain("BOSUN_LIVE_RELAY_URL");
  expect(calls).toEqual([
    ["/usr/bin/plutil", "-convert", "json", "-o", "-", "--", productionFile],
    query,
    launchdDisabled,
    ["launchctl", "bootstrap", "gui/501", unitFile],
  ]);
  staging.run = fakeRun({ [query.join(" ")]: { stdout: `path = ${unitFile}\nstate = running\n`, exitCode: 0 } });
  expect((await serviceStatus(staging)).running).toBe(true);
  expect(await uninstallService(staging)).toEqual({ unitFile, removed: true });
  expect(calls.at(-1)).toEqual(["launchctl", "bootout", "gui/501/dev.bosun.bosund.staging"]);
  expect(readFileSync(productionFile, "utf8")).toBe(original);
});

test("staging service reinstallation retains the previous account and live routes", async () => {
  const fixture = ctx("launchd");
  const account = "wss://preview.example.test/ws";
  const live = "wss://preview.example.test:9443";
  const staging = { ...fixture, env: { ...fixture.env, BOSUN_STAGING_LOCAL: "1" } };
  const { unitFile } = await installService({
    ...staging, env: { ...staging.env, BOSUN_ACCOUNT_URL: account, BOSUN_LIVE_RELAY_URL: live },
  });
  const firstUnit = readFileSync(unitFile, "utf8");
  expect(firstUnit).toContain(account);
  expect(firstUnit).toContain(live);
  const run: Runner = async (argv, options) => {
    if (argv[0] !== "/usr/bin/plutil") return staging.run(argv, options);
    expect(argv).toEqual(["/usr/bin/plutil", "-convert", "json", "-o", "-", "--", "-"]);
    expect(new TextDecoder().decode(options?.stdin)).toBe(firstUnit);
    return { exitCode: 0, timedOut: false, stderr: "", stdout: JSON.stringify({
      EnvironmentVariables: { BOSUN_RELAY_URL: account, BOSUN_LIVE_RELAY_URL: live },
    }) };
  };

  await installService({ ...staging, run });
  expect(readFileSync(unitFile, "utf8")).toBe(firstUnit);

  await Bun.write(staging.paths.config, JSON.stringify({
    version: 1, machineName: "Fixture", device: { id: "fixture", placeholder: true },
    relay: account, liveRelay: live,
  }));
  await installService({ ...staging, run, env: { ...staging.env, BOSUN_ACCOUNT_URL: "wss://other-preview.example.test/ws" } });
  const replaced = readFileSync(unitFile, "utf8");
  expect(replaced).toContain("wss://other-preview.example.test/ws");
  expect(replaced).not.toContain(live);
});

test("systemd installs a user unit and reloads after removing it, without modifying lingering", async () => {
  const c = ctx("systemd");
  const { unitFile } = await installService(c);
  expect(existsSync(unitFile)).toBe(true);
  expect(calls).toEqual([
    systemdQuery,
    reload,
    ["systemctl", "--user", "enable", "--now", "--", "bosund.service"],
  ]);

  calls = [];
  c.run = fakeRun({ "systemctl --user show": { stdout: `LoadState=loaded\nFragmentPath=${unitFile}\nUnitFileState=enabled\nActiveState=active\n` } });
  expect(await uninstallService(c)).toEqual({ unitFile, removed: true });
  expect(calls).toEqual([
    systemdQuery,
    ["systemctl", "--user", "disable", "--now", "--", "bosund.service"],
    reload,
  ]);
});

test("headless install enables lingering without sudo and reaches the matching manager from SSH", async () => {
  const base = ctx("systemd");
  base.env.BOSUN_ACCOUNT_URL = "https://account.example.invalid";
  base.env.BOSUN_RELAY_TOKEN = "fixture-private";
  const run = fakeRun({
    "loginctl show-user 501": { stdout: "no\n" },
    "systemctl --user is-enabled": { stdout: "enabled\n" },
    "systemctl --user is-active": { stdout: "active\n" },
  });
  base.run = (argv, options) => {
    if (argv[0] === "systemctl" && argv[1] === "--user") {
      expect(options?.env).toMatchObject({
        XDG_RUNTIME_DIR: "/run/user/501",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/501/bus",
      });
    }
    return run(argv, options);
  };
  const selected = await headlessServiceContext(base, true, { path: join(root, "system"), ownerUid: 0 });
  const { unitFile } = await installService(selected);
  expect(unitFile).toBe(unitPath(base));
  expect(calls).toContainEqual(["loginctl", "--no-ask-password", "enable-linger", "501"]);
  expect(calls).toContainEqual(["systemctl", "--user", "enable", "--now", "--", "bosund.service"]);
  expect(calls.some(([command]) => command === "sudo")).toBe(false);
  const unit = readFileSync(unitFile, "utf8");
  expect(unit).not.toContain("BOSUN_ACCOUNT_URL");
  expect(unit).not.toContain("fixture-private");
});

test("headless install does not switch an existing user unit to the system manager on failure", async () => {
  const c = ctx("systemd");
  const { unitFile } = await installService(c);
  const before = readFileSync(unitFile, "utf8");
  c.run = fakeRun({
    "loginctl show-user 501": { exitCode: 1 },
    "loginctl --no-ask-password enable-linger": { exitCode: 1, stderr: "No login manager" },
  });
  calls = [];
  await expect(headlessServiceContext(c, true, { path: join(root, "system"), ownerUid: 0 })).rejects.toThrow(
    "existing Bosun user unit cannot be made boot-persistent",
  );
  expect(readFileSync(unitFile, "utf8")).toBe(before);
  expect(calls.some(([command]) => command === "sudo")).toBe(false);
});

test("headless system fallback is persistent, keeps the daemon unprivileged, and can roll back an upgrade", async () => {
  const directory = { path: join(root, "systemd"), ownerUid: process.getuid!() };
  const file = join(directory.path, "bosund-501.service");
  mkdirSync(directory.path);
  let active = false;
  let failRestart = false;
  let streamed: Uint8Array | undefined;
  const run: Runner = async (argv, options) => {
    calls.push([...argv]);
    const ok = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    if (argv[0] === "loginctl") return { ...ok, exitCode: null };
    if (argv[0] === "systemctl") {
      if (argv[1] === "is-enabled") return { ...ok, stdout: active ? "enabled\n" : "disabled\n" };
      if (argv[1] === "is-active") return { ...ok, stdout: active ? "active\n" : "inactive\n" };
      if (argv[2] === "--property=Version") return { ...ok, stdout: "255\n" };
      if (!existsSync(file)) return { ...ok, stdout: "LoadState=not-found\n" };
      return { ...ok, stdout: [
        "LoadState=loaded", `FragmentPath=${file}`, `UnitFileState=${active ? "enabled" : "disabled"}`,
        `ActiveState=${active ? "active" : "inactive"}`, "User=501", "DropInPaths=",
      ].join("\n") };
    }
    expect(argv.slice(0, 2)).toEqual(["sudo", "--"]);
    const command = argv[2];
    const target = argv.at(-1)!;
    const source = argv.at(-2)!;
    if (command === "/usr/bin/mkdir") mkdirSync(target);
    else if (command === "/usr/bin/rmdir") rmdirSync(target);
    else if (command === "/usr/bin/mktemp") {
      const temporary = target.replace(/XXXXXX$/, "a123bc");
      writeFileSync(temporary, "", { mode: 0o600, flag: "wx" });
      return { ...ok, stdout: temporary + "\n" };
    } else if (command === "/usr/bin/tee") {
      expect(argv.slice(3)).toEqual(["--", target]);
      expect(options?.stdin).toBeInstanceOf(Uint8Array);
      expect(existsSync(target)).toBe(true);
      streamed = options!.stdin;
      writeFileSync(target, streamed!);
    } else if (command === "/usr/bin/chmod") chmodSync(target, Number.parseInt(argv[3]!, 8));
    else if (command === "/usr/bin/ln") linkSync(source, target);
    else if (command === "/usr/bin/mv") renameSync(source, target);
    else if (command === "/usr/bin/rm") rmSync(target, { force: true });
    else if (command === "/usr/bin/systemctl") {
      if (argv[3] === "enable") active = true;
      if (argv[3] === "disable") active = false;
      if (argv[3] === "restart" && failRestart) {
        failRestart = false;
        return { ...ok, exitCode: 1, stderr: "fixture restart failure" };
      }
    } else throw new Error("unexpected command");
    return ok;
  };
  const base = ctx("systemd", run);
  const selected = await headlessServiceContext(base, true, directory);
  expect(selected.systemUnits).toEqual(directory);
  expect((await installService(selected)).unitFile).toBe(file);
  const unit = readFileSync(file, "utf8");
  expect(new TextDecoder().decode(streamed)).toBe(unit);
  expect(unit).toContain("\nUser=501\n");
  expect(unit).toContain("\nWantedBy=multi-user.target\n");
  expect(unit).toContain("\nStandardOutput=journal\n");
  expect(calls).toContainEqual(["sudo", "--", "/usr/bin/systemctl", "enable", "--now", "--", "bosund-501.service"]);
  expect(await serviceStatus(await headlessServiceContext(base, false, directory))).toMatchObject({ installed: true, running: true });
  expect(await serviceStatus(serviceStatusContext(base, directory))).toMatchObject({ unitFile: file, running: true });

  failRestart = true;
  const upgraded = await headlessServiceContext({ ...base, program: ["/opt/new/bosun", "daemon"] }, true, directory);
  await expect(installService(upgraded)).rejects.toThrow("fixture restart failure");
  expect(readFileSync(file, "utf8")).toBe(unit);

  expect(await uninstallService(await headlessServiceContext(base, false, directory))).toEqual({ unitFile: file, removed: true });
  expect(existsSync(file)).toBe(false);
  expect(calls.filter(([command]) => command === "sudo").every((argv) => argv[2]?.startsWith("/usr/bin/"))).toBe(true);
});

test("argv runner preserves exact optional stdin and closes it by default", async () => {
  const input = "one\n\x00另一行\n";
  expect(await runArgv(["/bin/cat"], { stdin: new TextEncoder().encode(input) })).toMatchObject({
    exitCode: 0, stdout: input,
  });
  expect(await runArgv(["/bin/cat"])).toMatchObject({ exitCode: 0, stdout: "" });
});

test("upgrade adopts an unchanged legacy unit and preserves state and log bytes through uninstall", async () => {
  const c = ctx("launchd");
  const unitFile = unitPath(c);
  mkdirSync(dirname(unitFile), { recursive: true });
  mkdirSync(c.paths.logsDir, { recursive: true });
  writeFileSync(c.paths.config, "fixture identity");
  writeFileSync(c.paths.daemonLog, "fixture log");
  writeFileSync(unitFile, renderLaunchdPlist(c));
  c.run = fakeRun({ [launchdQuery.join(" ")]: { stdout: `path = ${unitFile}\n`, exitCode: 0 } });

  await installService(c);
  expect(readFileSync(unitFile, "utf8")).toBe(renderUnit(c));
  c.program = ["/opt/next/bosun", "daemon"];
  await installService(c);
  expect(readFileSync(unitFile, "utf8")).toContain("/opt/next/bosun");
  await uninstallService(c);
  expect(readFileSync(c.paths.config, "utf8")).toBe("fixture identity");
  expect(readFileSync(c.paths.daemonLog, "utf8")).toBe("fixture log");
});

test.each(["launchd", "systemd"] as const)("legacy %s upgrade can opt in to development ports", async (platform) => {
  const c = ctx(platform);
  const unitFile = unitPath(c);
  mkdirSync(dirname(unitFile), { recursive: true });
  writeFileSync(unitFile, platform === "launchd" ? renderLaunchdPlist(c) : renderSystemdUnit(c, true));
  c.env.BOSUN_DEV_PORTS = "1";

  await installService(c);

  expect(readFileSync(unitFile, "utf8")).toBe(renderUnit(c));
  expect(readFileSync(unitFile, "utf8")).toContain("BOSUN_DEV_PORTS");
});

test("a failed fresh bootstrap removes the new unit", async () => {
  const c = ctx("launchd", fakeRun({ "launchctl bootstrap gui/501": { exitCode: 5, stderr: "Bootstrap failed: 5" } }));
  await expect(installService(c)).rejects.toThrow("Bootstrap failed: 5");
  expect(existsSync(unitPath(c))).toBe(false);
  expect(calls.at(-1)).toEqual(["launchctl", "bootout", "gui/501/dev.bosun.bosund"]);
});

test("a failed systemd restart restores the previous unit and attempts to restart it", async () => {
  const c = ctx("systemd");
  const { unitFile } = await installService(c);
  const oldUnit = readFileSync(unitFile, "utf8");
  const run = fakeRun({ "systemctl --user show": { stdout: `LoadState=loaded\nFragmentPath=${unitFile}\nUnitFileState=enabled\nActiveState=active\n` } });
  c.program = ["/opt/next/bosun", "daemon"];
  let restarts = 0;
  c.run = async (argv, options) => {
    const result = await run(argv, options);
    if (argv[2] !== "restart") return result;
    if (++restarts === 1) return { ...result, exitCode: 1, stderr: "restart failed" };
    expect(readFileSync(unitFile, "utf8")).toBe(oldUnit);
    return result;
  };
  await expect(installService(c)).rejects.toThrow("restart failed");
  expect(restarts).toBe(2);
  expect(readFileSync(unitFile, "utf8")).toBe(oldUnit);
});

test("unmanaged, edited, and symlink units are preserved without querying the manager", async () => {
  const c = ctx("systemd");
  const file = unitPath(c);
  mkdirSync(dirname(file), { recursive: true });
  for (const fixture of ["[Service]\nExecStart=/opt/other/service\n", `${renderUnit(c)}# User edit\n`]) {
    writeFileSync(file, fixture);
    await expect(installService(c)).rejects.toThrow("unmanaged or edited");
    await expect(uninstallService(c)).rejects.toThrow("unmanaged or edited");
    expect(readFileSync(file, "utf8")).toBe(fixture);
  }
  rmSync(file);
  const target = join(root, "other");
  writeFileSync(target, renderUnit(c));
  symlinkSync(target, file);
  await expect(installService(c)).rejects.toThrow("unmanaged or edited");
  await expect(uninstallService(c)).rejects.toThrow("unmanaged or edited");
  expect(readFileSync(target, "utf8")).toBe(renderUnit(c));
  expect(calls).toEqual([]);
});

test("a same-name unit outside the install path is never replaced or stopped", async () => {
  const c = ctx("systemd", fakeRun({
    "systemctl --user show": { stdout: "LoadState=loaded\nFragmentPath=/other/bosund.service\n" },
  }));
  await expect(installService(c)).rejects.toThrow("refusing to manage systemd service");
  expect(await uninstallService(c)).toEqual({ unitFile: unitPath(c), removed: false });
  expect(existsSync(unitPath(c))).toBe(false);
  expect(calls).toEqual([systemdQuery]);
});

test("concurrent service operations leave the first install in control", async () => {
  const c = ctx("systemd");
  const first = installService(c);
  await expect(installService(c)).rejects.toThrow("another Bosun service operation holds");
  await first;
  expect(readFileSync(unitPath(c), "utf8")).toBe(renderUnit(c));
});

test("systemd preserves literal specifiers and dollars in paths and arguments", () => {
  const c = ctx("systemd");
  c.paths = bosunPaths("/tmp/Space %h $HERE");
  c.program = ["/opt/Space %h $BOSUN/bosun", "$ARG"];
  const unit = renderUnit(c);
  expect(unit).toContain('ExecStart=:"/opt/Space %%h $BOSUN/bosun" "$ARG"');
  expect(unit).toContain('Environment="BOSUN_HOME=/tmp/Space %%h $HERE"');
  expect(unit).toContain("StandardOutput=append:/tmp/Space %%h $HERE/logs/bosund.log");
  c.paths = bosunPaths("/tmp/\nExecStart=/other");
  expect(() => renderUnit(c)).toThrow("without control characters");
});

test("service status parses launchctl print and systemctl", async () => {
  const launchd = ctx(
    "launchd",
    fakeRun({ "launchctl print gui/501/dev.bosun.bosund": { exitCode: 0, stdout: "\tstate = running\n\tpid = 4242\n" } }),
  );
  expect(await serviceStatus(launchd)).toMatchObject({ loaded: true, running: true, pid: 4242 });

  const notLoaded = ctx("launchd", fakeRun({ "launchctl print gui/501/dev.bosun.bosund": { exitCode: 113 } }));
  expect(await serviceStatus(notLoaded)).toMatchObject({ installed: false, loaded: false, running: false });

  const systemd = ctx(
    "systemd",
    fakeRun({
      "systemctl --user is-enabled": { stdout: "enabled\n" },
      "systemctl --user is-active": { stdout: "active\n" },
    }),
  );
  expect(await serviceStatus(systemd)).toMatchObject({ loaded: true, running: true, detail: "enabled, active" });
  systemd.run = fakeRun({
    "systemctl --user is-enabled": { stdout: "enabled-runtime\n" },
    "systemctl --user is-active": { stdout: "active\n" },
  });
  expect(await serviceStatus(systemd)).toMatchObject({ loaded: true, running: true, detail: "enabled-runtime, active" });
});

test("daemonProgram distinguishes compiled binaries from source", () => {
  expect(daemonProgram("/$bunfs/root/bosun", "/usr/local/bin/bosun")).toEqual(["/usr/local/bin/bosun", "daemon"]);
  expect(daemonProgram("/repo/apps/bosund/src/cli.ts", "/usr/bin/bun")).toEqual([
    "/usr/bin/bun",
    "/repo/apps/bosund/src/cli.ts",
    "daemon",
  ]);
});

test("an upgrade cannot silently point the daemon at a new state directory", async () => {
  const c = ctx("systemd");
  const { unitFile } = await installService(c);
  const before = readFileSync(unitFile, "utf8");
  const other = bosunPaths(join(root, "other-state"));
  await expect(installService({ ...c, paths: other })).rejects.toThrow("BOSUN_HOME differs");
  expect(readFileSync(unitFile, "utf8")).toBe(before);
  expect(existsSync(other.home)).toBe(false);
});

test("the installer refuses a log linked to an existing state file", async () => {
  const c = ctx("systemd");
  mkdirSync(c.paths.logsDir, { recursive: true });
  writeFileSync(c.paths.config, "existing configuration");
  symlinkSync(c.paths.config, c.paths.daemonLog);
  await expect(installService(c)).rejects.toThrow("indirect daemon log");
  expect(readFileSync(c.paths.config, "utf8")).toBe("existing configuration");
  expect(existsSync(unitPath(c))).toBe(false);
  expect(calls).toEqual([systemdQuery]);
});

test("the systemd user unit starts with an owner-only daemon log", async () => {
  const c = ctx("systemd");
  const run = c.run;
  c.run = async (argv, options) => {
    if (argv[2] === "enable") {
      expect(statSync(c.paths.daemonLog).mode & 0o777).toBe(0o600);
      writeFileSync(c.paths.daemonLog, "daemon started\n", { flag: "a" });
    }
    return run(argv, options);
  };
  await installService(c);
  expect(readFileSync(c.paths.daemonLog, "utf8")).toBe("daemon started\n");
});

test("a failed systemd stop during uninstall restores prior enablement", async () => {
  const c = ctx("systemd");
  const { unitFile } = await installService(c);
  const previous = readFileSync(unitFile, "utf8");
  c.run = fakeRun({
    "systemctl --user show": { stdout: `LoadState=loaded\nFragmentPath=${unitFile}\nUnitFileState=enabled\nActiveState=active\n` },
    "systemctl --user disable": { exitCode: 1, stderr: "stop failed after disabling" },
  });
  await expect(uninstallService(c)).rejects.toThrow("stop failed after disabling");
  expect(readFileSync(unitFile, "utf8")).toBe(previous);
  expect(calls.slice(-3)).toEqual([
    reload,
    ["systemctl", "--user", "enable", "--", "bosund.service"],
    ["systemctl", "--user", "restart", "--", "bosund.service"],
  ]);
});

test("launchd restores an explicit disabled override after bootstrap fails", async () => {
  const c = ctx("launchd", fakeRun({
    "launchctl print-disabled gui/501": { stdout: '\t"dev.bosun.bosund" => disabled\n' },
    "launchctl bootstrap gui/501": { exitCode: 5 },
  }));
  await expect(installService(c)).rejects.toThrow("bootstrap");
  expect(calls.slice(2)).toEqual([
    ["launchctl", "enable", "gui/501/dev.bosun.bosund"],
    ["launchctl", "bootstrap", "gui/501", unitPath(c)],
    ["launchctl", "bootout", "gui/501/dev.bosun.bosund"],
    ["launchctl", "disable", "gui/501/dev.bosun.bosund"],
  ]);
  expect(existsSync(unitPath(c))).toBe(false);
});

test("systemd restores runtime-only enablement after a failed upgrade", async () => {
  const c = ctx("systemd");
  const { unitFile } = await installService(c);
  const run = fakeRun({
    "systemctl --user show": {
      stdout: `LoadState=loaded\nFragmentPath=${unitFile}\nUnitFileState=enabled-runtime\nActiveState=inactive\n`,
    },
  });
  calls = [];
  c.run = async (argv, options) => {
    const result = await run(argv, options);
    return argv.includes("--now") ? { ...result, exitCode: 1 } : result;
  };
  await expect(installService(c)).rejects.toThrow("enable");
  expect(calls.filter((argv) => argv[2] === "enable")).toEqual([
    ["systemctl", "--user", "enable", "--now", "--runtime", "--", "bosund.service"],
    ["systemctl", "--user", "enable", "--runtime", "--", "bosund.service"],
  ]);
});

test("manual edits during a manager query or stop survive install and uninstall", async () => {
  const c = ctx("systemd");
  const { unitFile } = await installService(c);
  const before = readFileSync(unitFile, "utf8");
  const edited = `${before}# Changed by user\n`;
  const run = fakeRun({
    "systemctl --user show": {
      stdout: `LoadState=loaded\nFragmentPath=${unitFile}\nUnitFileState=enabled\nActiveState=active\n`,
    },
  });
  c.run = async (argv, options) => {
    writeFileSync(unitFile, edited);
    return run(argv, options);
  };
  calls = [];
  await expect(installService(c)).rejects.toThrow("unit changed");
  expect(readFileSync(unitFile, "utf8")).toBe(edited);
  expect(calls).toEqual([systemdQuery]);

  writeFileSync(unitFile, before);
  c.run = async (argv, options) => {
    if (argv[2] === "disable") writeFileSync(unitFile, edited);
    return run(argv, options);
  };
  calls = [];
  await expect(uninstallService(c)).rejects.toThrow("unit changed");
  expect(readFileSync(unitFile, "utf8")).toBe(edited);
  expect(calls).toEqual([systemdQuery, ["systemctl", "--user", "disable", "--now", "--", "bosund.service"]]);
});

test("systemd uninstalls runtime-only units in the runtime scope and rolls back a failed stop", async () => {
  const c = ctx("systemd");
  const { unitFile } = await installService(c);
  const before = readFileSync(unitFile, "utf8");
  const show = {
    stdout: `LoadState=loaded\nFragmentPath=${unitFile}\nUnitFileState=enabled-runtime\nActiveState=active\n`,
  };
  const disable = ["systemctl", "--user", "disable", "--now", "--runtime", "--", "bosund.service"];
  calls = [];
  c.run = fakeRun({
    "systemctl --user show": show,
    "systemctl --user disable": { exitCode: 1, stderr: "stop failed" },
  });
  await expect(uninstallService(c)).rejects.toThrow("stop failed");
  expect(readFileSync(unitFile, "utf8")).toBe(before);
  expect(calls[1]).toEqual(disable);
  expect(calls).toContainEqual(["systemctl", "--user", "enable", "--runtime", "--", "bosund.service"]);

  calls = [];
  c.run = fakeRun({ "systemctl --user show": show });
  expect(await uninstallService(c)).toEqual({ unitFile, removed: true });
  expect(calls).toEqual([systemdQuery, disable, reload]);
  expect(existsSync(unitFile)).toBe(false);
});
