# Release notes

## Unreleased

- Cancelling a subtask paused at a usage limit now completes only once Bosun can show the paused work has stopped. If a continue's delivery was uncertain, the card keeps showing 正在取消 without a reason, possibly until the machine running the subtask restarts, and deleting that subtask's thread is refused (busy) until then.
