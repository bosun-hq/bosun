// A GitHub preview source with no network (the headless client API of #671, scripted): the PR and the issue of Desktop-PR-Issue as
// the thread's machine would return them, in pages, and the states the page must tell honestly: first read, offline snapshot, a
// machine that cannot read GitHub, a section that fails once. `log` lets a test see what the page asked for (open, refresh, page reads, close).
import { signal } from "nsh";
import type {
  GitHubCheck, GitHubComment, GitHubFile, GitHubOverview, GitHubPage, GitHubReview, GitHubSection, GitHubSectionItems, GitHubTarget,
  GitHubTimelineItem,
} from "@bosun/protocol";
import type {
  GitHubPreviewFailure, GitHubPreviewPanel, GitHubPreviewSource, GitHubPreviewState,
} from "../../src/data/github-previews";

export type FakeGitHubOptions = {
  /** What the first read does. `offline` has a snapshot from 18 minutes ago; `cold` has none. */
  mode?: "ready" | "loading" | "offline" | "offline-cold" | "error";
  /** The failure of mode `error`, or the one an offline snapshot lives with. */
  code?: string;
  retryAt?: number;
  /** Checks of the PR: all pass, or one fails and one is still running. */
  checks?: "ok" | "failing";
  pageSize?: number;
  comments?: number;
  /** Sections whose first read fails once (a retry then succeeds). */
  failOnce?: readonly GitHubSection[];
  /** The PR's state (default open) and head. */
  state?: "open" | "merged" | "closed";
};

const SHA = "88a433006e43e0c858cba84b0574cc81c1e626d0";
const BASE = "5d0f9fb1a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9";
const MIN = 60_000;
const login = (name: string) => ({ login: name });

const PATCH = (path: string) => [
  `diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`,
  "@@ -13,4 +13,5 @@ export async function callback(request: Request) {",
  " const secret = readSecret();",
  "-const body = JSON.stringify(await request.json());",
  "+const body = await request.text();",
  "+if (!body) throw new BadRequest();",
  " return verifySignature(body, secret);",
  " }", "",
].join("\n");

