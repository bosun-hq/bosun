// Test app of the PR and issue panel (PrPanel.test.tsx, PrPanelScreenshots.test.tsx): the demo window over a scripted
// `githubPreviews` source (testing/fixtures/prPanelPreviews.ts), so every state of the Desktop-PR-Issue board can be
// reached. The scene is the app's storage `scene` (a PreviewScenario, or `demo` for the demo PRs, `board` for the board's
// PR #650). Keys change the source while it runs, so nothing of the probe is drawn:
//   ⌘⌥1 gh is logged in (scenario ready)   ⌘⌥2 the machine goes offline with a cached snapshot   ⌘⌥3 the machine goes offline, no cache
//   ⌘⌥4 gh is signed out                    ⌘⌥9 write the source's counters to storage `stats`
// Scene `checkout:<outcome>[:<variant>]` gives the source a signed checkout (#688) that answers `applied` or a refusal reason (`busy`,
// `stale`, `delivery_unknown`, ...); `checkout:none` has none. The variant `slow` answers after a second, `moves` has the panel read the PR
// at another commit while the confirmation is open, `scratch` makes the thread a scratch thread and `revoked` revokes its writer.
// Stats then carry `asked` (confirmations) and `signed` (commits it would sign).
// Scenes `code`, `code-many` (39 files: a second page), `code-big` (one 1,700-row patch), `code-empty`, `code-truncated`, `code-error` (the
// diff pages fail) and `code-loading` (the diff pages never arrive) are the board's PR #650 with what the 代码 view reads.
// Scene `issue-link` adds a message that links an issue of the PRs' repository (issue 40); `issue-link:<variant>` shapes what that
// issue reads: `many` (a second page of comments and events), `comments-error` and `comments-rate` (the comments section fails),
// `offline` (the cached snapshot), `loading` (never answers), `hostile` (a hostile description).
// Scenes `board-checks` and `board-checks-truncated` are the board's PR for the 检查 view; `board-checks-v2`, `board-checks-v2:one` and
// `board-checks-v2:bad` the same with version 2 check rows (§5.6.2).
// Scene `empty` mounts the panel alone with no target (Desktop-PR-Issue figure 10), which no thread reaches today.
// The data is invented; no production entry imports this file.
import type { GitHubTarget } from "@bosun/protocol";
import { keymap, mount, signal, Storage, View } from "nsh";
import { Desktop } from "../Desktop";
import { FakeDataSource } from "./fixtures/fake";
import { BOARD_HEAD_SHA, boardPrWithCheckRuns, boardPrWithChecks, codeScene, demoPr, FakePreviews, type PreviewScenario } from "./fixtures/prPanelPreviews";
import { ScriptedCheckout } from "./fixtures/prCheckout";
import { FakeProjectSource } from "./fixtures/projects";
import type { PullRequest, ThreadSummary } from "../src/data/types";
import { createStore, type Store } from "../src/store";
import { PrPanel } from "../src/ui/pr-panel/PrPanel";

const STATES = new Set<string>(["loading", "gh_not_logged_in", "gh_missing", "github_no_access", "not_found", "unavailable", "offline_cached",
  "offline_empty", "rate_limited", "expired_once", "busy_once"]);

/** A description an agent or a stranger could write: a remote image, raw HTML and a script link. */
const HOSTILE = [
  "![tracking pixel](https://evil.example/pixel.png)",
  "",
  '<img src="https://evil.example/html.png">',
  "",
  "[click](javascript:alert(1))",
].join("\n");

const boardRecord: PullRequest = {
  repo: "bosun-hq/bosun", number: 650, title: "Fix the packaged staging network grant", state: "open",
  baseBranch: "main", headBranch: "mbp/649-staging-nsh-network", headSha: BOARD_HEAD_SHA,
  checks: [
    { name: "lint", state: "passed" }, { name: "test-linux", state: "passed" }, { name: "test-macos", state: "failed" },
    { name: "relay-image", state: "passed" }, { name: "package-macos", state: "pending" },
  ],
  reviewDecision: "approved", reviews: [{ author: "claude-bosun", state: "approved" }], files: [],
  snapshot: { source: "record", syncFailed: false },
};

class TrackedSource extends FakeDataSource {
  constructor(private readonly board: boolean, previews: FakePreviews | undefined, issueLink = false, private readonly headChanged = false,
    checkout?: ScriptedCheckout, private readonly shape?: (summary: ThreadSummary) => ThreadSummary) {
    super({
      connectDelayMs: 0, ...(previews && { githubPreviews: previews }), ...(checkout && { checkoutPullRequest: checkout.run }),
      // Scene `issue-link`: a message of the thread links an issue of the PRs' repository.
      ...(issueLink && { timelineFixture: (thread, items) => thread === "t-pay"
        ? [...items, { kind: "assistant", id: "issue-link", md: "Tracked in [issue 40](https://github.com/example/pay-gateway/issues/40)", streaming: false }]
        : items }),
    });
  }

  override async threads() {
    const entries = await super.threads();
    return this.shape ? entries.map((entry) => ({ ...this.shape!(entry), seq: entry.seq })) : entries;
  }

