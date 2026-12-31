import { SQL, type TransactionSQL } from "bun";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { fileURLToPath } from "node:url";

const migrationsFolder = fileURLToPath(new URL("../drizzle/", import.meta.url));

const POSTGRES_LOCK_NAMESPACE = 1819504042;
const POSTGRES_MIGRATION_LOCK_KEY = 1;
const POSTGRES_RELAY_LEASE_LOCK_KEY = 2;

export type PostgresPoolMode = "direct" | "transaction";
export type PostgresLeaseMode = "direct" | "transaction";

export type PostgresLeaseConfigErrorCode =
  | "lease_url_invalid"
  | "lease_in_recovery"
  | "lease_not_direct"
  | "lease_database_mismatch";

export class PostgresLeaseConfigError extends Error {
  readonly code: PostgresLeaseConfigErrorCode;
  constructor(code: PostgresLeaseConfigErrorCode, message: string) {
    super(message);
    this.name = "PostgresLeaseConfigError";
    this.code = code;
  }
}

export const DEFAULT_POSTGRES_POOL_MODE: PostgresPoolMode = "direct";
export const DIRECT_POSTGRES_POOL_MAX = 10;
export const TRANSACTION_POSTGRES_POOL_MAX = 6;
export const MIN_POSTGRES_POOL_MAX = 1;
export const MAX_POSTGRES_POOL_MAX = 20;

const DEFAULT_LEASE_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_LEASE_HEARTBEAT_TIMEOUT_MS = 5_000;
const LEASE_CLOSE_TIMEOUT_MS = 5_000;

export interface PostgresClientOptions {
  poolMode?: PostgresPoolMode;
  max?: number;
}

export interface PostgresLeaseOptions {
  poolMode?: PostgresPoolMode;
  /**
   * Optional dedicated direct PostgreSQL URL for holding the session advisory lease while
   * business queries continue using the configured pool (for example PgBouncer in transaction mode).
   * Verified at startup to be a direct session to the same writable database, and compared with the business
   * connection on every heartbeat.
   */
  leaseUrl?: string;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  /**
   * Lets other shared holders in. Replicas that coordinate through Redis share the lease. It still excludes every
   * exclusive holder: a single replica without Redis, releases before replica support, the restore and the importer.
   */
  shared?: boolean;
}

export function resolvePostgresLeaseMode(poolMode: PostgresPoolMode, leaseUrl?: string): PostgresLeaseMode {
  if (leaseUrl !== undefined) {
    if (leaseUrl.trim() === "") {
      throw new PostgresLeaseConfigError("lease_url_invalid", "PostgreSQL lease URL must not be empty");
    }
    return "direct";
  }
  return poolMode;
}

/** Another process holds the serving lease in a mode that excludes this one. */
/** The connection that holds the lease ended. */
export class PostgresLeaseLostError extends Error {
  constructor() {
    super("PostgreSQL serving lease was lost");
    this.name = "PostgresLeaseLostError";
  }
}

/** True for failures that end by themselves, such as a restart of PostgreSQL. A wrong password or database is not one. */
export function isPostgresUnavailable(error: unknown): boolean {
  if (error instanceof PostgresLeaseLostError) return true;
  if (!(error instanceof SQL.PostgresError)) return false;
  return error.code.startsWith("ERR_POSTGRES_CONNECTION_") || /^(08|57P)/.test(error.errno ?? "");
}

export class PostgresLeaseHeldError extends Error {
  constructor() { super("PostgreSQL relay is already running"); }
}

export function parsePostgresPoolMode(raw: string | undefined): PostgresPoolMode {
  if (raw === undefined) return DEFAULT_POSTGRES_POOL_MODE;
  const trimmed = raw.trim();
  if (trimmed === "") return DEFAULT_POSTGRES_POOL_MODE;
  if (trimmed === "direct" || trimmed === "transaction") return trimmed;
  throw new Error("BOSUN_API_PG_POOL_MODE must be direct or transaction");
}

