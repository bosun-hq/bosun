// A `GitHubPreviewSource` with no machine behind it, for the demo, the nsh tests and the screenshots of the PR and issue
// panel. It speaks the headless client's contract (src/data/github-previews.ts): `open` starts a read, `state()` /
// `subscribe()` report it, `focus()` / `refresh()` revalidate, `show()` / `next()` page, `close()` ends it. What it reports
// is scripted by `scenario`, so every state of the board can be reached; the data is invented and never reaches a
// production path (only FakeDataSource and the testing apps import this file).
import type { GitHubOverview, GitHubPage, GitHubSection, GitHubSectionItems, GitHubTarget } from "@bosun/protocol";
import { BOARD_DIFF, BOARD_FILES, STATE_DIFF, STATE_FILES, bigDiff, bigFile, manyDiff, manyFiles } from "./prCode";
import type { GitHubPreviewFailure, GitHubPreviewPanel, GitHubPreviewSource, GitHubPreviewState } from "../../src/data/github-previews";

export type PreviewScenario =
  | "ready"
  /** Never answers: the loading skeleton. */
  | "loading"
  | "gh_not_logged_in" | "gh_missing" | "github_no_access" | "not_found" | "unavailable"
  /** The writer is offline and the account's store holds the snapshot (`cachedAgoMs` old). */
  | "offline_cached"
  | "offline_empty"
  | "rate_limited"
  /** The first read of every panel is `expired`; the next one succeeds. */
  | "expired_once"
  /** The first read of every panel is `busy` (the writer's two reads in flight are taken); the next one succeeds. */
  | "busy_once";

export type PreviewFixture = {
  overview: Omit<GitHubOverview, "snapshot" | "fetchedAt">;
  sections: Partial<{ [S in GitHubSection]: GitHubSectionItems[S][] }>;
};

export const PAGE_ROWS = 25;
const SHA = (seed: string) => (seed.repeat(40)).slice(0, 40);
export const BOARD_HEAD_SHA = SHA("a6");
const actor = (login: string) => ({ login });

/** The PR of the board (Desktop-PR-Issue figure 1): five checks, one failing and one running, an approval, two comments. */
export function boardPr(now: number): PreviewFixture {
  const ago = (min: number) => now - min * 60_000;
  return {
    overview: {
      kind: "pr", repo: "bosun-hq/bosun", number: 650,
      summary: {
        title: "Fix the packaged staging network grant",
        body: [
          "The packaged staging build could not reach the relay because the network grant was dropped when `packaged` was true. This keeps the sandbox rules, and adds the staging hosts.",
          "",
          "- Packaged builds with `staging = true` now allow `relay.staging.example.test` and the STUN host.",
          "- Production packages keep `deny_all`, with a new unit test for each case.",
          "- The `nsh` wrapper passes the grant through to the child process.",
          "",
          "#### Test plan",
          "",
          "- [x] cargo test -p bosun-daemon network_grant",
          "- [ ] Packaged staging app reaches the relay on the MacBook Pro",
          "",
          "---",
          "",
          "Generated with [Claude Code](https://claude.com/claude-code)",
        ].join("\n"),
        bodyTruncated: false, state: "open", author: actor("demo-agent"), createdAt: ago(60), updatedAt: ago(12),
        draft: false, baseBranch: "main", headBranch: "mbp/649-staging-nsh-network", baseSha: SHA("b"), headSha: BOARD_HEAD_SHA,
        additions: 42, deletions: 9, changedFiles: 5,
      },
    },
    sections: {
      checks: [
        { id: "run:1", name: "lint", status: "completed", conclusion: "success", at: ago(30) },
        { id: "run:2", name: "test-linux", status: "completed", conclusion: "success", at: ago(26) },
        { id: "run:3", name: "test-macos", status: "completed", conclusion: "failure", at: ago(24) },
        { id: "run:4", name: "relay-image", status: "completed", conclusion: "success", at: ago(20) },
        { id: "run:5", name: "package-macos", status: "in_progress", conclusion: null, at: ago(1) },
      ],
      reviews: [{ id: "review:r1", author: actor("claude-bosun"), state: "APPROVED", body: "Looks right. Production still denies everything.", bodyTruncated: false, at: ago(20) }],
      comments: [
        { id: "conversation:1", source: "conversation", author: actor("demo-agent"), body: "Opening for review. Fixes #649.", bodyTruncated: false, at: ago(58), path: null, line: null },
        { id: "conversation:2", source: "conversation", author: actor("claude-bosun"),
          body: "Verified on the MacBook Pro: the staging package now connects. `test-macos` fails on a flaky keychain prompt, rerunning.",
          bodyTruncated: false, at: ago(8), path: null, line: null },
      ],
      // As the writer sends them: a commit has no actor (its author is not the event's), and a comment or a review shares the
      // tail of its id with the row of `comments` or `reviews` (`event:1` and `conversation:1`).
      timeline: [
        { id: "event:c1", event: "committed", actor: null, at: ago(59) },
        { id: "event:c2", event: "committed", actor: null, at: ago(52) },
        { id: "event:1", event: "commented", actor: actor("demo-agent"), at: ago(58) },
        { id: "event:c3", event: "committed", actor: null, at: ago(31) },
        { id: "event:r1", event: "reviewed", actor: actor("claude-bosun"), at: ago(20) },
        { id: "event:2", event: "commented", actor: actor("claude-bosun"), at: ago(8) },
      ],
      files: BOARD_FILES,
      diff: BOARD_DIFF,
    },
  } as PreviewFixture;
}