export function prData(options: FakeGitHubOptions, now: number) {
  const pageSize = options.pageSize ?? 25;
  const comments: GitHubComment[] = Array.from({ length: options.comments ?? 2 }, (_, index) => ({
    id: `c${index + 1}`, source: index === 1 ? "review" as const : "conversation" as const, author: login(index % 2 ? "claude-bosun" : "demo-agent"),
    body: index === 0 ? "Opening for review. Fixes #649." : `Verified on the MacBook Pro: the package connects (${index}). \`test-macos\` fails on a keychain prompt.`,
    bodyTruncated: false, at: now - (60 - index) * MIN, path: index === 1 ? "src/callback.ts" : null, line: index === 1 ? 14 : null,
  }));
  const checks: GitHubCheck[] = [
    { id: "run1", name: "lint", status: "completed", conclusion: "success", at: now - 40 * MIN },
    { id: "run2", name: "test-linux", status: "completed", conclusion: "success", at: now - 38 * MIN },
    ...(options.checks === "failing" ? [
      { id: "run3", name: "test-macos", status: "completed", conclusion: "failure", at: now - 20 * MIN },
      { id: "run4", name: "package-macos", status: "in_progress", conclusion: null, at: null },
    ] : [
      { id: "run3", name: "test-macos", status: "completed", conclusion: "success", at: now - 20 * MIN },
    ]),
  ];
  const reviews: GitHubReview[] = [
    { id: "r1", author: login("claude-bosun"), state: "COMMENTED", body: "", bodyTruncated: false, at: now - 30 * MIN },
    { id: "r2", author: login("claude-bosun"), state: "APPROVED", body: "Looks right.", bodyTruncated: false, at: now - 20 * MIN },
  ];
  const files: GitHubFile[] = [
    { path: "src/callback.ts", previousPath: null, status: "modified", additions: 18, deletions: 4 },
    { path: "src/signature.ts", previousPath: null, status: "modified", additions: 9, deletions: 2 },
    { path: "test/callback.test.ts", previousPath: null, status: "added", additions: 11, deletions: 0 },
    { path: "assets/logo.png", previousPath: null, status: "added", additions: 0, deletions: 0 },
  ];
  const timeline: GitHubTimelineItem[] = [
    { id: "e1", event: "committed", actor: login("demo-agent"), at: now - 60 * MIN },
    { id: "e2", event: "labeled", actor: login("demo-agent"), at: now - 55 * MIN },
    { id: "e3", event: "reviewed", actor: login("claude-bosun"), at: now - 20 * MIN },
    { id: "e4", event: "demilestoned", actor: null, at: now - 10 * MIN },
  ];
  const diff: GitHubSectionItems["diff"][] = [
    { path: "src/callback.ts", state: "complete", patch: PATCH("src/callback.ts") },
    { path: "src/signature.ts", state: "complete", patch: PATCH("src/signature.ts") },
    { path: "test/callback.test.ts", state: "too_large", patch: null },
    { path: "assets/logo.png", state: "binary", patch: null },
  ];
  const pr = (state: "open" | "merged" | "closed") => ({
    title: "Fix callback signature on raw body",
    body: ["The callback verified a re-serialised body, so a signature over the raw bytes never matched.", "",
      "- Read the raw body with `request.text()`", "- Keep the secret lookup as it was", "", "```ts", "const body = await request.text();", "```", "",
      "See also bosun-hq/bosun#650 and https://example.test/docs."].join("\n"),
    bodyTruncated: false, state, author: login("demo-agent"), createdAt: now - 60 * MIN, updatedAt: now - 12 * MIN,
    draft: false, baseBranch: "main", headBranch: "fix/callback-signature", baseSha: BASE, headSha: SHA,
    additions: 38, deletions: 6, changedFiles: files.length,
  });
  const issue: GitHubOverview["summary"] = {
    title: "Native diff viewer: parity with the desktop client",
    body: "Track what is left before the native diff view matches the desktop client.\n\n- [x] Unified and split layouts\n- [ ] 2,000-row native diff scrolls at 60 FPS",
    bodyTruncated: false, state: "open", author: login("demo-agent"), createdAt: now - 6 * 24 * 60 * MIN, updatedAt: now - 16 * 60 * MIN,
  };
  return { pageSize, pr, issue, sections: { comments, checks, reviews, files, timeline, diff } as { [S in GitHubSection]: GitHubSectionItems[S][] } };
}

class FakePanel implements GitHubPreviewPanel {
  private current: GitHubPreviewState = { overview: null, pages: [], status: "loading", refreshing: false, loadingSection: false, error: null, sectionError: null };
  private readonly listeners = new Set<(state: GitHubPreviewState) => void>();
  private ended = false;
  private section: GitHubSection | null;
  private revision = 0;
  private failed = new Set<GitHubSection>();
  private snapshots = 0;

  constructor(private readonly source: FakeGitHubPreviews, readonly thread: string, readonly target: GitHubTarget, first: GitHubSection | undefined) {
    this.section = first ?? null;
    this.failed = new Set(source.options.failOnce ?? []);
  }

  state() { return this.current; }
  subscribe(listener: (state: GitHubPreviewState) => void) {
    this.listeners.add(listener);
    listener(this.current);
    return () => this.listeners.delete(listener);
  }
  private update(patch: Partial<GitHubPreviewState>) {
    if (this.ended) return;
    this.current = { ...this.current, ...patch };
    for (const listener of this.listeners) listener(this.current);
  }
  close() { this.ended = true; this.listeners.clear(); this.source.log.update((rows) => [...rows, "close"]); }

  private overview(at: number): GitHubOverview {
    const data = prData(this.source.options, this.source.now());
    const base = { repo: this.target.repo, number: this.target.number, snapshot: `snap${++this.snapshots}`, fetchedAt: at };
    return this.target.kind === "pr"
      ? { ...base, kind: "pr", summary: data.pr(this.source.options.state ?? "open") }
      : { ...base, kind: "issue", summary: data.issue };
  }
  private failure(): GitHubPreviewFailure {
    const { code, retryAt } = this.source.options;
    return { code: code ?? "unavailable", ...(retryAt !== undefined && { retryAt }) };
  }

