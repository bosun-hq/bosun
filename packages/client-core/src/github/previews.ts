import {
  GITHUB_REQUEST_MS, isGitHubSection, isGitHubTarget, matchesGitHubTarget, parseGitHubPreview,
  ProtocolError, type GitHubCheckRowVersion, type GitHubOverview, type GitHubPage, type GitHubPreview, type GitHubPreviewRequest,
  type GitHubSection, type GitHubTarget,
} from "@bosun/protocol";
import { CommandRejection } from "../command-rejection.ts";
import type { AccountSettingsStore } from "../indexeddb-local-store.ts";

// Entries that hold enriched check rows (§5.6.2: "a format-specific cache key that legacy readers will never load") live under the
// newer key; a reader of the older one never sees them. The older bucket is read once, moved over and emptied.
const CACHE_KEY = "github.preview.v1";
const LEGACY_CACHE_KEY = "github.preview.v0";
const CACHE_MS = 24 * 60 * 60_000;
const CACHE_BYTES = 32 * 1024 * 1024;
const encoder = new TextEncoder();

export type GitHubPreviewFailure = { code: string; retryAt?: number };
export type GitHubPreviewState = {
  overview: GitHubOverview | null;
  pages: readonly GitHubPage[];
  status: "loading" | "ready" | "stale" | "error";
  refreshing: boolean;
  loadingSection: boolean;
  error: GitHubPreviewFailure | null;
  sectionError: GitHubPreviewFailure | null;
};
export interface GitHubPreviewPanel {
  state(): GitHubPreviewState;
  subscribe(listener: (state: GitHubPreviewState) => void): () => void;
  focus(): Promise<void>;
  refresh(): Promise<void>;
  show(section: GitHubSection | null): Promise<void>;
  next(section: GitHubSection): Promise<void>;
  close(): void;
}
export interface GitHubPreviewSource {
  open(thread: string, target: GitHubTarget, section?: GitHubSection): GitHubPreviewPanel;
}

export type PreviewStorage = Pick<AccountSettingsStore, "getSetting" | "setSetting">;
/** Sends one signed read to the thread's machine. */
export interface GitHubPreviewReader {
  githubPreview(machine: string, request: GitHubPreviewRequest): Promise<GitHubPreview>;
}

type Scope = { machine: string; project: string; epoch: number };
export type GitHubPreviewAccess = Scope & { online: boolean };
type Lookup = (thread: string, target: GitHubTarget) => Promise<GitHubPreviewAccess | null | undefined>;
/** `checkRowVersion` is the format the entry's PR `checks` pages were read in (1 when it holds none). */
type CacheEntry = Scope & { thread: string; overview: GitHubOverview; pages: GitHubPage[]; checkRowVersion: GitHubCheckRowVersion };
const sameScope = (a: Scope | null | undefined, b: Scope): boolean =>
  a?.machine === b.machine && a.project === b.project && a.epoch === b.epoch;
const sameEntry = (a: CacheEntry, b: CacheEntry): boolean =>
  a.thread === b.thread && sameScope(a, b) && matchesGitHubTarget(a.overview, b.overview);
function readEntry(value: unknown): CacheEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { machine, project, epoch, thread, overview, pages } = value as CacheEntry;
  const checkRowVersion: GitHubCheckRowVersion = (value as CacheEntry).checkRowVersion === 2 ? 2 : 1;
  if (typeof thread !== "string" || typeof machine !== "string" || typeof project !== "string" ||
      !Number.isSafeInteger(epoch) || epoch < 0 || !Array.isArray(pages)) return null;
  try {
    const data = parseGitHubPreview(overview);
    if (!("summary" in data)) return null;
    const valid: GitHubPage[] = [];
    for (const item of pages) {
      const checks = checkRowVersion === 2 && data.kind === "pr" && (item as { section?: unknown } | null)?.section === "checks";
      const page = parseGitHubPreview(item, checks ? 2 : 1);
      if (!("section" in page) || page.snapshot !== data.snapshot || !matchesGitHubTarget(page, data)) return null;
      const prior = valid.filter(row => row.section === page.section).at(-1);
      if (prior ? prior.next === null || page.cursor !== prior.next || page.fetchedAt !== prior.fetchedAt : page.cursor !== null) return null;
      valid.push(page);
    }
    return { machine, project, epoch, thread, overview: data, pages: valid, checkRowVersion };
  } catch { return null; }
}