/** The board's PR with more to read in 代码 (`variant`): every state a diff row can be in, a second page of files and diffs, or one big patch. */
export function codePr(now: number, variant: "states" | "many" | "big"): PreviewFixture {
  const base = boardPr(now);
  const [files, diff] = variant === "states" ? [[...BOARD_FILES, ...STATE_FILES], [...BOARD_DIFF, ...STATE_DIFF]]
    : variant === "many" ? [[...BOARD_FILES, ...manyFiles()], [...BOARD_DIFF, ...manyDiff()]]
    : [[bigFile(), ...BOARD_FILES], [bigDiff(), ...BOARD_DIFF]];
  return { ...base, sections: { ...base.sections, files, diff } } as PreviewFixture;
}

/** What the scenes of PrPanelApp that start with `code` read for PR #650: `code-many`, `code-big`, `code-empty`, `code-truncated` (the
 * capture left a file's row out) and, for every other one, the board's files and the states a diff row can be in. */
export function codeScene(scene: string, now: number): PreviewFixture {
  if (scene === "code-many") return codePr(now, "many");
  if (scene === "code-big") return codePr(now, "big");
  const base = boardPr(now);
  if (scene === "code-empty") return { ...base, sections: { ...base.sections, files: [], diff: [] } } as PreviewFixture;
  const states = codePr(now, "states");
  if (scene === "code-truncated") {
    const diff = (states.sections.diff ?? []).filter((row) => row.path !== "scripts/release.sh");
    return { ...states, sections: { ...states.sections, diff } } as PreviewFixture;
  }
  return states;
}

/** The board's PR #650 with version 2 check rows (§5.6.2, #749): what a writer that answers `checkRowVersion: 2` sends.
 * - default: durations, the provider label and a run link on most rows; a run with none of the new fields (`release-notes`), a queued one
 *   with null times, a cancelled one without a link and a commit status as the original five fields;
 * - `one`: only one finished run has a duration (the ranking needs two);
 * - `same`: the default rows with one provider label on every labelled row;
 * - `bad`: rows a reader must not trust: a URL that is another repository's, a `details_url`-style address, a query string, a
 *   completion that does not match `at`, and an end before its start. */
