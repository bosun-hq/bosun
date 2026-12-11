#!/usr/bin/env bun
import { PROJECT_READ_BRIDGE, PROJECT_READ_WORKER, runProjectReadBridge, runProjectReadWorker } from "./adapters/codex/project-read.ts";
import { createInterface } from "node:readline/promises";
import { basename, join } from "node:path";
import { isDeviceId, isProjectId } from "@bosun/identity";
// accessSync checks whether the service executable can be launched by this user.
import { accessSync, constants, existsSync, lstatSync, openSync, statSync } from "node:fs";
import { ReadStream } from "node:tty";
import { type ParsedArgs, UsageError, flagString, parseArgs, rejectUnknown } from "./args.ts";
import { type BosunPaths, type Env, bosunHome, bosunPaths, loadOrCreateConfig, readConfig, userHome } from "./config.ts";
import { daemonPid, runDaemon } from "./daemon.ts";
import { WATCHDOG_CHECK_ARG, checkEventLoopWatchdog } from "./event-loop-watchdog.ts";
import { resumeWipe, signOut, slotLock, wipePending } from "./enrollment.ts";
import { SqliteEventLog } from "./eventlog.ts";
import { fenceRemedy, inspectLocalStateFile, refusalMessage, recoverLocalState, repairLocalState } from "./local-fences.ts";
import { loadMachineKey, machineJoinRequest, machineKeyPath, pairedRelay, pinAccount, pinnedAccount, readStoredDeviceList } from "./identity.ts";
import { joinMachine } from "./join.ts";
import { loginMachine } from "./login.ts";
import { readInviteFile, readInviteStdin, readPairCodeStdin } from "./join-invite.ts";
import { addProject, FileProjectRegistry, listProjects, projectsPath } from "./projects/index.ts";
import { type Runner, runArgv } from "./exec.ts";
import { type DiscoveryOptions, type RuntimeStatus, discoverRuntimes } from "./runtimes.ts";
import type { CodexAccountReader } from "./inventory/runtimes-probe.ts";
import { descriptor } from "./runtimes/registry.ts";
import {
  type ServiceContext,
  type ServiceStatus,
  daemonProgram,
  headlessServiceContext,
  installService,
  installSteps,
  renderUnit,
  serviceStatus,
  serviceStatusContext,
  servicePlatform,
  uninstallService,
  uninstallSteps,
  unitPath,
  withStagingRelay,
} from "./service.ts";
import { type ImportReport, ImportState, importT3, openStateReadOnly } from "./t3/importer.ts";
import { T3PublicationQueue } from "./t3/publication.ts";
import { type T3Snapshot, UnverifiedSchemaError, checkSchema, openT3Snapshot, readT3SourceSchema } from "./t3/snapshot.ts";
import { T3Source } from "./t3/source.ts";
import { runTerminalSupervisor, TERMINAL_SUPERVISOR_ARG } from "./terminal/supervisor.ts";
import { runTerminalSession, TERMINAL_SESSION_ARG } from "./terminal/session.ts";
import { PROJECT_EXEC_ARG, runProjectExec } from "./project-spawn.ts";
import { localTerminalClient } from "./terminal/local-access.ts";
import { changeTerminalAccess, clearTerminalProjectAccess, loadTerminalAccess, readLocalTerminalPolicy, setLocalTerminalOverride, setLocalTerminalVeto } from "./terminal/policy.ts";
import { TerminalPreferenceStore } from "./terminal/preference.ts";
import { PR_CHECKOUT_SWITCH_ARG, runPrCheckoutSwitch } from "./prs/checkout.ts";
import { cmdArtifact } from "./artifacts/ipc.ts";
import { VERSION } from "./version.ts";
import { buildCommit, manageStagingAppService, StagingServiceError } from "./staging-app-service.ts";
import { stagingLocalUnitForCloud, startBundledStagingDaemon } from "./local-takeover.ts";
import { b64u } from "@bosun/protocol";

export interface CliIO {
  out(text: string): void;
  err(text: string): void;
  env: Env;
  run: Runner;
  platform: NodeJS.Platform;
  confirm?(prompt: string, signal: AbortSignal): Promise<boolean>;
  readLine?(prompt: string, signal: AbortSignal): Promise<string>;
  waitForEnter?(signal: AbortSignal): Promise<boolean>;
  readInviteStdin?(): Promise<string>;
  /** Replaces the Codex app-server account read of `status` (tests). */
  readCodexAccount?: CodexAccountReader;
  /** Overrides for runtime discovery (tests keep it hermetic with `extraDirs: []`). */
  discovery?: Omit<DiscoveryOptions, "env" | "run">;
}

const defaultIO: CliIO = {
  out: (t) => process.stdout.write(t),
  err: (t) => process.stderr.write(t),
  env: process.env,
  run: runArgv,
  platform: process.platform,
  readInviteStdin,
};

function joinPrompts() {
  let redirected: ReadStream | undefined;
  let terminal: ReturnType<typeof createInterface> | undefined;
  const openTerminal = () => {
    if (!terminal) {
      if (!process.stdin.isTTY) {
        try { redirected = new ReadStream(openSync("/dev/tty", constants.O_RDONLY)); }
        catch { return undefined; }
      }
      terminal = createInterface({ input: redirected ?? process.stdin, output: process.stdout, terminal: true });
    }
    return terminal;
  };
  return {
    async confirm(prompt: string, signal: AbortSignal) {
      const rl = openTerminal();
      if (!rl) return false;
      const answer = (await rl.question(prompt, { signal })).trim().toLowerCase();
      if (prompt.includes("[Y/n]")) return answer === "" || answer === "y" || answer === "yes";
      return answer === "y" || answer === "yes";
    },
    async readLine(prompt: string, signal: AbortSignal) {
      const rl = openTerminal();
      if (!rl) return "";
      return rl.question(prompt, { signal });
    },
    hasInteractiveTty() {
      return openTerminal() !== undefined;
    },
    async waitForEnter(signal: AbortSignal) {
      const rl = openTerminal();
      if (!rl) return false;
      try {
        await rl.question("", { signal });
        return true;
      } catch (error) {
        if (signal.aborted) throw error;
        return false;
      }
    },
    close() {
      terminal?.close();
      redirected?.destroy();
    },
  };
}

