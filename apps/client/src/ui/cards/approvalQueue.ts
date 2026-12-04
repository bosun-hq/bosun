// Several approvals waiting at once: one card is open and the rest are one row each ("还有 N 个在等你", 显示 opens
// that one), as the queue above Orca's composer does. The decisions never change: every request keeps its own card,
// its own signed 批准一次 and its own bind, and 全部批准 (ApprovalBatchBar) still signs each request separately.
// A row and 显示 decide nothing. Also what happens when an approval first shows up: a screen reader hears it. The card
// never takes the keyboard focus by itself: a security prompt must not pull the focus away from what the person is
// typing in. It has the focus only after a click or a Tab.
import { announce, computed } from "nsh";
import type { ApprovalItem } from "../../data/types";
import type { Store } from "../../store";

/** The queue's own entry in the store's card state: which waiting request is open. */
const QUEUE = "approval-queue";

/** The waiting requests as ids and one key, built once per list (every row of the thread shares it). */
type Waiting = { ids: string[]; key: string };
const lists = new WeakMap<readonly ApprovalItem[], Waiting>();
const waitingOf = (store: Store): Waiting => {
  const list = store.decidableApprovals();
  let waiting = lists.get(list);
  if (!waiting) {
    const ids = list.map((item) => item.id);
    lists.set(list, waiting = { ids, key: ids.join("\n") });
  }
  return waiting;
};

/** The approvals this client can decide in the open thread, oldest first, and which one is open: the one the person
 * asked to see (显示), else the oldest. Read it inside a component. */
export function approvalQueue(store: Store) {
  // Rows re-run only when the ids change, not for every item of the thread that changes.
  const key = computed(() => waitingOf(store).key);
  const ids = () => key() ? key().split("\n") : [];
  const open = () => {
    const all = ids();
    const asked = store.card<string>(QUEUE, "open", "");
    return all.includes(asked) ? asked : all[0];
  };
  return {
    ids,
    open,
    /** This request waits as a row: others are waiting and it is not the open one. */
    queued: (id: string) => ids().length > 1 && ids().includes(id) && open() !== id,
    /** How many others wait while this one is open. */
    others: (id: string) => open() === id && ids().includes(id) ? ids().length - 1 : 0,
  };
}

/** 显示: opens this request and folds the one that was open. It decides nothing. */
export const showApproval = (store: Store, id: string) => store.setCard(QUEUE, { open: id });

/** What reaches the screen reader; tests replace it to see what was said. */
export const approvalAlerts = {
  announce: (message: string) => announce(message),
};

type Arrivals = { seen: Set<string>; fresh: string[]; scheduled: boolean };
const arrivals = new WeakMap<Store, Arrivals>();

/**
 * The first time this store shows an approval (and never again when the list scrolls it away and back): it is announced
 * to screen readers, once for everything that arrived together. True for that first time only.
 */
export function noteArrival(store: Store, id: string, summary: string): boolean {
  let state = arrivals.get(store);
  if (!state) arrivals.set(store, state = { seen: new Set(), fresh: [], scheduled: false });
  if (state.seen.has(id)) return false;
  state.seen.add(id);
  state.fresh.push(summary);
  if (!state.scheduled) {
    state.scheduled = true;
    const batch = state;
    queueMicrotask(() => {
      batch.scheduled = false;
      const arrived = batch.fresh.splice(0);
      if (arrived.length === 1) approvalAlerts.announce(`需要你批准：${arrived[0]}`);
      else if (arrived.length > 1) approvalAlerts.announce(`${arrived.length} 个审批在等你`);
    });
  }
  return true;
}