export function boardPrWithCheckRuns(now: number, variant = ""): PreviewFixture {
  const base = boardPr(now);
  const ago = (min: number) => now - min * 60_000;
  const url = (id: number) => `https://github.com/bosun-hq/bosun/runs/${id}`;
  const done = (id: number, name: string, conclusion: string, endedMinutesAgo: number, seconds: number, extra: Record<string, unknown> = {}) => {
    const at = ago(endedMinutesAgo);
    return { id: `run:${id}`, name, status: "completed", conclusion, at, startedAt: at - seconds * 1000, completedAt: at, workflow: "GitHub Actions", url: url(9000 + id), ...extra };
  };
  const status = { id: "status:1", name: "ci/legacy-deploy", status: "pending", conclusion: "pending", at: ago(2) };
  let rows: unknown[];
  if (variant === "bad") {
    rows = [
      done(1, "lint", "success", 30, 38, { url: "https://github.com/other/repo/runs/9001" }),
      done(2, "test-linux", "success", 26, 252, { url: "https://github.com/bosun-hq/bosun/runs/9002?check_suite_focus=true" }),
      done(3, "test-macos", "failure", 24, 363, { url: "https://github.com/bosun-hq/bosun/actions/runs/1/job/9003" }),
      done(4, "relay-image", "success", 20, 115, { completedAt: ago(19) }),
      done(5, "package-macos", "success", 18, 60, { startedAt: ago(17) }),
      done(6, "docs-links", "success", 17, 30, { url: "https://github.com/bosun-hq/bosun/runs/0" }),
      done(7, "release-notes", "success", 15, 20),
    ];
  } else if (variant === "one") {
    rows = [
      done(1, "lint", "success", 30, 38),
      { id: "run:2", name: "test-linux", status: "completed", conclusion: "success", at: ago(26) },
      { id: "run:3", name: "test-macos", status: "completed", conclusion: "failure", at: ago(24), startedAt: null, completedAt: ago(24), workflow: "GitHub Actions", url: url(9003) },
    ];
  } else {
    rows = [
      done(1, "lint", "success", 30, 38, { workflow: "ci" }),
      done(2, "test-linux", "success", 26, 252, { workflow: "ci" }),
      done(3, "test-macos", "failure", 24, 363, { workflow: "ci" }),
      done(4, "relay-image", "success", 20, 115, { workflow: "release" }),
      { id: "run:5", name: "package-macos", status: "in_progress", conclusion: null, at: now - 72_000, startedAt: now - 72_000, completedAt: null, workflow: "release", url: url(9005) },
      done(6, "docs-links", "skipped", 29, 0),
      { id: "run:7", name: "release-notes", status: "completed", conclusion: "neutral", at: ago(28) },
      done(8, "e2e-ios", "cancelled", 22, 95, { url: null }),
      { id: "run:9", name: "package-linux", status: "queued", conclusion: null, at: null, startedAt: null, completedAt: null, workflow: "release", url: url(9009) },
      { id: "run:10", name: "approve-deploy", status: "completed", conclusion: "action_required", at: ago(21), startedAt: null, completedAt: ago(21), workflow: null, url: url(9010) },
      status,
    ];
  }
  // `same`: every labelled row reads "GitHub Actions" (a label that repeats on each row is not drawn).
  if (variant === "same") rows = rows.map((row) => ((row as { workflow?: unknown }).workflow ? { ...(row as object), workflow: "GitHub Actions" } : row));
  return { ...base, sections: { ...base.sections, checks: rows as GitHubSectionItems["checks"][] } };
}

/** The board's PR with every kind of check the data can carry (the 检查 view): failed, cancelled, running (a check run and a commit
 * status), waiting for a runner, passed, skipped and neutral. */
