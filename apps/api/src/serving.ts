import type { SQL } from "bun";
import { DrizzleQueryError, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { POSTGRES_LOCK_NAMESPACE, POSTGRES_SERVING_LOCK_KEY } from "./postgres.ts";

/** The owner that every replica which coordinates through Redis writes. */
export const REPLICAS_OWNER = "replicas";
/** The last API stopped in an orderly way. */
const NOBODY = "";

const CLAIM_LOCK_TIMEOUT = "500ms";
const CLAIM_PATIENCE_MS = 5_000;
const RELEASE_TIMEOUT_MS = 2_000;

/** SQLSTATEs that `bosun_assert_serving` raises. */
const TAKEN_OVER = "BS001";
const LOCKED = "BS002";

const sqlState = (error: unknown): string | undefined => {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  return cause instanceof Error && "errno" in cause && typeof cause.errno === "string" ? cause.errno : undefined;
};

/** True if a write was refused because another API serves this database now. */
export function isNotServing(error: unknown): boolean {
  const state = sqlState(error);
  return state === TAKEN_OVER || state === LOCKED;
}

/**
 * Which API serves this database. Without Redis, device lists, turn order and live delivery are kept in the memory of
 * one process, so only one may work at a time, also while a deployment runs the old and the new one side by side.
 *
 * The answer is a row in PostgreSQL that is written once, when an API takes over. Nothing is renewed and no connection
 * or transaction stays open. Each write transaction checks the row under a shared lock that ends with it. Writes do not
 * wait for each other. A takeover waits for the ones under way, and every later one of the previous API is refused.
 */
export class PostgresServing {
  /** The process that PostgreSQL ran in at the last check. */
  private server: string | undefined;

  constructor(private readonly client: SQL, readonly owner: string = crypto.randomUUID()) {}

  private get replicas(): boolean { return this.owner === REPLICAS_OWNER; }

  /**
   * Takes over. With `vacant`, only if nobody else serves or did when it ended. False if that is not the case, or while
   * something holds the lock for longer than a write: a release before this one, an import or an export.
   */
  async claim({ vacant = false }: { vacant?: boolean } = {}): Promise<boolean> {
    // Looks before it asks for the lock, which the writes of the API that works would wait behind.
    if (vacant && ![undefined, NOBODY, this.owner].includes(await this.current())) return false;
    const deadline = performance.now() + (vacant ? 0 : CLAIM_PATIENCE_MS);
    for (;;) {
      try {
        if (this.replicas && await this.join()) return true;
        return await this.take(vacant);
      } catch (error) {
        if (sqlState(error) !== "55P03") throw error;
        if (performance.now() >= deadline) return false;
        await Bun.sleep(100);
      }
    }
  }

  /** Replicas of a release before this one hold the lock shared for their whole life, so this must not need it alone. */
  private join(): Promise<boolean> {
    return this.client.begin(async tx => {
      await tx`SELECT set_config('lock_timeout', ${CLAIM_LOCK_TIMEOUT}, true)`;
      await tx`SELECT pg_advisory_xact_lock_shared(${POSTGRES_LOCK_NAMESPACE}::int, ${POSTGRES_SERVING_LOCK_KEY}::int)`;
      await tx`INSERT INTO relay_serving (singleton, owner) VALUES (true, ${this.owner}) ON CONFLICT DO NOTHING`;
      const [row] = await tx<{ owner: string }[]>`SELECT owner FROM relay_serving`;
      return row?.owner === this.owner;
    });
  }

  private take(vacant: boolean): Promise<boolean> {
    return this.client.begin(async tx => {
      await tx`SELECT set_config('lock_timeout', ${CLAIM_LOCK_TIMEOUT}, true)`;
      await tx`SELECT pg_advisory_xact_lock(${POSTGRES_LOCK_NAMESPACE}::int, ${POSTGRES_SERVING_LOCK_KEY}::int)`;
      const [row] = await tx`INSERT INTO relay_serving (singleton, owner) VALUES (true, ${this.owner})
        ON CONFLICT (singleton) DO UPDATE SET owner = excluded.owner, since = now()
        WHERE NOT ${vacant}::boolean OR relay_serving.owner IN (${NOBODY}, excluded.owner)
        RETURNING owner`;
      return row !== undefined;
    });
  }

  /**
   * One short query. `restarted` tells that PostgreSQL is another process than at the last check, for example a promoted
   * standby, so what this process remembers can be ahead of the database. Throws when there is no answer.
   */
  async check(): Promise<"serving" | "restarted" | "lost"> {
    try {
      const [row] = await this.client<{ server: string }[]>`SELECT extract(epoch FROM pg_postmaster_start_time())::text AS server
        WHERE bosun_assert_serving(${this.owner})`;
      const before = this.server;
      this.server = row!.server;
      return before === undefined || before === this.server ? "serving" : "restarted";
    } catch (error) {
      if (isNotServing(error)) return "lost";
      throw error;
    }
  }

  private async current(): Promise<string | undefined> {
    const [row] = await this.client<{ owner: string }[]>`SELECT owner FROM relay_serving`;
    return row?.owner;
  }

  async vacant(): Promise<boolean> {
    return await this.current() === NOBODY;
  }

  /** Lets another API take over at once. It does nothing if one already has. */
  async release(): Promise<void> {
    await Promise.race([
      this.client`UPDATE relay_serving SET owner = ${NOBODY}, since = now() WHERE owner = ${this.owner}`,
      Bun.sleep(RELEASE_TIMEOUT_MS),
    ]);
  }

  /** Makes every transaction of `db` fail unless this API serves. `before` runs first. */
  guard(db: BunSQLDatabase, before?: () => void): void {
    const begin = db.transaction.bind(db);
    db.transaction = (run, config) => {
      before?.();
      return begin(async tx => {
        // Sent together with the first statement of `run`, which saves a round trip. PostgreSQL works in order: when the
        // check fails, every statement after it fails too, and nothing commits.
        const checked = tx.execute(sql`SELECT bosun_assert_serving(${this.owner})`).then(() => {});
        checked.catch(() => {});
        try {
          return await run(tx);
        } finally {
          await checked;
        }
      }, config);
    };
  }
}

/** For tools that need the database for themselves. They hold the lock alone in `tx`. */
export async function requireStoppedApi(tx: SQL | Bun.TransactionSQL): Promise<boolean> {
  const [guard] = await tx<{ acquired: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(${POSTGRES_LOCK_NAMESPACE}::int, ${POSTGRES_SERVING_LOCK_KEY}::int) AS acquired`;
  if (!guard?.acquired) return false;
  const [table] = await tx<{ present: boolean }[]>`SELECT to_regclass('relay_serving') IS NOT NULL AS present`;
  if (!table?.present) return true;
  const [row] = await tx<{ owner: string }[]>`SELECT owner FROM relay_serving`;
  return row === undefined || row.owner === NOBODY;
}
