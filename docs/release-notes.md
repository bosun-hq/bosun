# Release notes

## Unreleased

- `bosun-api` and `bosun-relay` can run as several replicas and be updated without interruption when they share a Redis. The first deployment that adds Redis must stop the old API before the new one starts. See [Running several replicas](high-availability.md#first-change-from-a-single-instance).
- Streamed replies no longer fall behind when PostgreSQL is some distance away from the API. The API used to run several queries for each part of a reply. Storing messages and commands, and opening a conversation, need fewer round trips as well.
- The API closes a connection for too many pending messages at 256 instead of 32, and the daemon sends a backlog in parts, so a machine with many unsent results no longer reconnects in a loop.
- Cancelling a subtask paused at a usage limit now completes only once Bosun can show the paused work has stopped. If a continue's delivery was uncertain, the card keeps showing 正在取消 without a reason, possibly until the machine running the subtask restarts, and deleting that subtask's thread is refused (busy) until then.
- A machine on which any thread was attached to an existing worktree cannot be rolled back below this release until every such thread is deleted, including threads whose worktree is missing; archiving is not enough. Until then, managed worktrees that have attached threads also stay on disk.
