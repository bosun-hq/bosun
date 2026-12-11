# Bosun native client

NSH 0.6.1 TSX app (`dev.bosun.client` installed, `dev.bosun.client.dev` in development). Launch shows only the logo while checking identity,
then opens the workspace. Signed-out users see a sign-in dialog over a read-only empty
window; its cross or Escape closes it (after "放弃登录?" when an email, code or sign-in step is in progress) and the top-right 登录
action reopens it. A press on the dimmed page never closes a dialog or sheet that holds input (`src/ui/closePolicy.ts`,
`src/ui/closeGuard.tsx`); what was typed during sign-in lives in the flow (`src/enrollment/drafts.ts`), so steps, errors and
resends keep it. The live source remains
gated on verified enrollment. With a configured relay that supports email OTP, the native adapter
can enroll a first device. The explicit `DemoApp.tsx` entry runs
scripted demo data. `CachedApp.tsx` opens the local development cache. `LiveApp.tsx` is the separate relay development entry.

Screenshots are not committed. The `screenshots/` directory is git-ignored; the `*Screenshots.test.tsx` and `*Shots.test.tsx` tests below write their PNGs there on a real window (`--target macos`). Most also smoke-test headless. The onboarding and artifact publishing captures require AppKit, and the desktop artifact reply test uses a real WebView.

NSH 0.6.1 sends the debug bundle in one WebSocket frame, so desktop development needs the wrapper to raise the host's 16 MiB frame limit. Packaged apps are unaffected.

From `apps/client`, use `../../scripts/nsh-dev-frame-limit.sh nsh run App.tsx --target macos` (use `--target linux` on Linux). For desktop tests, use the same prefix, for example `../../scripts/nsh-dev-frame-limit.sh nsh test LiveApp.test.tsx --target macos`.