export function resolvePostgresPoolMax(poolMode: PostgresPoolMode, max?: number): number {
  const resolved = max ?? (poolMode === "transaction" ? TRANSACTION_POSTGRES_POOL_MAX : DIRECT_POSTGRES_POOL_MAX);
  if (!Number.isSafeInteger(resolved) || resolved < MIN_POSTGRES_POOL_MAX || resolved > MAX_POSTGRES_POOL_MAX) {
    throw new Error(
      `PostgreSQL pool max must be an integer between ${MIN_POSTGRES_POOL_MAX} and ${MAX_POSTGRES_POOL_MAX}`,
    );
  }
  return resolved;
}

export function parsePostgresPoolMax(raw: string | undefined, poolMode: PostgresPoolMode): number {
  if (raw === undefined) return resolvePostgresPoolMax(poolMode);
  const trimmed = raw.trim();
  if (trimmed === "") return resolvePostgresPoolMax(poolMode);
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `BOSUN_API_PG_POOL_MAX must be an integer between ${MIN_POSTGRES_POOL_MAX} and ${MAX_POSTGRES_POOL_MAX}`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < MIN_POSTGRES_POOL_MAX || value > MAX_POSTGRES_POOL_MAX) {
    throw new Error(
      `BOSUN_API_PG_POOL_MAX must be an integer between ${MIN_POSTGRES_POOL_MAX} and ${MAX_POSTGRES_POOL_MAX}`,
    );
  }
  return value;
}

export function postgresClientConfig(
  url: string,
  options?: PostgresClientOptions,
): SQL.PostgresOrMySQLOptions {
  const poolMode = options?.poolMode ?? DEFAULT_POSTGRES_POOL_MODE;
  if (poolMode !== "direct" && poolMode !== "transaction") {
    throw new Error("BOSUN_API_PG_POOL_MODE must be direct or transaction");
  }
  const max = resolvePostgresPoolMax(poolMode, options?.max);
  if (poolMode === "transaction") {
    return {
      url,
      adapter: "postgres",
      max,
      idleTimeout: 30,
      connectionTimeout: 10,
      // Transaction poolers rotate backend connections between transactions, so
      // disable persistent named prepared statements on pooled connections.
      prepare: false,
    };
  }
  return { url, adapter: "postgres", max, idleTimeout: 30, connectionTimeout: 10 };
}

export function createPostgres(url: string, options?: PostgresClientOptions): SQL {
  // Connection options (including sslmode) are supplied by the deployment URL.
  // Bun otherwise defaults to a short idle timeout that can retire connections between bursts.
  return new SQL(postgresClientConfig(url, options));
}

export async function tryPostgresStartupGuard(tx: TransactionSQL, shared = false) {
  const [guard] = shared
    ? await tx<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock_shared(1819504042, 2) AS acquired`
    : await tx<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(1819504042, 2) AS acquired`;
  return guard?.acquired === true;
}