  async focus() { return this.load(); }
  async refresh() { this.source.log.update((rows) => [...rows, "refresh"]); return this.load(); }
  private async load() {
    const revision = ++this.revision;
    const { mode = "ready" } = this.source.options;
    const now = this.source.now();
    const old = this.current.overview;
    if (mode === "loading") {
      this.update({ status: old ? "stale" : "loading", refreshing: true, error: null });
      return;
    }
    this.update({ status: old ? "stale" : "loading", refreshing: true, error: null });
    await Promise.resolve();
    if (this.ended || revision !== this.revision) return;
    if (mode === "ready") {
      this.update({ overview: this.overview(now), pages: [], status: "ready", refreshing: false, error: null, sectionError: null });
      if (this.section) await this.loadPage(this.section, null);
    } else if (mode === "offline") {
      const overview = old ?? this.overview(now - 18 * MIN);
      this.update({ overview, pages: this.current.pages, status: "stale", refreshing: false, error: this.failure().code === "unavailable" ? { code: "machine_offline" } : this.failure() });
    } else if (mode === "offline-cold") {
      this.update({ status: "error", refreshing: false, error: { code: "machine_offline" } });
    } else {
      this.update({ status: old ? "stale" : "error", refreshing: false, error: this.failure() });
    }
  }

  async show(section: GitHubSection | null) {
    if (this.section !== section) {
      this.section = section;
      this.update({ sectionError: null, loadingSection: false });
    }
    if (section && this.current.status === "ready" && !this.current.pages.some((page) => page.section === section)) await this.loadPage(section, null);
  }
  async next(section: GitHubSection) {
    const last = this.current.pages.filter((page) => page.section === section).at(-1);
    if (this.current.status === "ready" && last?.next) await this.loadPage(section, last.next);
  }
  private async loadPage(section: GitHubSection, cursor: string | null) {
    const { overview } = this.current;
    if (!overview) return;
    this.source.log.update((rows) => [...rows, `page:${section}:${cursor ?? ""}`]);
    if (this.section === section) this.update({ loadingSection: true, sectionError: null });
    await new Promise((resolve) => setTimeout(resolve, this.source.options.mode === "ready" ? 5 : 0));
    if (this.ended) return;
    if (this.failed.delete(section)) {
      if (this.section === section) this.update({ loadingSection: false, sectionError: { code: "unavailable" } });
      return;
    }
    const all = prData(this.source.options, this.source.now()).sections[section];
    // An issue's comments are all the conversation's.
    const rows = this.target.kind === "issue" && section === "comments"
      ? (all as GitHubComment[]).map((row) => ({ ...row, source: "conversation" as const, path: null, line: null })) : all;
    const size = this.source.options.pageSize ?? 25;
    const start = cursor === null ? 0 : Number(cursor);
    const items = rows.slice(start, start + size);
    const end = start + items.length;
    const page = {
      kind: overview.kind, repo: overview.repo, number: overview.number, snapshot: overview.snapshot, fetchedAt: overview.fetchedAt,
      section, cursor, next: end < rows.length ? String(end) : null, truncated: false, items,
    } as GitHubPage;
    this.update({ pages: [...this.current.pages, page], loadingSection: this.section === section ? false : this.current.loadingSection });
  }
}

export class FakeGitHubPreviews implements GitHubPreviewSource {
  readonly log = signal<readonly string[]>([]);
  constructor(readonly options: FakeGitHubOptions = {}, readonly now: () => number = Date.now) {}
  open(thread: string, target: GitHubTarget, section?: GitHubSection): GitHubPreviewPanel {
    this.log.update((rows) => [...rows, `open:${target.kind}:${target.repo}#${target.number}`]);
    const panel = new FakePanel(this, thread, target, section);
    void panel.focus();
    return panel;
  }
}