export function boardPrWithChecks(now: number): PreviewFixture {
  const base = boardPr(now);
  const ago = (min: number) => now - min * 60_000;
  const rows: GitHubSectionItems["checks"][] = [
    { id: "run:1", name: "lint", status: "completed", conclusion: "success", at: ago(30) },
    { id: "run:2", name: "test-linux", status: "completed", conclusion: "success", at: ago(26) },
    { id: "run:3", name: "test-macos", status: "completed", conclusion: "failure", at: ago(24) },
    { id: "run:4", name: "relay-image", status: "completed", conclusion: "success", at: ago(20) },
    { id: "run:5", name: "package-macos", status: "in_progress", conclusion: null, at: now - 72_000 },
    { id: "run:6", name: "docs-links", status: "completed", conclusion: "skipped", at: ago(29) },
    { id: "run:7", name: "release-notes", status: "completed", conclusion: "neutral", at: ago(28) },
    { id: "run:8", name: "e2e-ios", status: "completed", conclusion: "cancelled", at: ago(22) },
    { id: "run:9", name: "package-linux", status: "queued", conclusion: null, at: null },
    { id: "run:10", name: "approve-deploy", status: "completed", conclusion: "action_required", at: ago(21) },
    // A commit status is listed once per update, newest first: this context was pending twice (the older row is dropped).
    { id: "status:1", name: "ci/legacy-deploy", status: "pending", conclusion: "pending", at: ago(2) },
    { id: "status:2", name: "ci/legacy-deploy", status: "pending", conclusion: "pending", at: ago(9) },
  ];
  return { ...base, sections: { ...base.sections, checks: rows } };
}

/** `boardPr` with the events a longer-lived PR has: a label, a rename, a force push, a long comment and an unknown event, and
 * enough rows for a second page (25 per page). The data is invented. */
export function timelinePr(now: number): PreviewFixture {
  const base = boardPr(now);
  const ago = (min: number) => now - min * 60_000;
  const long = [
    "Review notes, in order:", "", "1. `network_grant.rs` keeps `deny_all` for production, as the description says.",
    "2. The staging hosts are listed in one place, which is good.", "3. The unit test for the packaged case covers the dropped grant.",
    "4. `nsh.rs` forwards the grant to the child, so the wrapper needs no change.", "5. `Info.plist` gains the network entitlement for staging only.",
    "6. `docs/staging.md` is updated.", "", "[details](https://example.invalid/review)", "", "![diagram](https://evil.example/pixel.png)",
  ].join("\n");
  const bulk = Array.from({ length: 24 }, (_, i) => ({ id: `event:bulk${i}`, event: i % 3 === 0 ? "labeled" : i % 3 === 1 ? "unlabeled" : "assigned", actor: actor("demo-agent"), at: ago(57) + i * 1_000 }));
  return {
    overview: base.overview,
    sections: {
      ...base.sections,
      comments: [
        ...(base.sections.comments ?? []),
        { id: "conversation:long", source: "conversation", author: actor("claude-bosun"), body: long, bodyTruncated: false, at: ago(5), path: null, line: null },
      ],
      // Chronological, as the writer sends them.
      timeline: [
        ...bulk,
        ...(base.sections.timeline ?? []),
        { id: "event:long", event: "commented", actor: actor("claude-bosun"), at: ago(5) },
        { id: "event:fp", event: "head_ref_force_pushed", actor: actor("demo-agent"), at: ago(4) },
        { id: "event:rn", event: "renamed", actor: actor("demo-agent"), at: ago(3) },
        { id: "event:sub", event: "subscribed", actor: actor("demo-agent"), at: ago(3) },
        { id: "event:odd", event: "head_ref_flipped", actor: actor("demo-agent"), at: ago(2) },
      ].sort((a, b) => a.at - b.at),
    },
  } as PreviewFixture;
}

