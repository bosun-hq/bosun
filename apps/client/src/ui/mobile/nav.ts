import type { RuntimeId } from "../../data/runtime-registry";
// Navigation of the iPhone shell: four tabs at the root, pages pushed over them (the tab bar leaves while
// a page is up, as in Mobile-Thread / -NewThread / -Machine), and one sheet at a time over everything.
import type { GitHubTarget } from "@bosun/protocol";
import { batch, effect, signal, untracked } from "nsh";
import { createNavStack } from "nsh/base";
import type { MachineId, ThreadId } from "../../data/types";
import type { Store } from "../../store";

export type MobileTab = "threads" | "subtasks" | "usage" | "settings";

/** A page above the tabs. Routes are compared by value, so a screen keeps its state while it stays in the stack. */
export type MobileRoute =
  | { kind: "root" }
  | { kind: "thread"; id: ThreadId }
  | { kind: "new" }
  | { kind: "runtime-usage"; runtime: RuntimeId }
  | { kind: "runtime"; id: MachineId; runtime: RuntimeId }
  | { kind: "machine"; id: MachineId }
  | { kind: "settings"; page: MobileSettingsPage }
  /** A pull request or issue of a thread, read from the thread's machine (Desktop-PR-Issue in one column). */
  | { kind: "github"; thread: ThreadId; target: GitHubTarget }
  /** An internal E2E encrypted artifact pushed over the thread screen. */
  | { kind: "artifact"; thread: ThreadId; artifactId: string }
  /** Signed incoming task-admission offers inbox (Issue #967). */
  | { kind: "incoming" };

/** The settings pages the settings list pushes (Mobile-Settings rows). */
export type MobileSettingsPage = "account" | "login-methods" | "alerts" | "chat" | "usage-consent" | "privacy" | "storage" | "import";

/** A sheet over the current page. */
export type MobileSheet =
  | { kind: "project" }
  /** The new-thread page's model sheet. */
  | { kind: "model" }
  /** The open thread's model sheet (its composer's model button). */
  | { kind: "thread-model" }
  | { kind: "mode" }
  | { kind: "approve-device"; request: string };

export function createMobileNav() {
  const tab = signal<MobileTab>("threads");
  const stack = createNavStack<MobileRoute>([{ kind: "root" }]);
  const sheet = signal<MobileSheet | null>(null);
  // Local overlays (a page's own sheets) register here while they are up, so one question answers "is something over the bar?".
  const overlays = signal(0);
  return {
    tab,
    stack,
    sheet,
    /** Registers an overlay that is up; the returned function removes it. */
    cover: () => { overlays.update((n) => n + 1); return () => overlays.update((n) => n - 1); },
    /** Something covers the thread `id`'s composer: a route sheet, a page's own sheet, or another page pushed over the thread. */
    covers: (id: ThreadId) => {
      const top = stack.routes().at(-1);
      return sheet() !== null || overlays() > 0 || !(top?.kind === "thread" && top.id === id);
    },
    select: (next: MobileTab) => batch(() => { stack.popToRoot(); tab.set(next); }),
    push: (route: Exclude<MobileRoute, { kind: "root" }>) => stack.push(route),
    pop: () => stack.pop(),
    present: (next: MobileSheet) => sheet.set(next),
    dismiss: () => sheet.set(null),
  };
}
export type MobileNav = ReturnType<typeof createMobileNav>;

/** NavStack keeps the parent ThreadScreen mounted. Popping a child therefore
 * does not run the parent's initial selection again. Listen to the route stack
 * itself so the swipe-back gesture and the back button restore the same store. */
export function restoreThreadOnPop(nav: MobileNav, store: Store) {
  let previous = nav.stack.routes();
  effect(() => {
    const routes = nav.stack.routes();
    const top = routes.at(-1);
    const parent = previous[routes.length - 1];
    const returning = routes.length < previous.length;
    previous = routes;
    if (returning && top?.kind === "thread" && parent?.kind === "thread" && parent.id === top.id) {
      untracked(() => {
        if (store.selectedId() !== top.id) void store.select(top.id);
      });
    }
  });
}

/** Counts as covering the composer while `open()` holds (a sheet the page keeps in its own signal). */
export function coverWhile(nav: MobileNav, open: () => boolean): void {
  effect(() => (open() ? nav.cover() : undefined));
}
