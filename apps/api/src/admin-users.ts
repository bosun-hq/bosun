import { sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { adminUserStatuses, type AdminUser, type AdminUsers, type AdminUserStatus } from "./admin-page.ts";
import { BANNED } from "./pg-account-db.ts";
import type { PgStore } from "./pg-store.ts";
import { Store } from "./store.ts";

const MAX_PER_PAGE = 100;

interface Query {
  page: number;
  perPage: number;
  search: string;
  status: AdminUserStatus[];
  from?: number;
  to?: number;
  sort: "createdAt" | "email";
  desc: boolean;
}

/** Undefined for a query that the admin page would not send. */
export function parseUsersQuery(params: URLSearchParams): Query | undefined {
  const number = (name: string, fallback?: number) => {
    const raw = params.get(name);
    return raw === null ? fallback : /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  };
  const page = number("page", 1)!, perPage = number("perPage", 20)!, from = number("from"), to = number("to");
  const search = (params.get("search") ?? "").trim().toLowerCase();
  const status = (params.get("status") ?? "").split(",").filter(Boolean);
  const sort = params.get("sort") ?? "createdAt";
  if (!(page >= 1 && page <= 1e6) || !(perPage >= 1 && perPage <= MAX_PER_PAGE) || Number.isNaN(from) || Number.isNaN(to) || search.length > 254 ||
      !status.every((value): value is AdminUserStatus => (adminUserStatuses as readonly string[]).includes(value)) ||
      (sort !== "createdAt" && sort !== "email")) return;
  return {
    page, perPage, search, status, sort, desc: params.get("order") !== "asc",
    ...(from !== undefined && { from }), ...(to !== undefined && { to }),
  };
}

/** Everyone who signed in, and the invited who have not. */
export async function adminUsers(store: Store | PgStore, query: Query): Promise<AdminUsers> {
  const run = async <T>(statement: SQL) =>
    (store instanceof Store ? drizzle(store.db).all(statement) : [...await store.db.execute(statement)]) as T[];
  // SQLite holds ISO dates as text, and PostgreSQL timestamps.
  const created = store instanceof Store
    ? sql`CAST(strftime('%s', u."createdAt") AS INTEGER) * 1000`
    : sql`CAST(floor(extract(epoch FROM u."createdAt")) AS BIGINT) * 1000`;
  const people = sql`(
    SELECT u.email AS email, CASE WHEN r."accountId" LIKE ${BANNED + "%"} THEN NULL ELSE r."accountId" END AS account, CASE WHEN a."userId" IS NULL THEN 0 ELSE 1 END AS admin,
      CASE WHEN r."accountId" IS NULL THEN 'signed_in' WHEN r.disabled = 0 THEN 'active' ELSE 'banned' END AS status,
      ${created} AS created
    FROM "user" u LEFT JOIN relay_accounts r ON r."userId" = u.id LEFT JOIN relay_admin a ON a."userId" = u.id
    UNION ALL
    SELECT i.email, NULL, 0, 'invited', NULL FROM relay_invites i
    WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE lower(u.email) = i.email)
  ) people`;
  const conditions = [sql`1 = 1`];
  if (query.search) {
    const pattern = `%${query.search.replace(/[\\%_]/g, "\\$&")}%`;
    conditions.push(sql`(lower(email) LIKE ${pattern} ESCAPE '\\' OR lower(account) LIKE ${pattern} ESCAPE '\\')`);
  }
  if (query.status.length) conditions.push(sql`status IN (${sql.join(query.status.map(value => sql`${value}`), sql`, `)})`);
  if (query.from !== undefined) conditions.push(sql`created >= ${query.from}`);
  if (query.to !== undefined) conditions.push(sql`created < ${query.to}`);
  const where = sql.join(conditions, sql` AND `);
  const direction = query.desc ? sql`DESC` : sql`ASC`;
  // An invitation has no date. It counts as newer than every sign-in, in both databases.
  const order = query.sort === "email" ? sql`lower(email) ${direction}`
    : sql`CASE WHEN created IS NULL THEN 1 ELSE 0 END ${direction}, created ${direction}, email`;
  const [count] = await run<{ total: number | string }>(sql`SELECT count(*) AS total FROM ${people} WHERE ${where}`);
  const rows = await run<{ email: string; account: string | null; admin: number; status: AdminUserStatus; created: number | string | null }>(
    sql`SELECT * FROM ${people} WHERE ${where} ORDER BY ${order} LIMIT ${query.perPage} OFFSET ${(query.page - 1) * query.perPage}`);
  return {
    total: Number(count!.total),
    users: rows.map(({ email, account, admin, status, created }): AdminUser =>
      ({ email, account, admin: Number(admin) === 1, status, createdAt: created === null ? null : Number(created) })),
  };
}
