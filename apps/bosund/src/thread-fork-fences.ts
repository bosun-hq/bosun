// The two local fences of thread fork (protocol §8.8). Each is a table of writer-local state that an older release
// would misread, so it must refuse to open the store while a row exists.
import type { Database } from "bun:sqlite";
import type { LocalFence } from "./local-fences.ts";
import { threadForkEnabled } from "./thread-fork-switch.ts";

const hasRow = (table: string) => (db: Database) => !!db.query(`SELECT 1 FROM ${table} LIMIT 1`).get();

export const THREAD_FORK_FENCES: readonly LocalFence[] = [
  {
    // One row per unresolved prepared fork; the sealed intent is in `thread_prepare.intent.fork`. An older release
    // would finish that preparation as a plain `thread_create`, without lineage, excerpt or revalidation.
    name: "thread_fork_prepared",
    tables: ["thread_fork_prepare"],
    schema: db => db.run("CREATE TABLE IF NOT EXISTS thread_fork_prepare (thread TEXT PRIMARY KEY) STRICT, WITHOUT ROWID"),
    holds: hasRow("thread_fork_prepare"),
    enabled: threadForkEnabled,
    remedy: "Start a build that knows it, with network access, and let the fork finish or be rejected.",
  },
  {
    // The excerpt a fork has not yet delivered, or cannot prove it delivered. An older release would send the first
    // message without it, or abandon an uncertain attempt without the person's choice.
    name: "thread_fork_seed",
    tables: ["thread_fork_seed"],
    schema: db => db.run(`
      CREATE TABLE IF NOT EXISTS thread_fork_seed (
        thread TEXT PRIMARY KEY,
        sealed TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'attempted', 'uncertain')),
        attempt TEXT,
        item TEXT,
        run TEXT,
        session TEXT,
        combined INTEGER NOT NULL DEFAULT 0 CHECK (combined IN (0, 1))
      ) STRICT, WITHOUT ROWID
    `),
    holds: hasRow("thread_fork_seed"),
    enabled: threadForkEnabled,
    remedy: "Start a build that knows it. Then either send a first message in that thread or delete it. " +
      "If the thread shows \"无法确认第一轮是否已收到摘录\", choose 重新发送摘录 or 不带摘录继续 (or delete it).",
  },
];
