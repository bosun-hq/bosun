// One open PR or issue panel against `source.githubPreviews`, without any UI: what the panel does with the port. It opens a
// read, follows its state, reads again when a signed request expired or the writer was busy (with `refresh()`, because
// `focus()` joins the read that just failed and sends nothing), reads again at a rate limit's `retryAt`, revalidates on
// window focus without hammering the writer, and loads the sections its owner wants, one at a time, keeping a status per
// section and the previous snapshot's pages until the new ones arrive. The owner (src/ui/pr-panel/controller.ts) binds it to
// signals; it has no UI imports, so root `bun test` drives it against the real `LiveGitHubPreviews` (tests/client-pr-panel/).
import type { GitHubOverview, GitHubPage, GitHubSection, GitHubTarget } from "@bosun/protocol";
import type { GitHubPreviewPanel, GitHubPreviewSource, GitHubPreviewState } from "./github-previews";
import {
  focusIsFresh, retryDelay, retryTimerMs, RETRY_LIMIT, sectionToLoad, sectionView,
  type PanelData, type SectionStatus, type SectionStep, type SectionWant,
} from "./pr-panel";

export type SessionClock = {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};
const SYSTEM_CLOCK: SessionClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type SessionInit = {
  source: GitHubPreviewSource;
  thread: string;
  target: GitHubTarget;
  /** The sections to have loaded now; read again whenever the session looks for work (`wantsChanged`). */
  wants: () => readonly SectionWant[];
  /** The data changed: read `data()` again. */
  onChange: () => void;
  clock?: SessionClock;
};

export type ActivateReason = "focus" | "wake" | "connection";

export class PrPanelSession {
  private readonly clock: SessionClock;
  private panel: GitHubPreviewPanel | null = null;
  private unsubscribe: (() => void) | null = null;
  private port: GitHubPreviewState | null = null;
  private view: PanelData | null = null;
  private closed = false;
  // The last time a fresh overview arrived on this device's clock (not the writer's `fetchedAt`).
  private readAt: number | null = null;
  private snapshot = "";
  private attempts = 0;
  private retryTimer: unknown = null;
  private limitTimer: unknown = null;
  private readonly sections = new Map<GitHubSection, SectionStatus>();
  private readonly retained = new Map<GitHubSection, GitHubPage[]>();
  private readonly failed = new Set<GitHubSection>();
  private staleRefreshed = new Set<string>();
  // New overviews asked for because a snapshot expired, until the person refreshes or retries: bounded, so a writer that keeps
  // answering `stale` cannot make the panel read forever.
  private staleBudget = RETRY_LIMIT;
  private readonly extra: SectionStep[] = [];
  private running = false;

  constructor(private readonly init: SessionInit) {
    this.clock = init.clock ?? SYSTEM_CLOCK;
    this.panel = init.source.open(init.thread, init.target);
    this.unsubscribe = this.panel.subscribe((state) => this.receive(state));
  }

  /** The port's state with the session's own: previous pages and a status per section. Null until the port reported. */
  data(): PanelData | null { return this.view; }

  /** Retries of a failing read are used up: `expired` and `busy` now read as the failures they are. */
  gaveUp(): boolean { return this.attempts >= RETRY_LIMIT; }

  /** The owner's wants changed (another tab): look for work. */
  wantsChanged(): void { void this.pump(); }

  close(): void {
    this.closed = true;
    this.clearTimers();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.panel?.close();
    this.panel = null;
    this.extra.length = 0;
  }

  /** The window came forward, the machine woke or the relay connection changed. `connection` always revalidates (the port
   * reports the writer offline, or reads again when it came back); the others skip a fresh overview. */
  activate(reason: ActivateReason): void {
    const panel = this.panel;
    if (!panel || this.closed) return;
    const state = this.port;
    if (reason !== "connection" && state?.status === "ready" && !state.refreshing && focusIsFresh(this.readAt, this.clock.now())) return;
    void panel.focus();
  }

  /** The person's 刷新 or 重试: a fresh overview now, and the failed sections get another go. */
  async refresh(): Promise<void> {
    if (!this.panel || this.closed) return;
    this.attempts = 0;
    this.failed.clear();
    this.sections.clear();
    this.staleRefreshed.clear();
    this.staleBudget = RETRY_LIMIT;
    await this.panel.refresh();
  }

  /** A view asks for a section's first page. */
  show(section: GitHubSection): Promise<void> {
    return this.request({ op: "show", section });
  }

  /** A view asks for a section's next page. */
  more(section: GitHubSection): Promise<void> {
    return this.request({ op: "next", section });
  }

  /** A view retries a section whose read failed: a new overview when the snapshot expired, else the same read again. */
  async retry(section: GitHubSection): Promise<void> {
    const status = this.sections.get(section);
    this.failed.delete(section);
    this.setStatus(section, { loading: false, error: null });
    if (status?.error?.code === "stale") return this.refresh();
    const view = sectionView(this.port, section);
    return this.request({ op: view.loaded && !view.stale && view.more ? "next" : "show", section });
  }