```sh
cd apps/client
nsh check                      # type check
nsh test App.test.tsx          # UI tests, headless (~1.4 s)
nsh test Enrollment.test.tsx   # onboarding and pairing gates with injected adapters
nsh test RecoveryExports.test.tsx # headless save/print cancellation and failure via native-module stubs
nsh test LoginMethods.test.tsx    # 设置 / 账号与设备 / 登录方式 on the scripted port: probe (unsupported / origin refused), verification, change email, passkeys, the recovery code and its staged rotation
nsh test LoginMethodsPhone.test.tsx # the same page in its phone presentation (bottom sheets, 44pt pills) on a desktop target; the iPhone shell around it is MobileSettings.test.tsx (needs an iOS target)
nsh test LoginMethodsHost.test.tsx # the real EnrollmentDesktop building the page from the account details over a scripted transport (the real service runs under bun: tests/integration/client-login-methods-wiring.test.ts)
nsh test OnboardingScreenshots.test.tsx --target macos # mandatory AppKit captures
mkdir -p screenshots/artifact-publish screenshots/artifacts
../../scripts/nsh-dev-frame-limit.sh nsh test ArtifactPublishScreenshots.test.tsx --target macos
../../scripts/nsh-dev-frame-limit.sh nsh test ArtifactsScreenshots.test.tsx --target macos
nsh test Store.test.ts         # store-level routing, drafts, secret handling
nsh test ImportedHistory.test.tsx # imported T3, Claude Code and Codex threads: project-group marks, read-only bar, continue only when possible, no import entry outside Settings
nsh test T3Import.test.ts       # imported header validation (T3, Claude Code, Codex), resume binding and marks (no UI)
nsh test MobileShell.test.tsx  # iPhone shell at 390x844 (platform ios, no native modules): four tabs, thread list, subtask list, 44pt touch targets
nsh test MobileUsage.test.tsx  # iPhone 用量 tab: 限制 (numbers, amber, empty / offline / unknown states), 费用 / token, range, refresh, 44pt, dark
nsh test MobileUsageModel.test.ts # the 限制 sections and the 费用 / token figures of the iPhone 用量 tab as data
nsh test MobileNewThread.test.tsx  # iPhone new-thread page, project/machine sheet and model sheet (Mobile-NewThread, Mobile-Picker): create input, mode narrowing, 44pt targets
nsh test MobileNewThreadModel.test.ts  # the new-thread sheets' pure lines and the modes a new thread may start in
nsh test MobileThread.test.tsx # iPhone thread page (Mobile-Thread): header, bubbles, streaming and stop, composer (queue, photos, paste), mode sheet that never widens silently, offline and read-only states, 44pt, dark
nsh test MobileThreadModels.test.ts # the thread page's pure parts: trailing button, picked files, mode rows, header line and banner
nsh test MobileComposer.test.tsx # iPhone thread composer (Mobile-Composer) through the production `Desktop` host: expanding bar, model sheet (slider, list, 换到 X), permission sheet, long-press send, offline reason, 44pt, 320 wide, dark
nsh test ComposerRuntimeSwitch.test.tsx # 换 agent on the desktop composer through the production `Desktop` host: the picker, the confirmation, the idle-only reason, the one gate
nsh test ThreadPickerStore.test.ts # the store side of the model sheet: the writer's settings, next-turn label, when a runtime switch is offered, the epoch it sends
nsh test MobileAccountFlow.test.tsx # iPhone sign-in, code, recovery code, joining and the approval sheet on fake enrollment adapters (testing/MobileAccountApp.tsx): states, errors, 44pt targets, dark mode
nsh test MobileAccountModel.test.ts # the account pages' pure parts (input checks, digits, countdown, the sheet's step)
nsh test MobileCards.test.tsx  # iPhone conversation cards at 390x844: subtask, approval (+ batch), question, plan, secret, subagent; presses reach the store, 44pt targets, light and dark
nsh test MobileSettings.test.tsx # iPhone settings tab, machine detail and the pages its rows open (account, alerts, chat, privacy, import): rows from data, every control changes its setting, destructive actions confirm first, hidden-not-dead rows, 44pt targets, dark mode
nsh test MobileSettingsModel.test.ts # the settings pages' lines from facts only (machine presence, runtimes, privacy line, account summary; no UI)
nsh test MobileGitHub.test.tsx # iPhone PR and issue page (Desktop-PR-Issue in one column) on the fake GitHub preview source (testing/MobileGitHubApp.tsx): how a thread reaches it, summary, activity, code and diff, paging, offline snapshot, reading, errors, 合并's confirmation, 44pt targets, dark
nsh test MobileGitHubModel.test.ts # the PR and issue page's words as data: checks, reviewers, events, patch rows, why a read failed, the links that name a PR or issue
nsh test MobileScreenshots.test.tsx --target macos # screenshots/mobile/*.png of the iPhone screens (headless: smoke test only)
nsh test Cards.test.tsx        # interaction cards
nsh test ToolRuns.test.tsx     # tool-call runs (sentence, live, failed opens, orphaned running call), single calls, output boxes, file-change cards, per-turn rollup (testing/ToolCardsApp.tsx, no native modules)
nsh test LongRuns.test.tsx     # an opened run of 12, 13, 30, 200 and 1,000 calls on the desktop and the iPhone shells (testing/LongRunApp.tsx): the newest 8 plus failed and running steps, 前面/中间 lines that show 50 at a time, only the failures when a failure opened it, 收起, a step arriving while the reader is above the end, a search hit on a hidden call, the pin cap, the run line, and a pending approval card in view, held in place when a run above it opens, opens by itself on a failure or gains steps (ui/hold-anchor.ts), the held block cap and the window forgotten on 收起; the window itself is tested as data in tests/client-run-window
nsh test ToolRunModel.test.ts  # the run model as data: call kinds, durations, sentence, marks, liveness, the rollup, copy-diff text (no UI)
nsh test ToolCardsScreenshots.test.tsx --target macos # screenshots/578-tools/*.png, light and dark (headless: smoke test only)
nsh test ToolSteps.test.ts      # browser / computer-use steps as data: the tool table, one-line titles from real fields, step arguments and results, the run ticker's state machine, the step list's scroll thresholds (no UI)
nsh test ToolSteps.test.tsx     # step lists on the run row: 已运行 N 条命令, glyph tiles, chevron detail, the live ticker (dwell, latest wins, settles, orphans), live open list, scroll area with faded edges and follow-the-end, reduced motion (testing/ToolCardsApp.tsx)
nsh test ToolStepsScreenshots.test.tsx --target macos # screenshots/578-steps/*.png, light and dark, with before/after sheets in compare/ (headless: smoke test only)
nsh test ApprovalCards.test.tsx   # approval cards and their receipt rows, the queue of several waiting requests (testing/ApprovalRowsApp.tsx)
nsh test ApprovalChoices.test.tsx # the choices that remember, the lock after a press, keys on the focused card, focus and announcement of a new card (testing/ApprovalChoicesApp.tsx)
nsh test ApprovalBatch.test.tsx   # 全部批准: one signed approval per request, never one blanket signature
nsh test ApprovalReceipt.test.ts  # receipt sentences, the clamp rule, held keys and arrival announcements (no UI)
nsh test ApprovalScreenshots.test.tsx --target macos # screenshots/578-approvals/ (headless: smoke test only)
nsh test Navigation.test.tsx   # prompt navigator, sidebar hover card
nsh test Details.test.tsx      # thread details panel
nsh test Split.test.tsx        # right-column subtask tabs and drawer, a subagent's transcript as a tab (probe/SubagentProbe.tsx)
nsh test Panels.test.tsx       # details card beside the thread, right-panel launcher and its keys, terminal entry gate (#342)
nsh test Terminal.test.tsx     # bottom terminal panel, right-panel terminal tab, capability gate (scripted demo shell; real PTY needs #348 and #349)
nsh test Status.test.tsx       # status bar and its popovers
nsh test Modes.test.ts         # permission mode ranking (plan review)
nsh test Layout.test.tsx       # timeline scrollbar at the window edge (via probe/LayoutProbe.tsx)
nsh test ThreadLayout.test.tsx # composer centred at the 808pt column, breadcrumb of a pending thread, no Aa or skills button (testing/ThreadLayoutApp.tsx, no native modules)
nsh test OpensAtEnd.test.tsx --target macos   # a long thread opens at its end (only a real window shows the bug)
nsh test Notify.test.ts        # notification policy
nsh test RelayChoice.test.ts   # relay address validation and the order of 更改 (check, sign out, remember, select; no UI)
nsh test Projects.test.ts      # picker model
nsh test Notifications.test.tsx
nsh test Picker.test.tsx
nsh test NewThreadScratch.test.tsx # 无项目 / 临时目录 on the live-shaped new-thread page: offered only for scratchThreads machines, project-less send, unsupported_op
nsh test NewThreadPalette.test.tsx # new-thread icon, project palette, breadcrumb and default model list (no native modules)
nsh test NewThreadWorkspace.test.tsx # 工作区 on the desktop new-thread page: 新工作树 · 主目录 · 临时对话, the disabled 新工作树 without worktrees, 临时对话 as 无项目 on the same machine, the exact creation bodies
nsh test WorkspaceChip.test.tsx # the thread's workspace chip (testing/WorkspaceChipApp.tsx): owned, subtask, checkout (+N synced sharers) and scratch, popover and details block, pin/unpin/立即清理/丢弃 sent as exact workspace_action, accepted-but-kept read as 已检查，未清理, discard disabled at expiry
nsh test MobileWorkspace.test.tsx # iPhone: presence suffix ⎇ branch · +N, the 工作区 strip in 文件, the 工作区 sheet and its actions, the new-thread 工作区 pill and sheet
nsh test Models.test.ts         # catalog validity, runtime health and option reconciliation
nsh test ModelPicker.test.tsx   # keyboard, disabled capability, next turn and handoff confirmation
nsh test ModelPicker.test.tsx --filter 'six board states' --target macos # six model-picker captures
nsh test Limits.test.ts        # usage limits (#116) on the fake clock: queue gate, auto-continue, bulk, picker, settings
nsh test Usage.test.tsx        # usage pages (#53) and every limit state in the app
nsh test UsageQuotaGroups.test.ts # 限制 grouping: runtime, window, one bar per account, shared accounts (no UI)
nsh test ToolDisplay.test.ts   # 聊天中的工具调用: the rows each mode keeps, and the saved value of earlier builds (no UI)
nsh test UsageControls.test.tsx # every usage control (filters, range, view switch, 明细 tabs, refresh, close), live-style and demo source
nsh test Screenshots.test.tsx --target macos   # screenshots/usage-*.png and limit-*.png (headless: smoke test only)
nsh test MediaCharts.test.tsx  # images, attachments, files, charts and tables in the app
nsh test RunProgress.test.tsx # run-progress pill above the composer: clock, subagents, list, hidden when idle
nsh test RunProgressModel.test.ts # the pill's clock, counts and what hides it (no UI)
nsh test SidebarMachines.test.tsx # the sidebar list per Main.png: 等你处理 and thread rows with runtime tiles, group headers (project name on its own line, machine and live presence under it, measured so the machine never narrows the name), nested subtasks (testing/SidebarMachinesApp.tsx, no native modules)
nsh test SidebarScreenshots.test.tsx --target macos # screenshots/302-sidebar-machines/after/*.png (headless: smoke test only)
nsh test ThreadRows.test.tsx   # Markdown in replies and bubbles, the recorded reasoning row
nsh test LongTable.test.tsx    # a table over 15 rows shows 10 and 显示全部 N 行, sorted order, state kept (testing/LongTableApp.tsx)
nsh test LongTableStream.test.tsx # a long table that streams stays whole for the reader, the choice survives chunks and the record (probe/LongTableStreamProbe.tsx)
nsh test WebUrl.test.ts        # web addresses in messages: shown host = asked host (punycode), login/backslash/tab refused, the nsh.json network grant, project-path escape
nsh test RemoteImage.test.tsx  # Markdown images: a button only for a host nsh.json grants (else 此主机未获准访问), load only on a press, http says 未加密, not while streaming, failure and retry, kept across a remount
nsh test TaskLists.test.tsx    # task lists are read-only: struck and muted when done, a press changes nothing
nsh test Links.test.tsx        # one link handler for every message surface: http, https, mailto: to the system, every other scheme refused; the openUrl capability
nsh test Typography.test.ts    # inline code chips in every message typography
nsh test SubagentProjection.test.ts # projection, timing and spawn approvals from synthetic Claude records
nsh test RealStream.test.tsx   # a synthetic Markdown answer streamed in chunks into the thread page: only the block being written is made again, none at the end (probe/RealStreamProbe.tsx)
nsh test TableInline.test.tsx # inline Markdown in table cells: code chip with verbatim content (underscores), strong, strikethrough, escaped pipes, link labels, sorting keeps styling (testing/TableInlineApp.tsx)
nsh test CodeBlock.test.tsx    # code blocks in messages: language header, copy, wrap kept across streaming and unmounts, theme-token colours, last line plain while streaming, no remount at stream end (SafeMarkdown, and the real thread page via probe/MarkdownStreamProbe.tsx)
nsh test CodeHighlight.test.ts # src/ui/code-highlight.ts: labels, tags, incremental tokenising of a streamed block, remembered finished blocks, the 50 KB cap
nsh test CodeBlockShots.test.tsx --target macos # screenshots/claude-ui-578-markdown/*.png (before and after, light and dark)
nsh test TaskCards.test.tsx    # subtask cards: every state draws only buttons with a handler (testing/SubtaskStatesApp.tsx), signed inline answer, incoming-task inbox
nsh test TaskBoard.test.tsx    # 任务 view: sidebar entry and its dot, 待处理 / 执行中 / 已结束 with each card's own state words, a press back to the parent thread or the inbox, 停止 / 取消 only where the signed command exists, offline target, 显示更多 (testing/TaskBoardApp.tsx); the projection is tests/client-task-board
nsh test TaskBoardScreenshots.test.tsx --target macos # screenshots/task-board/*.png, wide and narrow, light and dark, and the empty view (headless: smoke test only)
nsh test OrchestrationMap.test.tsx # 任务 › 编排图: the 列表 / 编排图 switch and ⌘⇧M, header counts, the root picker, the default selection and its lit path, arrow keys between tiles, the details panel's actions (the board row's, same store commands and review), the empty view (testing/OrchestrationMapApp.tsx); the graph is tests/client-orchestration-map
nsh test OrchestrationMapScreenshots.test.tsx --target macos # screenshots/orchestration-map/*.png, wide and narrow, a selected join, all ended, empty, light and dark (headless: smoke test only)
nsh test SubagentModel.test.ts # native subagent records (Claude, Codex) as cards, their tagged transcript kept out of the thread's derivations, store view and the panel tab (no UI)
nsh test SubagentCards.test.tsx # subagent cards in the timeline, approvals inside the card, nothing loose, footer and its time (probe/SubagentProbe.tsx)
nsh test SubagentGroups.test.ts # parallel subagents as data (#578): unknown is never running, settled states latch, the fold of one run's siblings, headline / verdict / early alert, clock and tokens only from the records, child order, a card's lines (no UI)
nsh test SubagentGroups.test.tsx # the group row and its cards (testing/SubagentGroupApp.tsx, no native modules): fold and expand, a lone child, the waiting pill and answering in the card, clocks that tick and freeze, the clamped Markdown result, 状态未知, which child is on the right
nsh test SubagentClockScreenshots.test.tsx --target macos # screenshots/claude-ui-578-subagent-clock/*.png: projected spawn approvals and run durations (headless: smoke test only)
nsh test SubagentScreenshots.test.tsx --target macos # screenshots/claude-ui-578-subagents/*.png (headless: smoke test only)
nsh test Charts.test.ts        # chart / table parsing, fallbacks, sorting, CSV (no UI)
nsh test Media.test.ts         # image layout, file types, chip states, lightbox and line selection
bun testing/loopback.mjs       # NoRemoteFetch.test.tsx on the macOS host against a loopback listener
bun run --cwd ../.. package:macos --staging wss://relay-staging-preview.6ah33l.apps.douni.one/ws # requires the Developer ID pin from docs/packaging.md
nsh test LongThread.test.tsx --filter short                        # 5,000 messages, headless (~30 s)
nsh test LongThread.test.tsx --filter full --target macos --fps -v # the BOS-006 fps run (~1 min, opens a window)
```