// Guard startup writes and then promote to serving ownership on one backend.
// In direct mode—or in transaction mode with a verified dedicated direct lease
// URL—the serving lease holds a session advisory lock on a reserved direct
// connection (idle outside startup, never blocking PgBouncer PAUSE). Without a
// direct lease URL in transaction mode, it falls back to holding the same
// advisory key as a transaction-scoped lock inside a dedicated READ COMMITTED
// READ ONLY transaction with simple-protocol heartbeats (no session locks, no
// writes, and no pinned snapshot between statements).
export async function acquirePostgresRelayLease(
  url: string,
  onLost: () => void,
  initialize?: (tx: TransactionSQL) => Promise<void>,
  options?: PostgresLeaseOptions,
): Promise<() => Promise<void>> {
  const poolMode = options?.poolMode ?? DEFAULT_POSTGRES_POOL_MODE;
  if (poolMode !== "direct" && poolMode !== "transaction") {
    throw new Error("BOSUN_API_PG_POOL_MODE must be direct or transaction");
  }
  const leaseUrl = options?.leaseUrl === undefined ? undefined : options.leaseUrl.trim();
  const leaseMode = resolvePostgresLeaseMode(poolMode, leaseUrl);
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? DEFAULT_LEASE_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimeoutMs = options?.heartbeatTimeoutMs ?? DEFAULT_LEASE_HEARTBEAT_TIMEOUT_MS;
  if (!Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 50) {
    throw new Error("PostgreSQL lease heartbeatIntervalMs must be an integer >= 50");
  }
  if (!Number.isSafeInteger(heartbeatTimeoutMs) || heartbeatTimeoutMs < 50) {
    throw new Error("PostgreSQL lease heartbeatTimeoutMs must be an integer >= 50");
  }
  if (leaseMode === "transaction") {
    return acquireTransactionPostgresRelayLease(
      url, onLost, initialize, heartbeatIntervalMs, heartbeatTimeoutMs, options?.shared === true,
    );
  }
  return acquireDirectPostgresRelayLease(
    leaseUrl ?? url,
    onLost,
    initialize,
    heartbeatIntervalMs,
    heartbeatTimeoutMs,
    options?.shared === true,
    leaseUrl !== undefined ? url : undefined,
  );
}

/** Seconds. A replica that waits for PostgreSQL tries again soon, so it must not hang long on one attempt. */
const leaseConnectionTimeout = (shared: boolean) => shared ? 3 : 10;

function randomProbeKey(): [number, number] {
  const bytes = new Uint32Array(2);
  for (;;) {
    crypto.getRandomValues(bytes);
    // Keep both integers in [1, 2^31 - 1] so int4 and pg_locks oid values match identically.
    const classId = (bytes[0]! & 0x7fffffff) || 1;
    const objId = (bytes[1]! & 0x7fffffff) || 1;
    if (classId !== POSTGRES_LOCK_NAMESPACE) return [classId, objId];
  }
}

/**
 * Sent as a startup parameter of the lease connection. PostgreSQL applies it to the session. A pooler in front of it
 * either refuses the connection or drops the parameter, in every pool mode and however busy its pool is.
 */
const LEASE_SESSION_SETTING = "bosun.lease_session";

const notDirect = () => new PostgresLeaseConfigError(
  "lease_not_direct",
  "PostgreSQL lease connection must connect directly to PostgreSQL, not through a pooler",
);

