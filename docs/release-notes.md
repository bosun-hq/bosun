# Release notes

## Unreleased

- Conversations from before a sign-in are listed once in the Mac app after it starts again. The app kept their local originals in its cache, and listed them next to the copies in the account. An update from 0.1.5 or 0.1.6 removes the originals from that cache only: the daemon keeps them, and a draft or an open conversation goes on with the copy.
- On the web a reply appears word by word instead of in lumps, and what an agent is doing shows once while it works. A link in a reply opens in the browser from the Mac app. Linking a GitHub or Google account asks for the verification before a page opens.
- When another Codex client holds a conversation, Bosun says so and how to go on, instead of reporting a missing permission.
- The archived section of the sidebar closes while one of its conversations is open, and keeps its state after a restart. On a phone the archived list is still there after a conversation was open.
- A computer that was set up again is listed once. Its old enrollment leaves the device lists and the choices for new work on every client of the account, and its conversations stay as history under the current machine. A folder without a Git remote stays one project when the same path is added again, and a conversation can go on in it. Where Bosun cannot tell by itself, it asks once. No server update is needed; clients of an earlier version keep listing both.
- What was written for a new conversation keeps its machine, project, agent, model and permission. If one of them is gone, Bosun asks for a new choice instead of sending elsewhere.
- `bosun-api` and `bosun-relay` can run as several replicas and be updated without interruption when they share a Redis. The first deployment that adds Redis must stop the old API before the new one starts. See [Running several replicas](high-availability.md#first-change-from-a-single-instance).
- Streamed replies no longer fall behind when PostgreSQL is some distance away from the API. The API used to run several queries for each part of a reply. Storing messages and commands, and opening a conversation, need fewer round trips as well.
- The API closes a connection for too many pending messages at 256 instead of 32, and the daemon sends a backlog in parts, so a machine with many unsent results no longer reconnects in a loop.
- Cancelling a subtask paused at a usage limit now completes only once Bosun can show the paused work has stopped. If a continue's delivery was uncertain, the card keeps showing 正在取消 without a reason, possibly until the machine running the subtask restarts, and deleting that subtask's thread is refused (busy) until then.
- A machine on which any thread was attached to an existing worktree cannot be rolled back below this release until every such thread is deleted, including threads whose worktree is missing; archiving is not enough. Until then, managed worktrees that have attached threads also stay on disk.
