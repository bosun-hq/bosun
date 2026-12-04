// Node's fs API supplies atomic rename/link and lstat without following symlinks.
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { stagingRelayEndpoints } from "@bosun/identity";
import { bosunPaths, type BosunPaths, type Env, readConfig, stagingLocalDaemon, userHome, validateSlotState } from "./config.ts";
import { existingFileLockHeld, privateFileLock } from "./enrollment.ts";
import { type ExecResult, type Runner, runArgv } from "./exec.ts";
import { parsePidRecord, processIdentity, type IdentityReader } from "./pidfile.ts";
import { defaultExtraDirs } from "./runtimes.ts";

export const LAUNCHD_LABEL = "dev.bosun.bosund";
const STAGING_LAUNCHD_LABEL = "dev.bosun.bosund.staging";
export const SYSTEMD_UNIT = "bosund.service";

export type ServicePlatform = "launchd" | "systemd";

interface SystemUnitDirectory {
  path: string;
  ownerUid: number;
}

const systemUnits: SystemUnitDirectory = { path: "/etc/systemd/system", ownerUid: 0 };

export interface ServiceContext {
  platform: ServicePlatform;
  paths: BosunPaths;
  env: Env;
  /** argv that starts the daemon, e.g. ["/usr/local/bin/bosun", "daemon"]. */
  program: readonly string[];
  uid: number;
  run: Runner;
  headless?: boolean;
  systemUnits?: SystemUnitDirectory;
}

export function servicePlatform(platform: NodeJS.Platform = process.platform): ServicePlatform | null {
  if (platform === "darwin") return "launchd";
  if (platform === "linux") return "systemd";
  return null;
}

/**
 * argv that re-runs this program as the daemon. A compiled binary lives in
 * Bun's virtual filesystem (`/$bunfs/…`), so only `execPath` is needed; from
 * source we also pass the entry script.
 */
export function daemonProgram(main: string = Bun.main, execPath: string = process.execPath): string[] {
  const compiled = main.startsWith("/$bunfs/") || /^[A-Z]:[\\/]~BUN[\\/]/.test(main);
  return compiled ? [execPath, "daemon"] : [execPath, main, "daemon"];
}

type UnitLocation = Pick<ServiceContext, "platform" | "env" | "systemUnits"> & Partial<Pick<ServiceContext, "uid">>;

function systemdUnit(ctx: Pick<ServiceContext, "env" | "systemUnits"> & Partial<Pick<ServiceContext, "uid">>): string {
  const staging = stagingLocalDaemon(ctx.env, "linux");
  if (ctx.systemUnits) return `bosund${staging ? "-staging" : ""}-${ctx.uid}.service`;
  return staging ? "bosund-staging.service" : SYSTEMD_UNIT;
}

function launchdLabel(env: Env): string {
  return stagingLocalDaemon(env, "darwin") ? STAGING_LAUNCHD_LABEL : LAUNCHD_LABEL;
}

export function unitPath(ctx: UnitLocation): string {
  const home = userHome(ctx.env);
  if (ctx.platform === "launchd") return join(home, "Library", "LaunchAgents", `${launchdLabel(ctx.env)}.plist`);
  if (ctx.systemUnits) return join(ctx.systemUnits.path, systemdUnit(ctx));
  const configHome = ctx.env.XDG_CONFIG_HOME || join(home, ".config");
  return join(configHome, "systemd", "user", systemdUnit(ctx));
}

/**
 * PATH for the daemon. launchd and systemd start with a minimal one, so the
 * runtimes would not be found. The interactive PATH is deliberately not copied:
 * it holds version-pinned directories (mise installs) that go stale on upgrade.
 */
export function servicePath(env: Env): string {
  const dirs = [...defaultExtraDirs(env), "/usr/sbin", "/sbin"].filter((d) => d.startsWith("/"));
  return [...new Set(dirs)].join(":");
}

/** Environment written into the unit. No secrets: only locations and privacy switches. */
export function serviceEnvironment(ctx: Pick<ServiceContext, "env" | "paths">): Record<string, string> {
  const vars: Record<string, string> = {
    PATH: servicePath(ctx.env),
    HOME: userHome(ctx.env),
    BOSUN_HOME: ctx.paths.home,
    DSH_TELEMETRY_DISABLED: "1",
    ...(ctx.env.BOSUN_SSH_HOST ? { BOSUN_SSH_HOST: ctx.env.BOSUN_SSH_HOST } : {}),
    ...(ctx.env.BOSUN_DEV_PORTS === "1" ? { BOSUN_DEV_PORTS: "1" } : {}),
  };
  return vars;
}

