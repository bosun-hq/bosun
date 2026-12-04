// Views a headless layout test measures, and the rows the thread holds in place (ui/hold-anchor.ts). NSH 0.6.1 has no `app.layout`, so a view that a test
// needs to measure registers its ref here under a name; ui/hold-anchor.ts reads it to hold a row where it is (`frameOf`).
import { effect, signal, type ViewRef } from "nsh";

/** Every mounted view of a name, oldest first: two places may register one name (the usage switches
 * sit in the top bar or under it), and one unmounting must not remove the other. */
const views = new Map<string, ViewRef[]>();

const remove = (name: string, gone: readonly ViewRef[]) => {
  const rest = (views.get(name) ?? []).filter(view => !gone.includes(view));
  if (rest.length) views.set(name, rest);
  else views.delete(name);
};

/** A `ref` that registers its view as `name` while it is mounted. */
export const measured = (name: string) => {
  let mine: ViewRef | undefined;
  return (ref: ViewRef | null | undefined) => {
    // A repeated call replaces this ref's own entry; null removes it.
    if (mine) remove(name, [mine]);
    mine = ref ?? undefined;
    if (ref) views.set(name, [...(views.get(name) ?? []), ref]);
  };
};

/** The frame of the newest registration of `name` that still has one. A view torn down without telling
 * its ref measures as null: it is skipped, and dropped once a newer one has measured. */
async function measure(name: string) {
  const list = [...(views.get(name) ?? [])];
  const stale: ViewRef[] = [];
  for (const view of list.reverse()) {
    const m = await view.measure();
    if (m) {
      remove(name, stale);
      return m;
    }
    stale.push(view);
  }
  return null;
}

/** Where the named view is: its frame in the window. */
export async function frameOf(name: string) {
  const m = await measure(name);
  return m ? { x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height } : null;
}

/** Every measured view whose name starts with `prefix`, with its frame (the iPhone screens' touch-target check). */
export async function framesOf(prefix: string) {
  const out: Record<string, { width: number; height: number }> = {};
  for (const name of [...views.keys()]) {
    if (!name.startsWith(prefix)) continue;
    const m = await measure(name);
    if (m) out[name.slice(prefix.length)] = { width: m.bounds.size.width, height: m.bounds.size.height };
  }
  return out;
}

/** A `ref` for a view whose name follows state (a recycled list row shows another item): registered under `name()` and moved
 * when it changes. Call it in a component's body. */
export function measuredAs(name: () => string) {
  const node = signal<ViewRef | null>(null);
  effect(() => {
    const view = node();
    const key = name();
    if (!view) return;
    views.set(key, [...(views.get(key) ?? []), view]);
    return () => remove(key, [view]);
  });
  return (ref: ViewRef | null | undefined) => node.set(ref ?? null);
}

/** Like `framesOf`, with where each view is (its position in the window): for tests that compare rows' places. */
export async function rectsOf(prefix: string) {
  const out: Record<string, { x: number; y: number; width: number; height: number }> = {};
  for (const name of [...views.keys()]) {
    if (!name.startsWith(prefix)) continue;
    const m = await measure(name);
    if (m) out[name.slice(prefix.length)] = { x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height };
  }
  return out;
}