async function verifyDirectSameDatabaseLease(
  session: Awaited<ReturnType<SQL["reserve"]>>,
  sessionToken: string,
  businessUrl: string,
  shared: boolean,
  isClosed: () => boolean,
): Promise<number> {
  // Before anything is locked: a lock taken through a pooler would stay behind on one of its connections.
  const [direct] = await session<{ token: string | null }[]>`SELECT current_setting(${LEASE_SESSION_SETTING}, true) AS token`;
  if (isClosed()) throw new PostgresLeaseLostError();
  if (direct?.token !== sessionToken) throw notDirect();
  const [probeClassId, probeObjId] = randomProbeKey();
  const [leaseRow] = await session<{
    acquired: boolean;
    pid: number;
    db: string;
    db_oid: string;
    in_recovery: boolean;
  }[]>`
    SELECT
      pg_try_advisory_lock(${probeClassId}, ${probeObjId}) AS acquired,
      pg_backend_pid() AS pid,
      current_database() AS db,
      (SELECT oid FROM pg_database WHERE datname = current_database())::text AS db_oid,
      pg_is_in_recovery() AS in_recovery
  `;
  if (isClosed()) throw new PostgresLeaseLostError();
  if (leaseRow?.in_recovery !== false) {
    throw new PostgresLeaseConfigError(
      "lease_in_recovery",
      "PostgreSQL lease connection must target the writable primary database, not a replica in recovery",
    );
  }
  if (!leaseRow?.acquired) {
    throw new PostgresLeaseConfigError(
      "lease_not_direct",
      "PostgreSQL lease connection failed to acquire a session advisory verification lock",
    );
  }

  const leasePid = Number(leaseRow.pid);
  const leaseDb = leaseRow.db;
  const leaseDbOid = leaseRow.db_oid;
  const timeout = leaseConnectionTimeout(shared);
  let verified = false;
  try {
    // Verify the business URL targets the exact same PostgreSQL instance and database
    // by confirming it is mutually excluded by—and observes—the idle session probe lock.
    const businessClient = new SQL({
      url: businessUrl,
      adapter: "postgres",
      max: 1,
      idleTimeout: 0,
      maxLifetime: 0,
      connectionTimeout: timeout,
      prepare: false,
    });
    try {
      await businessClient.begin("ISOLATION LEVEL READ COMMITTED READ ONLY", async bizTx => {
        const [bizRow] = await bizTx<{
          pid: number;
          db: string;
          db_oid: string;
          in_recovery: boolean;
          probe_acquired: boolean;
          lease_visible: boolean;
        }[]>`
          SELECT
            pg_backend_pid() AS pid,
            current_database() AS db,
            (SELECT oid FROM pg_database WHERE datname = current_database())::text AS db_oid,
            pg_is_in_recovery() AS in_recovery,
            pg_try_advisory_xact_lock(${probeClassId}, ${probeObjId}) AS probe_acquired,
            EXISTS (
              SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory'
                AND pid = ${leasePid}
                AND classid = ${probeClassId}
                AND objid = ${probeObjId}
                AND objsubid = 2
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                AND granted
                AND virtualtransaction LIKE '%/0'
            ) AS lease_visible
        `;
        if (isClosed()) throw new PostgresLeaseLostError();
        if (!bizRow || bizRow.in_recovery !== false) {
          throw new PostgresLeaseConfigError(
            "lease_in_recovery",
            "PostgreSQL database connection must target the writable primary database, not a replica in recovery",
          );
        }
        if (Number(bizRow.pid) === leasePid) {
          throw new PostgresLeaseConfigError(
            "lease_not_direct",
            "PostgreSQL lease connection must connect directly to PostgreSQL, not share a transaction pooler backend",
          );
        }
        if (bizRow.db !== leaseDb || bizRow.db_oid !== leaseDbOid || bizRow.probe_acquired || !bizRow.lease_visible) {
          throw new PostgresLeaseConfigError(
            "lease_database_mismatch",
            "PostgreSQL lease connection must target the same PostgreSQL database as BOSUN_API_DATABASE_URL_FILE",
          );
        }
      });
    } finally {
      await businessClient.close({ timeout: 0 }).catch(() => {});
    }

    verified = true;
    return leasePid;
  } finally {
    let unlockError: unknown;
    let unlocked = false;
    try {
      const [unlockRow] = await session<{ unlocked: boolean }[]>`
        SELECT pg_advisory_unlock(${probeClassId}, ${probeObjId}) AS unlocked
      `;
      unlocked = unlockRow?.unlocked === true;
    } catch (error) {
      unlockError = error;
    }
    if (verified) {
      if (isClosed()) throw new PostgresLeaseLostError();
      if (unlockError !== undefined) throw unlockError;
      if (!unlocked) {
        throw new PostgresLeaseConfigError(
          "lease_not_direct",
          "PostgreSQL lease connection did not retain its session advisory lock across verification",
        );
      }
    }
  }
}

/** Checks that may wait for an answer at the same time. The oldest gives way to a new one. */
const MAX_BUSINESS_CHECKS = 3;

/**
 * Finds out when the business connection leads to another server than the lease, for example because PgBouncer was
 * paused, pointed at a promoted standby and resumed while the old primary still runs. The lease then excludes nobody.
 * Only an answer counts. While the pooler is paused or away nothing is written either. A check without an answer can
 * hang on a dead connection while new ones already reach another server, so the next one opens its own connection.
 */
