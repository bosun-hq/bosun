import { canonicalBytes } from "@bosun/crypto";
import {
  GITHUB_EXPIRY_LIMIT_MS, GITHUB_PAGE_ROWS, GITHUB_PREVIEW_BYTES, GITHUB_REQUEST_MS, GITHUB_SECTION_BYTES,
  isGitHubCheck, matchesGitHubTarget, parseGitHubPreview, ProtocolError, type GitHubCheckRowVersion, type GitHubOverview,
  type GitHubPage, type GitHubPreviewRequest, type GitHubPrSummary, type GitHubSection, type GitHubTarget,
} from "@bosun/protocol";
import { newReadBudget, PreviewError, PreviewGitHub, type Capture, type ReadBudget } from "./provider.ts";

const SNAPSHOT_AGE_MS = 15 * 60_000;
const CACHE_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT = 8;

export type PreviewProject = { thread: string; epoch: number; root: string; project: string; binding: string };
export type PreviewScope = PreviewProject & {
  kind: "github_preview"; target: GitHubTarget; credential: string; expiresAt: number; until: number;
};
type StoredSection = Capture & { fetchedAt: number; cursors: Map<string, number>; checkRowVersion: GitHubCheckRowVersion };
type Snapshot = {
  key: string; sender: string; project: PreviewProject; data: GitHubOverview; credential: string;
  expiresAt: number; bytes: number; sections: Map<GitHubSection, Promise<StoredSection>>;
};
type Authorization = () => boolean;

function checkedPreview(value: unknown, checkRowVersion: GitHubCheckRowVersion = 1) {
  try { return parseGitHubPreview(value, checkRowVersion); }
  catch (error) {
    if (error instanceof ProtocolError && error.code === "invalid") throw new PreviewError("unsupported_content");
    throw error;
  }
}

export class GitHubPreviews {
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly active = new Map<string, number>();
  private total = 0;
  private bytes = 0;

  constructor(private readonly provider: PreviewGitHub, private readonly now = Date.now) {}

  private drop(id: string): void {
    const snapshot = this.snapshots.get(id);
    if (!snapshot) return;
    this.bytes -= snapshot.bytes;
    this.snapshots.delete(id);
  }

  private prune(): void {
    const now = this.now();
    for (const [id, entry] of this.snapshots) if (entry.expiresAt <= now) this.drop(id);
    for (const id of this.snapshots.keys()) {
      if (this.bytes <= CACHE_BYTES) break;
      this.drop(id);
    }
  }

  purgeInvalid(allows: (sender: string, project: PreviewProject, target: GitHubTarget) => boolean): void {
    for (const [id, snapshot] of this.snapshots) {
      if (!allows(snapshot.sender, snapshot.project, snapshot.data)) this.drop(id);
    }
  }

  private forget(credential: string, target: GitHubTarget): void {
    for (const [id, entry] of this.snapshots) {
      if (entry.credential === credential && matchesGitHubTarget(entry.data, target)) this.drop(id);
    }
  }

  private async currentCredential(budget: ReadBudget): Promise<string> {
    try {
      const credential = await this.provider.credential(budget);
      for (const [id, snapshot] of this.snapshots) if (snapshot.credential !== credential) this.drop(id);
      return credential;
    } catch (error) {
      if (error instanceof PreviewError && error.code === "gh_not_logged_in") {
        for (const id of this.snapshots.keys()) this.drop(id);
      }
      throw error;
    }
  }

  private async summary(target: GitHubTarget, credential: string, budget: ReadBudget) {
    try {
      return await this.provider.summary(target, budget);
    } catch (error) {
      if (error instanceof PreviewError && (error.code === "github_no_access" || error.code === "not_found" || error.code === "gh_not_logged_in")) {
        this.forget(credential, target);
      }
      throw error;
    }
  }

  private budget(now: number, receivedAt: number, expiresAt: number): ReadBudget {
    if (expiresAt > now + GITHUB_EXPIRY_LIMIT_MS) throw new PreviewError("invalid");
    const budget = newReadBudget(receivedAt + GITHUB_REQUEST_MS, expiresAt);
    this.provider.check(budget);
    return budget;
  }