  // ---------------------------------------------------------------- the port's state

  private receive(state: GitHubPreviewState): void {
    if (this.closed) return;
    this.port = state;
    const snapshot = state.overview?.snapshot ?? "";
    if (state.status === "ready" && snapshot && snapshot !== this.snapshot) {
      // A new overview: nothing failed for it yet, the first retry budget is whole again.
      this.snapshot = snapshot;
      this.readAt = this.clock.now();
      this.attempts = 0;
      this.failed.clear();
      this.sections.clear();
    }
    if (!state.overview) {
      // A denial or a purge: no page of the old snapshot may stay on screen.
      this.retained.clear();
      this.snapshot = "";
      this.readAt = null;
    } else {
      const sections = new Set(state.pages.map((page) => page.section));
      for (const section of sections) this.retained.set(section, state.pages.filter((page) => page.section === section));
    }
    this.publish();
    this.schedule(state);
    void this.pump();
  }

  private publish(): void {
    const state = this.port;
    if (!state) return;
    const stalePages = [...this.retained.values()].flat();
    this.view = { ...state, stalePages, sections: Object.fromEntries(this.sections) };
    this.init.onChange();
  }

  private schedule(state: GitHubPreviewState): void {
    this.clearTimers();
    const code = state.error?.code;
    const delay = retryDelay(code, this.attempts);
    if (delay !== null) {
      // Not inside the port's own update loop: the read that failed has finished by then.
      this.retryTimer = this.clock.setTimeout(() => {
        this.retryTimer = null;
        if (this.closed || !this.panel) return;
        this.attempts++;
        void this.panel.refresh();
      }, delay);
      return;
    }
    const retryAt = state.error?.retryAt;
    if (code === "rate_limited" && retryAt !== undefined) {
      this.limitTimer = this.clock.setTimeout(() => {
        this.limitTimer = null;
        if (!this.closed) void this.panel?.refresh();
      }, retryTimerMs(retryAt, this.clock.now()));
    }
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer);
    if (this.limitTimer !== null) this.clock.clearTimeout(this.limitTimer);
    this.retryTimer = this.limitTimer = null;
  }

  // ---------------------------------------------------------------- sections

  private setStatus(section: GitHubSection, status: SectionStatus): void {
    this.sections.set(section, status);
    this.publish();
  }

  private request(step: SectionStep): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (!this.extra.some((item) => item.op === step.op && item.section === step.section)) this.extra.push(step);
    return this.pump();
  }

  /** Reads one section page at a time, so the port's single "section being shown" always is the one being read, and a status
   * belongs to exactly one section. Asked-for pages go first, then what the owner wants. */
  private async pump(): Promise<void> {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      for (;;) {
        const panel = this.panel;
        if (!panel || this.closed) return;
        const data = this.view;
        if (data?.status !== "ready" || !data.overview) return;
        const step = this.extra.shift() ?? sectionToLoad(data, this.init.wants(), this.failed);
        if (!step) return;
        await this.read(panel, step, data.overview);
      }
    } finally {
      this.running = false;
    }
  }

  private async read(panel: GitHubPreviewPanel, step: SectionStep, overview: GitHubOverview): Promise<void> {
    const { section } = step;
    if (step.op === "next" && !sectionView(panel.state(), section).more) return;
    const before = panel.state().pages.filter((page) => page.section === section).length;
    this.setStatus(section, { loading: true, error: null });
    try {
      await panel.show(section);
      if (step.op === "next") await panel.next(section);
    } catch {
      // The port reports failures in its state; a throw is the same thing.
    }
    if (this.closed || this.panel !== panel) return;
    const after = panel.state();
    const grew = after.pages.filter((page) => page.section === section).length > before;
    if (grew || step.op === "show" && before > 0 && after.overview?.snapshot === overview.snapshot) {
      this.setStatus(section, { loading: false, error: null });
      return;
    }
    // The overview was replaced or the machine went offline meanwhile: not this section's failure, the next overview reloads it.
    if (after.status !== "ready" || after.overview?.snapshot !== overview.snapshot) {
      this.setStatus(section, { loading: false, error: null });
      return;
    }
    const error = after.sectionError ?? { code: "unavailable" };
    this.failed.add(section);
    this.setStatus(section, { loading: false, error });
    // The writer's snapshot expired (15 minutes): a new overview is the only way to read pages, once per snapshot.
    if (error.code === "stale" && !this.staleRefreshed.has(overview.snapshot) && this.staleBudget > 0) {
      this.staleRefreshed.add(overview.snapshot);
      this.staleBudget--;
      void panel.refresh();
    }
  }
}
