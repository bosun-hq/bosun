import { PERMISSION_MODES, type PermissionMode } from "@bosun/protocol";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readlinkSync, type Stats, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

export type Env = Record<string, string | undefined>;

/** Home directory of the current user, honouring `HOME` so tests can redirect it. */
export function userHome(env: Env = process.env): string {
  return env.HOME && env.HOME.length > 0 ? env.HOME : homedir();
}

/** Staging keeps its state and local sockets separate from the installed production service. */
export function stagingLocalDaemon(env: Env, platform = process.platform): boolean {
  return (platform === "darwin" || platform === "linux") && env.BOSUN_STAGING_LOCAL === "1";
}

/** Bosun state directory: `$BOSUN_HOME`, else the profile's default. */
export function bosunHome(env: Env = process.env, platform = process.platform): string {
  const override = env.BOSUN_HOME;
  return override || join(userHome(env), stagingLocalDaemon(env, platform) ? ".bosun-staging" : ".bosun");
}

export interface BosunPaths {
  home: string;
  config: string;
  stateDb: string;
  logsDir: string;
  daemonLog: string;
  pidFile: string;
  inventory: string;
}

export function bosunPaths(home: string = bosunHome()): BosunPaths {
  home = resolve(home);
  return {
    home,
    config: join(home, "config.json"),
    stateDb: join(home, "state.db"),
    logsDir: join(home, "logs"),
    daemonLog: join(home, "logs", "bosund.log"),
    pidFile: join(home, "bosund.pid"),
    inventory: join(home, "inventory.json"),
  };
}

export interface BosunConfig {
  version: 1;
  /** Display name of this machine. Encrypted before it ever leaves the machine. */
  machineName: string;
  /** Local ceiling for incoming delegated tasks. Applied on daemon startup. */
  taskApprovalCap?: PermissionMode;
  device: {
    /**
     * Placeholder until device keys exist (BOS-201). The real id is
     * base32(sha256(ed25519 public key))[0:26]; this one is random with the same shape.
     */
    id: string;
    placeholder: boolean;
  };
  /** Relay URL for starting pairing or a shared-token development session. */
  relay: string | null;
  /** Live relay URL for an enrolled device using split transport. */
  liveRelay?: string;
  /** Local subtask settings, controlled by the machine user. */
  maxActiveChildren?: number;
  queueLimit?: number;
  allowChildSpawn?: boolean;
  /**
   * Native execution profiles this machine executes: `true`, `false` or a list of profile ids. Absent means every
   * implemented profile. Read at startup only; an unreadable value disables every profile.
   */
  nativeProfiles?: boolean | string[];
  /**
   * The operator's switch for runtime CLI update checks (§5.16), read at startup only. Absent follows the signed setting;
   * anything but `true` turns checks off on this machine.
   */
  runtimeUpdateChecks?: boolean;
  /**
   * Whether the Antigravity CLI's questions are relayed on the versions this release lists (§10.5, Questions). Absent
   * means `true`; any other value turns the relay off. Read at startup only.
   */
  agyQuestions?: boolean;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export function randomDeviceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(26));
  let id = "";
  for (const b of bytes) id += BASE32[b & 31];
  return id;
}

function defaultConfig(): BosunConfig {
  return {
    version: 1,
    machineName: hostname(),
    device: { id: randomDeviceId(), placeholder: true },
    relay: null,
  };
}

function isConfig(value: unknown): value is BosunConfig {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const device = v.device as Record<string, unknown> | undefined;
  return (
    v.version === 1 &&
    typeof v.machineName === "string" &&
    (v.taskApprovalCap === undefined || PERMISSION_MODES.some(mode => mode === v.taskApprovalCap)) &&
    typeof device === "object" &&
    device !== null &&
    typeof device.id === "string" &&
    typeof device.placeholder === "boolean" &&
    (v.relay === null || typeof v.relay === "string") &&
    (v.liveRelay === undefined || typeof v.liveRelay === "string") &&
    (v.maxActiveChildren === undefined || typeof v.maxActiveChildren === "number" && Number.isSafeInteger(v.maxActiveChildren) && v.maxActiveChildren > 0) &&
    (v.queueLimit === undefined || typeof v.queueLimit === "number" && Number.isSafeInteger(v.queueLimit) && v.queueLimit > 0) &&
    (v.allowChildSpawn === undefined || typeof v.allowChildSpawn === "boolean")
  );
}

function unsafeState(entry: string, repair: string): never {
  throw new Error(`unsafe BOSUN_HOME ${entry}: ${repair}`);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Follow only stable ancestor aliases, including Darwin's /var and /tmp. */
function stateDirectory(path: string, entry: string, uid: number, create: boolean): boolean {
  const parts = resolve(path).split(sep).filter(Boolean);
  let current: string = sep;
  let links = 0;
  const repair = "use a real directory owned by the bosun user with mode 0700 under trusted parents";
  if (!parts.length) unsafeState(entry, repair);
  while (parts.length) {
    const part = parts.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const candidate = join(current, part);
    let stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return false;
      try { mkdirSync(candidate, { mode: 0o700 }); }
      catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
      stat = lstatSync(candidate);
    }
    if (stat.uid !== 0 && stat.uid !== uid) unsafeState(entry, repair);
    if (parts.length && stat.isSymbolicLink() && ++links <= 40) {
      const target = readlinkSync(candidate);
      if (isAbsolute(target)) current = sep;
      parts.unshift(...target.split(sep).filter(Boolean));
      continue;
    }
    if (!stat.isDirectory()) unsafeState(entry, repair);
    // A sticky ancestor such as /tmp permits traversal without permitting
    // other users to swap its entries owned by root or the bosun user.
    if (parts.length) {
      if ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) unsafeState(entry, repair);
    } else if (stat.uid !== uid || (stat.mode & 0o777) !== 0o700) {
      unsafeState(entry, repair);
    }
    current = candidate;
  }
  return true;
}