  override async thread(id: string) {
    const snapshot = await super.thread(id);
    if (this.shape) snapshot.summary = this.shape(snapshot.summary);
    // Scene `head-changed`: the thread's own record is at another commit than the preview reads.
    if (this.headChanged && snapshot.details) {
      snapshot.details = { ...snapshot.details, pullRequests: snapshot.details.pullRequests.map((pr) => ({ ...pr, headSha: "c".repeat(40) })) };
    }
    if (this.board && snapshot.details) {
      snapshot.details = { ...snapshot.details, pullRequests: [boardRecord, ...snapshot.details.pullRequests.filter((pr) => pr.number !== 650)] };
    }
    return snapshot;
  }
}

mount(() => {
  const source = signal<TrackedSource | undefined>(undefined);
  const alone = signal<Store | undefined>(undefined);
  let previews: FakePreviews | undefined;
  let checkout: ScriptedCheckout | undefined;
  const scenario = (next: PreviewScenario) => { if (previews) previews.scenario = next; };
  keymap.bind({
    "mod+alt+1": () => scenario("ready"),
    "mod+alt+2": () => scenario("offline_cached"),
    "mod+alt+3": () => scenario("offline_empty"),
    "mod+alt+4": () => scenario("gh_not_logged_in"),
    "mod+alt+9": () => {
      if (previews) void Storage.setItem("stats", JSON.stringify({
        opened: previews.opened.length, closed: previews.closed.length, focused: previews.focused, refreshed: previews.refreshed,
        threads: previews.opened.map((open) => open.thread),
        asked: checkout?.asked ?? 0, signed: checkout?.signed ?? [],
      }));
    },
  });
  void Storage.getItem("scene").then((name) => {
    const scene = name ?? "demo";
    if (scene === "empty") {
      const store = createStore(new FakeDataSource({ connectDelayMs: 0 }));
      void store.load();
      alone.set(store);
      return;
    }
    const code = scene.startsWith("code");
    const board = scene === "board" || scene === "board-offline" || scene.startsWith("board-checks") || scene.startsWith("timeline") || code;
    const [base, variant, extra] = scene.split(":");
    previews = scene === "no_source" ? undefined : new FakePreviews({
      scenario: scene === "board-offline" || variant === "offline" ? "offline_cached" : variant === "loading" ? "loading" : STATES.has(scene) ? scene as PreviewScenario : "ready",
      // The 检查 view: every kind of check, and a truncated capture.
      ...(scene === "board-checks" && { fixture: (_target: GitHubTarget, now: number) => boardPrWithChecks(now) }),
      // Version 2 check rows (durations, provider label, run link): `board-checks-v2`, `:one` (one duration), `:same` (one label on every row), `:truncated` and `:bad` (rows not to trust).
      ...(base === "board-checks-v2" && { fixture: (_target: GitHubTarget, now: number) => boardPrWithCheckRuns(now, variant) }),
      ...(scene === "board-checks-v2:truncated" && { truncatedSections: ["checks"] as const }),
      ...(scene === "board-checks-truncated" && { fixture: (_target: GitHubTarget, now: number) => boardPrWithChecks(now), truncatedSections: ["checks"] as const }),
      ...((scene === "section_error" || variant === "comments-error" || variant === "comments-rate") && { failingSections: ["comments"] as const }),
      ...(variant === "comments-rate" && { rateLimited: true }),
      ...(variant === "many" && { manyIssueRows: true }),
      ...(code && { fixture: (target: { kind: string; number: number }, now: number) => (target.kind === "pr" && target.number === 650 ? codeScene(scene, now) : demoPr(target.number, now)) }),
      ...(scene === "code-error" && { failingSections: ["diff"] as const }),
      ...(scene === "code-loading" && { stallSections: ["diff"] as const }),
      ...(scene === "code-truncated" && { truncatedSections: ["diff"] as const }),
      ...((scene === "hostile" || variant === "hostile") && { body: HOSTILE }),
      // Scenes of the 动态 tab: a long-lived PR, a timeline that cannot be read, one that is still being read.
      ...(scene === "timeline" && { rich: true }),
      ...(scene === "timeline-error" && { failingSections: ["timeline"] as const }),
      ...(scene === "timeline-loading" && { hangingSections: ["timeline"] as const }),
    });
    checkout = base === "checkout" && variant && variant !== "none" ? new ScriptedCheckout(variant, extra === "slow" ? 1_000 : 0, extra === "moves" ? () => previews?.moveHead("f".repeat(40)) : undefined) : undefined;
    const shape = base !== "checkout" ? undefined
      : extra === "scratch" ? (summary: ThreadSummary) => ({ ...summary, location: { ...summary.location, scratch: true as const } })
      : extra === "revoked" ? (summary: ThreadSummary) => ({ ...summary, writerRevoked: true as const })
      : undefined;
    source.set(new TrackedSource(board, previews, base === "issue-link", scene === "head-changed", checkout, shape));
  });
  return (
    <If when={alone()} else={
      <If when={source()}>
        {(s) => <Desktop fixture source={s()} projectSource={new FakeProjectSource()} />}
      </If>
    }>
      {(store) => <View class="flex-1 bg-background"><PrPanel store={store()} target={() => null} /></View>}
    </If>
  );
});
