// Confirmation dialog for "允许更多 -> 本线程不再询问" (P1 #3).
// Displays machine name, working directory, whether it is home (~), and git dirty state.
// On confirm: FIRST runs `changeMode("full_access", { immediate: true })`, waits for confirmed success,
// and ONLY THEN signs the current approval card. Any failure aborts approval (0 signatures sent).
import { cleanup, effect, signal, Text, untracked, View, windowSize } from "nsh";
import { Dialog, Sheet } from "nsh/base";
import { fullAccessContext } from "../../data/approval-full-access";
import { MODE_LABEL, type PermissionMode } from "../../data/permissions";
import type { ApprovalItem } from "../../data/types";
import type { Store } from "../../store";
import { decisionGuard } from "../decisionGuard";
import { Button, Icon, ink } from "../kit";
import { approveOnceStrict, dwell, type Reviewed } from "./approvalChoices";
import { approvalGuardKey } from "./reviewedFrame";

export function FullAccessConfirmDialog(props: {
  open: () => boolean;
  item: () => ApprovalItem;
  store: Store;
  reviewed: () => Reviewed | undefined;
  commandLocked: () => boolean;
  onClose: () => void;
  mobile?: boolean;
}) {
  const busy = signal(false);
  const error = signal("");
  const dwelling = signal(false);
  const pinned = signal<{ id: string; request: string; bind: string } | null>(null);
  let dwellTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(dwellTimer));

  effect(() => {
    const isOpen = props.open();
    untracked(() => {
      if (isOpen) {
        const current = props.item();
        pinned.set({ id: current.id, request: current.request ?? "", bind: current.approvalBind ?? "" });
        error.set("");
        busy.set(false);
        dwelling.set(true);
        clearTimeout(dwellTimer);
        dwellTimer = setTimeout(() => dwelling.set(false), dwell.confirmMs);
      } else {
        pinned.set(null);
      }
    });
  });

  const ctx = () => fullAccessContext(props.store, props.item());
  const guard = decisionGuard({
    key: () => props.open() ? `full-access|${approvalGuardKey(props.item())}` : "",
    delayMs: () => dwell.confirmMs,
  });

  const confirm = async () => {
    if (busy() || dwelling() || props.commandLocked()) return;
    const current = props.item();
    const snap = pinned();
    if (!snap || current.state !== "pending" || current.id !== snap.id ||
        (current.request ?? "") !== snap.request || (current.approvalBind ?? "") !== snap.bind) {
      error.set("当前审批请求已变化，未切换权限也未批准，请关闭后重新确认。");
      return;
    }
    const info = ctx();
    if (!info.allowed) {
      error.set(info.disabledReason || "当前无法开启「本线程不再询问」。");
      return;
    }
    error.set("");
    busy.set(true);
    let applied: PermissionMode | undefined;
    try {
      // Step 1: FIRST switch the thread to full_access and wait for confirmed success.
      applied = await props.store.changeMode("full_access", { immediate: true });
    } catch (err) {
      // Fail-closed: NEVER approve the command if changeMode failed!
      const detail = err instanceof Error ? err.message : String(err ?? "未知错误");
      error.set(`切换权限失败，未批准当前请求：${detail}`);
      busy.set(false);
      return;
    }
    const effective = applied ?? props.store.modePicker()?.effective;
    if (effective !== "full_access") {
      // Fail-closed: daemon clamped below full_access (e.g. machine permission cap); abort Step 2!
      const shown = effective ? MODE_LABEL[effective] : "未知模式";
      error.set(`受本机权限上限限制，实际仅切换为「${shown}」，未批准当前请求。`);
      busy.set(false);
      return;
    }
    props.store.confirmFullAccess();
    // Post-await re-verification: abort Step 2 if the request changed, disappeared, or command visibility is no longer verified.
    const live = props.item();
    const liveSnap = pinned();
    if (!props.open() || !liveSnap || liveSnap.id !== snap.id || liveSnap.request !== snap.request || liveSnap.bind !== snap.bind ||
        live.state !== "pending" || live.id !== snap.id || (live.request ?? "") !== snap.request || (live.approvalBind ?? "") !== snap.bind) {
      error.set("权限已切换，但当前审批请求已变化，未批准当前请求，请关闭后重新确认。");
      busy.set(false);
      return;
    }
    if (props.commandLocked()) {
      error.set("权限已切换，但未能确认完整命令已显示，未批准当前请求。");
      busy.set(false);
      return;
    }
    // Step 2: ONLY after mode switch succeeded and live binding + visibility re-verified, sign the current approval card.
    try {
      const bound = snap.request && snap.bind ? { request: snap.request, bind: snap.bind } : props.reviewed();
      await approveOnceStrict(props.store, live, bound);
      busy.set(false);
      props.onClose();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err ?? "未知错误");
      error.set(`权限已切换，但当前审批发送失败：${detail}`);
      busy.set(false);
    }
  };

  const renderBody = () => {
    const info = ctx();
    const homeText = info.isHomeDir === "yes"
      ? "是（⚠️ 当前工作目录为用户主目录 ~，放行范围较大）"
      : info.isHomeDir === "no" ? "否" : "未知";
    const dirtyText = info.dirtyState === "dirty"
      ? "有未提交改动（⚠️ 建议先确认或使用新工作树）"
      : info.dirtyState === "clean" ? "无（工作区干净）" : "未知";

    return (
      <View testID="full-access-confirm-dialog" class="gap-3 rounded-2xl bg-surface p-4">
        <View class="flex-row items-center gap-2">
          <Icon name="shieldOff" size={18} color={ink.warningFg} />
          <Text class="flex-1 text-base font-semibold text-title">确认开启「本线程不再询问」</Text>
        </View>

        <Text class="text-[13px] leading-5 text-body">
          将先把本线程权限切换为「完全放行」（仍遵守禁止规则与沙箱限制），切换成功后再批准当前这条请求。
        </Text>

        <View class="gap-1.5 rounded-xl border border-hairline bg-fill-weak p-3">
          <Text testID="full-access-machine" class="text-[13px] text-title">{`机器：${info.machineName}`}</Text>
          <Text testID="full-access-dir" class="select-text font-mono text-xs text-title">{`工作目录：${info.dirPath}`}</Text>
          <Text testID="full-access-home" class="text-[13px]" classList={{ "font-medium text-warning-fg": info.isHomeDir === "yes", "text-subtitle": info.isHomeDir !== "yes" }}>
            {`是否主目录（~）：${homeText}`}
          </Text>
          <Text testID="full-access-dirty" class="text-[13px]" classList={{ "font-medium text-warning-fg": info.dirtyState === "dirty", "text-subtitle": info.dirtyState !== "dirty" }}>
            {`未提交 Git 改动：${dirtyText}`}
          </Text>
        </View>

        <If when={info.pendingCount > 1}>
          <Text testID="full-access-pending-note" class="text-xs text-description">
            {`${info.midTurnImmediate ? "后续操作将立即生效" : "将在本轮结束后生效"}，其余已在等待的 ${info.pendingCount - 1} 条审批仍需单独处理。`}
          </Text>
        </If>

        <If when={props.commandLocked()}>
          <Text testID="full-access-command-locked" class="text-xs text-warning-fg">
            请先在审批卡片上展开并确认完整命令，再开启并批准此请求。
          </Text>
        </If>

        <If when={error()}>
          {(msg) => <Text testID="full-access-confirm-error" class="text-xs font-medium text-danger">{msg()}</Text>}
        </If>

        <View ref={guard.rowRef} onLayout={guard.onLayout} class="flex-row items-center justify-end gap-2 pt-1">
          <Button
            testID="full-access-confirm-cancel"
            label="取消"
            variant="tertiary"
            disabled={busy()}
            onPress={() => { if (!busy()) props.onClose(); }}
          />
          <Button
            testID="full-access-confirm-submit"
            label={busy() ? "正在切换并批准…" : "确认开启并批准"}
            variant="danger"
            disabled={busy() || dwelling() || guard.locked() || props.commandLocked() || !info.allowed}
            press={guard.press("confirm-full-access", () => { void confirm(); })}
          />
        </View>
      </View>
    );
  };

  return (
    <>
      <If when={!props.mobile && props.open()}>
        <Dialog
          open
          accessibilityLabel="确认开启本线程不再询问"
          onOpenChange={({ open: next }) => { if (!next && !busy()) props.onClose(); }}
          backdropClass="bg-overlay"
          style={{
            width: Math.min(480, Math.max(320, windowSize().width - 32)),
            marginLeft: Math.max(16, (windowSize().width - Math.min(480, Math.max(320, windowSize().width - 32))) / 2),
            marginTop: Math.max(40, (windowSize().height - 380) / 2),
          }}
        >
          {renderBody()}
        </Dialog>
      </If>
      <If when={props.mobile}>
        <Sheet
          open={props.open()}
          side="bottom"
          closeOnSwipe={!busy()}
          accessibilityLabel="确认开启本线程不再询问"
          popupClass="rounded-t-2xl bg-surface"
          backdropClass="bg-overlay"
          onOpenChange={({ open: next }) => { if (!next && !busy()) props.onClose(); }}
        >
          <If when={props.open()}>{() => renderBody()}</If>
        </Sheet>
      </If>
    </>
  );
}