/** The demo threads' PRs (src/data/fixtures.ts): `example/pay-gateway` #88 and #85. */
export function demoPr(number: number, now: number): PreviewFixture | null {
  const ago = (min: number) => now - min * 60_000;
  if (number === 88) {
    return {
      overview: {
        kind: "pr", repo: "example/pay-gateway", number: 88,
        summary: {
          title: "Fix callback signature on raw body", body: "Verify the signature on the raw request body, not on re-serialized JSON.",
          bodyTruncated: false, state: "open", author: actor("callback-author"), createdAt: ago(300), updatedAt: ago(5),
          draft: false, baseBranch: "main", headBranch: "fix/callback-signature", baseSha: SHA("c"), headSha: "88a433006e43e0c858cba84b0574cc81c1e626d0",
          additions: 2, deletions: 1, changedFiles: 1,
        },
      },
      sections: {
        checks: ["Callback tests", "Typecheck", "Lint"].map((name, i) => ({ id: `run:${i}`, name, status: "completed", conclusion: "success", at: ago(10) })),
        reviews: [{ id: "review:1", author: actor("callback-reviewer"), state: "APPROVED", body: "", bodyTruncated: false, at: ago(20) }],
        comments: [],
        timeline: [],
        files: [{ path: "src/callback.ts", previousPath: null, status: "modified", additions: 2, deletions: 1 }],
        // A line a stranger could write: Markdown that must stay text.
        diff: [{
          path: "src/callback.ts", state: "complete",
          patch: ["diff --git a/src/callback.ts b/src/callback.ts", "--- a/src/callback.ts", "+++ b/src/callback.ts", "@@ -10,3 +10,4 @@",
            " const key = secret();", "-const body = JSON.stringify(await request.json());", "+const body = await request.text();",
            "+[fixture](https://example.test/patch)", " verify(key, body);", ""].join("\n"),
        }],
      },
    } as PreviewFixture;
  }
  if (number === 85) {
    return {
      overview: {
        kind: "pr", repo: "example/pay-gateway", number: 85,
        summary: {
          title: "Log callback payload size", body: "", bodyTruncated: false, state: "open", author: actor("callback-author"), createdAt: ago(900), updatedAt: ago(60),
          draft: false, baseBranch: "main", headBranch: "chore/callback-logging", baseSha: SHA("c"), headSha: "85c453006e43e0c858cba84b0574cc81c1e626d0",
          additions: 1, deletions: 0, changedFiles: 1,
        },
      },
      sections: {
        checks: [{ id: "run:0", name: "Callback tests", status: "queued", conclusion: null, at: null }],
        reviews: [], comments: [], timeline: [],
        files: [{ path: "src/callback.ts", previousPath: null, status: "modified", additions: 1, deletions: 0 }],
      },
    } as PreviewFixture;
  }
  return null;
}

/** The issue of the demo repository (Desktop-PR-Issue figure 6): a checklist in the description, events of the kinds the timeline
 * gives, and comments with Markdown. `many` makes 30 comments and 30 events, so each section has a second page. */
export function demoIssue(number: number, now: number, many = false): PreviewFixture | null {
  if (number !== 40) return null;
  const ago = (min: number) => now - min * 60_000;
  const comments = [
    { id: "conversation:1", source: "conversation", author: actor("callback-reviewer"), body: "Seen on the 3rd retry.", bodyTruncated: false, at: ago(900), path: null, line: null },
    { id: "conversation:2", source: "conversation", author: actor("callback-author"),
      body: ["#### Overnight QA round 1", "", "Main `45e84b11e830`. Replayed the callbacks on staging:", "", "- [x] timeout on the first try: charged once",
        "- [ ] timeout on the third try: charged twice", "", "Details in [the runbook](https://example.com/runbook)."].join("\n"),
      bodyTruncated: false, at: ago(600), path: null, line: null },
    { id: "conversation:3", source: "conversation", author: actor("callback-reviewer"), body: "Confirmed with the idempotency key in place.", bodyTruncated: false, at: ago(30), path: null, line: null },
  ];
  const events = [
    { id: "event:1", event: "labeled", actor: actor("callback-author"), at: ago(9000) },
    { id: "event:2", event: "assigned", actor: actor("callback-author"), at: ago(8900) },
    { id: "event:3", event: "cross-referenced", actor: actor("callback-reviewer"), at: ago(1200) },
    { id: "event:4", event: "subscribed", actor: actor("callback-reviewer"), at: ago(1100) },
    { id: "event:5", event: "referenced", actor: actor("callback-author"), at: ago(700) },
    { id: "event:6", event: "renamed", actor: actor("callback-author"), at: ago(300) },
  ];
  // `many`: 30 of each, oldest first like the writer's pages (a second page of five after the first 25).
  const manyComments = Array.from({ length: 30 }, (_, i) => ({
    id: `conversation:${i + 1}`, source: "conversation", author: actor("callback-reviewer"), body: `Comment ${i + 1}`, bodyTruncated: false,
    at: ago(1500 - i * 45), path: null, line: null,
  }));
  const manyEvents = Array.from({ length: 30 }, (_, i) => ({
    id: `event:${i + 1}`, event: ["labeled", "assigned", "cross-referenced", "renamed", "referenced"][i % 5], actor: actor("callback-author"), at: ago(9000 - i * 250),
  }));
  return {
    overview: {
      kind: "issue", repo: "example/pay-gateway", number: 40,
      summary: {
        title: "Callback retries double-charge on timeout",
        body: ["Track what is left before callbacks are safe to retry.", "", "- [x] Reproduce the double charge", "- [ ] Idempotency key on retry",
          "- [ ] Replay the failing callbacks on staging", "", "See `src/callback.ts` and [the runbook](https://example.com/runbook)."].join("\n"),
        bodyTruncated: false, state: "open", author: actor("callback-author"), createdAt: ago(9000), updatedAt: ago(30),
      },
    },
    sections: {
      comments: many ? manyComments : comments,
      timeline: many ? manyEvents : events,
    },
  } as PreviewFixture;
}