function xmlEscape(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function renderLaunchdPlist(ctx: Pick<ServiceContext, "env" | "paths" | "program">, legacy = false): string {
  const env = serviceEnvironment(ctx);
  if (stagingLocalDaemon(ctx.env, "darwin")) {
    env.BOSUN_STAGING_LOCAL = "1";
    if (ctx.env.BOSUN_STAGING_APP_MANAGED === "1") env.BOSUN_STAGING_APP_MANAGED = "1";
    if (!legacy) {
      const relay = stagingRelayEndpoints(ctx.env.BOSUN_ACCOUNT_URL || ctx.env.BOSUN_RELAY_URL, ctx.env.BOSUN_LIVE_RELAY_URL);
      env.BOSUN_RELAY_URL = relay.account.href;
      if (relay.live) env.BOSUN_LIVE_RELAY_URL = relay.live;
      for (const key of ["BOSUN_LOCAL_SOCKET_DIR", "BOSUN_LOCAL_INSTANCE_ID", "BOSUN_LOCAL_GENERATION", "BOSUN_LOCAL_BUILD_NUMBER"]) {
        if (ctx.env[key]) env[key] = ctx.env[key];
      }
    }
  }
  const args = ctx.program.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  const envXml = Object.entries(env)
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${launchdLabel(ctx.env)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(ctx.paths.daemonLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(ctx.paths.daemonLog)}</string>
</dict>
</plist>
`;
}

/** Quote one word and preserve literal percent signs through specifier expansion. */
function systemdQuote(s: string): string {
  const literal = s.replaceAll("%", "%%");
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(literal)) return literal;
  return `"${literal.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** Previous releases wrote units without an ownership footer. */
function legacySystemdQuote(s: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;
}

type UnitContent = Pick<ServiceContext, "env" | "paths" | "program" | "systemUnits"> & Partial<Pick<ServiceContext, "uid">>;

export function renderSystemdUnit(ctx: UnitContent, legacy = false): string {
  const system = ctx.systemUnits !== undefined;
  if (system && (!Number.isInteger(ctx.uid) || ctx.uid! < 1 || ctx.uid! >= 0xffffffff)) {
    throw new Error("the Bosun system service requires a valid non-root uid");
  }
  const env = serviceEnvironment(ctx);
  const envQuote = legacy ? legacySystemdQuote : systemdQuote;
  if (stagingLocalDaemon(ctx.env, "linux")) {
    const relay = stagingRelayEndpoints();
    env.BOSUN_STAGING_LOCAL = "1";
    env.BOSUN_RELAY_URL = relay.account.href;
    if (relay.live) env.BOSUN_LIVE_RELAY_URL = relay.live;
  }
  const envLines = Object.entries(env)
    .map(([k, v]) => `Environment=${envQuote(`${k}=${v}`)}`)
    .join("\n");
  const command = ctx.program.map(envQuote).join(" ");
  // The colon prefix disables systemd's environment substitution in argv.
  const execStart = legacy ? command : `:${command}`;
  const logPath = legacy ? ctx.paths.daemonLog : ctx.paths.daemonLog.replaceAll("%", "%%");
  return `[Unit]
Description=Bosun machine daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=${legacy ? "simple" : "exec"}${system ? `\nUser=${ctx.uid}` : ""}
ExecStart=${execStart}
${envLines}
Restart=always
RestartSec=10
StandardOutput=${system ? "journal" : `append:${logPath}`}
StandardError=${system ? "journal" : `append:${logPath}`}

[Install]
WantedBy=${system ? "multi-user.target" : "default.target"}
`;
}

function managedFooter(platform: ServicePlatform, unit: string): string {
  const marker = `Managed by bosun sha256=${Bun.CryptoHasher.hash("sha256", unit, "hex")}`;
  return platform === "launchd" ? `<!-- ${marker} -->\n` : `# ${marker}\n`;
}

function sameStateHome(a: string, b: string): boolean {
  return a === b || (existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b));
}

function requireSeparateStagingHome(ctx: UnitLocation & Pick<ServiceContext, "paths">): void {
  const platform = ctx.platform === "launchd" ? "darwin" : "linux";
  if (stagingLocalDaemon(ctx.env, platform) &&
      sameStateHome(ctx.paths.home, join(userHome(ctx.env), ".bosun"))) {
    throw new Error("Staging bosund requires a staging state directory");
  }
}

export async function withStagingRelay(ctx: ServiceContext, prior?: UnitSnapshot | null): Promise<ServiceContext> {
  if (ctx.platform !== "launchd" || launchdLabel(ctx.env) !== STAGING_LAUNCHD_LABEL) return ctx;
  requireSeparateStagingHome(ctx);
  const previous = prior === undefined ? ownedUnit(ctx, unitPath(ctx)) : prior;
  if (previous && !usesStateHome(ctx, previous.text)) {
    throw new Error("BOSUN_HOME differs from the existing service. Rerun with the original state directory.");
  }
  const config = await readConfig(ctx.paths);
  let relay = ctx.env.BOSUN_ACCOUNT_URL || ctx.env.BOSUN_RELAY_URL || config?.relay || undefined;
  let liveRelay = ctx.env.BOSUN_LIVE_RELAY_URL || (!config?.relay || relay === config.relay ? config?.liveRelay : undefined);
  if (previous && (!relay || !liveRelay)) {
    // Read the same managed snapshot that will be replaced, while the install lock is held.
    const parsed = await ctx.run(["/usr/bin/plutil", "-convert", "json", "-o", "-", "--", "-"], {
      stdin: new TextEncoder().encode(previous.text), timeoutMs: 5_000,
    });
    if (parsed.exitCode !== 0) throw new Error("could not inspect the previous staging relay routes");
    const saved = JSON.parse(parsed.stdout).EnvironmentVariables;
    const savedRelay: unknown = saved?.BOSUN_RELAY_URL;
    const savedLive: unknown = saved?.BOSUN_LIVE_RELAY_URL;
    if (typeof savedRelay === "string") {
      relay ??= savedRelay;
      if (relay === savedRelay && typeof savedLive === "string") liveRelay ??= savedLive;
    }
  }
  return { ...ctx, env: {
    ...ctx.env,
    BOSUN_RELAY_URL: relay,
    BOSUN_LIVE_RELAY_URL: liveRelay,
  } };
}

export function renderUnit(ctx: UnitLocation & UnitContent): string {
  requireSeparateStagingHome(ctx);
  const paths = [userHome(ctx.env), ctx.paths.home, unitPath(ctx), ctx.program[0] ?? ""];
  if (paths.some((path) => !isAbsolute(path))) throw new Error("service paths must be absolute");
  if ([...paths, ...ctx.program, ...Object.values(serviceEnvironment(ctx))].some((value) => /[\x00-\x1f\x7f]/.test(value))) {
    throw new Error("service paths, arguments and environment must be single-line text without control characters");
  }
  const unit = ctx.platform === "launchd" ? renderLaunchdPlist(ctx) : renderSystemdUnit(ctx);
  return unit + managedFooter(ctx.platform, unit);
}

export interface Step {
  argv: string[];
  /** Failure is expected and ignored (e.g. a status check for a stopped service). */
  optional?: boolean;
}

function privileged(...argv: string[]): string[] {
  return ["sudo", "--", ...argv];
}

function systemctl(ctx: Pick<ServiceContext, "systemUnits">, change: boolean, ...argv: string[]): string[] {
  if (!ctx.systemUnits) return ["systemctl", "--user", ...argv];
  return change ? privileged("/usr/bin/systemctl", ...argv) : ["systemctl", ...argv];
}

function reload(ctx: Pick<ServiceContext, "systemUnits">): Step {
  return { argv: systemctl(ctx, true, "daemon-reload") };
}

function launchdTarget(ctx: Pick<ServiceContext, "uid" | "env">): string {
  return `gui/${ctx.uid}/${launchdLabel(ctx.env)}`;
}

export function installSteps(
  ctx: Pick<ServiceContext, "platform" | "env" | "uid" | "systemUnits" | "headless">,
  state: ManagerState = { active: true, enabled: null },
): Step[] {
  if (ctx.platform === "launchd") {
    return [
      ...(state.active ? [{ argv: ["launchctl", "bootout", launchdTarget(ctx)] }] : []),
      ...(state.enabled === null ? [{ argv: ["launchctl", "enable", launchdTarget(ctx)] }] : []),
      { argv: ["launchctl", "bootstrap", `gui/${ctx.uid}`, unitPath(ctx)] },
    ];
  }
  const unit = systemdUnit(ctx);
  const runtime = state.enabled === "enabled-runtime" && !ctx.headless ? ["--runtime"] : [];
  return [
    reload(ctx),
    { argv: systemctl(ctx, true, "enable", "--now", ...runtime, "--", unit) },
    ...(state.active ? [{ argv: systemctl(ctx, true, "restart", "--", unit) }] : []),
  ];
}

export function uninstallSteps(
  ctx: Pick<ServiceContext, "platform" | "uid" | "env" | "systemUnits">,
  state: ManagerState = { active: true, enabled: null },
): Step[] {
  if (ctx.platform === "launchd") {
    return state.active ? [{ argv: ["launchctl", "bootout", launchdTarget(ctx)] }] : [];
  }
  return [{ argv: systemctl(ctx, true, "disable", "--now",
    ...(state.enabled === "enabled-runtime" ? ["--runtime"] : []), "--", systemdUnit(ctx)) }];
}

export function statusSteps(ctx: Pick<ServiceContext, "platform" | "uid" | "env" | "systemUnits">): Step[] {
  if (ctx.platform === "launchd") {
    return [{ argv: ["launchctl", "print", launchdTarget(ctx)], optional: true }];
  }
  return [
    { argv: systemctl(ctx, false, "is-enabled", systemdUnit(ctx)), optional: true },
    { argv: systemctl(ctx, false, "is-active", systemdUnit(ctx)), optional: true },
  ];
}

export interface StepOutcome {
  step: Step;
  result: ExecResult;
}

async function runSteps(steps: Step[], run: Runner): Promise<StepOutcome[]> {
  const out: StepOutcome[] = [];
  for (const step of steps) {
    const result = await run(step.argv, { timeoutMs: 30_000 });
    out.push({ step, result });
    if (result.exitCode !== 0 && !step.optional) {
      const msg = (result.stderr || result.stdout).trim().split("\n")[0] ?? "";
      throw new Error(`${step.argv.join(" ")} failed (exit ${result.exitCode}): ${msg}`);
    }
  }
  return out;
}

type UnitSnapshot = { text: string; mode: number };

function unitSnapshot(ctx: ServiceContext, file: string): UnitSnapshot | null {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.uid !== (ctx.systemUnits?.ownerUid ?? process.getuid?.()) ||
      (ctx.systemUnits && ((stat.mode & 0o022) !== 0 || stat.nlink !== 1))) {
    throw new Error(`refusing to replace or remove an unmanaged or edited unit: ${file}`);
  }
  return { text: readFileSync(file, "utf8"), mode: stat.mode & 0o777 };
}

function assertUnchanged(ctx: ServiceContext, file: string, expected: UnitSnapshot | null): void {
  const current = unitSnapshot(ctx, file);
  if (current?.text !== expected?.text || current?.mode !== expected?.mode) {
    throw new Error(`the unit changed during the service operation: ${file}`);
  }
}

function ownedUnit(ctx: ServiceContext, file: string): UnitSnapshot | null {
  const snapshot = unitSnapshot(ctx, file);
  if (!snapshot) return null;
  const { text } = snapshot;
  const footerStart = text.lastIndexOf("\n", text.length - 2) + 1;
  const content = text.slice(0, footerStart);
  if (ctx.systemUnits) {
    if (text !== content + managedFooter(ctx.platform, content) || !content.split("\n").includes(`User=${ctx.uid}`)) {
      throw new Error(`refusing to replace or remove an unmanaged or edited unit: ${file}`);
    }
    return snapshot;
  }
  // Pre-footer units were rendered without the development port opt-in.
  const legacyContext = { ...ctx, env: { ...ctx.env, BOSUN_DEV_PORTS: undefined } };
  const legacy = ctx.platform === "launchd" ? renderLaunchdPlist(legacyContext, true) : renderSystemdUnit(legacyContext, true);
  if (text !== content + managedFooter(ctx.platform, content) && text !== legacy) {
    throw new Error(`refusing to replace or remove an unmanaged or edited unit: ${file}`);
  }
  return snapshot;
}

function checkAppManagement(ctx: ServiceContext, unit: UnitSnapshot | null): void {
  if (ctx.platform !== "launchd" || !stagingLocalDaemon(ctx.env, "darwin") || !unit) return;
  if (ctx.env.BOSUN_STAGING_APP_MANAGED === "1") {
    // Login-shell PATH can change independently of the managed binary and state directory.
    const comparable = (text: string) => text.replace(/<key>PATH<\/key>\n    <string>[^<]*<\/string>\n/, "")
      .replace(/<!-- Managed by bosun sha256=[a-f0-9]{64} -->\n$/, "");
    if (unit.mode !== 0o600 || comparable(unit.text) !== comparable(renderUnit(ctx))) {
      throw new Error("staging App does not own this LaunchAgent");
    }
  } else if (unit.text.includes("<key>BOSUN_STAGING_APP_MANAGED</key>")) {
    throw new Error("manage this staging service in the Bosun Staging app");
  }
}

type StagingAppUnit = ServiceStatus & { disabled: boolean };

function loadedAppJob(text: string, target: string, ctx: ServiceContext, file: string, channelKey = "BOSUN_STAGING_APP_MANAGED") {
  const rows = text.trimEnd().split("\n");
  const indent = rows[1]?.match(/^\s+/)?.[0];
  if (!indent || rows[0] !== `${target} = {` || rows.at(-1) !== "}") throw new Error("unrecognized launchd job");
  const field = (key: string) => {
    const prefix = `${indent}${key} = `;
    const matches = rows.filter(row => row.startsWith(prefix));
    if (matches.length > 1) throw new Error("ambiguous launchd job");
    return matches[0]?.slice(prefix.length);
  };
  const block = (key: string) => {
    if (field(key) !== "{") throw new Error("missing launchd job configuration");
    const start = rows.indexOf(`${indent}${key} = {`) + 1;
    const end = rows.indexOf(`${indent}}`, start);
    if (end < start) throw new Error("incomplete launchd job configuration");
    return rows.slice(start, end).map(row => row.trim());
  };
  const path = field("path");
  const args = block("arguments");
  const environment = block("environment");
  const exactly = (key: string, value: string) => {
    const matches = environment.filter(line => line.split("=>")[0]?.trim() === key);
    return matches.length === 1 && matches[0] === `${key} => ${value}`;
  };
  if ((path !== file && path !== realpathSync(file)) || field("program") !== ctx.program[0] ||
      args.length !== ctx.program.length || args.some((arg, i) => arg !== ctx.program[i]) ||
      !exactly("BOSUN_HOME", ctx.paths.home) || !exactly(channelKey, "1")) {
    throw new Error("staging App does not own the loaded job");
  }
  const state = field("state");
  const rawPid = field("pid");
  const pid = rawPid === undefined ? null : /^[1-9]\d*$/.test(rawPid) ? Number(rawPid) : NaN;
  if (!state || (pid !== null && !Number.isSafeInteger(pid)) || (state === "running" && pid === null)) {
    throw new Error("ambiguous launchd job state");
  }
  return { state, pid };
}

/** The bundled staging takeover owns one unit transaction, including restoring a legacy install on failure. */
export class StagingLocalOperationError extends Error {
  constructor(readonly code: "local_daemon_job_loaded" | "local_daemon_state_locked" | "bootstrap_failed" | "local_daemon_copy_failed" | "rollback_failed") {
    super(code);
  }
}

interface LegacyStagingUnit {
  home: string;
  required?: true;
  identity?: IdentityReader;
}

export async function verifyLegacyStagingOwner(paths: BosunPaths, bin: string, pid: number | null, identity: IdentityReader) {
  const meta = lstatSync(paths.pidFile, { throwIfNoEntry: false });
  if (meta && (!meta.isFile() || meta.uid !== process.getuid?.() || meta.nlink !== 1 ||
      (meta.mode & 0o777) !== 0o600 || meta.size > 8192)) throw new Error("unsafe legacy daemon PID file");
  const record = meta && parsePidRecord(readFileSync(paths.pidFile, "utf8"));
  const held = existingFileLockHeld(join(paths.home, ".daemon.lock"));
  if (pid === null && !record && !held) return;
  const found = record ? await identity(record.pid) : null;
  if (pid === null && record && !found) {
    try { process.kill(record.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH" && !held) return; }
    throw new Error("could not rule out a foreground legacy daemon");
  }
  const matches = record && found?.exe === record.exe && found.startedAt === record.startedAt;
  if (pid === null ? held || matches : !held || !matches || record.pid !== pid || record.exe !== bin) {
    throw new Error("unverified legacy daemon process");
  }
}

async function readStagingLocalLaunchd(initial: ServiceContext, file: string, verify: (bin: string) => Promise<boolean>,
  legacyUnit?: LegacyStagingUnit) {
  const original = legacyUnit ? unitSnapshot(initial, file) : ownedUnit(initial, file);
  const target = launchdTarget(initial);
  const guiDomain = `gui/${initial.uid}`;
  const options = { timeoutMs: 5_000 };
  const [gui, user, disabled] = await Promise.all([
    initial.run(["launchctl", "print", target], options),
    initial.run(["launchctl", "print", `user/${initial.uid}/${STAGING_LAUNCHD_LABEL}`], options),
    initial.run(["launchctl", "print-disabled", guiDomain], options),
  ]);
  if (gui.timedOut || user.timedOut || disabled.timedOut || ![0, 113].includes(gui.exitCode ?? -1) ||
      ![0, 113].includes(user.exitCode ?? -1) || disabled.exitCode !== 0) {
    throw new LaunchdInspectionError("launchctl could not inspect staging services");
  }
  const wasLoaded = gui.exitCode === 0;
  if (user.exitCode === 0 || (wasLoaded && !original)) throw new Error("unmanaged staging LaunchAgent");
  let local = false;
  let legacy = false;
  let loadedContext = initial;
  let pid: number | null = null;
  if (original) {
    const parsed = await initial.run(["/usr/bin/plutil", "-convert", "json", "-o", "-", "--", "-"], {
      ...options, stdin: new TextEncoder().encode(original.text),
    });
    if (parsed.exitCode !== 0 || parsed.timedOut) throw new Error("unreadable staging LaunchAgent");
    const plist = JSON.parse(parsed.stdout);
    const { Label, ProgramArguments: args, EnvironmentVariables: env } = plist;
    if (Label !== STAGING_LAUNCHD_LABEL || !Array.isArray(args) || args.length !== 2 ||
        typeof args[0] !== "string" || !isAbsolute(args[0]) || args[1] !== "daemon" ||
        env?.BOSUN_STAGING_LOCAL !== "1" || typeof env.BOSUN_HOME !== "string" || !isAbsolute(env.BOSUN_HOME)) {
      throw new Error("unverified staging LaunchAgent");
    }
    const old = { ...initial, program: args, paths: bosunPaths(env.BOSUN_HOME) };
    const appManaged = env.BOSUN_STAGING_APP_MANAGED === "1";
    const localManaged = typeof env.BOSUN_LOCAL_INSTANCE_ID === "string" && typeof env.BOSUN_LOCAL_BUILD_NUMBER === "string";
    legacy = !!legacyUnit && (legacyUnit.required === true || !appManaged && !localManaged);
    if (legacy && legacyUnit) {
      const bin = lstatSync(args[0], { throwIfNoEntry: false });
      const unit = lstatSync(file);
      // Limit the adopted and restored unit to the rc6 user LaunchAgent shape.
      const fields = ["Label", "ProgramArguments", "EnvironmentVariables", "RunAtLoad", "KeepAlive",
        "ThrottleInterval", "ProcessType", "StandardOutPath", "StandardErrorPath"];
      const variables = ["PATH", "HOME", "BOSUN_HOME", "DSH_TELEMETRY_DISABLED", "BOSUN_SSH_HOST",
        "BOSUN_DEV_PORTS", "BOSUN_STAGING_LOCAL", "BOSUN_RELAY_URL", "BOSUN_LIVE_RELAY_URL"];
      if (env.BOSUN_HOME !== legacyUnit.home || (env.HOME !== undefined && env.HOME !== userHome(initial.env)) ||
          Object.keys(plist).some(key => !fields.includes(key)) || Object.keys(env).some(key => !variables.includes(key)) ||
          [plist.StandardOutPath, plist.StandardErrorPath].some(path => path !== undefined && path !== old.paths.daemonLog) ||
          original.mode !== 0o600 || unit.nlink !== 1 || !bin?.isFile() || (bin.uid !== initial.uid && bin.uid !== 0) ||
          (bin.mode & 0o022) !== 0 || realpathSync(args[0]) !== args[0]) {
        throw new Error("unverified legacy staging LaunchAgent");
      }
    } else if (legacyUnit) {
      const home = userHome(initial.env);
      const expected = appManaged
        ? join(dirname(dirname(initial.program[0]!)), "bosund")
        : initial.program[0];
      const allowedHomes = appManaged ? [legacyUnit.home, join(home, ".bosun-staging-app")]
        : [initial.paths.home, join(dirname(initial.program[0]!), "identities", "local")];
      if (args[0] !== expected || !allowedHomes.includes(env.BOSUN_HOME)) throw new Error("unverified staging LaunchAgent");
      ownedUnit(initial, file);
    }
    if (!await verify(args[0])) throw new Error("unverified staging executable");
    requireSeparateStagingHome(old);
    await checkStagingHome(old);
    validateSlotState(old.paths);
    if (wasLoaded) pid = loadedAppJob(gui.stdout, target, old, file, "BOSUN_STAGING_LOCAL").pid;
    loadedContext = old;
    local = args[0] === initial.program[0] && env.BOSUN_HOME === initial.paths.home &&
      localManaged;
  }
  assertUnchanged(initial, file, original);
  return { original, target, guiDomain, options, wasLoaded, loadedContext, local, legacy, pid,
    disabled: launchdDisabled(initial, disabled.stdout) };
}

/** Read-only eligibility check for the rc6 LaunchAgent in the default manual staging slot. */
export async function legacyStagingLaunchd(ctx: ServiceContext, verify: (bin: string) => Promise<boolean>) {
  const file = unitPath(ctx);
  if (!lstatSync(file, { throwIfNoEntry: false })) return null;
  const checked = await readStagingLocalLaunchd(ctx, file, verify, { home: ctx.paths.home, required: true });
  return checked.original ? { bin: checked.loadedContext.program[0]!, pid: checked.pid, disabled: checked.disabled } : null;
}

export async function withStagingLocalLaunchd<T>(initial: ServiceContext, verify: (bin: string) => Promise<boolean>,
  operation: (unit: {
    disabled: boolean;
    local: boolean;
    incumbent: { bin: string; pid: number | null } | null;
    stop(): Promise<void>;
    start(ctx: ServiceContext, releaseSlot?: () => void): Promise<void>;
    restore(): Promise<boolean>;
    removeLocal(): Promise<void>;
  }) => Promise<T>, legacyUnit?: LegacyStagingUnit): Promise<T> {
  if (initial.platform !== "launchd" || launchdLabel(initial.env) !== STAGING_LAUNCHD_LABEL) {
    throw new Error("a staging LaunchAgent is required");
  }
  const file = unitPath(initial);
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true });
  const directoryMeta = lstatSync(directory);
  if (!directoryMeta.isDirectory() || directoryMeta.uid !== initial.uid || (directoryMeta.mode & 0o022) !== 0 ||
      realpathSync(directory) !== join(realpathSync(userHome(initial.env)), "Library", "LaunchAgents")) {
    throw new Error("unverified staging LaunchAgents directory");
  }
  return withUnitLock(initial, file, async () => {
    const inspected = await readStagingLocalLaunchd(initial, file, verify, legacyUnit);
    const { original, target, guiDomain, options, wasLoaded, local, legacy, pid, disabled: off } = inspected;
    let { loadedContext } = inspected;
    const incumbent = original ? { bin: loadedContext.program[0]!, pid } : null;

    let current = original;
    let unloading = false;
    let takeoverStarted = false;
    let retainBackup = false;
    const readJob = async () => {
      const read = await initial.run(["launchctl", "print", target], options);
      if (!read.timedOut && read.exitCode === 113) return null;
      if (read.timedOut || read.exitCode !== 0 || !current) throw new LaunchdInspectionError("could not verify staging job ownership");
      return loadedAppJob(read.stdout, target, loadedContext, file, "BOSUN_STAGING_LOCAL");
    };
    const legacyIdentity = legacyUnit?.identity ?? (id => processIdentity(id, "darwin", initial.run));
    const stop = async (retiring = false, verifyProcess?: (pid: number | null) => Promise<void>) => {
      assertUnchanged(initial, file, current);
      if (!unloading) {
        const job = await readJob();
        if (verifyProcess) await verifyProcess(job?.pid ?? null);
        assertUnchanged(initial, file, current);
        if (job) {
          // launchd can accept bootout before it reaps the process. Own rollback
          // before the request or the first post-bootout inspection can fail.
          unloading = true;
          if (retiring) takeoverStarted = true;
          const result = await initial.run(["launchctl", "bootout", target], options);
          if (!result.timedOut && result.exitCode !== null && result.exitCode !== 0) {
            const remaining = await readJob();
            if (remaining?.state === "running" && remaining.pid === job.pid) {
              unloading = false;
              if (current === original && retiring) takeoverStarted = false;
              throw new StagingLocalOperationError("local_daemon_job_loaded");
            }
          }
        }
      }
      if (unloading) {
        const deadline = Date.now() + 5_000;
        while (await readJob()) {
          if (Date.now() >= deadline) throw new StagingLocalOperationError("local_daemon_job_loaded");
          await Bun.sleep(50);
        }
        unloading = false;
      }
      const lock = join(loadedContext.paths.home, ".daemon.lock");
      const deadline = Date.now() + 5_000;
      while (existingFileLockHeld(lock)) {
        if (Date.now() >= deadline) throw new StagingLocalOperationError("local_daemon_state_locked");
        await Bun.sleep(100);
      }
    };
    const bootstrap = async () => {
      assertUnchanged(initial, file, current);
      const started = await initial.run(["launchctl", "bootstrap", guiDomain, file], options);
      if ((started.timedOut || started.exitCode !== 0) && !await readJob()) throw new StagingLocalOperationError("bootstrap_failed");
    };
    const waitForOriginal = async () => {
      const deadline = Date.now() + 5_000;
      do {
        const job = await readJob();
        if (job?.state === "running" && job.pid !== null) {
          if (!legacy) return;
          try { await verifyLegacyStagingOwner(loadedContext.paths, loadedContext.program[0]!, job.pid, legacyIdentity); return; }
          catch { /* launchd sets the PID before the daemon writes its PID record. */ }
        }
        await Bun.sleep(50);
      } while (Date.now() < deadline);
      throw new StagingLocalOperationError("rollback_failed");
    };
    const stable = initial.program[0]!;
    let backup: string | undefined;
    let oldBin: string | undefined;
    const backupCurrent = async () => {
      if (backup) return;
      try {
        backup = mkdtempSync(join(dirname(stable), ".pre-takeover-"));
        if (original) writeFileSync(join(backup, "LaunchAgent.plist"), original.text, { mode: 0o600, flag: "wx" });
      } catch { throw new StagingLocalOperationError("local_daemon_copy_failed"); }
      if (existsSync(stable)) {
        const meta = lstatSync(stable);
        if (!meta.isFile() || meta.uid !== initial.uid || meta.nlink !== 1 || (meta.mode & 0o022) !== 0 || !await verify(stable)) {
          throw new Error("unverified installed staging helper");
        }
        oldBin = join(backup, "bosund");
        try { copyFileSync(stable, oldBin); }
        catch { throw new StagingLocalOperationError("local_daemon_copy_failed"); }
        if (!await verify(oldBin)) throw new Error("unverified staging backup");
      }
    };
    try {
      return await operation({ disabled: off, local, incumbent, async stop() {
        if (off) throw new Error("disabled");
        await backupCurrent();
        const verifyIncumbent = legacy && !takeoverStarted ? (pid: number | null) => verifyLegacyStagingOwner(
          loadedContext.paths, loadedContext.program[0]!, pid, legacyIdentity,
        ) : undefined;
        await stop(true, verifyIncumbent);
        takeoverStarted = true;
      }, async start(ctx, releaseSlot) {
        if (off) throw new Error("disabled");
        if (unitPath(ctx) !== file || launchdTarget(ctx) !== target || ctx.program[0] !== stable || !await verify(stable)) {
          throw new Error("unverified staging takeover destination");
        }
        await stop();
        requireSeparateStagingHome(ctx);
        await checkStagingHome(ctx);
        prepareLogs(ctx.paths);
        const next = { text: renderUnit(ctx), mode: 0o600 };
        await writeUnit(ctx, file, next, current !== null);
        current = next;
        loadedContext = ctx;
        releaseSlot?.();
        await bootstrap();
      }, async restore() {
        if (!takeoverStarted) return false;
        try {
          await stop();
          if (oldBin && existsSync(oldBin)) renameSync(oldBin, stable);
          else rmSync(stable, { force: true });
          if (original) {
            if (current !== original) await writeUnit(initial, file, original, current !== null);
            current = original;
            loadedContext = inspected.loadedContext;
            if (wasLoaded) {
              await bootstrap();
              await waitForOriginal();
            }
          } else if (current) {
            await removeUnit(initial, file);
            current = null;
          }
        } catch {
          retainBackup = true;
          throw new StagingLocalOperationError("rollback_failed");
        }
        takeoverStarted = false;
        return wasLoaded;
      }, async removeLocal() {
        if (!local || current !== original) throw new Error("unmanaged staging LaunchAgent");
        await stop();
        await removeUnit(initial, file);
        current = null;
      } });
    } finally { if (backup && !retainBackup) rmSync(backup, { recursive: true, force: true }); }
  }, !!legacyUnit);
}

export async function stagingAppUnit(ctx: ServiceContext): Promise<StagingAppUnit> {
  const file = unitPath(ctx);
  const unit = ownedUnit(ctx, file);
  checkAppManagement(ctx, unit);
  const options = { timeoutMs: 5_000 };
  const target = launchdTarget(ctx);
  const userDomain = `user/${ctx.uid}`;
  const [gui, user, disabled, userDomainStatus] = await Promise.all([
    ctx.run(["launchctl", "print", target], options),
    ctx.run(["launchctl", "print", `${userDomain}/${launchdLabel(ctx.env)}`], options),
    ctx.run(["launchctl", "print-disabled", `gui/${ctx.uid}`], options),
    ctx.run(["launchctl", "print-disabled", userDomain], options),
  ]);
  if ([gui, user, disabled, userDomainStatus].some(result => result.timedOut) ||
      ![0, 113].includes(gui.exitCode ?? -1) || ![0, 113].includes(user.exitCode ?? -1) ||
      disabled.exitCode !== 0 || userDomainStatus.exitCode !== 0) {
    throw new LaunchdInspectionError("launchctl could not inspect both service domains");
  }
  if (user.exitCode === 0 || (gui.exitCode === 0 && !unit)) throw new Error("staging App does not own the loaded job");
  const job = gui.exitCode === 0 ? loadedAppJob(gui.stdout, target, ctx, file) : undefined;
  return { platform: "launchd", unitFile: file, installed: unit !== null, loaded: job !== undefined,
    running: job?.state === "running", pid: job?.pid ?? null, detail: job?.state ?? "not loaded",
    disabled: launchdDisabled(ctx, disabled.stdout) };
}

export class UnitOperationInProgress extends Error {}

interface StagingAppUnitControl {
  stop(expected: StagingAppUnit, verifyProcess: (unit: StagingAppUnit) => Promise<void>): Promise<void>;
  start(releaseSlot: () => void): Promise<void>;
  remove(): Promise<void>;
}

/** Caller holds the staging app's operator lock, including when retiring a pre-release unit lock. */
export async function withStagingAppUnit<T>(ctx: ServiceContext, operation: (unit: StagingAppUnitControl) => Promise<T>): Promise<T> {
  if (ctx.platform !== "launchd" || launchdLabel(ctx.env) !== STAGING_LAUNCHD_LABEL || ctx.env.BOSUN_STAGING_APP_MANAGED !== "1") {
    throw new Error("an app-managed staging LaunchAgent is required");
  }
  requireSeparateStagingHome(ctx);
  const file = unitPath(ctx);
  mkdirSync(dirname(file), { recursive: true });
  return withUnitLock(ctx, file, () => operation({
    async stop(expected, verifyProcess) {
      const current = await stagingAppUnit(ctx);
      if (!current.loaded || current.pid !== expected.pid) throw new Error("the staging job changed before bootout");
      await verifyProcess(current);
      await runSteps([{ argv: ["launchctl", "bootout", launchdTarget(ctx)] }], ctx.run);
    },
    async start(releaseSlot) {
      const current = await stagingAppUnit(ctx);
      if (current.loaded || current.disabled) throw new Error("cannot bootstrap the staging job");
      await checkStagingHome(ctx);
      const previous = ownedUnit(ctx, file);
      checkAppManagement(ctx, previous);
      prepareLogs(ctx.paths);
      if (!previous) await writeUnit(ctx, file, { text: renderUnit(await withStagingRelay(ctx, null)), mode: 0o600 }, false);
      releaseSlot();
      await runSteps([{ argv: ["launchctl", "bootstrap", `gui/${ctx.uid}`, file] }], ctx.run);
    },
    async remove() {
      const current = await stagingAppUnit(ctx);
      if (current.loaded) throw new Error("the staging job is still loaded");
      if (current.installed) await removeUnit(ctx, file);
    },
  }), true);
}

async function writeUnit(ctx: ServiceContext, file: string, unit: UnitSnapshot, replace: boolean): Promise<void> {
  if (ctx.systemUnits) {
    const template = join(dirname(file), ".bosun-unit.XXXXXX");
    const [allocated] = await runSteps([{ argv: privileged("/usr/bin/mktemp", "--", template) }], ctx.run);
    const rootStage = allocated!.result.stdout.trim();
    const prefix = template.slice(0, -6);
    if (!rootStage.startsWith(prefix) || !/^[a-z0-9]{6}$/i.test(rootStage.slice(prefix.length))) {
      throw new Error("could not determine the temporary system unit path");
    }
    try {
      // Stream the exact rendered bytes to a root-owned file; sudo never opens a
      // source path or follows a symlink under the invoking user's control.
      const written = await ctx.run(privileged("/usr/bin/tee", "--", rootStage), {
        stdin: new TextEncoder().encode(unit.text),
        timeoutMs: 30_000,
      });
      if (written.exitCode !== 0) throw new Error("sudo could not write the temporary system unit");
      await runSteps([
        { argv: privileged("/usr/bin/chmod", unit.mode.toString(8), "--", rootStage) },
        { argv: replace ? privileged("/usr/bin/mv", "-T", "--", rootStage, file)
          : privileged("/usr/bin/ln", "-T", "--", rootStage, file) },
      ], ctx.run);
    } finally {
      await runSteps([{ argv: privileged("/usr/bin/rm", "-f", "--", rootStage) }], ctx.run);
    }
    return;
  }
  const stage = mkdtempSync(join(dirname(file), ".bosun-unit-"));
  try {
    const pending = join(stage, "unit");
    writeFileSync(pending, unit.text, { mode: 0o600, flag: "wx" });
    chmodSync(pending, unit.mode);
    if (replace) renameSync(pending, file);
    else linkSync(pending, file);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function removeUnit(ctx: ServiceContext, file: string): Promise<void> {
  if (ctx.systemUnits) {
    await runSteps([{ argv: privileged("/usr/bin/rm", "-f", "--", file) }], ctx.run);
  } else rmSync(file, { force: true });
}

async function withUnitLock<T>(ctx: ServiceContext, file: string, operation: () => Promise<T>, repairAppLock = false): Promise<T> {
  if (ctx.platform === "launchd" && launchdLabel(ctx.env) === STAGING_LAUNCHD_LABEL) {
    const release = privateFileLock(`${file}.bosun-operation.lock`);
    if (!release) throw new UnitOperationInProgress("another operation holds the staging unit lock");
    try {
      const path = `${file}.bosun-lock`;
      const old = lstatSync(path, { throwIfNoEntry: false });
      if (!old) return await operation();
      if (!repairAppLock || old.uid !== ctx.uid || !old.isDirectory() || readdirSync(path).length) {
        throw new UnitOperationInProgress("an older staging installer holds or left a unit lock");
      }
      // The old app helper also held the operator lock. A standalone v13 CLI used
      // this directory without it, so check for a live service command as well.
      const processes = await ctx.run(
        ["/usr/bin/pgrep", "-q", "-U", String(ctx.uid), "-f", "--", "(^|[[:space:]])service([[:space:]]|$)"],
        { timeoutMs: 5_000 },
      );
      if (processes.exitCode !== 1) {
        throw new UnitOperationInProgress("an older service command could still hold the old unit lock");
      }
      // Keep the directory as a barrier to old CLIs until this operation finishes.
      try { return await operation(); }
      finally {
        try { rmdirSync(path); }
        catch { throw new UnitOperationInProgress("the old staging unit lock could not be retired"); }
      }
    }
    finally { release(); }
  }
  const lock = `${file}.bosun-lock`;
  if (ctx.systemUnits) {
    await runSteps([{ argv: privileged("/usr/bin/mkdir", "-m", "0700", "--", lock) }], ctx.run);
    try {
      return await operation();
    } finally {
      await runSteps([{ argv: privileged("/usr/bin/rmdir", "--", lock) }], ctx.run);
    }
  }
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`another Bosun service operation holds ${lock}`);
  }
  try {
    return await operation();
  } finally {
    rmdirSync(lock);
  }
}

interface ManagerState {
  active: boolean;
  enabled: "enabled" | "enabled-runtime" | null;
}

export class LaunchdInspectionError extends Error {}

function launchdDisabled(ctx: ServiceContext, text: string): boolean {
  const label = launchdLabel(ctx.env);
  const matches = text.split("\n").filter(line => line.split("=>")[0]?.trim().replace(/^"|"$/g, "") === label);
  if (matches.length > 1) throw new LaunchdInspectionError("ambiguous launchd disabled override");
  const value = matches[0]?.split("=>")[1]?.trim();
  if (matches.length === 1 && value !== "disabled" && value !== "true" && value !== "enabled" && value !== "false") {
    throw new LaunchdInspectionError("unrecognized launchd disabled override");
  }
  return value === "disabled" || value === "true";
}

async function managerState(ctx: ServiceContext, file: string, owned: boolean): Promise<ManagerState> {
  const props = "LoadState,FragmentPath,UnitFileState,ActiveState" + (ctx.systemUnits ? ",DropInPaths,User" : "");
  const step = ctx.platform === "launchd"
    ? ["launchctl", "print", launchdTarget(ctx)]
    : systemctl(ctx, false, "show", `--property=${props}`, "--", systemdUnit(ctx));
  const result = await ctx.run(step, { timeoutMs: 30_000 });
  if (ctx.platform === "launchd") {
    const active = result.exitCode === 0;
    if (!active && result.exitCode !== 113) throw new LaunchdInspectionError("launchctl could not inspect the user's GUI service domain");
    if (active) {
      const loadedFile = /^\s*path = (.+)$/m.exec(result.stdout)?.[1];
      if (!owned || (loadedFile !== file && loadedFile !== realpathSync(file))) {
        throw new Error(`refusing to manage launchd service loaded from ${loadedFile ?? "an unknown unit"}`);
      }
    }
    const disabled = await ctx.run(["launchctl", "print-disabled", `gui/${ctx.uid}`], { timeoutMs: 30_000 });
    if (disabled.exitCode !== 0) throw new LaunchdInspectionError("launchctl could not inspect the user's disabled services");
    return { active, enabled: launchdDisabled(ctx, disabled.stdout) ? null : "enabled" };
  }
  const fields = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const separator = line.indexOf("=");
    if (separator !== -1) fields.set(line.slice(0, separator), line.slice(separator + 1));
  }
  const activeState = fields.get("ActiveState");
  if (ctx.systemUnits && fields.get("DropInPaths")) {
    throw new Error("refusing to manage a Bosun system service with systemd drop-in overrides");
  }
  if (fields.get("LoadState") === "not-found" && !result.timedOut && !fields.get("FragmentPath") &&
      (activeState === undefined || activeState === "inactive")) return { active: false, enabled: null };
  if (result.exitCode !== 0 || !fields.has("LoadState")) {
    throw new Error(ctx.systemUnits ? "systemctl could not inspect the system service manager"
      : "systemctl could not inspect the user's service manager");
  }
  const loadedFile = fields.get("FragmentPath");
  if (!owned || (loadedFile !== file && loadedFile !== realpathSync(file))) {
    throw new Error(`refusing to manage systemd service loaded from ${loadedFile || "an unknown unit"}`);
  }
  if (ctx.systemUnits && fields.get("User") !== String(ctx.uid)) {
    throw new Error("refusing to manage a Bosun system service configured for a different user");
  }
  const enablement = fields.get("UnitFileState");
  return {
    active: ["active", "activating", "reloading"].includes(activeState ?? ""),
    enabled: enablement === "enabled" || enablement === "enabled-runtime" ? enablement : null,
  };
}

