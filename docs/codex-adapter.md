# Codex adapter

`openCodexAdapter(config)` starts a persistent native Codex thread. Pass its `nativeThreadId` as `config.resume` and reuse the same Codex state directory to reopen it. Give each adapter one Bosun thread and a local project directory. The default runtime policy is read-only with approval prompts disabled. The daemon supplies a stricter effective policy where required and passes its discovered path as `executable` when it differs from `codex` on PATH.

Bosun shares one app-server per effective Codex home. Codex uses its standard home and saved login by default. A trusted per-machine adapter configuration can set `allowApiKey: true` to pass API key variables. Launch overrides are passed on argv. If another Codex client holds the thread's writer lock, Bosun shows a notice and reports a retryable resume failure.

## Daemon interface

`RuntimeAdapter` is the per-session interface shared by Codex and Claude. bosund supplies the thread, runtime generation, run ID and durable message item ID. `startRun` returns either a pre-dispatch rejection or a `done` promise that settles after the terminal run record. The adapter maps the supplied run ID to the native turn ID; the latter only appears in native metadata and RPCs.

- `record(RecordBody)` receives plaintext on the writer. The daemon seals and signs it and assigns the next event-log sequence before publishing.
- `frame(DeltaFrame)` receives ephemeral text deltas keyed by item and part (no run ID). The daemon encrypts them as frames.
- `quota(QuotaSnapshot)` optionally receives `account/rateLimits/updated` updates for the encrypted machine inventory.

The daemon authenticates device signatures and command provenance. It also owns command deduplication, durable queue edits and project policy. For queue dispatch and promotion it reuses the existing message ID. The adapter records delivery on a native start notification or successful RPC reply, and includes the protocol §8.3 provenance header in child threads. If the transport closes without evidence either way, the adapter records a failed run with an unconfirmed delivery and no completed user message. It does not signal a definitive rejection that could cause an automatic resend. The writer resolves local images and passes their paths and MIME types separately from the durable attachment metadata.

Steer passes the active native turn ID as a precondition. A local or native `stale_run` result leaves the queued item editable. Interrupt emits `interrupt_requested` and distinguishes the native acknowledgement from terminal status, which is reported through `done`. A later force request stops the app-server when it hosts only that Bosun thread. With a shared server, Bosun reports why it cannot force-stop a single turn. Wait for `done` before dispatching the next queued message.

## Native mappings

- When Codex provides shell source, the adapter records and binds the exact source as `{ shell: string }` along with cwd, permissions, environment and policy fields. Native UI hints and timestamps are outside the binding; both writers use the shared `computeBind`. An argv array is preserved if provided. Stable one-time and session choices map to Codex's corresponding native responses. Persistent exec and network policy amendments have no v0 approval decision.
- File approvals wait for the linked patch and bind each diff's SHA-256, path and operation. A changed patch cancels the old approval and creates a new request. The decision is sent only to the bound native RPC ID. Approval requests are scoped to the adapter generation. When reopening a session after a crash, pass waiting approval, question and plan-review records from the durable log as `previousPending` so their old cards are cancelled.
- Ordinary Codex `requestUserInput` maps to structured single-choice or free-text questions. The shared bind covers all questions, including labels and descriptions. Native secret questions are declined and produce the `native_secret_unsupported` notice.
- In Codex 0.172, a tool confirmation can follow the native MCP tool-start event as an empty form. For a unique live `bosun.list_targets` call with empty arguments on the injected task endpoint, the writer offers a signed one-time approval bound to the thread, turn, item, and request. The adapter responds to that native request with no persistence metadata. The authenticated task endpoint independently checks the active session. For `bosun.spawn_task`, the exact broker arguments must match a unique live native invocation. Before offering or applying one-time consent, the adapter verifies the thread's connected registration against the injected loopback origin and that endpoint's authenticated tool catalog. The native decision releases only the Codex call. The broker still applies its independent caller approval and the target still applies its own incoming policy. Other elicitation shapes receive the native `cancel` response and a fixed timeline notice.
- V1 collaboration items preserve the tool call and child thread IDs. V2 activity updates project onto one item per child ID. Subagent transcript subscription and backfill belong to the daemon's child-thread integration.
- Native conversation history remains in Codex across resume. Bosun's event log supplies the existing timeline. The first usage sample after resume preserves Codex's last-request counts and thread total because the prior baseline is unavailable. Subsequent turns use the difference between cumulative samples.
- Native stderr is discarded. Errors carry a protocol failure class, a fixed message, and available structured native codes. Plaintext record contents and deltas stay on the writer until encrypted.

## Verification

```sh
bun run typecheck
bun test
BOSUN_CODEX_LIVE_SMOKE=1 bun test apps/bosund/src/adapters/codex/live.test.ts
```

The default suite runs a scripted Bun process over stdio and includes a signed/encrypted SQLite event-log round trip and fixed command-binding vectors for shell source, argv, and significant whitespace. The live test uses the installed Codex CLI and existing login in isolated temporary state for one synthetic `gpt-6-luna` turn.
