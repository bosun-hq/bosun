// The local fence for attached worktrees (protocol §5.11, §8.8). It is apart from the row operations so that
// local-fences.ts can import it without a cycle.
import type { LocalFence } from "../local-fences.ts";

/**
 * Held while any attachment row exists, in any state. A writer without attachments would read an attached thread as a
 * checkout thread, clean a managed worktree that has attached threads and act on `cwd` without verifying its identity.
 */
export const WORKTREE_ATTACH_FENCE: LocalFence = {
  name: "worktree_attach",
  tables: ["workspace_attachments"],
  schema: db => db.run(`
    CREATE TABLE IF NOT EXISTS workspace_attachments (
      thread     TEXT PRIMARY KEY,
      source     TEXT NOT NULL CHECK (source IN ('managed','linked')),
      target     TEXT NOT NULL,
      project    TEXT NOT NULL,
      state      TEXT NOT NULL CHECK (state IN ('prepared','attached','missing')),
      data       TEXT NOT NULL,
      root_dev   TEXT NOT NULL, root_ino TEXT NOT NULL, root_birth TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS workspace_attachments_target ON workspace_attachments(target);
    CREATE INDEX IF NOT EXISTS workspace_attachments_root ON workspace_attachments(root_dev, root_ino);
    CREATE INDEX IF NOT EXISTS workspace_attachments_inode ON workspace_attachments(root_ino, root_birth);
  `),
  holds: db => !!db.query("SELECT 1 FROM workspace_attachments LIMIT 1").get(),
};
