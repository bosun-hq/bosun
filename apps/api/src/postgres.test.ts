import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DIRECT_POSTGRES_POOL_MAX, MAX_POSTGRES_POOL_MAX, MIN_POSTGRES_POOL_MAX, parsePostgresPoolMax, parsePostgresPoolMode,
  postgresClientConfig, resolvePostgresPoolMax, TRANSACTION_POSTGRES_POOL_MAX,
} from "./postgres.ts";

test("parsePostgresPoolMode defaults to direct and fails closed on unknown values", () => {
  expect(parsePostgresPoolMode(undefined)).toBe("direct");
  expect(parsePostgresPoolMode("")).toBe("direct");
  expect(parsePostgresPoolMode("   ")).toBe("direct");
  expect(parsePostgresPoolMode("direct")).toBe("direct");
  expect(parsePostgresPoolMode(" direct ")).toBe("direct");
  expect(parsePostgresPoolMode("transaction")).toBe("transaction");
  expect(parsePostgresPoolMode(" transaction ")).toBe("transaction");

  for (const invalid of ["session", "pooled", "pgbouncer", "DIRECT", "TRANSACTION", "1", "true", "statement"]) {
    expect(() => parsePostgresPoolMode(invalid)).toThrow("BOSUN_API_PG_POOL_MODE must be direct or transaction");
  }
});

test("postgresClientConfig preserves direct defaults and bounds transaction pool settings", () => {
  const url = "postgres://bosun:secret@127.0.0.1:5432/bosun";
  expect(postgresClientConfig(url)).toEqual({
    url,
    adapter: "postgres",
    max: DIRECT_POSTGRES_POOL_MAX,
    idleTimeout: 30,
    connectionTimeout: 10,
  });
  expect(postgresClientConfig(url, { poolMode: "direct" })).toEqual({
    url,
    adapter: "postgres",
    max: 10,
    idleTimeout: 30,
    connectionTimeout: 10,
  });
  expect(postgresClientConfig(url, { poolMode: "transaction" })).toEqual({
    url,
    adapter: "postgres",
    max: TRANSACTION_POSTGRES_POOL_MAX,
    idleTimeout: 30,
    connectionTimeout: 10,
    prepare: false,
  });
  expect(postgresClientConfig(url, { poolMode: "transaction", max: 4 })).toEqual({
    url,
    adapter: "postgres",
    max: 4,
    idleTimeout: 30,
    connectionTimeout: 10,
    prepare: false,
  });

  expect(parsePostgresPoolMax(undefined, "direct")).toBe(DIRECT_POSTGRES_POOL_MAX);
  expect(parsePostgresPoolMax("", "transaction")).toBe(TRANSACTION_POSTGRES_POOL_MAX);
  expect(parsePostgresPoolMax(" 8 ", "transaction")).toBe(8);
  expect(resolvePostgresPoolMax("transaction", MIN_POSTGRES_POOL_MAX)).toBe(MIN_POSTGRES_POOL_MAX);
  expect(resolvePostgresPoolMax("transaction", MAX_POSTGRES_POOL_MAX)).toBe(MAX_POSTGRES_POOL_MAX);

  for (const badMax of [0, -1, 1.5, Number.NaN, MAX_POSTGRES_POOL_MAX + 1]) {
    expect(() => resolvePostgresPoolMax("transaction", badMax)).toThrow("PostgreSQL pool max");
    expect(() => postgresClientConfig(url, { poolMode: "transaction", max: badMax })).toThrow("PostgreSQL pool max");
  }
  for (const badRaw of ["0", "-5", "21", "10.5", "abc", "1e2"]) {
    expect(() => parsePostgresPoolMax(badRaw, "transaction")).toThrow("BOSUN_API_PG_POOL_MAX");
  }
  expect(() => postgresClientConfig(url, { poolMode: "session" as never })).toThrow("BOSUN_API_PG_POOL_MODE");
});

test("main.ts fails closed on an invalid BOSUN_API_PG_POOL_MODE or BOSUN_API_PG_POOL_MAX", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-pg-mode-env-"));
  const tokenFile = join(dir, "dev-token");
  const start = (env: Record<string, string>) => Bun.spawnSync([process.execPath, "src/main.ts"], {
    cwd: import.meta.dir + "/..",
    env: { BOSUN_SHARED_TOKEN_RELAY: "1", BOSUN_API_DEV_TOKEN_FILE: tokenFile, PORT: "0", ...env },
  });
  try {
    await Bun.write(tokenFile, "synthetic-token");
    const badMode = start({ BOSUN_API_PG_POOL_MODE: "session" });
    expect(badMode.exitCode).not.toBe(0);
    expect(badMode.stderr.toString()).toContain("BOSUN_API_PG_POOL_MODE must be direct or transaction");
    const badMax = start({ BOSUN_API_PG_POOL_MODE: "transaction", BOSUN_API_PG_POOL_MAX: "99" });
    expect(badMax.exitCode).not.toBe(0);
    expect(badMax.stderr.toString()).toContain("BOSUN_API_PG_POOL_MAX");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