  async read(sender: string, project: PreviewProject, request: GitHubPreviewRequest, receivedAt: number, allowed: Authorization) {
    const budget = this.budget(this.now(), receivedAt, request.expiresAt);
    const active = this.active.get(sender) ?? 0;
    if (active >= 2 || this.total >= MAX_CONCURRENT) throw new PreviewError("busy");
    this.total++;
    this.active.set(sender, active + 1);
    try {
      return await this.acquire(sender, project, request, budget, allowed);
    } finally {
      this.total--;
      const remaining = (this.active.get(sender) ?? 1) - 1;
      if (remaining > 0) this.active.set(sender, remaining);
      else this.active.delete(sender);
    }
  }

  private async acquire(sender: string, project: PreviewProject, request: GitHubPreviewRequest, budget: ReadBudget, allowed: Authorization) {
    const { kind, repo, number, expiresAt } = request;
    const target = { kind, repo, number };
    const ensureAllowed = () => {
      this.provider.check(budget);
      if (!allowed()) throw new PreviewError("not_found");
    };
    ensureAllowed();
    this.prune();
    const key = JSON.stringify([sender, project.thread, project.epoch, project.root, project.project, project.binding, kind, repo, number]);
    const entry = request.op === "github.previewPage" ? this.snapshots.get(request.snapshot) : undefined;
    const checkRowVersion = request.op === "github.previewPage" ? request.checkRowVersion ?? 1 : 1;
    // Authenticate the target, captured format and cursor before contacting GitHub.
    if (request.op === "github.previewPage") {
      if (entry?.key !== key) throw new PreviewError("stale");
      const pending = entry.sections.get(request.section);
      if (request.cursor !== null || (request.section === "checks" && pending)) {
        const section = await pending;
        ensureAllowed();
        if (!section || section.checkRowVersion !== checkRowVersion ||
            (request.cursor !== null && !section.cursors.has(request.cursor))) throw new PreviewError("stale");
      }
    }
    const credential = await this.currentCredential(budget);
    ensureAllowed();
    if (entry && credential !== entry.credential) throw new PreviewError("stale");
    const summary = await this.summary(target, credential, budget);
    ensureAllowed();

    let data;
    if (request.op === "github.preview") {
      if (await this.currentCredential(budget) !== credential) throw new PreviewError("stale");
      ensureAllowed();
      const fetchedAt = this.now();
      const snapshot = crypto.randomUUID();
      data = checkedPreview({ ...target, snapshot, fetchedAt, summary }) as GitHubOverview;
      const bytes = canonicalBytes(data).byteLength;
      const older = [...this.snapshots.values()].filter(item => item.key === key);
      for (const oldest of older.slice(0, Math.max(0, older.length - 1))) this.drop(oldest.data.snapshot);
      this.snapshots.set(snapshot, {
        key, sender, project, data, credential, expiresAt: fetchedAt + SNAPSHOT_AGE_MS, bytes, sections: new Map(),
      });
      this.bytes += bytes;
      this.prune();
    } else {
      if (!entry || this.snapshots.get(request.snapshot) !== entry) throw new PreviewError("stale");
      this.verifyRevision(entry.data, summary, request.section);
      try {
        data = await this.page(entry, request.section, request.cursor, checkRowVersion, budget, ensureAllowed);
      } catch (error) {
        if (error instanceof PreviewError &&
            (error.code === "github_no_access" || error.code === "not_found" || error.code === "gh_not_logged_in")) {
          this.forget(credential, target);
        }
        throw error;
      }
      if (await this.currentCredential(budget) !== credential) throw new PreviewError("stale");
      ensureAllowed();
    }
    const scope: PreviewScope = { ...project, kind: "github_preview", target, credential, expiresAt, until: budget.until };
    return { data, scope };
  }