type Listener = (state: GitHubPreviewState) => void;
const empty = (): GitHubPreviewState => ({ status: "loading", overview: null, pages: [], refreshing: false, loadingSection: false, error: null, sectionError: null });
const key = (t: GitHubTarget) => `${t.repo}#${t.number}`;

export type FakePreviewOptions = {
  scenario?: PreviewScenario;
  /** How long a read takes (default 0: the next macrotask). */
  delayMs?: number;
  /** How long the pages of a section take, instead of `delayMs` (a diff that arrives after the person left its tab). */
  delayMsFor?: Partial<Record<GitHubSection, number>>;
  /** The age of the cached snapshot of `offline_cached` (default 18 minutes). */
  cachedAgoMs?: number;
  /** The fixture of a target; the default knows the demo PRs and the board's PR #650. */
  fixture?: (target: GitHubTarget, now: number) => PreviewFixture | null;
  /** The board's PR #650 with a long-lived PR's events (`timelinePr`). */
  rich?: boolean;
  /** Replaces the Markdown of every PR's description (a hostile one, in a test). */
  body?: string;
  /** Whether a PR was merged by the signed command of the fake data source. */
  merged?: (target: GitHubTarget) => boolean;
  /** Sections whose last page says the capture omitted rows (`truncated`, §5.6.2). */
  truncatedSections?: readonly GitHubSection[];
  /** Sections whose pages always fail (`unavailable`, or a rate limit that lifts in 30 seconds with `rateLimited`). */
  failingSections?: readonly GitHubSection[];
  /** Sections whose pages never arrive (the loading state of one section while the rest is read). */
  stallSections?: readonly GitHubSection[];
  rateLimited?: boolean;
  /** The issue fixture with a second page of comments and of events. */
  manyIssueRows?: boolean;
  /** Sections whose first page never arrives (their loading skeleton). */
  hangingSections?: readonly GitHubSection[];
  now?: () => number;
};

class FakePanel implements GitHubPreviewPanel {
  private current = empty();
  private readonly listeners = new Set<Listener>();
  private revision = 0;
  private ended = false;
  private shown: GitHubSection | null;
  /** As the live panel's `pagesInFlight`: a page asked for twice at once (by `load` and by `show`) is read once. */
  private readonly inFlight = new Set<string>();

  constructor(private readonly source: FakePreviews, readonly thread: string, readonly target: GitHubTarget, first?: GitHubSection) {
    this.shown = first ?? null;
  }

