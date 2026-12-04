// The signed 检出 of the PR panel (#688, §5.6.3): a dialog that names the machine, thread, repository, number and the head the
// panel displays, then `checkoutPullRequest` signs exactly that commit. A success, a refusal and an uncertain result each get
// their own dialog; nothing claims success unless the machine answered applied for the confirmed revision.
import { Clipboard, cleanup, signal } from "nsh";
import { AlertDialog } from "nsh/base";
import type { Store } from "../../store";
import {
  checkoutConfirm, checkoutDetailOf, checkoutDone, checkoutFailure, checkoutStale, headStillCurrent, type CheckoutOffer,
} from "../../data/pr-checkout";

export function createPrCheckout(store: Store, panel: { head: () => string | null; machine: () => string; refresh: () => void }) {
  /** From the press until the last dialog is answered: nothing else starts. */
  const pending = signal(false);
  /** Only once the person confirmed and the command is on its way. */
  const sending = signal(false);
  let mounted = true;
  cleanup(() => { mounted = false; });

  const run = async (offer: CheckoutOffer) => {
    const thread = store.selectedId();
    const source = store.source;
    if (!thread || !source.checkoutPullRequest || pending()) return;
    const machine = panel.machine();
    const title = store.summary()?.title ?? "";
    const generation = store.timelineKey();
    const stillOpen = () => mounted && store.selectedId() === thread && store.timelineKey() === generation;
    const where = { machine, repo: offer.repo, number: offer.number, title };
    pending.set(true);
    try {
      const done = await source.checkoutPullRequest(thread, offer, async (binding) => {
        if (!stillOpen()) return false;
        const text = checkoutConfirm({ machine, thread: title, repo: binding.repo, number: binding.number, headSha: binding.expectedHeadSha });
        const { action } = await AlertDialog.show({
          title: text.title,
          description: text.description,
          actions: [{ id: "cancel", label: "取消", role: "cancel" }, { id: "checkout", label: "检出" }],
        });
        if (action !== "checkout" || !stillOpen()) return false;
        const current = panel.head();
        if (headStillCurrent(binding.expectedHeadSha, current)) {
          sending.set(true);
          return true;
        }
        const stale = checkoutStale({ confirmed: binding.expectedHeadSha, current, number: binding.number });
        const next = await AlertDialog.show({
          title: stale.title, description: stale.description,
          actions: [{ id: "close", label: "关闭", role: "cancel" }, { id: "refresh", label: "刷新 PR" }],
        });
        if (next.action === "refresh") panel.refresh();
        return false;
      });
      if (!done) return;
      sending.set(false);
      const result = checkoutDone({ machine, thread, title, repo: done.repo, number: done.number, headSha: done.headSha });
      const { action } = await AlertDialog.show({
        title: result.title, description: result.description,
        actions: [{ id: "close", label: "关闭", role: "cancel" }, { id: "copy", label: "复制分支名" }],
      });
      if (action === "copy") await Clipboard.writeText(result.branch).catch(() => {});
    } catch (error) {
      sending.set(false);
      const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
      // A writer that says why it refused the repository (contract #800) names it in the error's `detail`.
      const failure = checkoutFailure(code, { ...where, detail: checkoutDetailOf(error) });
      const { action } = await AlertDialog.show({
        title: failure.title, description: failure.text,
        actions: failure.refresh
          ? [{ id: "close", label: "关闭", role: "cancel" }, { id: "refresh", label: "刷新 PR" }]
          : [{ id: "close", label: "关闭" }],
      });
      if (action === "refresh") panel.refresh();
    } finally {
      sending.set(false);
      pending.set(false);
    }
  };
  return { pending, sending, run };
}