  private verifyRevision(overview: GitHubOverview, current: GitHubOverview["summary"], section: GitHubSection): void {
    if (overview.kind !== "pr" || (section !== "checks" && section !== "files" && section !== "diff")) return;
    const revision = current as GitHubPrSummary;
    if (overview.summary.headSha !== revision.headSha ||
        (section !== "checks" && overview.summary.baseSha !== revision.baseSha)) throw new PreviewError("stale");
  }

  private async page(
    entry: Snapshot, section: GitHubSection, cursor: string | null, checkRowVersion: GitHubCheckRowVersion,
    budget: ReadBudget, allowed: () => void,
  ) {
    let pending = entry.sections.get(section);
    if (!pending) {
      if (cursor !== null) throw new PreviewError("stale");
      pending = this.capture(entry, section, checkRowVersion, budget, allowed);
      entry.sections.set(section, pending);
      void pending.catch(() => {
        if (entry.sections.get(section) === pending) entry.sections.delete(section);
      });
    }
    const stored = await pending;
    allowed();
    if (stored.checkRowVersion !== checkRowVersion || this.snapshots.get(entry.data.snapshot) !== entry ||
        entry.expiresAt <= this.now()) throw new PreviewError("stale");
    const offset = cursor === null ? 0 : stored.cursors.get(cursor);
    if (offset === undefined) throw new PreviewError("stale");
    const { kind, repo, number, snapshot } = entry.data;
    const base = { kind, repo, number, snapshot, fetchedAt: stored.fetchedAt, section, cursor };
    const nextId = crypto.randomUUID();
    const items = stored.rows.slice(offset, offset + GITHUB_PAGE_ROWS);
    let hasMore = offset + items.length < stored.rows.length;
    while (canonicalBytes({ ...base, next: hasMore ? nextId : null, truncated: false, items }).byteLength > GITHUB_PREVIEW_BYTES) {
      if (items.length <= 1) throw new PreviewError("too_large");
      items.pop();
      hasMore = true;
    }
    let next: string | null = null;
    if (hasMore) {
      const nextOffset = offset + items.length;
      next = [...stored.cursors].find(([, position]) => position === nextOffset)?.[0] ?? nextId;
      stored.cursors.set(next, nextOffset);
    }
    return checkedPreview({ ...base, next, truncated: !hasMore && stored.truncated, items }, checkRowVersion) as GitHubPage;
  }

  private async capture(
    entry: Snapshot, section: GitHubSection, checkRowVersion: GitHubCheckRowVersion, budget: ReadBudget, allowed: () => void,
  ): Promise<StoredSection> {
    const fetchedAt = this.now();
    const capture = await this.provider.section(entry.data, section, entry.data.summary, budget, checkRowVersion);
    allowed();
    if (section === "files" || section === "diff") {
      const current = await this.summary(entry.data, entry.credential, budget);
      allowed();
      this.verifyRevision(entry.data, current, section);
    }
    if (entry.expiresAt <= this.now() || this.snapshots.get(entry.data.snapshot) !== entry) throw new PreviewError("stale");
    if (section === "checks" && !capture.rows.every(row => isGitHubCheck(row, entry.data.repo, checkRowVersion))) {
      throw new PreviewError("unsupported_content");
    }
    const bytes = canonicalBytes(capture.rows).byteLength;
    if (bytes > GITHUB_SECTION_BYTES) throw new PreviewError("too_large");
    entry.bytes += bytes;
    this.bytes += bytes;
    this.prune();
    return { ...capture, fetchedAt, cursors: new Map(), checkRowVersion };
  }

  /** Called immediately before the outbox queues a previously sealed success. */
  async canDeliver(scope: PreviewScope, allowed: Authorization): Promise<boolean> {
    try {
      const budget = newReadBudget(scope.until, scope.expiresAt);
      this.provider.check(budget);
      if (!allowed() || await this.currentCredential(budget) !== scope.credential) return false;
      this.provider.check(budget);
      if (!allowed()) return false;
      await this.summary(scope.target, scope.credential, budget);
      this.provider.check(budget);
      if (!allowed() || await this.currentCredential(budget) !== scope.credential) return false;
      this.provider.check(budget);
      return allowed();
    } catch {
      return false;
    }
  }
}