function watchBusinessDatabase(businessUrl: string, leasePid: number, leaseServer: string, mode: string, onDiverged: () => void) {
  let idle: SQL | undefined;
  const waiting = new Set<SQL>();
  let stopped = false;
  const drop = (client: SQL) => client.close({ timeout: 0 }).catch(() => {});
  return {
    check() {
      if (stopped) return;
      if (waiting.size >= MAX_BUSINESS_CHECKS) {
        const [oldest] = waiting;
        waiting.delete(oldest!);
        void drop(oldest!);
      }
      const client = idle ?? new SQL({
        url: businessUrl, adapter: "postgres", max: 1, idleTimeout: 0, maxLifetime: 0, connectionTimeout: 10, prepare: false,
      });
      idle = undefined;
      waiting.add(client);
      void client<{ same: boolean }[]>`SELECT extract(epoch FROM pg_postmaster_start_time())::text = ${leaseServer} AND EXISTS (
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = ${leasePid}
          AND classid = 1819504042 AND objid = 2 AND objsubid = 2
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND mode = ${mode} AND granted
      ) AS same`.then(([row]) => {
        if (!waiting.delete(client)) return;
        if (idle) void drop(client);
        else idle = client;
        if (row?.same === false) onDiverged();
      }, () => {
        if (waiting.delete(client)) void drop(client);
      });
    },
    /** Does not wait: Bun 1.4.3 never finishes closing a connection whose query hangs, and the lease has to be released. */
    stop() {
      stopped = true;
      const clients = [...waiting, ...(idle ? [idle] : [])];
      waiting.clear();
      idle = undefined;
      for (const client of clients) void drop(client);
    },
  };
}