The pull request job runs `bun test` and type checking. Run client tests with `nsh test`.

When a signed-in desktop attaches its local daemon, the daemon joins the account as a
machine. Signing out takes that machine offline and leaves it enrolled for the next
sign-in. Use the account's device settings to remove the machine from the account.
Threads created while signed out stay on this computer under 本机线程.

## iOS simulator

On an Apple Silicon Mac with NSH 0.6.1, Xcode, an installed iOS Simulator
runtime and the Rust `aarch64-apple-ios-sim` target, run from the repository root.
Set `SIMULATOR_UDID` to the simulator you want to use.

```sh
build_dir=$(mktemp -d)
export CARGO_TARGET_DIR="$build_dir/cargo"
python3 scripts/package-ios-simulator.py --out "$build_dir/app"
xcrun simctl install "$SIMULATOR_UDID" "$build_dir/app/Bosun.app"
xcrun simctl launch "$SIMULATOR_UDID" dev.bosun.client.dev
```

The wrapper links the simulator Keychain entitlements into the NSH Rust
runner. The simulator prefix is `BOSUNTEST1`. The app's private group is
`BOSUNTEST1.dev.bosun.client.dev`, and the notification group shared with the
extension is `BOSUNTEST1.dev.bosun.notifications`. Physical-device signing
uses the provisioning profile's App Identifier Prefix. See
[the secure-store setup](ext/secure-store/README.md#ios-app-and-extension).

For the staging simulator, use the same wrapper and retain the installed
bundle ID so upgrades can read its existing Keychain. For the beta acceptance
bundle, run:

```sh
python3 scripts/package-ios-simulator.py --staging --id dev.bosun.client.betaacceptance --out "$build_dir/app"
```

The wrapper pins the combined staging relay endpoint and verifies the linked and compiled
Keychain groups before exposing the package. A direct simulator package built
without those groups cannot restore an existing sign-in or complete a new one.

The iOS entry uses the shared signed enrollment and live data source. Sign in
with the same relay account as the Mac, compare the pairing codes on both
devices, then approve the iPhone candidate on the Mac. The iPhone closes its
live relay socket and stops reconnecting in the background. It reconnects when
foregrounded and resumes from its verified local cursors.

```sh
bun tests/integration/ios-simulator.ts "$SIMULATOR_UDID" "$build_dir/fixture"
python3 apps/client/ext/secure-store/tests/ios_simulator.py
```

The first test installs a disposable NSH app on the chosen simulator and runs
a local relay with a Mac client sponsor. It verifies signed enrollment,
decrypted timeline projection, identity after process relaunch, and catch-up
after a UIKit background and foreground transition. The second test checks
access-group isolation using three signed apps on a temporary simulator.

For the simulator build with the WidgetKit extension, add `--live-activity`.
The signed app with the embedded extension is in `$build_dir/app/with-activity`.
See the [iOS packaging guide](../../docs/packaging.md).

## Layout

| Path | What |
|---|---|
| `App.tsx` | Entry: sidebar, thread view, details panel |
| `LiveApp.tsx` | Opt-in desktop entry for the signed relay source and the native SQLite projection |
| `src/data/source.ts` | `DataSource`: the only way the UI reads or changes data (snapshots, then events) |
| `testing/fixtures/fake.ts` | Test-only `FakeDataSource` with scripted agents |
| `src/identity/` | Native device keys, signed device-list checkpoints and authenticated thread data |
| `src/data/fixtures.ts`, `longHistory.ts` | Seed threads and the 5,000-message history fixture |
| `src/data/mediaFixtures.ts`, `chartFixtures.ts` | The 回调页面截图与日志 and 午后行情复盘 threads: every state of Desktop-Media and Desktop-Charts |
| `src/ui/media/` | Images in messages, composer attachment chips, file cards, the lightbox and the text preview (Desktop-Media) |
| `src/ui/charts/` | `bosun-chart` / `bosun-stats` blocks and Markdown tables in replies, drawn natively (Desktop-Charts, [docs/chart-spec.md](../../docs/chart-spec.md)) |
| `src/ui/mobile/` | The iPhone screens: `MobileShell` (tabs + `NavStack`), `kit.tsx` (large header, grouped rows, switch, pills, 44pt `touch()` registry), one file per screen, `screens.tsx` maps routes to them, `cards/` the conversation cards (`mobileCard(store, item)` in `registry.tsx`; they share their view-model with the desktop cards). `Desktop.tsx` mounts it when `platform.os === "ios"` |
| `src/store.ts` | UI state over a `DataSource`; streaming deltas are merged once per frame |
| `src/data/limits.ts` | **The #116 adapter**: every contract shape (failure detail, thread `limit`, `paused` attempts, `limit_resume`, account snapshot with `limited`), the `LimitSource` interface, settings, and the pure rules (strip state A1–A4, C1–C3 looks, C5 grouping, C6 picker order). Change this file when the contract lands |
| `testing/fixtures/fakeLimits.ts`, `limitFixtures.ts` | Scripted usage and pause fixtures used by tests |
| `src/data/usage-history.ts`, `usage-quota.ts`, `usageModel.ts` | Verified machine inventory projections for cost, tokens, quota, and detail by machine or time |
| `src/limitStore.ts` | Limit UI state: the open thread's strip, the queue gate, groups, the picker, the "达到用量上限时" settings (stored with `Storage`; shown in Settings → 聊天, `ui/limits/Settings.tsx`) |
| `src/ui/limits/`, `src/ui/usage/` | Strip, timeline rows, paused card, picker, sidebar mark; the usage page (费用 / token / 限制) |
| `src/ui/` | Sidebar, top bar, timeline rows, subtask cards, composer, details panel, code and diff, prompt navigator (`PromptNav.tsx`) |
| `src/ui/cards/` | Interaction cards, one per file: question, plan review and to-do, approvals (command, file edit, network, MCP tool), tool calls, notices, secret request |
| `src/ui/kit.tsx` | The design's shared parts: `Button` (`.btn`), `IconButton` (`.icon-btn`), `Badge`, `Chip`, `TaskCard` (`.task` + `.task-foot`) |
| `src/notify/` | Desktop notifications (BOS-408): `policy.ts` (when and what), `signals.ts` (data events → signals), `deeplink.ts`, `sink.ts` (NSH `Notifications` or a test sink), `notifier.ts` (wiring, settings, in-app fallback) |
| `src/projects/picker.ts`, `src/data/projects.ts` | Project picker model and the fake project source (BOS-210) |
| `src/ui/NewThread.tsx`, `ProjectPicker.tsx`, `Notifications.tsx` | 新线程 with the picker and the 工作区 choice (新工作树 · 主目录 · 临时对话, `src/ui/newThreadWorkspace.ts`); notification settings and in-app banners |
| `src/ui/WorkspaceChip.tsx`, `src/ui/mobile/WorkspaceSheet.tsx`, `src/ui/workspaceActions.ts` | The thread's workspace: composer chip and details block (desktop), header suffix, 文件 strip and 工作区 sheet (phone), actions through `workspace_action`; models in `src/data/workspace-chip.ts` and `src/data/workspace-sharing.ts` (counts cover only threads this device has synced) |
| `assets/icons/` | Single-colour SVG icons, tinted with `tintColor` |
| `assets/brand/` | Copies of `bosun-mark-small.svg` and `app-icon-macos.svg` from the repo's `assets/brand/` (NSH only bundles files inside the app directory; `scripts/client-brand.test.ts` checks they stay identical). `app-icon-macos.png` is the SVG rasterized with `sips` (`nsh.json` `icon` takes a PNG) |
| `screenshots/` | Not committed (git-ignored): the `*Screenshots.test.tsx` / `*Shots.test.tsx` tests write their PNGs here when run with `--target macos` |
| `theme.json` | Client theme tokens |

The live and demo entries use the same `DataSource` interface.

## Live desktop

Development builds default to `wss://relay-staging-preview.6ah33l.apps.douni.one/ws`.
Production builds require `BOSUN_PRODUCTION_RELAY_URL` at packaging time. The
packager embeds the configured WebSocket URL and replaces the packaged NSH
network allowlist with its hostname alone.

To run against a local account service, no manifest edit is needed: the
development `nsh.json` grants `127.0.0.1` and `localhost` (entries without a
port, which NSH grants on every port), and the client accepts `ws://` only on
loopback. From `apps/client`:

```sh
BOSUN_CLIENT_ACCOUNT_URL=ws://127.0.0.1:8787/ws ../../scripts/nsh-dev-frame-limit.sh nsh run App.tsx --target macos
```

Use the port your account service listens on; the URL must be the canonical
`ws://host:port/ws`. Packages never keep the loopback grant: release builds
(`scripts/package-client-relay.ts`) and signed macOS and iOS staging builds grant
only their relay host, and the Linux staging package (`scripts/package-linux.ts --staging`)
drops the loopback entries (`scripts/package-client-relay.test.ts`,
`scripts/package-macos.test.ts`). If the configured account host is missing
from the build's allowlist, sign-in says so and names the host
(此版本的网络权限不包含 …) instead of asking for an update.

For a split deployment on other hosts, set `BOSUN_CLIENT_ACCOUNT_URL` and
`BOSUN_CLIENT_LIVE_RELAY_URL` and add both exact hostnames to
`capabilities.network.hosts` in the manifest before running or packaging
desktop or iOS. The client matches the account-advertised relay origin against
this configuration. Existing combined deployments can still set
`BOSUN_CLIENT_RELAY_URL`. A custom account selected in Settings needs a build
configured for both of its origins before using split direct terminal or port
access.
For live attachments, also allow the exact HTTPS object-store hostnames in the relay's presigned GET URLs.
The client signs the relay challenge with its pinned device key. For a token-mode development relay, also allow
`BOSUN_SHARED_TOKEN_RELAY` and `BOSUN_CLIENT_RELAY_TOKEN` and set them in the
environment.

Run the default macOS entry to enroll the first device. It opens the live
workspace after genesis binding, both initial account-key grants, and signed
activation. If signup is interrupted before the binding response arrives, sign
in again using the same relay account. Later steps resume with the staged
device identity. Adding further clients and machines uses the pairing integration.

First enrollment uses six-digit OTP auto-submit, a 45-second resend cooldown, and an eight-group
recovery grid with Copy, Save as File and Print. Continue requires the saved checkbox; groups 3 and 6
are checked locally before the existing signed enrollment commit. Native print opens the macOS print
dialog using an in-memory document. Passkey login stays disabled until the desktop adapter supports it.
The final 连接这台 Mac action provides consent once, starts the installed/bundled `bosun` service when
needed, and commits only the authenticated same-user machine candidate. A missing CLI reports a
retryable error; the app does not download or install a binary itself.

Use `BOSUN_DEV_JOIN=1` with `BOSUN_CLIENT_ACCOUNT` to show a public join request on a new client.
Expose those variables in the local manifest for development joins. The same explicit opt-in permits
`ws://` only on loopback. An already joined client uses its pinned native identity.

From `apps/client`, run `../../scripts/nsh-dev-frame-limit.sh nsh run LiveApp.tsx --target macos`. New Thread lists registered projects
and their available runtimes from verified encrypted inventory in both live entries. Directories
a machine discovered (recent Claude Code and Codex sessions) are listed under 发现的项目; 添加
registers one on that machine and chooses it, with no terminal step. The composer shows the
machine's signed-in runtimes and their catalog models before any project is chosen. The picker
groups the same Git remote across machines and keeps previously verified projects visible when a machine goes offline.
While the client is connected, thread creation can wait in the target machine's relay mailbox.
The open client sends the first message after the machine confirms creation. The project action
uses a machine and its registered project id.
Sending from New Thread opens the thread page at once with the message shown as pending
(`store.startProjectThread`); creation, mailbox queueing and the reply all happen there. A failure
puts the prompt back into that page's composer, and Send starts it again as a new thread.
`reasoning` events (signed runtime frames, #310) fill a collapsed 思考 row before the reply;
`delta` and `reasoning` frames reach the UI once per frame. `FakeOptions.reasoning` scripts
reasoning on the fake source; `nsh test Streaming.test.ts` and `FirstMessage.test.ts` cover both.

The live entry fetches verified key grants, follows authorized threads and uses signed commands
for chat and approval. Live attachments upload through the signed relay and download directly
from the configured object store.

The Bun loopback test in `tests/integration/client-live.test.ts` uses LiveSession, a real relay and
bosund with its fake runtime adapter. It applies a signed approval, steers and queues, interrupts,
catches up after a dropped socket and resumes after a daemon restart. It checks the relay wire
and database for plaintext. CI uses an in-memory projection. With NSH 0.6.1 and an unlocked
credential store, run `BOSUN_LIVE_NATIVE_STORE=1 bun test tests/integration/client-live.test.ts`
from the repository root to run the same test through the native SQLCipher module and verify an
offline read after reopening the encrypted database.

The signed loopback fixture in `tests/integration/client-files.test.ts` also
checks private text and PDF previews. CI exercises the TypeScript adapter with
fixture PNGs. From the repo root, use the production rasterizer for the same
loopback test with:

```sh
cargo build --locked --manifest-path apps/client/ext/Cargo.toml -p bosun-pdf-preview --example signed_fixture
BOSUN_TEST_PDF_RENDERER="$PWD/apps/client/ext/target/debug/examples/signed_fixture" bun test tests/integration/client-files.test.ts
```

From `apps/client`, `nsh test PrivatePreview.test.tsx` also checks the native
bridge and Files tab with a local fixture.

## Client identity (BOS-106b)

For a development join, expose `BOSUN_DEV_JOIN` through `capabilities.process.env` in a local NSH
manifest and set `BOSUN_DEV_JOIN=1` in that development runtime. Call
`loadNativeIdentityForDevJoin(accountId)` from `src/identity/native.ts` with the account ID obtained
from its owner. Pass the public `identity.devJoinRequest()` to an existing active client. That
client uses `addEntry` from `@bosun/identity` and uploads the signed `dev` entry to the relay, as
with `bosun identity join-request`. The shipped manifest leaves this runtime opt-in disabled.
Once pinned, the app calls `loadNativeIdentity()` on subsequent launches. Keep one identity
instance per live data source. Signing and encryption secrets stay in native credential slots.

- On every connection, await `syncDeviceList(fetch)` before applying relay data. The transport
  collects the `devs` pages from the supplied cursor and returns the signed entries and final
  `devs_end.head`. Pass live `dev` messages to `applyDeviceEntry` and call `pause()` on disconnect.
- The last committed `checkpoint()` is available even while paused. Use `status` to distinguish
  a retryable pause from a signed fork. The encrypted local store keeps the verified entries,
  checkpoint and fork evidence together. A fork survives restart and requires trusted recovery.
- Fetch grants for this device and pass them to `acceptGrant` before opening thread data. Grants
  can be replayed to rebuild in-memory keyrings on launch. Use `recordContext(threadId)` at
  projection time, or call `openRecord`, `openHistory` and `openFrame` directly.
- Use `signCommand` for a sealed, signed command with the current checkpoint and `openCommand` for
  results. If a grant or result returns `list_behind`, run `syncDeviceList` once and retry that
  envelope before acknowledging it. A peer's ahead checkpoint is an in-memory hint. If the
  verified list still cannot reach it, the caller can continue processing other traffic while the
  unverified envelope stays rejected.
- `createFakeClientIdentity` supplies a joined client, synthetic machine and list fetcher with no
  native storage or network dependency.

## Behaviour

- **Keyboard shortcuts**: every app-level key is one entry of `src/data/shortcuts.ts` (label, chord, where it applies,
  whether it fires in a text field, whether it repeats). Views bind through `ui/shortcuts.ts`, and 设置 › 通用, the ⌘K
  command rows and the hints in labels read the same entries, so a key shown anywhere is the key bound. Keys of a popup
  (a menu's arrows, Return, Tab, Esc) stay in the popup and are declared beside the actions, so `bun test
  tests/client-shortcuts` finds two keys that can be live together. Esc closes one layer per press; nothing that sends,
  answers, approves or closes runs while an input method is composing; no action repeats while its key is held. ⇧⌘A
  (Ctrl+Shift+A) opens the next item waiting for you (approvals and questions, then plans, then the rest, oldest first)
  and focuses its card without deciding anything.
- **Sidebar** (Main.dc.html, canvas v31): 272pt with a right hairline. Below the window-controls
  row sits the brand row (logo, Bosun, 机器与设备 / 用量 / 设置; 用量 gets an orange dot when a
  limit is below 15 %), then 新线程 ⌘N and search ⌘K. One tree follows: 等你处理 (approvals and
  replies waiting across machines), projects grouped by project and machine (collapsible, greyed
  when the machine is offline) with in-flight subtasks nested under their thread. Imported
  history (T3, Claude Code, Codex) sits in the group of its project on its machine, or under that
  machine's 无项目, ordered by its original time; each row ends with a compact source mark and that
  time (`Claude · 11/13`). Nothing about importing appears in the sidebar or on the home page.
- **T3 import** lives only under 设置 → 从 T3 导入, which shows the latest per-machine CLI reports
  through `DataSource.t3Imports()`. Imported threads (T3, and the Claude Code or Codex sessions of
  the local history import, protocol "Local runtime history import") are read-only; the bar where
  the composer would be shows the source and the original time. It offers 继续这个会话 only when the
  data source has `continueImportedThread`, the origin machine is online and the header has one
  usable native session, and 用历史继续 (recent message text) when it has not or the native session
  has disappeared; otherwise it shows the mark alone. Continuing opens a separate writable thread.
  The live daemon has no continue command yet (#306, deferred), so only the fake source continues.
- **Window**: the title bar is hidden (`nsh.json` `window.titleBar`), so the traffic lights sit in
  the sidebar's top row next to the sidebar toggle and back / forward. The 48pt top bar holds the
  breadcrumb, the encryption state and the 文件 / 终端 / 线程详情 toggles.
- **Composer**: Enter sends. While the agent generates, Enter steers the running turn, ⌘Enter
  queues the message until the turn ends, and the stop button interrupts (the queue stays).
  Queued messages can be edited or removed. "回复这个子任务" and "引用选中的行" on a finished
  subtask add chips above the input; the machine, folder and branch sit in a meta row below it.
- **Approvals**: the agent's own commands and subtasks waiting for approval have 批准一次 / 拒绝.
- **Subtask cards** show every state of `Desktop-Subtask-States`; waiting_input has an inline reply.
- **Interaction cards** (Desktop-Interactions, Desktop-MCP, Desktop-Secret-Request; item shapes from
  `docs/protocol.md` and #99): questions (single / multi select, recommended, preview, other,
  number keys and ⏎, several questions, answered / skipped), plan review (start in a mode, never
  above the thread's cap; feedback sends it back), the to-do list, approvals for commands, file
  edits with their diff, network hosts and MCP tools (one dropdown 「本会话都允许 ⌄」 whose items are
  the scopes the signed request offers, each remembering the one exact action; no server-wide trust for
  tools that write, decline with feedback), tool-call rows (failed ones open), notices, and the
  secret request. Raw native data only behind 查看原始数据.
- **Secrets**: the typed value lives only in the card until it is sent (cleared on send and when
  leaving the thread); the data source seals it to the target machine (the fake drops it). It is
  in no item, event or log. Delivery `use` (bosund calls the bound host; the agent never sees the
  value) is the default; a file is an explicit opt-in with a warning.
- **Prompt navigator**: ticks in the left gutter beside the 808pt timeline column (never over the text,
  hidden when the window is too narrow to leave a gutter) for every prompt (replies to subtasks
  included), the current one longer and darker, the rows in view as a faint bar, an orange dot
  when something waits after a prompt; hover for who / where / when / text / references, click to
  jump and highlight, ⌥↑ / ⌥↓. Hidden with a single message.
- **Sidebar hover card** (0.4 s, or keyboard focus): project, machine and online state, branch,
  runtime · model · mode, and counts of waiting items and running subtasks; never message content.
- **Code and diffs** use native rendering: code blocks in Markdown are plain monospace, and
  diffs are drawn from themed tokens (`TokenizedDiff`) in Berth's diff colours. bosund will
  compute the tokens (BOS-511); a fuller renderer is BOS-512.
- **Split view and status bar** (#127): subtask tabs dock on the right or open as a drawer in narrow
  windows. The status bar shows the demo runtime quota, task activity and machine and relay state.
  The keep-awake switch saves the local preference. A native power assertion is tracked separately.
- **Thread details panel** (canvas v39): machine row with online state, the open-in-editor row (below), compact project-script rows (play on hover or focus, running time
  and stop; ⌘1… run them, through `DataSource.runScript/stopScript`), PRs, servers with 打开,
  relations. Opening a server does not act yet.
- **Notifications** (BOS-408): an approval, question or secret request waiting, a subtask done or
  failed, a usage-limit pause and auto-continue notify through NSH's `Notifications` (macOS needs a
  signed bundle, `nsh package`; `nsh run` and headless tests fall back to in-app banners). Signals
  wait 1.5 s (5 s at most) and merge per thread, and per usage reset; nothing for the thread on
  screen; opening a thread closes its notification. 设置 → 通知: on / off, 通知中显示内容 (on for
  desktops; off gives Desktop-Usage-Limit D2's fixed wording) and per-thread mute (also on each
  banner). A press opens `bosun://thread/<id>?item=<item>` and scrolls to the item.
- **Project picker** (BOS-210, ⌘N → location pill): recent projects first, one row per repository
  across machines (expands to its machines), machine filter, search, ⌘1…⌘9, ↑↓ ↵, ⌥⌘N for no
  project, offline machines greyed but selectable, and 添加项目 by path on a machine (fake
  validation mirrors `apps/bosund/src/projects`). Projects carry the machine's `prj_…` id;
  `threadTarget` gives `{ machine, project: id }` for `thread_create`, never a path. 无项目
  (protocol §5.2.1, #297) is a scratch directory the machine allocates: the live picker offers it
  only while a machine the filter allows advertises `scratchThreads: true` (`projects/scratch.ts`),
  chooses that machine (`{ kind: "none", machineId }`, target `{ machine, project: null }`) and shows
  the choice, the breadcrumb, the thread page and the sidebar group as 临时目录, never a path or id.
  A thread whose header says `project: null` (not imported) is summarized as `location.scratch` / 临时目录 by both
  summarizers (`projects/scratch.ts`), and its sidebar group key (`scratch:<machine>`) cannot collide with a project or the
  imported 无项目 group. A writer that answers `unsupported_op` (or `invalid` from a machine that does not advertise
  scratch) leaves the prompt in the composer with "这台机器不支持临时目录线程"; `invalid` from an advertising machine
  gets the neutral "无法创建临时目录线程，请重试". With no choice yet, ↵ in a fresh palette does not pick 无项目; 无项目
  stays on the chosen project's machine when it advertises scratch. The phone's live sheet does not offer it yet (its session starts
  project threads only). The demo source offers 无项目 without a machine (nothing is sent).
- **Usage** (#53, Usage-Cost / Usage-Limits): the page is the workspace panel's content; its
  breadcrumb (用量 / 所有机器 / 所有运行时), range (24 小时 … 90 天; not on 限制), view switch (费用 /
  token / 限制), refresh and close sit in the window's one top bar (`ui/usage/UsageBar.tsx`). 费用 / token:
  four tiles, stacked columns (24 小时: one per local hour; 7 / 30 / 90 天: one per local day; hover tooltip
  with every runtime; buckets the source has no figures for say 暂无数据) beside the 按运行时 list, 按 token
  类型, 按速度 and the 明细 table (模型 / 机器 / 天); series colours are the theme's `series-*` tokens.
  Sections the synced history cannot fill yet (model, token type, speed, sessions; follow-up on #302)
  are left out instead of shown empty. 限制: per runtime and window, a bar per account with the pace
  tick; low and limited are amber.
- **Usage limits** (#116, Desktop-Usage-Limit): one strip on the composer's top edge (A1 near, only
  with the 90 % reminder; A2 limited, sends queue and the send button becomes 排队; A3 scheduled with
  the queued chips; A4 postponed), the amber notice with 详情, the reset divider, paused subtask cards
  (C1–C3), the merged group with bulk actions and the waiting footer (C5), the reassign picker (C6)
  and the sidebar mark (D1). Limits are amber 已暂停, never red 失败.
- **Images and files** (Desktop-Media): a user's images show one at its ratio (≤ 320), two at
  180 × 130, or a 3-column grid of five tiles with "+N". Agent images stay on their machine:
  loaded (with a machine badge), loading (blurred), machine offline, missing (重新请求). A press
  opens the lightbox: previous / next (←/→), zoom (double click for 100 %, pinch, + / − / 0),
  download and 引用到回复 (a quote chip). File cards by type (LOG, PDF, ZIP, MP4, CSV, BIN); text
  files preview in the app, where a click (Shift-click extends) selects lines and 引用选中行 adds a
  quote chip; files over 100 MB stay on their machine until pulled (拉取).
- **Composer attachments**: one 56pt chip per file (thumbnail or type, name, 已加密 / upload
  progress / 上传失败 · 重试 / 发送时压缩, remove). A failed upload holds sending back. Send while
  uploads run keeps the chips (发送中) and the text until every upload is encrypted, then sends it
  exactly as Send captured it (thread, reply target, quotes, new turn / steer / queue, the run a
  steer belongs to). If any of that changed meanwhile, the run ended or an upload failed, nothing is
  sent: the draft and chips stay and the composer says why. Attachments go with every delivery
  (new turn, steer, queue, subtask reply).
  The + button opens the system's file picker.
- **Charts and tables in replies** (Desktop-Charts): `bosun-chart` (line, area, bar ranking),
  `bosun-stats` (stat tiles) and plain Markdown tables are drawn natively: legends, end labels
  nudged apart, annotation bands, a hover cross line with a tooltip, sortable tables with a fixed
  first column, red-up / green-down colors (the store's `upDown`; no settings page yet). The
  toolbar has table view, copy CSV, copy image (an `OffscreenCanvas` PNG; headless runs cannot
  render one and say so) and full screen. A block still streaming shows a placeholder; data that
  does not read falls back to a table with the reason and 查看原始数据. Spec: docs/chart-spec.md.
- **No fetching from message content**: Markdown in messages goes through `SafeMarkdown`: images
  render as an inert chip (alt text, host, 未加载), HTML shows as text, links are only reported.
  Images a message carries render only from bytes the client decrypted and hash-checked
  (`src/data/attachments.ts`); downloads and previews go by attachment id. `NoRemoteFetch.test.tsx`
  checks it against a loopback listener (`bun testing/loopback.mjs`; headless runs skip the network
  part).
- **Live file tab**: code syntax spans are derived locally from verified UTF-8. Unsupported,
  truncated, or oversized files keep their plain numbered source. PDFs pass through signed,
  sealed `fs.readBlob` and open as in-memory PNG pages. The native worker accepts at most 8 MiB
  of input and previews up to 12 pages, up to 1024 pixels per side, 6 Mi pixels of aggregate
  raster area and 8 MiB of encoded output. The NSH worker runs the bundled PDFium decoder in
  a Wasmi guest with a 64 MiB linear-memory ceiling and a fixed instruction budget covering
  parsing, decompression, and rendering. The guest receives no filesystem, network, or host
  environment access. The app draws page content with annotations and document actions disabled.
  Closing or changing the preview revokes the page URLs and cancels remaining page work.
  [PDFium notices](assets/licenses/pdfium.txt)
- **Pull requests** open as a tab of the right panel from the timeline card, the thread details
  and the launcher. The panel (`src/ui/pr-panel/`, Desktop-PR-Issue board) reads the PR through
  `source.githubPreviews` (§5.6.2) when the tab is shown: nothing is asked for by a button, and
  the data is the thread machine's own `gh`. `src/data/pr-panel.ts` is its pure view model (state
  mapping, which sections a view loads, check and reviewer rules, the merge reasons, the 检出
  menu, countdowns); `controller.ts` is the only code that calls the port (open on show, `focus()`
  on window focus, `close()` on tab close, thread switch and connection change, a reopen after
  `expired`, a retry at the writer's `retryAt`). 摘要 is built; 动态, 代码, 检查 and the issue
  view are slots in `src/ui/pr-panel/views/` that receive `PrViewProps` and render
  `ctx.section(name)`. 合并 keeps the signed command and the squash confirmation. 检出 drives the signed `pr.checkout` (§5.6.3, #688): its
  first menu item shows only for a project thread that can write, while the panel shows the
  machine's fresh read of the PR, and a confirmation names machine, thread, repository, number and the
  displayed short head; that head's full commit is what is signed. Every refusal has its own copy
  (`src/data/pr-checkout.ts`), an unknown delivery reads as uncertain, and success names the
  branch `bosun/pr-checkout/<thread>/<number>/<head>`. The command to copy and the GitHub page stay.
  The demo and the tests use `testing/fixtures/githubPreviews.ts`, a scripted source.
  What a follow-up view relies on: `PrViewProps` (`PrPanel.tsx`); `ctx.section(name)` with a status of its own per
  section; `ctx.show` / `more` / `retry`; `ctx.remember(key, initial)` for state that survives a tab switch (a selected file,
  unified or split); `LAYOUT = "scroll" | "full"` exported by each file in `views/` (`full` hands the view the whole body
  to scroll itself, as the board's 代码 figures need). The tab's own sections are `TAB_SECTIONS`; checks (all pages) and
  comments are `BASELINE_WANTS` and load on every tab, so the header status and the merge gate never depend on the tab.
  The read policy lives in `src/data/pr-panel-session.ts` (no UI imports, tested against the real `LiveGitHubPreviews` in
  `tests/client-pr-panel/session.test.ts`): `expired` and `busy` are read again with `refresh()`, window focus and wake skip an
  overview under 45 s old, the previous snapshot's pages stay (marked stale) until the new ones arrive, and a rate limit is
  read again at its `retryAt`. 检查 is not one of the board's three segments: while it is the view it shows as the selected
  fourth one, and 摘要 leads back. An issue opens as a right-panel tab: `store.openIssue({ repo, number })` (the window's own
  store only), reached today from a message link to an issue of a repository the thread's pull requests are in
  (`src/ui/links.ts`); the issue view itself is `views/IssueView.tsx`.
- **Open in editor** is available on the desktop. Use the details panel to open the thread's project
  or choose this device's default editor. Markdown project-file links and the diff filename and
  line-number gutter use that default when it can open the target. For example, link to
  `./src/app.ts#L24` to open line 24. Encode a literal colon as `%3A`, for example
  `./a.ts%3A12#L7` for line 7 in `a.ts:12`. For numeric colon names, VS Code and Cursor
  open the local file without a line jump. Choose Zed for these remote files.
  A subtask's diff opens on the machine and in the project that
  produced it.
- Local launches go through the local bosund. Remote links use the project's machine inventory
  and need working SSH access from the client. VS Code and Cursor need Remote SSH, Zed uses its
  SSH integration, and JetBrains Gateway opens projects. Set `BOSUN_SSH_HOST` when installing or
  starting bosund if the machine's system hostname is not reachable from the other device.
- For a custom local editor, enter an argv array such as
  `["/usr/local/bin/editor","--","{path}:{line}"]` using the editor's own argument syntax.
  The executable path is absolute, `{path}` goes after `--`, and `{line}` defaults to 1.
  Bosund reads the saved command from its private state directory each time it opens a file.
- The desktop still uses a fixture data source. Remote links exercise the routing with sample
  inventory and project paths. Live paired-machine verification requires the synced data source.

## Performance (macOS, NSH 0.6.1)

`--filter full --target macos --fps -v`: 5,000 messages, a ~400-token reply streaming at
30 tokens/s while scrolling three 3,000-point round trips and 20,000 points up, with the prompt
navigator over 2,500 prompts. 61 of 63 seconds at ≥ 58 fps (median 59, lowest 51); per-frame cost
p50 0.23 ms (max 0.50), p95 2.02 ms (max 5.51), worst frame 17.0 ms; CPU ≤ 37 %; memory 70–105 MB.

### Composing the relay source

`src/net/relay-connection.ts` uses the NSH global `WebSocket`. The live app must
grant its configured relay endpoint in `nsh.json` under `capabilities.network.hosts`.
Supply a `wss://` relay URL and development shared token at runtime. A host-only
URL uses `/ws`. A local development relay can use `ws://` on loopback with
`allowInsecureLoopback` enabled.

- Pass Part B's `ClientIdentity` directly as `RelayIdentity`. On each session the
  connection supplies a paged fetch to `syncDeviceList`. It releases buffered
  mailbox and presence messages after sync, applies live device entries through
  `applyDeviceEntry`, and calls `pause` on disconnect.
- Implement `RelayProjection` with Part C's `RecordProjection` and supply the
  synchronized list and the appropriate thread keyring. Call
  `follow(threadId)` when the key is available. The adapter authenticates the
  envelopes and returns a cursor only after the record commit. The connection
  exposes the projection's reads and events through the shared `DataSource`
  methods and emits connection state.
- The `onMessage` hook receives the mailbox, presence, grants and control replies
  in wire order after identity sync. Its consumer verifies envelopes and sends
  ACKs only after durable processing. `send()` returns false if the session or
  outbound buffer cannot accept the message. The caller retains delivery state.
- `onIssue` reports transport and verification failures by code. A signed record
  that contradicts the committed chain stops sync immediately. A contradictory
  relay head hint gets one retry. The live desktop shows a recovery banner in
  `needs_recovery`; the SQLCipher thread index and history remain readable offline.
  An authenticated break saves an account-scoped recovery flag in SQLCipher.
  Restore the original relay history from a trusted writer or backup that retains
  the client's last verified writer record. Then select **重新验证历史**. The
  desktop resubscribes from just before each saved head and verifies that exact
  signed record before applying its contiguous tail. It commits records and
  cursors together as usual. Sending stays paused until verification finishes
  and the recovery flag is cleared durably. If a storage write fails, restore
  access to the same local store and retry. An interrupted retry leaves the flag
  set. A source that does not contain the saved writer record cannot clear it.