class PreviewCache {
  private entries: CacheEntry[] | undefined;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly account: string, private readonly storage: PreviewStorage | undefined,
    private readonly now: () => number) {}

  private run<T>(action: (entries: CacheEntry[]) => Promise<T> | T): Promise<T> {
    const work = this.tail.then(async () => {
      if (!this.entries) {
        const stored = await this.storage?.getSetting(this.account, CACHE_KEY).catch(() => null);
        const legacy = await this.storage?.getSetting(this.account, LEGACY_CACHE_KEY).catch(() => null);
        const found = Array.isArray(stored) ? stored : Array.isArray(legacy) ? legacy : [];
        this.entries = found.map(readEntry).filter((item): item is CacheEntry => item !== null);
        if (legacy != null) {
          // The older bucket is emptied whenever it holds anything (a downgrade may have refilled it), but only once what it held
          // is safe in the newer one: a failed write keeps it for the next start.
          try {
            if (!Array.isArray(stored) && this.entries.length) await this.storage?.setSetting(this.account, CACHE_KEY, this.entries);
            await this.storage?.setSetting(this.account, LEGACY_CACHE_KEY, null);
          } catch { /* Try again at the next start. */ }
        }
      }
      return action(this.entries);
    });
    this.tail = work.catch(() => {});
    return work;
  }

  private async save(entries: CacheEntry[]): Promise<void> {
    const kept = entries.filter(item => this.now() - item.overview.fetchedAt < CACHE_MS);
    // Entries are maintained oldest to newest. Count the encoded account bucket.
    let bytes = 2;
    const result: CacheEntry[] = [];
    for (const item of kept.toReversed()) {
      const size = encoder.encode(JSON.stringify(item)).byteLength + 1;
      if (bytes + size > CACHE_BYTES) continue;
      bytes += size;
      result.push(item);
    }
    this.entries = result.reverse();
    await this.storage?.setSetting(this.account, CACHE_KEY, this.entries.length ? this.entries : null).catch(() => {});
  }

  get(thread: string, target: GitHubTarget, scope: Scope): Promise<CacheEntry | undefined> {
    return this.run(async entries => {
      const eligible = entries.filter(row => this.now() - row.overview.fetchedAt < CACHE_MS &&
        (row.thread !== thread || sameScope(row, scope)));
      if (eligible.length !== entries.length) await this.save(eligible);
      return eligible.find(row => row.thread === thread && sameScope(row, scope) && matchesGitHubTarget(row.overview, target));
    });
  }

  put(entry: CacheEntry, continuation: boolean): Promise<void> {
    return this.run(async entries => {
      const prior = entries.find(item => sameEntry(item, entry));
      if (prior && prior.overview.fetchedAt > entry.overview.fetchedAt) return;
      if (continuation && prior?.overview.snapshot !== entry.overview.snapshot) return;
      await this.save([...entries.filter(item => !sameEntry(item, entry)), entry]);
    });
  }

  purge(keep: (entry: CacheEntry) => boolean | Promise<boolean>): Promise<void> {
    return this.run(async entries => {
      const result = [];
      for (const entry of entries) if (await keep(entry)) result.push(entry);
      if (entries.length !== result.length) await this.save(result);
    });
  }
}

const empty = (): GitHubPreviewState => ({
  status: "loading", overview: null, pages: [], refreshing: false, loadingSection: false, error: null, sectionError: null,
});

function failure(error: unknown): GitHubPreviewFailure {
  if (error instanceof CommandRejection) return { code: error.code, ...(error.retryAt !== undefined && { retryAt: error.retryAt }) };
  return { code: error instanceof ProtocolError ? error.code : "unavailable" };
}

class Panel implements GitHubPreviewPanel {
  private current = empty();
  private readonly subscribers = new Set<(state: GitHubPreviewState) => void>();
  private scope: Scope | null = null;
  private revision = 0;
  private ended = false;
  private loading: Promise<void> | undefined;
  private readonly pagesInFlight = new Map<string, { revision: number; section: GitHubSection }>();
  private retryAt = 0;
  private section: GitHubSection | null;
  /** The format of this snapshot's PR `checks` capture, once its first page was read: the writer binds the capture to it (§5.6.2). */
  private checksFormat: GitHubCheckRowVersion | undefined;