const LOGIN_USAGE = "bosun login [--headless | --code] [--name LABEL] [--relay URL] [--if-needed]";
const JOIN_USAGE = "bosun join [--words | --sign-in | --invite-stdin | --invite-file PATH | --invite LOCATOR] [--relay URL] [--if-needed]";

const HELP = `bosun ${VERSION} - Bosun machine daemon

Usage:
  bosun status [--json]                 Show this machine, the daemon and local runtimes
  bosun logs [-n N] [-f]                Print the daemon log (last N lines, default 50)
  bosun service install [--dry-run] [--bin PATH] [--headless] [--staging [--home PATH]]
                                        Install the service. On Linux, --headless enables startup without a login.
                                        On macOS and Linux, --staging installs an isolated service.
  bosun service uninstall [--dry-run] [--headless] [--staging]
                                        Remove the service. Use --headless for a headless Linux install.
  bosun service status [--json] [--headless] [--staging]
                                        Show whether the service is installed and running
  bosun import t3 [--dry-run | --publish] [--json] [--db PATH] [--attachments DIR] [--unverified]
                                        Stage this machine's T3 Code history (counts only are printed).
                                        --publish queues sealed sync through the paired daemon.
  bosun daemon                          Run the daemon in the foreground (used by the service)
  bosun sign-out                        Sign out this daemon and erase its local enrollment
  bosun local-state recover --into DIR  Recover a stopped SQLite store into a new directory
  bosun local-state show                Print the local state version and fence names, and whether this build opens them
  bosun local-state repair              Raise local state names recorded below version 9, with a build that knows
                                        them (daemon stopped); anything else stays refused
  ${LOGIN_USAGE}
                                        Connect this machine to your Bosun account (QR by default,
                                        --headless for terminal email sign-in, --code reads pairing code from stdin)
  ${JOIN_USAGE}
                                        [legacy] Pair this machine with an existing Bosun client
                                       --invite-stdin prompts without echo on a terminal
                                       --invite-file requires an owner-only 0600 regular file
                                       --invite LOCATOR is supported but exposes the locator in argv
  bosun identity show [--json]          Print this machine's device id, public keys and account
  bosun identity join-request --account ACC
                                        Pin the account and print a JoinRequest for a development relay
  bosun project add PATH [--id ID]      Register a project directory threads can be created on
  bosun project list [--json]           List registered projects
  bosun terminal allow PROJECT [--device ID | --this-client]
                                        按项目 ID、名称或目录为一个客户端启用终端
  bosun terminal deny PROJECT [--device ID | --this-client]
                                        撤销一个客户端的项目终端权限
  bosun terminal policy account|disabled|inherit
                                        设置本机终端访问策略，或恢复使用账号设置
  bosun terminal list [--json]          查看项目终端授权
  bosun artifact push <file|dir|-> [--title T] [--type K] [--id ID] [--thread ID] [--json]
                                        Publish or update an internal E2E artifact in a thread
  bosun artifact list [--all] [--thread ID] [--json]
                                        List artifacts published in a thread
  bosun artifact rm <id> [--thread ID] [--json]
                                        Mark a thread artifact as deleted
  bosun version                         Print the version

Environment:
  BOSUN_HOME          State directory (default ~/.bosun)
  BOSUN_SSH_HOST      SSH name or alias advertised by the daemon (default system hostname)
  BOSUN_ACCOUNT_URL   Account socket for new enrollment (alias: BOSUN_RELAY_URL, default: config.json "relay")
  BOSUN_LIVE_RELAY_URL  Live relay origin for enrolled devices (default: config.json "liveRelay")
  BOSUN_RELAY_TOKEN   Relay token (else read from $BOSUN_HOME/relay-token, mode 0600)
  BOSUN_SHARED_TOKEN_RELAY  Set to 1 for a shared-token development relay
`;

