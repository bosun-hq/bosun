# Pull request sync

`PrSync` tracks a thread's branch in a GitHub.com repository. It discovers the same-repository PR, keeps a local snapshot of status, checks and latest reviews, and exposes the next poll deadline. It prefers an open PR and leaves an ambiguous branch unresolved. It polls every minute and slows to every five minutes after 30 minutes without a snapshot change, including while the branch has no PR. Polling stops 24 hours after a PR closes. Poll failures preserve the last good snapshot, expose a fixed code through `syncError()`, and delay retries exponentially up to 30 minutes. GitHub's rate-limit deadline can delay a retry further.

The automatic CLI lookup uses standard installation directories. A custom install requires an operator-configured absolute CLI path. Both use a restricted environment and disable prompts and request tracing.

## Daemon wiring

Bosund watches the current branch of each locally owned thread's registered GitHub checkout. A change to its remote-tracking ref wakes the watcher after polling stops. Branch or repository changes replace the watcher. Snapshot changes and sync errors are appended as encrypted thread notices with code `pr_snapshot`.

Send the signed and sealed `pr.detail` or `pr.checks` request with the thread ID and the common device-list checkpoint. An active client receives the watched PR snapshot or `{ headSha, checks }` in `command_result.pr`. The writer resolves the registered checkout from the verified thread genesis, matches the GitHub repository and branch, and binds check results to the snapshot's head. The daemon rechecks thread and project access before delivering or replaying newly recorded replies. Compact PR metadata is limited to 96 KiB.

The Files tab can request `pr.diff` for the displayed head (§5.6.1). The writer verifies the tracked PR against fresh GitHub metadata and requests a unified comparison pinned to the verified base and head commits. It checks the full patch against GitHub's file and line totals and the 96 KiB raw and canonical result limits. The complete result goes only to the requesting device. The client displays it as text and keeps it scoped to the open view. Offline history contains PR metadata.

For a read started before this change, retry with a new command ID. Older outbox rows lack an operation and project scope. The generic reconnect outbox can still deliver a legacy reply already sealed to its original requester.

To confirm a merge, fetch `pr.mergeTarget` and compare its head with the one shown to the user. After confirmation, sign and seal the exact returned `pr.merge` fields. The daemon revalidates the client and branch before using GitHub's SHA-bound squash endpoint. An indeterminate result calls for a refresh and a new explicit confirmation.

The CLI resolves credentials from `$BOSUN_HOME/github-token`, then `GH_TOKEN`, then local `gh auth`. Set `BOSUN_GH_EXECUTABLE` to an absolute path for a custom installation. The private diff uses GitHub.com.