  constructor(readonly thread: string, readonly target: GitHubTarget, first: GitHubSection | undefined,
    private readonly access: Lookup, private readonly cache: PreviewCache,
    private readonly request: (machine: string, command: GitHubPreviewRequest) => Promise<GitHubPreview>,
    private readonly now: () => number, private readonly removed: () => void,
    private readonly onDenied: (panel: Panel, scope: Scope, detail: GitHubPreviewFailure) => Promise<void>) {
    this.section = first ?? null;
  }

  state(): GitHubPreviewState { return this.current; }

  subscribe(listener: (state: GitHubPreviewState) => void): () => void {
    this.subscribers.add(listener);
    listener(this.current);
    return () => this.subscribers.delete(listener);
  }

  private update(patch: Partial<GitHubPreviewState>): void {
    if (this.ended) return;
    this.current = { ...this.current, ...patch };
    for (const callback of this.subscribers) callback(this.current);
  }

  private matches(revision: number): boolean { return !this.ended && revision === this.revision; }

  close(): void {
    this.ended = true;
    this.current = empty();
    this.subscribers.clear();
    this.removed();
  }

  async revalidate(): Promise<void> {
    const scope = this.scope;
    if (!scope || this.ended) return;
    const current = await this.access(this.thread, this.target);
    if (this.scope !== scope || this.ended) return;
    if (!sameScope(current, scope)) {
      this.invalidate();
      if (current) void this.focus();
    } else if (current?.online && this.current.error?.code === "machine_offline") {
      void this.focus();
    } else if (!current?.online && !this.loading && this.current.status === "ready") {
      this.update({ status: "stale", error: { code: "machine_offline" } });
    }
  }

  private invalidate(): void {
    this.revision++;
    this.checksFormat = undefined;
    this.scope = null;
    this.loading = undefined;
    this.update({ ...empty(), status: "error", error: { code: "not_found" } });
  }

  denyIf(affected: (thread: string, target: GitHubTarget, scope: Scope) => boolean, detail: GitHubPreviewFailure): void {
    if (this.scope && affected(this.thread, this.target, this.scope)) this.deny(detail);
  }

  private deny(detail: GitHubPreviewFailure): void {
    this.revision++;
    this.checksFormat = undefined;
    this.loading = undefined;
    this.update({ ...empty(), status: "error", error: detail });
  }

  focus(): Promise<void> { return this.start(false); }
  refresh(): Promise<void> { return this.start(true); }

  private start(manual: boolean): Promise<void> {
    if (this.ended) return Promise.resolve();
    if (this.loading && !manual) return this.loading;
    const revision = ++this.revision;
    const loading = this.load(revision).finally(() => {
      if (this.loading === loading) this.loading = undefined;
    });
    this.loading = loading;
    return loading;
  }

  private signFields() { return { ...this.target, thread: this.thread, expiresAt: this.now() + GITHUB_REQUEST_MS }; }

  private async load(revision: number): Promise<void> {
    try {
      const access = await this.access(this.thread, this.target);
      if (!this.matches(revision)) return;
      if (!access) {
        this.invalidate();
        return;
      }
      this.scope = access;
      const cached = await this.cache.get(this.thread, this.target, access);
      if (!this.matches(revision)) return;
      if (cached && !sameScope(await this.access(this.thread, this.target), access)) {
        if (this.matches(revision)) this.invalidate();
        return;
      }
      if (!this.matches(revision)) return;
      if (!access.online) {
        this.update({ overview: cached?.overview ?? null, pages: cached?.pages ?? [], status: cached ? "stale" : "error",
          refreshing: false, loadingSection: false, error: { code: "machine_offline" }, sectionError: null });
        return;
      }
      if (this.now() < this.retryAt) {
        this.update({ overview: cached?.overview ?? null, pages: cached?.pages ?? [], status: cached ? "stale" : "error",
          refreshing: false, loadingSection: false, error: { code: "rate_limited", retryAt: this.retryAt }, sectionError: null });
        return;
      }
      this.update({ overview: cached?.overview ?? null, pages: cached?.pages ?? [], status: cached ? "stale" : "loading",
        refreshing: true, loadingSection: false, error: null, sectionError: null });
      const data = await this.request(access.machine, { ...this.signFields(), op: "github.preview" });
      if (!(await this.accept(revision, access))) return;
      if (!("summary" in data) || !matchesGitHubTarget(data, this.target)) throw new ProtocolError("invalid", "Invalid GitHub preview overview");
      this.checksFormat = undefined;
      this.update({ overview: data, pages: [], status: "ready", refreshing: false, error: null });
      await this.save(access);
      if (this.matches(revision) && this.section) await this.loadPage(this.section, null, revision);
    } catch (error) {
      if (this.matches(revision)) await this.announceFailure(error, null, revision);
    }
  }