function tildify(path: string, env: Env): string {
  const home = userHome(env);
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function pad(s: string, n: number): string {
  return s.length >= n ? `${s} ` : s + " ".repeat(n - s.length);
}

function loginLabel(r: RuntimeStatus): string {
  if (!r.installed) return "-";
  const base = r.login.state.replace("_", " ");
  return r.login.method ? `${base} (${r.login.method})` : base;
}

export function formatRuntimes(runtimes: RuntimeStatus[], env: Env): string {
  const header = `${pad("RUNTIME", 18)}${pad("VERSION", 14)}${pad("LOGIN", 30)}PATH`;
  const rows = runtimes.map((r) => {
    if (!r.installed) return `${pad(r.name, 18)}${pad("-", 14)}${pad("-", 30)}not installed`;
    const version = r.version ?? (r.error ? "error" : "?");
    const path = r.path ? tildify(r.path, env) : "";
    const note = r.error ? `  (${r.error})` : "";
    const privacy = r.privacy ? "  [Bosun ACP: session log upload off, telemetry off]" : "";
    return `${pad(r.name, 18)}${pad(version, 14)}${pad(loginLabel(r), 30)}${path}${note}${privacy}`;
  });
  return [header, ...rows].join("\n");
}

function serviceContext(paths: BosunPaths, io: CliIO, program?: string[]): ServiceContext {
  const platform = servicePlatform(io.platform);
  if (platform === null) throw new UsageError(`services are not supported on ${io.platform}`);
  return {
    platform,
    paths,
    env: io.env,
    program: program ?? daemonProgram(),
    uid: process.getuid?.() ?? 0,
    run: io.run,
  };
}

function describeService(s: ServiceStatus | null): string {
  if (s === null) return "unsupported on this platform";
  if (!s.installed && !s.loaded) return `${s.platform}: not installed`;
  const parts = [s.installed ? "installed" : "unit file missing", s.loaded ? "loaded" : "not loaded"];
  parts.push(s.running ? `running${s.pid ? ` (pid ${s.pid})` : ""}` : `not running (${s.detail})`);
  return `${s.platform}: ${parts.join(", ")}`;
}

/**
 * Sign-in as the inventory reads it, for a runtime whose files cannot tell (descriptor `statusLogin`). Where the runtime
 * does not answer, what the files suggest stands.
 */
async function withReportedSignIn(runtimes: RuntimeStatus[], io: CliIO): Promise<RuntimeStatus[]> {
  return Promise.all(runtimes.map(async runtime => {
    const spec = descriptor(runtime.id);
    if (!spec?.statusLogin || !runtime.path || runtime.error) return runtime;
    const reported = await spec.statusLogin({
      binary: runtime.path, env: spec.loginShellEnv ? io.discovery?.nativeEnv ?? io.env : io.env,
      timeoutMs: io.discovery?.timeoutMs ?? 10_000,
      options: { ...(io.readCodexAccount && { readCodexAccount: io.readCodexAccount }) },
    });
    return !reported || reported.state === runtime.login.state ? runtime
      : { ...runtime, login: { state: reported.state, method: null, detail: reported.detail } };
  }));
}

async function cmdStatus(args: ParsedArgs, io: CliIO): Promise<number> {
  rejectUnknown(args, ["json"]);
  const paths = bosunPaths(bosunHome(io.env));
  const config = await loadOrCreateConfig(paths);
  const log = new SqliteEventLog(paths.stateDb);
  const stats = log.stats();
  const journal = log.journalMode();
  log.close();
  const platform = servicePlatform(io.platform);
  const [runtimes, pid, service] = await Promise.all([
    discoverRuntimes({ ...io.discovery, env: io.env, run: io.run }).then(found => withReportedSignIn(found, io)),
    daemonPid(paths),
    platform ? serviceStatus(serviceStatusContext(serviceContext(paths, io))) : Promise.resolve(null),
  ]);
  if (args.flags.has("json")) {
    io.out(
      `${JSON.stringify(
        {
          version: VERSION,
          home: paths.home,
          machineName: config.machineName,
          device: config.device,
          daemon: { running: pid !== null, pid },
          service,
          eventLog: { ...stats, journalMode: journal },
          runtimes,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  const lines = [
    `bosun ${VERSION}`,
    `${pad("home", 10)}${tildify(paths.home, io.env)}`,
    `${pad("machine", 10)}${config.machineName}`,
    `${pad("device", 10)}${config.device.id}${config.device.placeholder ? " (placeholder until device keys, BOS-201)" : ""}`,
    `${pad("daemon", 10)}${pid !== null ? `running (pid ${pid})` : "not running"}`,
    `${pad("service", 10)}${describeService(service)}`,
    `${pad("state.db", 10)}${stats.threads} threads, ${stats.records} records (${journal})`,
    "",
    formatRuntimes(runtimes, io.env),
    "",
  ];
  io.out(lines.join("\n"));
  return 0;
}

async function tail(path: string, lines: number): Promise<{ text: string; size: number }> {
  const file = Bun.file(path);
  const size = file.size;
  const window = 1024 * 1024;
  const text = await file.slice(Math.max(0, size - window), size).text();
  const all = text.split("\n");
  if (all.at(-1) === "") all.pop();
  const last = all.slice(-lines);
  return { text: last.length > 0 ? `${last.join("\n")}\n` : "", size };
}

async function cmdLogs(args: ParsedArgs, io: CliIO, releaseOperator: () => void): Promise<number> {
  rejectUnknown(args, ["n", "follow"]);
  const n = Number.parseInt(flagString(args, "n") ?? "50", 10);
  if (!Number.isSafeInteger(n) || n < 0) throw new UsageError("-n must be a non-negative integer");
  const paths = bosunPaths(bosunHome(io.env));
  if (!(await Bun.file(paths.daemonLog).exists())) {
    io.err(`no daemon log yet (${tildify(paths.daemonLog, io.env)})\n`);
    return args.flags.has("follow") ? 1 : 0;
  }
  const { text, size } = await tail(paths.daemonLog, n);
  io.out(text);
  if (!args.flags.has("follow")) return 0;
  releaseOperator();
  let offset = size;
  for (;;) {
    await Bun.sleep(500);
    const release = slotLock(paths, "operator");
    if (!release) continue;
    try {
      if (wipePending(paths)) return 0;
      const file = Bun.file(paths.daemonLog);
      if (!await file.exists()) return 0;
      const now = file.size;
      if (now < offset) offset = 0; // truncated or rotated
      if (now > offset) {
        io.out(await file.slice(offset, now).text());
        offset = now;
      }
    } finally {
      release();
    }
  }
}

async function cmdService(args: ParsedArgs, io: CliIO): Promise<number> {
  const [, action, ...extra] = args.positionals;
  if (extra.length) throw new UsageError("unexpected service arguments");
  const dryRun = args.flags.has("dry-run");
  const staging = args.flags.has("staging");
  const headless = args.flags.has("headless") || (staging && io.platform === "linux");
  if (headless && io.platform !== "linux") throw new UsageError("--headless is supported only on Linux");
  if (staging && io.platform !== "darwin" && io.platform !== "linux") {
    throw new UsageError("--staging is supported only on macOS and Linux");
  }
  const home = flagString(args, "home");
  if (home !== undefined && (!staging || !home.startsWith("/"))) {
    throw new UsageError("--home requires --staging and an absolute path");
  }
  if (staging) io = { ...io, env: { ...io.env, BOSUN_STAGING_LOCAL: "1", BOSUN_HOME: home } };
  const paths = bosunPaths(bosunHome(io.env, io.platform));
  switch (action) {
    case "install": {
      rejectUnknown(args, ["dry-run", "bin", "headless", "staging", "home"]);
      const bin = flagString(args, "bin");
      if (bin !== undefined && !bin.startsWith("/")) throw new UsageError("--bin must be an absolute path");
      const requested = serviceContext(paths, io, bin ? [bin, "daemon"] : undefined);
      if (dryRun) {
        const ctx = headless ? await headlessServiceContext(requested, false) : await withStagingRelay(requested);
        io.out(`# ${unitPath(ctx)}\n${renderUnit(ctx)}`);
        io.out(`# possible service-manager actions (based on current state):\n${installSteps(ctx).map((s) => `#   ${JSON.stringify(s.argv)}`).join("\n")}\n`);
        if (headless && !ctx.systemUnits) {
          io.out("# Headless install enables loginctl lingering, or installs a system unit for this user if the user manager is unavailable.\n");
        }
        return 0;
      }
      if (requested.uid === 0) throw new UsageError("install the service as the intended non-root user");
      const executable = requested.program[0]!;
      if (!statSync(executable, { throwIfNoEntry: false })?.isFile()) {
        throw new UsageError("the service executable must be an existing file");
      }
      accessSync(executable, constants.X_OK);
      const ctx = headless ? await headlessServiceContext(requested, true) : requested;
      const { unitFile } = await installService(ctx);
      io.out(`installed ${unitFile}\n`);
      io.out(`${describeService(await serviceStatus(ctx))}\n`);
      if (headless) {
        io.out(ctx.systemUnits
          ? `Starts at boot as uid ${ctx.uid}. Logs: journalctl -u ${basename(unitFile)}\n`
          : "Starts at boot without a login (systemd lingering enabled).\n");
      }
      return 0;
    }
    case "uninstall": {
      rejectUnknown(args, ["dry-run", "headless", "staging"]);
      const requested = serviceContext(paths, io);
      const ctx = headless ? await headlessServiceContext(requested, false) : requested;
      if (dryRun) {
        io.out(`# would remove ${unitPath(ctx)}\n`);
        const steps = uninstallSteps(ctx);
        if (ctx.platform === "systemd") steps.push({ argv: ctx.systemUnits
          ? ["sudo", "--", "/usr/bin/systemctl", "daemon-reload"] : ["systemctl", "--user", "daemon-reload"] });
        io.out(`# would run if installed:\n${steps.map((s) => `#   ${JSON.stringify(s.argv)}`).join("\n")}\n`);
        return 0;
      }
      if (ctx.uid === 0) throw new UsageError("uninstall the per-user service without sudo");
      const { unitFile, removed } = await uninstallService(ctx);
      io.out(removed ? `removed ${unitFile}\n` : `not installed (${unitFile})\n`);
      return 0;
    }
    case "status": {
      rejectUnknown(args, ["json", "headless", "staging"]);
      const requested = serviceContext(paths, io);
      const status = await serviceStatus(headless ? await headlessServiceContext(requested, false) : requested);
      io.out(args.flags.has("json") ? `${JSON.stringify(status, null, 2)}\n` : `${describeService(status)}\n`);
      return status.running ? 0 : 3;
    }
    default:
      throw new UsageError("usage: bosun service install|uninstall|status");
  }
}

/** Machine identity (#108). Prints public keys only; the key file stays in BOSUN_HOME (0600). */
async function cmdIdentity(args: ParsedArgs, io: CliIO): Promise<number> {
  const [, action] = args.positionals;
  const paths = bosunPaths(bosunHome(io.env));
  const machine = await loadMachineKey(paths);
  const log = new SqliteEventLog(paths.stateDb);
  try {
    switch (action) {
      case "show": {
        rejectUnknown(args, ["json"]);
        const info = {
          device: machine.device,
          sign: b64u(machine.sign.publicKey),
          box: b64u(machine.box.publicKey),
          account: pinnedAccount(log.db),
          keyFile: tildify(machineKeyPath(paths), io.env),
        };
        io.out(args.flags.has("json") ? `${JSON.stringify(info, null, 2)}\n` : `${Object.entries(info).map(([k, v]) => `${pad(k, 10)}${v ?? "-"}`).join("\n")}\n`);
        return 0;
      }
      case "join-request": {
        rejectUnknown(args, ["account"]);
        const account = flagString(args, "account");
        if (!account) throw new UsageError("usage: bosun identity join-request --account acc_…");
        try {
          pinAccount(log.db, account);
        } catch (e) {
          throw new UsageError(e instanceof Error ? e.message : String(e));
        }
        io.out(`${JSON.stringify(machineJoinRequest(machine, account))}\n`);
        return 0;
      }
      default:
        throw new UsageError("usage: bosun identity show|join-request");
    }
  } finally {
    log.close();
  }
}

/** Registered projects a client can select by id. */
async function cmdProject(args: ParsedArgs, io: CliIO): Promise<number> {
  const [, action, dir] = args.positionals;
  const paths = bosunPaths(bosunHome(io.env));
  switch (action) {
    case "add": {
      rejectUnknown(args, ["id"]);
      if (!dir) throw new UsageError("usage: bosun project add PATH [--id ID]");
      const project = await addProject(paths, dir, flagString(args, "id"));
      io.out(`registered ${project.id}\n`);
      return 0;
    }
    case "list": {
      rejectUnknown(args, ["json"]);
      const list = listProjects(paths);
      io.out(args.flags.has("json") ? `${JSON.stringify(list, null, 2)}\n` : list.map((p) => `${pad(p.id, 24)}${tildify(p.path, io.env)}\n`).join(""));
      return 0;
    }
    default:
      throw new UsageError("usage: bosun project add|list");
  }
}

async function changeTerminalOverride(paths: BosunPaths, path: string, override: "account" | "disabled" | null): Promise<void> {
  if (!existsSync(paths.stateDb) || !existsSync(machineKeyPath(paths))) {
    setLocalTerminalOverride(path, override, "account");
    return;
  }
  const machine = await loadMachineKey(paths);
  const log = new SqliteEventLog(paths.stateDb);
  try {
    const account = pinnedAccount(log.db);
    const preference = account && pairedRelay(log.db) ? new TerminalPreferenceStore(log.db, account, machine.device) : undefined;
    log.db.transaction(() => {
      // Order the local write with signed preference updates, including clearing an override.
      setLocalTerminalOverride(path, override, preference?.read().mode ?? "account");
    }).immediate();
  } finally {
    log.close();
  }
}

async function cmdTerminal(args: ParsedArgs, io: CliIO, paths: BosunPaths): Promise<number> {
  const [, action, selector, ...rest] = args.positionals;
  const grantsFile = join(paths.home, "terminal-access.json");
  const localPolicy = join(paths.home, "terminal-policy.json");
  if (action === "policy") {
    rejectUnknown(args, []);
    if ((selector !== "account" && selector !== "disabled" && selector !== "inherit") || rest.length) {
      throw new UsageError("usage: bosun terminal policy account|disabled|inherit");
    }
    await changeTerminalOverride(paths, localPolicy, selector === "inherit" ? null : selector);
    io.out(`终端策略：${selector}\n`);
    return 0;
  }
  if (action === "list" && selector === undefined) {
    rejectUnknown(args, ["json"]);
    const grants = [...loadTerminalAccess(grantsFile)].flatMap(([project, devices]) => [...devices].map(device => ({ project, device })));
    io.out(args.flags.has("json") ? `${JSON.stringify(grants, null, 2)}\n`
      : grants.map(({ project, device }) => `${project}\t${device}\n`).join("") || "尚未授权任何项目终端\n");
    return 0;
  }
  if ((action !== "allow" && action !== "deny") || !selector || rest.length) {
    throw new UsageError("用法：bosun terminal allow|deny PROJECT [--device ID | --this-client]，bosun terminal policy account|disabled|inherit，或 bosun terminal list [--json]");
  }
  rejectUnknown(args, ["device", "this-client"]);
  const allow = action === "allow";
  let device = flagString(args, "device");
  if (device !== undefined && (!isDeviceId(device) || args.flags.has("this-client"))) {
    throw new UsageError("请选择一个有效的 --device ID 或使用 --this-client");
  }
  if (allow || device === undefined) {
    if (!existsSync(paths.stateDb) || !existsSync(machineKeyPath(paths))) throw new Error("请先配对此机器");
    const machine = await loadMachineKey(paths);
    const log = new SqliteEventLog(paths.stateDb);
    try {
      const account = pinnedAccount(log.db);
      if (!account || !pairedRelay(log.db)) throw new Error("请先配对此机器");
      device ??= localTerminalClient(log.db);
      if (!isDeviceId(device)) throw new Error("请在本机 Bosun 客户端为项目启用终端，或使用 --device ID");
      if (allow) {
        const list = readStoredDeviceList(log.db, account);
        list.requireOpen();
        list.requireActive(machine.device, "machine");
        if (!list.active("client").some(client => client.device === device)) throw new Error("此设备不是当前账号的有效客户端");
      }
    } finally {
      log.close();
    }
  }
  if (!isDeviceId(device)) throw new Error("设备 ID 无效");
  if (allow && !readLocalTerminalPolicy(localPolicy)) throw new Error("终端策略文件的权限或格式不正确");
  const authorizedDevice = device;
  const exactId = isProjectId(selector) ? selector : undefined;
  let project = exactId;
  if (allow || project === undefined) {
    const projects = new FileProjectRegistry(projectsPath(paths), { env: io.env });
    project = allow
      ? projects.grantTerminalProject(selector, {
        clearStale: id => clearTerminalProjectAccess(grantsFile, id),
        grant: id => {
          changeTerminalAccess(grantsFile, id, authorizedDevice, true);
          setLocalTerminalVeto(localPolicy, id, authorizedDevice, false);
        },
      })
      : projects.findBySelector(selector)?.id;
  }
  if (project === undefined) {
    const hint = exactId !== undefined ? "。请核对项目 ID。若项目名称形似 ID，请改用登记目录" : "";
    throw new Error(`请先用 bosun project add 在本机登记项目目录${hint}`);
  }
  if (!allow) {
    setLocalTerminalVeto(localPolicy, project, authorizedDevice, true);
    changeTerminalAccess(grantsFile, project, authorizedDevice, false);
  }
  io.out(`${allow ? "已授权" : "已撤销"} ${project} ${device}\n`);
  return 0;
}

function formatCounts(map: Record<string, number>): string {
  const entries = Object.entries(map).sort((a, b) => b[1] - a[1]);
  return entries.length > 0 ? entries.map(([k, n]) => `${k}=${n}`).join(" ") : "-";
}

export function formatImportReport(r: ImportReport): string {
  const verb = r.dryRun ? "would append" : "appended";
  return [
    `T3 import${r.dryRun ? " (dry run, nothing written)" : ""}: schema ${r.schemaVersion}`,
    `${pad("projects", 12)}${r.projects.total} (new ${r.projects.new}, changed ${r.projects.changed})`,
    `${pad("threads", 12)}${r.threads.total} (new ${r.threads.new}, changed ${r.threads.changed}, unchanged ${r.threads.unchanged}, deleted skipped ${r.threads.deletedSkipped})`,
    `${pad("items", 12)}${r.items.total} examined, ${r.items.mapped} mapped (${r.items.coverage}%), ${r.items.truncated} capped`,
    `${pad("  skipped", 12)}${formatCounts(r.items.skipped)}`,
    `${pad("  unknown", 12)}${formatCounts(r.items.unknown)}`,
    `${pad("records", 12)}${verb} ${r.records.appended}`,
    `${pad("  by kind", 12)}${formatCounts(r.records.byKind)}`,
    `${pad("attachments", 12)}${r.attachments.referenced} referenced, ${r.attachments.new} new, ${r.attachments.found} found, ${r.attachments.missing} missing; ${r.attachments.resolved} resolved, ${r.attachments.unresolved} still unresolved`,
    `${pad("sessions", 12)}${r.nativeSessions.total} native sessions, ${r.nativeSessions.withNativeId} with native id`,
    "",
  ].join("\n");
}

/** Read-only inspection, or repair of an inconsistent version under the operator and daemon slots (protocol §8.8). */
function cmdLocalState(args: ParsedArgs, io: CliIO, paths: BosunPaths): number {
  const [, action, ...rest] = args.positionals;
  rejectUnknown(args, action === "recover" ? ["into"] : []);
  const into = flagString(args, "into");
  if (rest.length || (action !== "show" && action !== "repair" && !(action === "recover" && into))) {
    throw new UsageError("usage: bosun local-state show|repair|recover --into DIR");
  }
  if (action === "show") {
    const inspection = inspectLocalStateFile(paths.stateDb);
    if (!inspection) {
      io.out(`${paths.stateDb}: no local state\n`);
      return 0;
    }
    io.out(`${paths.stateDb}: version ${inspection.found}\n`);
    for (const { name, release } of inspection.names) {
      io.out(`  ${name} (set by bosun ${release})\n`);
      const remedy = fenceRemedy(name);
      if (remedy) io.out(`    ${remedy}\n`);
    }
    io.out(inspection.refusal ? `${refusalMessage(inspection.refusal)}\n` : `This bosun (${VERSION}) opens it.\n`);
    return inspection.refusal ? 1 : 0;
  }
  if (!lstatSync(paths.home, { throwIfNoEntry: false })) {
    throw new Error(action === "recover" ? "no local state to recover" : "no local state to repair");
  }
  const release = slotLock(paths, "operator");
  if (!release) throw new Error("another Bosun operation is using this enrollment");
  try {
    const releaseDaemon = slotLock(paths, "daemon");
    if (!releaseDaemon) throw new Error("stop the daemon before repairing or recovering its local state");
    try {
      if (action === "recover" && into) {
        const result = recoverLocalState(paths.stateDb, into);
        io.out(`Recovered version ${result.found} into ${into}.\n`);
        return 0;
      }
      const result = repairLocalState(paths.stateDb);
      io.out(result.repaired
        ? `Repaired: version ${result.version}${result.names.length ? `, names ${result.names.join(", ")}` : ""}.\n`
        : "Nothing to repair: this bosun opens the local state.\n");
      return 0;
    } finally { releaseDaemon(); }
  } finally { release(); }
}

async function lockOperator(paths: BosunPaths, waitMs = 0): Promise<() => void> {
  const deadline = performance.now() + waitMs;
  let release = slotLock(paths, "operator");
  while (!release && performance.now() < deadline) {
    await Bun.sleep(Math.min(100, deadline - performance.now()));
    release = slotLock(paths, "operator");
  }
  if (!release) throw new Error("another Bosun operation is using this enrollment");
  try {
    if (wipePending(paths)) {
      const releaseDaemon = slotLock(paths, "daemon");
      if (!releaseDaemon) throw new Error("local sign-out is pending. Retry 'bosun sign-out'.");
      try {
        if (await daemonPid(paths) !== null) throw new Error("local sign-out is pending. Retry 'bosun sign-out'.");
        resumeWipe(paths);
      } finally { releaseDaemon(); }
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

async function cmdImport(args: ParsedArgs, io: CliIO): Promise<number> {
  const [, source] = args.positionals;
  if (source !== "t3" || args.positionals.length !== 2) throw new UsageError("usage: bosun import t3 [--dry-run | --publish] [--json]");
  rejectUnknown(args, ["dry-run", "publish", "json", "db", "attachments", "unverified"]);
  const dryRun = args.flags.has("dry-run");
  const publish = args.flags.has("publish");
  if (dryRun && publish) throw new UsageError("--dry-run and --publish cannot be combined");
  const home = userHome(io.env);
  const dbPath = flagString(args, "db") ?? `${home}/.t3/userdata/statev2.sqlite`;
  const attachmentsDir = flagString(args, "attachments") ?? `${home}/.t3/userdata/attachments`;
  const paths = bosunPaths(bosunHome(io.env));
  const unverified = args.flags.has("unverified");
  // Messages below never include the database path or any T3 content (AGENTS.md logging rule).
  let snapshot: T3Snapshot | undefined;
  let log: SqliteEventLog | undefined;
  let stateDb: ReturnType<typeof openStateReadOnly> = null;
  let release: (() => void) | undefined;
  try {
    let report: ImportReport;
    if (dryRun) {
      snapshot = openT3Snapshot(dbPath);
      checkSchema(snapshot.schema, unverified);
      const existing = existsSync(paths.home);
      if (existing) release = await lockOperator(paths);
      const config = existing ? await readConfig(paths) : null;
      stateDb = existing && (await Bun.file(paths.stateDb).exists()) ? openStateReadOnly(paths.stateDb) : null;
      report = await importT3({
        source: new T3Source(snapshot.db),
        schemaVersion: snapshot.schema.id,
        machine: config?.device.id ?? "unknown",
        attachmentsDir,
        dryRun: true,
        state: new ImportState(stateDb, false),
      });
    } else {
      checkSchema(readT3SourceSchema(dbPath), unverified);
      release = await lockOperator(paths);
      const config = await loadOrCreateConfig(paths);
      log = new SqliteEventLog(paths.stateDb);
      const account = pinnedAccount(log.db);
      const deletionScope = account && await Bun.file(machineKeyPath(paths)).exists()
        ? { account, writer: (await loadMachineKey(paths)).device } : undefined;
      const state = new ImportState(log.db, true);
      const captured = state.captureSnapshot(dbPath, { unverified });
      snapshot = captured;
      report = await importT3({
        source: new T3Source(captured.db),
        schemaVersion: captured.schema.id,
        snapshotAt: captured.takenAt,
        snapshotGeneration: captured.generation,
        machine: config.device.id,
        attachmentsDir,
        dryRun: false,
        log,
        state,
        ...(deletionScope && { deletionScope }),
        ...(publish && { publication: new T3PublicationQueue(log.db) }),
      });
    }
    io.out(args.flags.has("json") ? `${JSON.stringify(report, null, 2)}\n` : formatImportReport(report));
    return 0;
  } catch (error) {
    if (error instanceof UnverifiedSchemaError) {
      io.err(`bosun: ${error.message}\n`);
      return 2;
    }
    throw error;
  } finally {
    snapshot?.close();
    stateDb?.close();
    log?.close();
    release?.();
  }
}

export async function main(argv: readonly string[], io: CliIO = defaultIO): Promise<number> {
  let release: (() => void) | null = null;
  try {
    const args = parseArgs(argv, { valued: ["into", "invite", "invite-file", "relay", "name", "n", "bin", "id", "account", "db", "attachments", "device", "home", "title", "type", "thread"], aliases: { f: "follow", h: "help" } });
    const [command] = args.positionals;
    if (args.flags.has("version") || command === "version") {
      io.out(`bosun ${VERSION}\n`);
      return 0;
    }
    if (command === undefined || command === "help" || args.flags.has("help")) {
      io.out(HELP);
      return command === undefined && !args.flags.has("help") ? 2 : 0;
    }
    const paths = bosunPaths(bosunHome(io.env));
    if (["identity", "join", "login", "status", "logs", "terminal"].includes(command) ||
        (command === "project" && args.positionals[1] === "add")) {
      // A service can report Type=exec ready before startup releases this lock.
      // Wait only for the installer path, without retrying any pairing prompt.
      release = await lockOperator(paths, (command === "join" || command === "login") && args.flags.has("if-needed") ? 30_000 : 0);
    }
    switch (command) {
      case "sign-out":
        rejectUnknown(args, []);
        if (args.positionals.length !== 1) throw new UsageError("usage: bosun sign-out");
        await signOut(paths);
        io.out("Local sign-out complete.\n");
        return 0;
      case "status":
        return await cmdStatus(args, io);
      case "local-state":
        return cmdLocalState(args, io, paths);
      case "logs":
        return await cmdLogs(args, io, () => {
          release?.();
          release = null;
        });
      case "service":
        return await cmdService(args, io);
      case "local-app-takeover": {
        rejectUnknown(args, []);
        const result = await (async () => {
          const failed = { state: "failed", channel: "staging", reason: "build_mismatch" };
          if (io.platform !== "darwin" || process.arch !== "arm64" || args.positionals.length !== 1) return failed;
          try {
            const decoder = new TextDecoder("utf-8", { fatal: true });
            let raw = "";
            let size = 0;
            for await (const chunk of Bun.stdin.stream()) {
              size += chunk.byteLength;
              if (size > 4096) return failed;
              raw += decoder.decode(chunk, { stream: true });
            }
            return await startBundledStagingDaemon(JSON.parse(raw + decoder.decode()), {
              home: userHome(io.env), executable: process.execPath, compiledCommit: buildCommit, run: io.run,
            });
          } catch { return failed; }
        })();
        // The bridge needs the outcome, not local paths or account data.
        io.out(`${JSON.stringify({ channel: result.channel, state: result.state, ...("reason" in result && { reason: result.reason }) })}\n`);
        return 0;
      }
      case "staging-app-service": {
        rejectUnknown(args, []);
        const result = await (async () => {
          if (io.platform !== "darwin" || process.arch !== "arm64") return { error: "wrong_architecture" };
          try {
            const raw = await Bun.stdin.text();
            if (raw.length > 4096 || args.positionals.length !== 1) return { error: "invalid_request" };
            const home = userHome(io.env);
            const request = JSON.parse(raw);
            const teamId = request?.teamId;
            return await manageStagingAppService(request, { home, bundled: process.execPath, run: io.run,
              ...(typeof teamId === "string" && { teamId, localUnit: (action: "status" | "install") =>
                stagingLocalUnitForCloud(action, { home, executable: process.execPath, teamId, run: io.run }) }) });
          } catch (error) {
            return error instanceof StagingServiceError ? { error: error.code, ...error.detail } : { error: "unavailable" };
          }
        })();
        io.out(`${JSON.stringify(result)}\n`);
        return 0;
      }
      case "login": {
        rejectUnknown(args, ["headless", "code", "name", "relay", "if-needed"]);
        const headless = args.flags.has("headless");
        const codeFromStdin = args.flags.has("code");
        const name = flagString(args, "name");
        const relayOverride = flagString(args, "relay");
        if (args.positionals.length !== 1 || (headless && codeFromStdin)) {
          throw new UsageError(`usage: ${LOGIN_USAGE}`);
        }
        const prompts = io === defaultIO ? joinPrompts() : undefined;
        const interrupt = new AbortController();
        const onSigint = () => interrupt.abort(new UsageError("Login cancelled"));
        if (io === defaultIO) process.once("SIGINT", onSigint);
        try {
          await loginMachine({
            ...io,
            signal: interrupt.signal,
            ...(prompts && {
              confirm: prompts.confirm,
              readLine: prompts.readLine,
              ...(prompts.hasInteractiveTty() && { waitForEnter: prompts.waitForEnter }),
            }),
            readSecret: io.readInviteStdin ?? readPairCodeStdin,
            paths: bosunPaths(bosunHome(io.env)),
            headless,
            codeFromStdin,
            ifNeeded: args.flags.has("if-needed"),
            ...(name !== undefined && { name }),
            ...(relayOverride !== undefined && { relayOverride }),
          });
        } finally {
          if (io === defaultIO) process.off("SIGINT", onSigint);
          prompts?.close();
        }
        return 0;
      }
      case "join": {
        rejectUnknown(args, ["words", "sign-in", "invite", "invite-stdin", "invite-file", "relay", "if-needed"]);
        const invite = flagString(args, "invite");
        const inviteFile = flagString(args, "invite-file");
        const inviteStdin = args.flags.has("invite-stdin");
        const relayOverride = flagString(args, "relay");
        const wordsOnly = args.flags.has("words");
        const signIn = args.flags.has("sign-in");
        if (args.positionals.length !== 1 || [wordsOnly, signIn, invite !== undefined, inviteFile !== undefined, inviteStdin].filter(Boolean).length > 1) {
          throw new UsageError(`usage: ${JOIN_USAGE}\nChoose one invitation mode.`);
        }
        if (invite !== undefined) {
          io.err("Warning: --invite exposes the locator in command-line arguments and can expose it in shell history. Prefer --invite-stdin or --invite-file.\n");
        }
        const readInvite = inviteStdin ? io.readInviteStdin ?? readInviteStdin
          : inviteFile !== undefined ? async () => readInviteFile(inviteFile) : undefined;
        const prompts = io === defaultIO ? joinPrompts() : undefined;
        try {
          await joinMachine({
            ...io, ...(prompts && { confirm: prompts.confirm }),
            paths: bosunPaths(bosunHome(io.env)), wordsOnly, signIn, ifNeeded: args.flags.has("if-needed"),
            ...(invite !== undefined && { invite }), ...(readInvite && { readInvite }),
            ...(relayOverride !== undefined && { relayOverride }),
          });
        } finally {
          prompts?.close();
        }
        return 0;
      }
      case "identity":
        return await cmdIdentity(args, io);
      case "project":
        return await cmdProject(args, io);
      case "terminal":
        return await cmdTerminal(args, io, paths);
      case "artifact":
        return await cmdArtifact(args, io);
      case "import":
        return await cmdImport(args, io);
      case "daemon":
        rejectUnknown(args, []);
        return await runDaemon(bosunPaths(bosunHome(io.env)), io.env);
      default:
        throw new UsageError(`unknown command: ${command}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`bosun: ${error.message}\nRun 'bosun help' for usage.\n`);
      return 2;
    }
    io.err(`bosun: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    release?.();
  }
}

if (import.meta.main) {
  if (process.argv[2] === PROJECT_EXEC_ARG) {
    process.exit(runProjectExec(process.argv.slice(3)));
  } else if (process.argv[2] === WATCHDOG_CHECK_ARG && process.argv.length === 3) {
    process.exit(await checkEventLoopWatchdog());
  } else if (process.argv[2] === PROJECT_READ_BRIDGE && process.argv.length === 4) {
    process.exitCode = await runProjectReadBridge(process.argv[3]!);
  } else if (process.argv[2] === PROJECT_READ_WORKER && process.argv.length === 3) {
    process.exitCode = await runProjectReadWorker();
  } else if (process.argv[2] === PR_CHECKOUT_SWITCH_ARG) {
    process.exitCode = await runPrCheckoutSwitch(process.argv.slice(3));
  } else {
    if (process.argv[2] === TERMINAL_SESSION_ARG && process.connected) {
      process.exit(await runTerminalSession(process.argv.slice(3)));
    }
    if (process.argv[2] === TERMINAL_SUPERVISOR_ARG) {
      process.exit(await runTerminalSupervisor(process.argv[3] ?? "", process.argv[4]));
    }
    process.exit(await main(process.argv.slice(2)));
  }
}