async function acquireDirectPostgresRelayLease(
  url: string,
  onLost: () => void,
  initialize: ((tx: TransactionSQL) => Promise<void>) | undefined,
  heartbeatIntervalMs: number,
  heartbeatTimeoutMs: number,
  shared: boolean,
  verifyAgainstUrl?: string,
): Promise<() => Promise<void>> {
  let closed = false;
  let protectedStartup = false;
  let serving = false;
  let reserved: Awaited<ReturnType<SQL["reserve"]>> | undefined;
  let closing: Promise<void> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let business: ReturnType<typeof watchBusinessDatabase> | undefined;
  const lost = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(deadline);
    if (protectedStartup) onLost();
  };
  const sessionToken = crypto.randomUUID();
  const client = new SQL({
    url, adapter: "postgres", max: 1, idleTimeout: 0, maxLifetime: 0,
    connectionTimeout: leaseConnectionTimeout(shared),
    ...(verifyAgainstUrl !== undefined && { prepare: false, connection: { [LEASE_SESSION_SETTING]: sessionToken } }),
    onclose: lost,
  });
  const close = () => {
    if (closing) return closing;
    const release = !closed && serving ? reserved : undefined;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(deadline);
    closing = (async () => {
      // Closing Bun's connection can return before PostgreSQL processes its
      // disconnect. Confirm normal handoff with an explicit unlock first.
      const timeout = release && setTimeout(() => { void client.close({ timeout: 0 }).catch(() => {}); }, LEASE_CLOSE_TIMEOUT_MS);
      try {
        if (release) await (shared ? release`SELECT pg_advisory_unlock_shared(1819504042, 2)`
          : release`SELECT pg_advisory_unlock(1819504042, 2)`);
      } finally {
        clearTimeout(timeout);
        business?.stop();
        reserved?.release();
        reserved = undefined;
        await client.close({ timeout: 0 });
      }
    })();
    return closing;
  };
  try {
    const session = await client.reserve().catch((error: unknown) => {
      // PgBouncer: "unsupported startup parameter". PostgreSQL accepts any name with a dot.
      if (verifyAgainstUrl !== undefined && error instanceof SQL.PostgresError && error.errno === "08P01") throw notDirect();
      throw error;
    });
    reserved = session;
    const expectedPid = verifyAgainstUrl !== undefined
      ? await verifyDirectSameDatabaseLease(session, sessionToken, verifyAgainstUrl, shared, () => closed)
      : undefined;
    let leasePid: number | undefined = expectedPid;
    await session.begin(async tx => {
      const acquired = await tryPostgresStartupGuard(tx, shared);
      if (closed || !acquired) throw new PostgresLeaseHeldError();
      protectedStartup = true;
      // This transaction is idle while other connections migrate, which can take longer than the server allows.
      await tx`SELECT set_config(name, '0', true) FROM pg_settings
        WHERE name IN ('idle_in_transaction_session_timeout', 'transaction_timeout')`;
      await initialize?.(tx);
      if (closed) throw new PostgresLeaseLostError();
      // The transaction and session locks can overlap on the same PostgreSQL
      // backend. COMMIT drops only the startup guard, leaving no takeover gap.
      const [owner] = shared
        ? await tx<{ acquired: boolean; pid: number }[]>`SELECT pg_try_advisory_lock_shared(1819504042, 2) AS acquired, pg_backend_pid() AS pid`
        : await tx<{ acquired: boolean; pid: number }[]>`SELECT pg_try_advisory_lock(1819504042, 2) AS acquired, pg_backend_pid() AS pid`;
      if (closed || !owner?.acquired) throw new Error("PostgreSQL serving lease was not acquired");
      const pid = Number(owner.pid);
      if (expectedPid !== undefined && pid !== expectedPid) {
        throw new PostgresLeaseConfigError(
          "lease_not_direct",
          "PostgreSQL lease connection changed backend session during startup",
        );
      }
      leasePid = pid;
    });
    if (closed) throw new PostgresLeaseLostError();
    serving = true;
    const expectedMode = shared ? "ShareLock" : "ExclusiveLock";
    if (verifyAgainstUrl !== undefined) {
      const [server] = await session<{ started: string }[]>`SELECT extract(epoch FROM pg_postmaster_start_time())::text AS started`;
      if (closed || !server) throw new PostgresLeaseLostError();
      business = watchBusinessDatabase(verifyAgainstUrl, leasePid!, server.started, expectedMode, lost);
    }
    heartbeat = setInterval(() => {
      business?.check();
      if (deadline !== undefined) return;
      deadline = setTimeout(lost, heartbeatTimeoutMs);
      void session<{ held: boolean }[]>`SELECT pg_backend_pid() = ${leasePid!} AND EXISTS (
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
          AND classid = 1819504042 AND objid = 2 AND objsubid = 2
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND mode = ${expectedMode} AND granted
      ) AS held`.then(([owner]) => {
        if (!owner?.held) { lost(); return; }
        clearTimeout(deadline);
        deadline = undefined;
      }, lost);
    }, heartbeatIntervalMs);
    heartbeat.unref();
    return close;
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

async function acquireTransactionPostgresRelayLease(
  url: string,
  onLost: () => void,
  initialize: ((tx: TransactionSQL) => Promise<void>) | undefined,
  heartbeatIntervalMs: number,
  heartbeatTimeoutMs: number,
  shared: boolean,
): Promise<() => Promise<void>> {
  let closed = false;
  let protectedStartup = false;
  let leaseHeld = false;
  let leaseTx: TransactionSQL | undefined;
  let leaseRun: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let activeCheck: Promise<void> | undefined;

  const leaseStarted = Promise.withResolvers<void>();
  const releaseLease = Promise.withResolvers<void>();
  let settledStart = false;
  const resolveStart = () => {
    if (settledStart) return;
    settledStart = true;
    leaseStarted.resolve();
  };
  const rejectStart = (error: unknown) => {
    if (settledStart) return;
    settledStart = true;
    leaseStarted.reject(error);
  };

  let client!: SQL;
  const lost = () => {
    if (closed) return;
    closed = true;
    leaseHeld = false;
    clearInterval(heartbeat);
    clearTimeout(deadline);
    deadline = undefined;
    releaseLease.resolve();
    rejectStart(new PostgresLeaseLostError());
    if (protectedStartup) onLost();
    void client.close({ timeout: 0 }).catch(() => {});
  };

  client = new SQL({
    url,
    adapter: "postgres",
    max: 1,
    idleTimeout: 0,
    maxLifetime: 0,
    connectionTimeout: leaseConnectionTimeout(shared),
    prepare: false,
    onclose: lost,
  });

  // Verify the dedicated READ COMMITTED READ ONLY transaction still owns the
  // transaction-scoped advisory leadership lock (virtualtransaction NOT LIKE '%/0',
  // never a session lock) and has no assigned XID. Simple query protocol pops the
  // statement snapshot on completion so backend_xmin remains NULL between checks.
  const checkLeaseHeld = async (): Promise<boolean> => {
    if (closed || !leaseTx || !leaseHeld) return false;
    const tx = leaseTx;
    const [owner] = await tx<{ held: boolean; no_xid: boolean }[]>`SELECT EXISTS (
      SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
        AND classid = 1819504042 AND objid = 2 AND objsubid = 2 AND granted
        AND virtualtransaction NOT LIKE '%/0'
    ) AS held, pg_current_xact_id_if_assigned() IS NULL AS no_xid`.simple();
    return owner?.held === true && owner?.no_xid === true;
  };

  const close = () => {
    if (closing) return closing;
    const hadLease = !closed && leaseHeld;
    closed = true;
    leaseHeld = false;
    clearInterval(heartbeat);
    clearTimeout(deadline);
    deadline = undefined;
    closing = (async () => {
      // Ending the dedicated READ ONLY transaction releases the xact advisory
      // lock immediately on COMMIT before close() resolves.
      const timeout = hadLease
        ? setTimeout(() => { void client.close({ timeout: 0 }).catch(() => {}); }, LEASE_CLOSE_TIMEOUT_MS)
        : undefined;
      try {
        if (activeCheck) await activeCheck.catch(() => {});
        releaseLease.resolve();
        if (hadLease && leaseRun) await leaseRun.catch(() => {});
      } finally {
        clearTimeout(timeout);
        leaseTx = undefined;
        await client.close({ timeout: 0 });
      }
    })();
    return closing;
  };

  try {
    // Dedicated READ COMMITTED READ ONLY transaction holds leadership lock
    // (1819504042, 2), distinct from migration lock (1819504042, 1) and
    // mutually exclusive with direct mode's startup/serving lock (1819504042, 2).
    leaseRun = client.begin("ISOLATION LEVEL READ COMMITTED READ ONLY", async tx => {
      const [guard] = shared
        ? await tx<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock_shared(1819504042, 2) AS acquired`.simple()
        : await tx<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(1819504042, 2) AS acquired`.simple();
      if (closed || !guard?.acquired) throw new PostgresLeaseHeldError();
      leaseTx = tx;
      leaseHeld = true;
      protectedStartup = true;
      resolveStart();
      await releaseLease.promise;
    });
    void leaseRun.then(
      () => {
        if (!closed) lost();
      },
      error => {
        rejectStart(error);
        if (!closed) lost();
      },
    );

    await leaseStarted.promise;
    if (closed) throw new PostgresLeaseLostError();

    if (initialize) {
      // Keep startup migrations and restoration writes completely out of the
      // dedicated lease transaction so the lease holds no writes, XID, or
      // long-lived snapshot, and startup writes commit in their own short tx.
      const initClient = new SQL({
        url,
        adapter: "postgres",
        max: 1,
        idleTimeout: 0,
        connectionTimeout: 10,
        prepare: false,
      });
      try {
        await initClient.begin(async initTx => {
          await initialize(initTx);
          if (closed) throw new PostgresLeaseLostError();
          let stillHeld = false;
          const check = checkLeaseHeld();
          activeCheck = check.then(() => {}, () => {});
          let checkTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            stillHeld = await Promise.race([
              check,
              new Promise<never>((_, reject) => {
                checkTimer = setTimeout(
                  () => reject(new Error("PostgreSQL startup guard check timed out")),
                  heartbeatTimeoutMs,
                );
              }),
            ]);
          } catch {
            lost();
            throw new PostgresLeaseLostError();
          } finally {
            clearTimeout(checkTimer);
            activeCheck = undefined;
          }
          if (closed || !stillHeld) {
            lost();
            throw new PostgresLeaseLostError();
          }
        });
      } finally {
        await initClient.close({ timeout: 0 }).catch(() => {});
      }
    }

    if (closed) throw new PostgresLeaseLostError();

    heartbeat = setInterval(() => {
      if (closed || deadline !== undefined || activeCheck !== undefined) return;
      deadline = setTimeout(lost, heartbeatTimeoutMs);
      const runCheck = checkLeaseHeld().then(held => {
        if (closed) return;
        if (!held) { lost(); return; }
        clearTimeout(deadline);
        deadline = undefined;
      }, () => {
        lost();
      }).finally(() => {
        if (activeCheck === runCheck) activeCheck = undefined;
      });
      activeCheck = runCheck;
    }, heartbeatIntervalMs);
    heartbeat.unref();
    return close;
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

/**
 * Brings the schema up to date. Replicas can call this at the same time, and while others serve.
 *
 * A database can be ahead of this release: during a rolling update a replica of the old release can restart after the
 * new one has migrated, and a rollback starts the old release on the new schema. Later migrations are therefore
 * accepted, which obliges every migration to keep the previous release working. See docs/high-availability.md.
 */
export async function migratePostgres(client: SQL, folder = migrationsFolder): Promise<void> {
  const migrations = readMigrationFiles({ migrationsFolder: folder });
  await client.begin(async tx => {
    // Run the Drizzle journal and every unapplied statement within the lock's transaction.
    await tx`SELECT pg_advisory_xact_lock(${POSTGRES_LOCK_NAMESPACE}, ${POSTGRES_MIGRATION_LOCK_KEY})`;
    await tx`CREATE TABLE IF NOT EXISTS bosun_relay_migrations (
      version bigint PRIMARY KEY, hash text NOT NULL
    )`;
    const applied = await tx<{ version: string; hash: string }[]>`SELECT version, hash FROM bosun_relay_migrations`;
    const expected = new Map(migrations.map(migration => [String(migration.folderMillis), migration.hash]));
    const latest = Math.max(...migrations.map(migration => migration.folderMillis));
    for (const { version, hash } of applied) {
      const known = expected.get(String(version));
      if (known === undefined ? Number(version) <= latest : known !== hash) throw new Error("Incompatible PostgreSQL migration history");
    }
    const completed = new Set(applied.map(row => String(row.version)));
    // Other replicas may be serving. A statement that waits for a table lock would block all of their queries behind it.
    if (applied.length) await tx`SET LOCAL lock_timeout = '5s'`;
    for (const migration of migrations) {
      if (completed.has(String(migration.folderMillis))) continue;
      for (const statement of migration.sql) {
        if (statement.trim()) await tx.unsafe(statement);
      }
      await tx`INSERT INTO bosun_relay_migrations (version, hash) VALUES (${migration.folderMillis}, ${migration.hash})`;
    }
  });
}

export { POSTGRES_LOCK_NAMESPACE, POSTGRES_MIGRATION_LOCK_KEY, POSTGRES_RELAY_LEASE_LOCK_KEY };