  async show(section: GitHubSection | null): Promise<void> {
    if (section !== null && !isGitHubSection(this.target.kind, section)) return;
    if (this.section !== section) {
      this.section = section;
      this.update({ sectionError: null, loadingSection: this.visibleSectionLoading() });
    }
    if (section && this.current.status === "ready" && !this.current.pages.some(page => page.section === section)) {
      await this.loadPage(section, null, this.revision);
    }
  }

  async next(section: GitHubSection): Promise<void> {
    const page = this.current.pages.filter(item => item.section === section).at(-1);
    if (this.current.status === "ready" && page?.next) await this.loadPage(section, page.next, this.revision);
  }

  private async accept(revision: number, scope: Scope): Promise<boolean> {
    const access = await this.access(this.thread, this.target);
    if (!this.matches(revision)) return false;
    if (!sameScope(access, scope)) {
      this.invalidate();
      return false;
    }
    return true;
  }

  private visibleSectionLoading(): boolean {
    for (const { revision, section } of this.pagesInFlight.values()) {
      if (revision === this.revision && section === this.section) return true;
    }
    return false;
  }

  private async loadPage(section: GitHubSection, cursor: string | null, revision: number): Promise<void> {
    const overview = this.current.overview;
    const scope = this.scope;
    if (!overview || !scope || !this.matches(revision)) return;
    const key = JSON.stringify([revision, overview.snapshot, section, cursor]);
    if (this.pagesInFlight.has(key)) return;
    this.pagesInFlight.set(key, { revision, section });
    try {
      const access = await this.access(this.thread, this.target);
      if (!this.matches(revision)) return;
      if (!sameScope(access, scope)) {
        this.invalidate();
        return;
      }
      if (!access?.online) throw new ProtocolError("machine_offline", "The GitHub preview writer is offline");
      if (this.now() < this.retryAt) {
        if (this.section === section) this.update({ sectionError: { code: "rate_limited", retryAt: this.retryAt } });
        return;
      }
      if (this.section === section) this.update({ loadingSection: true, sectionError: null });
      const { data, version } = await this.readPage(scope.machine, overview.snapshot, section, cursor);
      if (!(await this.accept(revision, scope)) || this.current.overview?.snapshot !== overview.snapshot) return;
      const last = this.current.pages.filter(page => page.section === section).at(-1);
      if (!("section" in data) || data.section !== section || data.snapshot !== overview.snapshot || data.cursor !== cursor ||
          !matchesGitHubTarget(overview, data) || (last ? last.next !== cursor || last.fetchedAt !== data.fetchedAt : cursor !== null)) {
        throw new ProtocolError("invalid", "Invalid GitHub preview page");
      }
      if (this.target.kind === "pr" && section === "checks" && this.checksFormat === undefined) this.checksFormat = version;
      this.update({ pages: [...this.current.pages, data] });
      await this.save(scope, true);
    } catch (error) {
      if (this.matches(revision)) await this.announceFailure(error, section, revision);
    } finally {
      this.pagesInFlight.delete(key);
      if (this.matches(revision)) this.update({ loadingSection: this.visibleSectionLoading() });
    }
  }