  state(): GitHubPreviewState { return this.current; }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.current);
    return () => this.listeners.delete(listener);
  }

  private update(patch: Partial<GitHubPreviewState>): void {
    if (this.ended) return;
    this.current = { ...this.current, ...patch };
    for (const listener of this.listeners) listener(this.current);
  }

  /** The machine reports the PR at another commit, at once (a push that lands while the person is deciding). */
  moveHead(headSha: string): void {
    const overview = this.current.overview;
    if (overview?.kind !== "pr") return;
    this.update({ overview: { ...overview, summary: { ...overview.summary, headSha } } });
  }

  close(): void {
    this.ended = true;
    this.current = empty();
    this.listeners.clear();
    this.source.closed.push({ thread: this.thread, target: this.target });
  }

  /** As the live panel: a focus joins the read in flight (it sends nothing new), a manual refresh always reads. */
  private loading: Promise<void> | undefined;
  focus(): Promise<void> {
    if (this.loading) return this.loading;
    this.source.focused++;
    return this.start();
  }
  refresh(): Promise<void> { this.source.refreshed++; return this.start(); }
  private start(): Promise<void> {
    const loading = this.load().finally(() => { if (this.loading === loading) this.loading = undefined; });
    this.loading = loading;
    return loading;
  }

  private async load(): Promise<void> {
    if (this.ended) return;
    const revision = ++this.revision;
    const { options } = this.source;
    const now = this.source.now();
    const cached = this.current.overview;
    const scenario = this.source.scenario;
    this.update({ status: cached ? "stale" : "loading", refreshing: true, error: null, sectionError: null });
    if (scenario === "loading") return;
    await this.source.wait();
    if (this.ended || revision !== this.revision) return;
    const fixture = (options.fixture ?? this.source.defaultFixture)(this.target, now);
    const fail = (error: GitHubPreviewFailure) => this.update({ status: this.current.overview ? "stale" : "error", refreshing: false, loadingSection: false, error });
    switch (scenario) {
      case "gh_not_logged_in": case "gh_missing": case "github_no_access": case "not_found": case "unavailable":
        // A denial clears what was shown, as the live panel does.
        this.update({ ...empty(), status: "error", error: { code: scenario } });
        return;
      case "rate_limited":
        return fail({ code: "rate_limited", retryAt: now + 30_000 });
      case "expired_once": case "busy_once":
        if (!this.source.expiredServed.has(this.thread + key(this.target))) {
          this.source.expiredServed.add(this.thread + key(this.target));
          return fail({ code: scenario === "busy_once" ? "busy" : "expired" });
        }
        break;
      case "offline_empty":
        return fail({ code: "machine_offline" });
      case "offline_cached": {
        if (!fixture) return fail({ code: "machine_offline" });
        const at = now - (options.cachedAgoMs ?? 18 * 60_000);
        const overview = this.source.overviewOf(fixture, at, this.target);
        this.update({ overview, pages: this.source.allPages(fixture, overview), status: "stale", refreshing: false, error: { code: "machine_offline" } });
        return;
      }
    }
    if (!fixture) return this.update({ ...empty(), status: "error", error: { code: "not_found" } });
    const overview = this.source.overviewOf(fixture, now, this.target);
    this.update({ overview, pages: [], status: "ready", refreshing: false, error: null });
    if (this.shown) await this.page(this.shown, null, revision);
  }

  async show(section: GitHubSection | null): Promise<void> {
    this.shown = section;
    this.update({ sectionError: null });
    if (section && this.current.status === "ready" && !this.current.pages.some((page) => page.section === section)) {
      await this.page(section, null, this.revision);
    }
  }

  async next(section: GitHubSection): Promise<void> {
    const last = this.current.pages.filter((page) => page.section === section).at(-1);
    if (this.current.status === "ready" && last?.next) await this.page(section, last.next, this.revision);
  }

  private async page(section: GitHubSection, cursor: string | null, revision: number): Promise<void> {
    const overview = this.current.overview;
    if (!overview || this.ended || revision !== this.revision) return;
    const fixture = (this.source.options.fixture ?? this.source.defaultFixture)(this.target, this.source.now());
    const id = JSON.stringify([revision, overview.snapshot, section, cursor]);
    if (this.inFlight.has(id)) return;
    this.inFlight.add(id);
    this.update({ loadingSection: true, sectionError: null });
    // The page never comes: the read stays in flight, as a machine that does not answer.
    if (this.source.options.stallSections?.includes(section)) await new Promise<never>(() => {});
    await this.source.wait(section);
    this.inFlight.delete(id);
    if (this.ended || revision !== this.revision) return;
    // The read never ends: the panel keeps this section loading (and, reading one at a time, waits on it).
    if (this.source.options.hangingSections?.includes(section)) return new Promise<void>(() => {});
    if (this.source.options.failingSections?.includes(section)) {
      this.update({ loadingSection: false, sectionError: this.source.options.rateLimited ? { code: "rate_limited", retryAt: this.source.now() + 30_000 } : { code: "unavailable" } });
      return;
    }
    const rows = (fixture?.sections[section] ?? []) as unknown[];
    const start = cursor ? Number(cursor.slice(1)) : 0;
    const chunk = rows.slice(start, start + PAGE_ROWS);
    const end = start + chunk.length;
    const page = {
      kind: overview.kind, repo: overview.repo, number: overview.number, snapshot: overview.snapshot, fetchedAt: this.source.now(),
      section, cursor, next: end < rows.length ? `c${end}` : null,
      truncated: end >= rows.length && !!this.source.options.truncatedSections?.includes(section), items: chunk,
    } as unknown as GitHubPage;
    const prior = this.current.pages.filter((item) => item.section === section).at(-1);
    this.update({ pages: [...this.current.pages, prior ? { ...page, fetchedAt: prior.fetchedAt } : page], loadingSection: false });
  }
}

