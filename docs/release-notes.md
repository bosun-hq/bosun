# Release notes

## Unreleased

- Cancelling a subtask paused at a usage limit now completes only once Bosun can show the paused work has stopped. If a continue's delivery was uncertain, the card keeps showing 正在取消 without a reason, possibly until the machine running the subtask restarts, and deleting that subtask's thread is refused (busy) until then.
- A machine on which any thread was attached to an existing worktree cannot be rolled back below this release until every such thread is deleted, including threads whose worktree is missing; archiving is not enough. Until then, managed worktrees that have attached threads also stay on disk.
