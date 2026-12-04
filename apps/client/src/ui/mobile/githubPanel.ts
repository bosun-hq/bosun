// The page's view of one GitHub preview panel (#671): the panel's state as a signal, and the sections the shown view needs, read one after
// another (the panel names one section as the visible one, so asking for several at once would lose the errors of all but the last).
// Opening a panel reads the overview; the sections come as the views ask for them, once per snapshot, and again when a refresh brings a new one.
import type { GitHubPage, GitHubSection, GitHubSectionItems, GitHubTarget } from "@bosun/protocol";
import { batch, cleanup, effect, signal, untracked } from "nsh";
import type { GitHubPreviewFailure, GitHubPreviewPanel, GitHubPreviewSource, GitHubPreviewState } from "../../data/github-previews";
import { type PrView, sectionItems, sectionPaging, viewSections } from "./githubModel";

const unavailable = (): GitHubPreviewState => ({
  overview: null, pages: [], status: "error", refreshing: false, loadingSection: false, error: { code: "unavailable" }, sectionError: null,
});

export function createGitHubPanel(previews: GitHubPreviewSource | undefined, thread: string, target: GitHubTarget, view: () => PrView) {
  let panel: GitHubPreviewPanel | undefined;
  try { panel = previews?.open(thread, target); } catch { panel = undefined; }
  const state = signal<GitHubPreviewState>(panel?.state() ?? unavailable());
  const busy = signal<ReadonlySet<GitHubSection>>(new Set());
  const failed = signal<ReadonlyMap<GitHubSection, GitHubPreviewFailure>>(new Map());
  const shown = signal<GitHubSection | null>(null);
  const asked = new Set<string>();
  let tail: Promise<void> = Promise.resolve();
  let alive = true;
  if (panel) {
    const stop = panel.subscribe(state.set);
    cleanup(() => { alive = false; stop(); panel?.close(); });
  }

  const mark = (section: GitHubSection, on: boolean) => busy.update((current) => {
    if (current.has(section) === on) return current;
    const next = new Set(current);
    if (on) next.add(section); else next.delete(section);
    return next;
  });
  /** Reads a section's first page, or its next one. */
  const read = (section: GitHubSection, next: boolean) => {
    mark(section, true);
    failed.update((current) => {
      if (!current.has(section)) return current;
      const rest = new Map(current);
      rest.delete(section);
      return rest;
    });
    tail = tail.then(async () => {
      if (!alive || !panel) return;
      shown.set(section);
      try {
        await panel.show(section);
        if (next) await panel.next(section);
      } catch { /* The panel reports its own failures in its state. */ }
      if (!alive || !panel) return;
      const { sectionError, status } = panel.state();
      batch(() => {
        mark(section, false);
        if (sectionError && status === "ready") failed.update((current) => new Map(current).set(section, sectionError));
      });
    });
  };

  effect(() => {
    const { overview, status, pages } = state();
    const sections = viewSections(target.kind, view());
    if (!panel || status !== "ready" || !overview) return;
    untracked(() => {
      for (const section of sections) {
        const key = `${overview.snapshot}:${section}`;
        if (asked.has(key)) continue;
        asked.add(key);
        if (!pages.some((page) => page.section === section)) read(section, false);
      }
    });
  });

  const pages = (): readonly GitHubPage[] => state().pages;
  return {
    state,
    items: <S extends GitHubSection>(section: S): GitHubSectionItems[S][] => sectionItems(pages(), section),
    paging: (section: GitHubSection) => sectionPaging(pages(), section),
    /** A page of the section is being read. */
    pending: (section: GitHubSection) => busy().has(section) || (shown() === section && state().loadingSection),
    /** Why the section's last read failed; the first page's failure and a later page's are told apart by `paging`. */
    failure: (section: GitHubSection): GitHubPreviewFailure | undefined => {
      const { sectionError, status } = state();
      if (shown() === section && status === "ready" && sectionError) return sectionError;
      return failed().get(section);
    },
    more: (section: GitHubSection) => read(section, true),
    /** Reads a first page again (a failed one, or one the snapshot has not yet given). */
    retry: (section: GitHubSection) => {
      const snapshot = state().overview?.snapshot;
      if (snapshot) asked.add(`${snapshot}:${section}`);
      read(section, sectionPaging(pages(), section).loaded);
    },
    refresh: () => { void panel?.refresh(); },
    focus: () => { void panel?.focus(); },
    available: !!panel,
  };
}
export type GitHubPanelView = ReturnType<typeof createGitHubPanel>;
