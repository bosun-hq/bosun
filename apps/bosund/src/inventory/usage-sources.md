# Runtime usage sources

| Runtime | Interface and measurement |
| --- | --- |
| Claude | Existing local session history for tokens and estimated cost, plus existing quota inventory. |
| Codex | Local live and archived session logs (`.jsonl` and `.jsonl.zst`) for tokens and estimated cost, plus account limits from its app server. |
| Antigravity | Local conversation database step counters for history, ACP prompt counters and context updates, plus quota and reset windows from `agy usage --json`. |
| Cursor | ACP prompt response usage and session usage updates. |
| Grok | Per-turn counters in local `usage.json` files for history, plus ACP prompt response usage and session usage updates. |
| Kiro | ACP prompt response usage and session usage updates. |
| Muse | ACP prompt response usage and session usage updates. |
| FX | ACP prompt response usage and session usage updates. |
| DSH | ACP prompt response usage and session usage updates. |
| OpenCode | Local `session_message` and legacy `message` counters supply history, deduplicated by message ID. The adapter records session usage and step events. The local `opencode stats --days 0 --json` summary supplies today's input, output, cache reads and cache writes. |
| Pi | The existing RPC adapter records the final assistant message's usage. [Pi message events](https://docs.pi.dev/latest/json) |

The Kiro and Cursor `/usage` commands run inside chat. Inventory uses their existing ACP streams. [Kiro slash commands](https://kiro.dev/docs/cli/reference/slash-commands/) and [Cursor CLI announcement](https://forum.cursor.com/t/cursor-cli-jan-16-2026-cli-agent-modes-and-cloud-handoff/149171)

The ACP adapters consume the response to the user's prompt on the existing session. A usage update reports context occupancy, which can fall after compaction. The token report sums only completed adapter records carrying input and output counters. Records retain the runtime that emitted them across thread switches. For each runtime, inventory carries the latest 90 UTC daily totals across all threads and the latest 128 thread/day breakdowns.

User-configured sources read the JSON URL supplied for that machine. Relay paths come from the operator of that relay. Requests run on addition and on inventory refresh, with a persisted ten-minute minimum interval per source. The machine stores header values and URLs containing a query string in its OS secure store. Discovery carries the hostname, numeric measurements and sanitized error. A failed refresh retains the last successful figures.

With a signed-in Antigravity CLI at version 1.5.22 or later, the inventory reads model-group quota windows using its documented noninteractive command. OpenCode can also report today's totals as JSON. The two CLI commands share the existing health refresh and persist the earliest next check on the machine. Command output is reduced to measurements before publication. [Antigravity quota command](https://antigravity.google/docs/cli/commands/usage/) and [OpenCode stats](https://opencode.ai/docs/cli/commands/)