export class FakePreviews implements GitHubPreviewSource {
  scenario: PreviewScenario;
  readonly opened: { thread: string; target: GitHubTarget; section?: GitHubSection }[] = [];
  readonly closed: { thread: string; target: GitHubTarget }[] = [];
  readonly panels: FakePanel[] = [];
  focused = 0;
  refreshed = 0;
  readonly expiredServed = new Set<string>();

  constructor(readonly options: FakePreviewOptions = {}) {
    this.scenario = options.scenario ?? "ready";
  }

  /** Every open panel reads the PR at `headSha` from now on, and shows it at once. */
  moveHead(headSha: string): void {
    for (const panel of this.panels) panel.moveHead(headSha);
  }

  now = (): number => (this.options.now ?? Date.now)();
  wait = (section?: GitHubSection): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, (section && this.options.delayMsFor?.[section]) ?? this.options.delayMs ?? 0));

  defaultFixture = (target: GitHubTarget, now: number): PreviewFixture | null => {
    if (target.kind === "issue") return demoIssue(target.number, now, this.options.manyIssueRows === true);
    if (target.repo === "bosun-hq/bosun" && target.number === 650) return (this.options.rich ? timelinePr : boardPr)(now);
    return demoPr(target.number, now);
  };

  overviewOf(fixture: PreviewFixture, at: number, target: GitHubTarget): GitHubOverview {
    const merged = this.options.merged?.(target);
    const base = fixture.overview as GitHubOverview;
    const summary = {
      ...base.summary, ...(this.options.body !== undefined && { body: this.options.body }),
      ...(merged && base.kind === "pr" && { state: "merged" as const }),
    };
    return { ...base, summary, snapshot: `snap${this.panels.length}`, fetchedAt: at } as GitHubOverview;
  }

  allPages(fixture: PreviewFixture, overview: GitHubOverview): GitHubPage[] {
    const sections = Object.keys(fixture.sections) as GitHubSection[];
    return sections.map((section) => ({
      kind: overview.kind, repo: overview.repo, number: overview.number, snapshot: overview.snapshot, fetchedAt: overview.fetchedAt,
      section, cursor: null, next: null, truncated: !!this.options.truncatedSections?.includes(section),
      items: (fixture.sections[section] ?? []).slice(0, PAGE_ROWS),
    }) as unknown as GitHubPage);
  }

  open(thread: string, target: GitHubTarget, section?: GitHubSection): GitHubPreviewPanel {
    this.opened.push({ thread, target, ...(section && { section }) });
    const panel = new FakePanel(this, thread, { ...target }, section);
    this.panels.push(panel);
    void panel.focus();
    // `focus()` above counts as the open's own read.
    this.focused--;
    return panel;
  }
}