type StateFile = { path: string; entry: string; stat: Stats | undefined };

function requireStateFile(stat: Stats, entry: string, uid: number): void {
  if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1) {
    unsafeState(entry, "use a regular file owned by the bosun user without other hard links");
  }
  if ((stat.mode & 0o022) !== 0) unsafeState(entry, "remove group and other write permissions");
}

function stateFile(path: string, entry: string, uid: number): StateFile {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat) requireStateFile(stat, entry, uid);
  return { path, entry, stat };
}

function protectSqliteFile({ path, entry, stat }: StateFile, uid: number): void {
  if (!stat || (stat.mode & 0o077) === 0) return;
  // SQLite inherits the database permissions for its WAL and SHM. Narrow
  // legacy read bits on the validated file descriptor, not the pathname.
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // An active SQLite connection may have just removed its last sidecar.
    if (errorCode(error) === "ENOENT" && entry !== "state.db") return;
    unsafeState(entry, "ensure it is a readable, owner-only regular file");
  }
  try {
    const current = fstatSync(fd);
    requireStateFile(current, entry, uid);
    if (current.dev !== stat.dev || current.ino !== stat.ino) {
      unsafeState(entry, "stop concurrent state changes and retry");
    }
    try { fchmodSync(fd, current.mode & 0o700); }
    catch { unsafeState(entry, "set owner-only permissions and retry"); }
  } finally {
    closeSync(fd);
  }
}

function checkHome(paths: BosunPaths, create: boolean): number | undefined {
  const uid = process.geteuid?.() ?? process.getuid?.();
  if (uid === undefined) unsafeState("directory", "owner permissions could not be verified");
  if (!stateDirectory(paths.home, "directory", uid, create)) return undefined;
  stateDirectory(paths.logsDir, "logs", uid, create);
  for (const [entry, path] of [
    ["config.json", paths.config], ["inventory.json", paths.inventory],
    ["bosund.pid", paths.pidFile], ["logs/bosund.log", paths.daemonLog],
    ...["machine-key.json", "relay-token", "github-token"].map(entry => [entry, join(paths.home, entry)] as const),
  ] as const) {
    stateFile(path, entry, uid);
  }
  const database = stateFile(paths.stateDb, "state.db", uid);
  const sidecars = ["-wal", "-shm", "-journal"].map(suffix =>
    stateFile(`${paths.stateDb}${suffix}`, `state.db${suffix}`, uid));
  if (create) {
    if (database.stat) {
      protectSqliteFile(database, uid);
    } else {
      try { closeSync(openSync(database.path, "wx", 0o600)); }
      catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        const existing = stateFile(database.path, database.entry, uid);
        if (!existing.stat) unsafeState(database.entry, "stop concurrent state changes and retry");
        protectSqliteFile(existing, uid);
      }
    }
    for (const file of sidecars) protectSqliteFile(file, uid);
  }
  return uid;
}

/** Validate or create only the private slot directory, without opening enrollment state. */
export function prepareSlot(paths: BosunPaths): void {
  const uid = process.geteuid?.() ?? process.getuid?.();
  if (uid === undefined) unsafeState("directory", "owner permissions could not be verified");
  stateDirectory(paths.home, "directory", uid, true);
}

/** Check existing slot paths without creating a database. */
export function validateSlotState(paths: BosunPaths): void {
  checkHome(paths, false);
}

/** Pin an existing owner-only database before reading or changing billing policy. */
export function privateStateDatabase(paths: BosunPaths): Stats {
  const uid = process.geteuid?.() ?? process.getuid?.();
  if (uid === undefined || !stateDirectory(paths.home, "directory", uid, false)) {
    unsafeState("state.db", "restore the private state directory");
  }
  const database = stateFile(paths.stateDb, "state.db", uid).stat;
  const sidecars = ["-wal", "-shm", "-journal"].map(suffix => stateFile(`${paths.stateDb}${suffix}`, `state.db${suffix}`, uid).stat);
  if (!database || [database, ...sidecars].some(stat => stat && (stat.mode & 0o077) !== 0)) {
    unsafeState("state.db", "use owner-only database and journal permissions");
  }
  return database;
}

/** Prepare private state before any SQLite or key access. */
export function ensureHome(paths: BosunPaths): void {
  checkHome(paths, true);
}

/** Read the config, creating it with a placeholder device id on first run. */
export async function loadOrCreateConfig(paths: BosunPaths): Promise<BosunConfig> {
  const uid = checkHome(paths, true)!;
  if (!stateFile(paths.config, "config.json", uid).stat) {
    const config = defaultConfig();
    try {
      writeFileSync(paths.config, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      return config;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      stateFile(paths.config, "config.json", uid);
    }
  }
  const parsed: unknown = await Bun.file(paths.config).json();
  if (!isConfig(parsed)) throw new Error(`invalid config file: ${paths.config}`);
  return parsed;
}

/** Read the config without creating anything. */
export async function readConfig(paths: BosunPaths): Promise<BosunConfig | null> {
  const uid = checkHome(paths, false);
  if (uid === undefined || !stateFile(paths.config, "config.json", uid).stat) return null;
  const parsed: unknown = await Bun.file(paths.config).json();
  return isConfig(parsed) ? parsed : null;
}
