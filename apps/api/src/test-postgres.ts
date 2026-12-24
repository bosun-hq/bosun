import { drizzle } from "drizzle-orm/bun-sql";
import { PgStore } from "./pg-store.ts";
import { createPostgres, migratePostgres } from "./postgres.ts";

export const testPostgresUrl = Bun.env.BOSUN_TEST_POSTGRES_URL;

/** Each test owns a database. Keeping the admin URL separate lets tests restart with a fresh pool. */
export async function testPostgresDatabase(url: string, template?: URL) {
  const name = `bosun_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = createPostgres(url);
  try {
    const source = template?.pathname.slice(1);
    if (template && (template.host !== new URL(url).host || !source || !/^bosun_test_[a-f0-9]{32}$/.test(source))) {
      throw new Error("The template must be an isolated PostgreSQL test database");
    }
    await admin.unsafe(`CREATE DATABASE "${name}"${source ? ` TEMPLATE "${source}"` : ""}`);
    const isolated = new URL(url);
    isolated.pathname = `/${name}`;
    return {
      url: isolated.href,
      async close() {
        try { await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`); }
        finally { await admin.close(); }
      },
    };
  } catch (error) {
    await admin.close();
    throw error;
  }
}

export async function testPostgresStore(url: string) {
  const client = createPostgres(url);
  try {
    await migratePostgres(client);
    return new PgStore(drizzle(client), () => client.close());
  } catch (error) {
    await client.close();
    throw error;
  }
}