  /** One page of a section. A PR's `checks` are asked for in version 2 (§5.6.2), keeping the format the capture was first read in;
   * a verified `invalid` from an older writer on the first page is answered once with the original rows, in a new command. */
  private async readPage(machine: string, snapshot: string, section: GitHubSection, cursor: string | null): Promise<{ data: GitHubPreview; version: GitHubCheckRowVersion }> {
    const send = async (version: GitHubCheckRowVersion) => ({
      version,
      data: await this.request(machine, {
        ...this.signFields(), op: "github.previewPage", snapshot, section, cursor, ...(version === 2 && { checkRowVersion: 2 as const }),
      }),
    });
    if (this.target.kind !== "pr" || section !== "checks") return send(1);
    const version = this.checksFormat ?? 2;
    try {
      return await send(version);
    } catch (error) {
      if (version === 2 && cursor === null && this.checksFormat === undefined && error instanceof CommandRejection && error.code === "invalid") return send(1);
      throw error;
    }
  }

  private async save(scope: Scope, continuation = false): Promise<void> {
    const { overview, pages } = this.current;
    if (overview) await this.cache.put({
      machine: scope.machine, project: scope.project, epoch: scope.epoch, thread: this.thread, overview, pages: [...pages],
      checkRowVersion: this.checksFormat ?? 1,
    }, continuation);
  }

  private async announceFailure(error: unknown, section: GitHubSection | null, revision: number): Promise<void> {
    let detail = failure(error);
    if (detail.code === "not_sent" || detail.code === "expired" || detail.code === "machine_offline") {
      const access = await this.access(this.thread, this.target).catch(() => null);
      if (access && !access.online) detail = { code: "machine_offline" };
    }
    if (!this.matches(revision)) return;
    const purge = detail.code === "github_no_access" || detail.code === "gh_not_logged_in" || detail.code === "not_found";
    if (purge) {
      const scope = this.scope;
      this.deny(detail);
      if (scope) await this.onDenied(this, scope, detail);
      return;
    }
    if (detail.retryAt !== undefined) this.retryAt = Math.max(this.retryAt, detail.retryAt);
    if (section && detail.code !== "machine_offline") {
      if (section === this.section) this.update({ sectionError: detail });
    } else this.update({ refreshing: false, loadingSection: false, status: this.current.overview ? "stale" : "error", error: detail });
  }
}

export class LiveGitHubPreviews implements GitHubPreviewSource {
  private readonly cache: PreviewCache;
  private readonly panels = new Set<Panel>();
  constructor(account: string, storage: PreviewStorage | undefined, private readonly access: Lookup,
    private readonly request: GitHubPreviewReader, private readonly now = Date.now) {
    this.cache = new PreviewCache(account, storage, now);
  }

  open(thread: string, target: GitHubTarget, section?: GitHubSection): GitHubPreviewPanel {
    if (!isGitHubTarget(target) || section !== undefined && !isGitHubSection(target.kind, section)) {
      throw new ProtocolError("invalid", "Invalid GitHub preview target");
    }
    const panel = new Panel(thread, { ...target }, section, this.access, this.cache,
      (machine, request) => this.request.githubPreview(machine, request), this.now, () => this.panels.delete(panel),
      (sender, scope, detail) => this.purgeDenied(sender, scope, detail));
    this.panels.add(panel);
    void panel.focus();
    return panel;
  }

  private async purgeDenied(sender: Panel, scope: Scope, detail: GitHubPreviewFailure): Promise<void> {
    const affected = (thread: string, target: GitHubTarget, cached: Scope) =>
      cached.machine === scope.machine && (detail.code === "gh_not_logged_in" ||
        matchesGitHubTarget(target, sender.target) && (thread === sender.thread || detail.code === "github_no_access"));
    for (const panel of this.panels) if (panel !== sender) panel.denyIf(affected, detail);
    await this.cache.purge(entry => !affected(entry.thread, entry.overview, entry));
  }

  retireThread(thread: string): void {
    for (const panel of this.panels) if (panel.thread === thread) panel.close();
    void this.cache.purge(entry => entry.thread !== thread).catch(() => {});
  }

  async revalidate(): Promise<void> {
    await Promise.all([
      ...[...this.panels].map(panel => panel.revalidate()),
      this.cache.purge(async entry => {
        const access = await this.access(entry.thread, entry.overview);
        return access === undefined || sameScope(access, entry);
      }),
    ]);
  }

  close(): void {
    for (const panel of this.panels) panel.close();
  }
}