function prepareLogs(paths: BosunPaths): void {
  mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
  if (!lstatSync(paths.logsDir).isDirectory()) throw new Error(`not a normal log directory: ${paths.logsDir}`);
  // The service manager opens its log before the daemon can validate state.
  try { closeSync(openSync(paths.daemonLog, "ax", 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const log = lstatSync(paths.daemonLog);
  if (!log.isFile() || log.nlink !== 1) {
    throw new Error(`refusing to use an indirect daemon log: ${paths.daemonLog}`);
  }
}

function usesStateHome(ctx: ServiceContext, unit: string): boolean {
  if (ctx.platform === "launchd") {
    return unit.includes(`    <key>BOSUN_HOME</key>\n    <string>${xmlEscape(ctx.paths.home)}</string>\n`);
  }
  const assignment = `BOSUN_HOME=${ctx.paths.home}`;
  const lines = unit.split("\n");
  return lines.includes(`Environment=${systemdQuote(assignment)}`) ||
    lines.includes(`Environment=${legacySystemdQuote(assignment)}`);
}

async function restoreUnit(
  ctx: ServiceContext, file: string, previous: UnitSnapshot | null, expected: UnitSnapshot | null, state: ManagerState,
): Promise<void> {
  assertUnchanged(ctx, file, expected);
  if (ctx.platform === "launchd") {
    // A failed bootstrap can still leave a job registered.
    await runSteps([{ argv: ["launchctl", "bootout", launchdTarget(ctx)], optional: true }], ctx.run);
  } else if (!state.enabled || (ctx.headless && state.enabled === "enabled-runtime")) {
    await runSteps([{ argv: systemctl(ctx, true, "disable", "--", systemdUnit(ctx)), optional: true }], ctx.run);
  }
  assertUnchanged(ctx, file, expected);
  if (previous) await writeUnit(ctx, file, previous, expected !== null);
  else await removeUnit(ctx, file);

  if (ctx.platform === "launchd") {
    try {
      if (state.active) {
        await runSteps([
          ...(state.enabled === null ? [{ argv: ["launchctl", "enable", launchdTarget(ctx)] }] : []),
          { argv: ["launchctl", "bootstrap", `gui/${ctx.uid}`, file] },
        ], ctx.run);
      }
    } finally {
      if (state.enabled === null) await runSteps([{ argv: ["launchctl", "disable", launchdTarget(ctx)] }], ctx.run);
    }
    return;
  }
  await runSteps([
    reload(ctx),
    ...(state.enabled ? [{ argv: systemctl(ctx, true, "enable",
      ...(state.enabled === "enabled-runtime" ? ["--runtime"] : []), "--", systemdUnit(ctx)) }] : []),
    { argv: systemctl(ctx, true, state.active ? "restart" : "stop", "--", systemdUnit(ctx)), optional: !previous },
  ], ctx.run);
}

async function restoreOrThrow(
  ctx: ServiceContext, file: string, previous: UnitSnapshot | null, expected: UnitSnapshot | null,
  state: ManagerState, failure: unknown,
): Promise<never> {
  try {
    await restoreUnit(ctx, file, previous, expected, state);
  } catch (rollback) {
    throw new Error(`${failure}; restoring the previous service also failed: ${rollback}`);
  }
  throw failure;
}

export async function installService(ctx: ServiceContext): Promise<{ unitFile: string; outcomes: StepOutcome[] }> {
  if (!ctx.systemUnits) return installAtLocation(ctx);

  // Coordinate with both the ordinary user installer and another headless install.
  const { systemUnits: _systemUnits, ...user } = ctx;
  const userFile = unitPath(user);
  mkdirSync(dirname(userFile), { recursive: true });
  return withUnitLock(user, userFile, () => {
    if (lstatSync(userFile, { throwIfNoEntry: false })) {
      throw new Error("a Bosun user unit already exists; refusing to install a second service");
    }
    return installAtLocation(ctx);
  });
}

async function checkStagingHome(ctx: ServiceContext): Promise<void> {
  const productionCtx = { ...ctx, env: { ...ctx.env, BOSUN_STAGING_LOCAL: undefined } };
  if (ctx.platform === "systemd") {
    if (!stagingLocalDaemon(ctx.env, "linux")) return;
    validateSlotState(ctx.paths);
    const { systemUnits: _systemUnits, ...user } = productionCtx;
    for (const other of [user, { ...user, systemUnits: ctx.systemUnits ?? systemUnits }]) {
      const existing = unitSnapshot(other, unitPath(other));
      if (existing && usesStateHome(ctx, existing.text)) throw new Error("Staging bosund requires a staging state directory");
    }
    return;
  }
  if (launchdLabel(ctx.env) !== STAGING_LAUNCHD_LABEL) return;
  const production = unitPath(productionCtx);
  if (!unitSnapshot(ctx, production)) return;
  const parsed = await ctx.run(["/usr/bin/plutil", "-convert", "json", "-o", "-", "--", production], { timeoutMs: 5_000 });
  if (parsed.exitCode !== 0) throw new Error("could not inspect the production LaunchAgent state directory");
  const home: unknown = JSON.parse(parsed.stdout).EnvironmentVariables?.BOSUN_HOME;
  if (typeof home === "string" && sameStateHome(ctx.paths.home, home)) {
    throw new Error("Staging bosund requires a staging state directory");
  }
}

async function installAtLocation(ctx: ServiceContext): Promise<{ unitFile: string; outcomes: StepOutcome[] }> {
  const unitFile = unitPath(ctx);
  requireSeparateStagingHome(ctx);
  const staging = ctx.platform === "launchd" && launchdLabel(ctx.env) === STAGING_LAUNCHD_LABEL;
  const existingRender = staging ? undefined : renderUnit(ctx);
  if (!ctx.systemUnits) mkdirSync(dirname(unitFile), { recursive: true });
  return withUnitLock(ctx, unitFile, async () => {
    await checkStagingHome(ctx);
    if (ctx.platform === "systemd" && !ctx.systemUnits &&
        lstatSync(unitPath({ ...ctx, systemUnits }), { throwIfNoEntry: false })) {
      throw new Error("a Bosun system unit already exists; use service install --headless");
    }
    const previous = ownedUnit(ctx, unitFile);
    checkAppManagement(ctx, previous);
    if (previous && !usesStateHome(ctx, previous.text)) {
      throw new Error("BOSUN_HOME differs from the existing service. Rerun with the original state directory.");
    }
    const text = existingRender ?? renderUnit(await withStagingRelay(ctx, previous));
    const state = await managerState(ctx, unitFile, previous !== null);
    if (ctx.env.BOSUN_STAGING_APP_MANAGED === "1" && state.enabled === null) throw new Error("staging background item is disabled");
    if (!ctx.systemUnits) prepareLogs(ctx.paths);
    assertUnchanged(ctx, unitFile, previous);
    const pending = { text, mode: ctx.systemUnits ? 0o644 : 0o600 };
    await writeUnit(ctx, unitFile, pending, previous !== null);
    try {
      const steps = installSteps(ctx, state);
      let outcomes: StepOutcome[];
      if (ctx.systemUnits) {
        // Recheck the manager's effective User and drop-ins before starting a system unit.
        const [refresh, ...start] = steps;
        outcomes = await runSteps([refresh!], ctx.run);
        await managerState(ctx, unitFile, true);
        assertUnchanged(ctx, unitFile, pending);
        outcomes.push(...await runSteps(start, ctx.run));
      } else outcomes = await runSteps(steps, ctx.run);
      if (ctx.headless && (await serviceStatus(ctx)).detail !== "enabled, active") {
        throw new Error("the headless Bosun service did not become active and enabled for boot");
      }
      return { unitFile, outcomes };
    } catch (error) {
      return restoreOrThrow(ctx, unitFile, previous, pending, state, error);
    }
  });
}

export async function uninstallService(ctx: ServiceContext): Promise<{ unitFile: string; removed: boolean }> {
  const unitFile = unitPath(ctx);
  if (!isAbsolute(unitFile)) throw new Error("service paths must be absolute");
  if (!existsSync(dirname(unitFile))) return { unitFile, removed: false };
  if (ctx.systemUnits && !lstatSync(unitFile, { throwIfNoEntry: false })) return { unitFile, removed: false };
  return withUnitLock(ctx, unitFile, async () => {
    const previous = ownedUnit(ctx, unitFile);
    if (!previous) return { unitFile, removed: false };
    checkAppManagement(ctx, previous);
    const state = await managerState(ctx, unitFile, true);
    assertUnchanged(ctx, unitFile, previous);
    let pending: UnitSnapshot | null = previous;
    try {
      await runSteps(uninstallSteps(ctx, state), ctx.run);
      assertUnchanged(ctx, unitFile, previous);
      await removeUnit(ctx, unitFile);
      pending = null;
      if (ctx.platform === "systemd") await runSteps([reload(ctx)], ctx.run);
    } catch (error) {
      return restoreOrThrow(ctx, unitFile, previous, pending, state, error);
    }
    return { unitFile, removed: true };
  });
}

/** Choose a boot-persistent Linux scope without crossing between existing installs. */
export async function headlessServiceContext(
  ctx: ServiceContext, install: boolean, directory: SystemUnitDirectory = systemUnits,
): Promise<ServiceContext> {
  if (ctx.platform !== "systemd") throw new Error("--headless is supported only on Linux");
  if (!Number.isInteger(ctx.uid) || ctx.uid < 1 || ctx.uid >= 0xffffffff) {
    throw new Error("run headless service management as the intended non-root user");
  }
  const runtime = `/run/user/${ctx.uid}`;
  const user: ServiceContext = {
    ...ctx,
    headless: true,
    run: (argv, options) => argv[0] === "systemctl" && argv[1] === "--user"
      ? ctx.run(argv, {
        ...options,
        env: { ...ctx.env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` },
      })
      : ctx.run(argv, options),
  };
  const system: ServiceContext = {
    ...ctx,
    headless: true,
    systemUnits: directory,
    async run(argv, options) {
      const result = await ctx.run(argv, options);
      // On a minimal systemd host, only root may reach the system manager's socket.
      if (argv[0] === "systemctl" && result.exitCode !== 0 &&
          /failed to connect to bus|access denied|not authorized/i.test(result.stderr)) {
        return ctx.run(privileged("/usr/bin/systemctl", ...argv.slice(1)), options);
      }
      return result;
    },
  };
  const hasUser = !!lstatSync(unitPath(user), { throwIfNoEntry: false });
  if (lstatSync(unitPath(system), { throwIfNoEntry: false })) {
    if (hasUser) throw new Error("both Bosun user and system units exist; remove the unwanted unit before continuing");
    return system;
  }
  if (!install) return user;

  const uid = String(ctx.uid);
  const options = { timeoutMs: 10_000 };
  const linger = await ctx.run(["loginctl", "show-user", uid, "--property=Linger", "--value"], options);
  const enable = ["enable-linger", uid];
  let persistent = linger.exitCode === 0 && linger.stdout.trim() === "yes";
  if (!persistent) {
    const result = await ctx.run(["loginctl", "--no-ask-password", ...enable], options);
    persistent = result.exitCode === 0;
    // An unavailable login manager cannot be fixed by elevating the same command.
    if (!persistent && result.exitCode !== null && /access denied|not authorized|authentication|permission/i.test(result.stderr)) {
      persistent = (await ctx.run(privileged("/usr/bin/loginctl", ...enable), { timeoutMs: 30_000 })).exitCode === 0;
    }
  }
  if (persistent) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const manager = await user.run(["systemctl", "--user", "show", "--property=Version", "--value"], { timeoutMs: 1_000 });
      if (manager.exitCode === 0) return user;
      if (attempt < 9) await Bun.sleep(150);
    }
  }
  if (hasUser) throw new Error("the existing Bosun user unit cannot be made boot-persistent; repair its systemd user manager before retrying");
  const manager = await system.run(["systemctl", "show", "--property=Version", "--value"], options);
  if (manager.exitCode !== 0) throw new Error("no usable systemd manager is available for the headless Bosun service");
  return system;
}

export interface ServiceStatus {
  platform: ServicePlatform;
  unitFile: string;
  installed: boolean;
  loaded: boolean;
  running: boolean;
  pid: number | null;
  detail: string;
}

/** Ordinary status detects the fallback without activating a manager or asking for sudo. */
export function serviceStatusContext(ctx: ServiceContext, directory: SystemUnitDirectory = systemUnits): ServiceContext {
  if (ctx.platform !== "systemd" || ctx.uid === 0) return ctx;
  const system = { ...ctx, systemUnits: directory };
  return existsSync(unitPath(system)) ? system : ctx;
}

export async function serviceStatus(ctx: ServiceContext): Promise<ServiceStatus> {
  const unitFile = unitPath(ctx);
  const installed = existsSync(unitFile);
  const outcomes = await runSteps(statusSteps(ctx), ctx.run);
  if (ctx.platform === "launchd") {
    const res = outcomes[0]?.result;
    const loaded = res?.exitCode === 0;
    const text = res?.stdout ?? "";
    const state = /^\s*state = (\S+)/m.exec(text)?.[1] ?? (loaded ? "unknown" : "not loaded");
    const pidMatch = /^\s*pid = (\d+)/m.exec(text);
    return {
      platform: ctx.platform,
      unitFile,
      installed,
      loaded,
      running: state === "running",
      pid: pidMatch?.[1] ? Number(pidMatch[1]) : null,
      detail: state,
    };
  }
  const enabled = outcomes[0]?.result.stdout.trim() ?? "";
  const active = outcomes[1]?.result.stdout.trim() ?? "";
  return {
    platform: ctx.platform,
    unitFile,
    installed,
    loaded: enabled === "enabled" || enabled === "enabled-runtime",
    running: active === "active",
    pid: null,
    detail: `${enabled || "unknown"}, ${active || "unknown"}`,
  };
}

export function defaultServiceContext(paths: BosunPaths, env: Env = process.env, run: Runner = runArgv): ServiceContext | null {
  const platform = servicePlatform();
  if (platform === null) return null;
  return {
    platform,
    paths,
    env,
    program: daemonProgram(),
    uid: process.getuid?.() ?? 0,
    run,
  };
}
