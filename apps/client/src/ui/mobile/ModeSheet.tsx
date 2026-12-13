// The permission mode of the open thread, as a bottom sheet ({ kind: "mode" }; Mobile-Composer): the modes its machine allows (never above
// the cap) in one card, 完全放行 in a card of its own, the current one checked. A stricter or equal mode takes effect at once; a wider one
// asks first, and 完全放行 keeps the desktop's once-per-thread confirmation. A change takes effect on the next action and shows as pending
// until the thread reports it. The rows and rules are `modeSheetModel.ts`; this file draws them.
import { safeArea, Scroll, signal, Text, token, View } from "nsh";
import { Sheet } from "nsh/base";
import { codexFullAccessWarning, modeMenuDescription, modeWaitingNotice } from "../../data/modePicker";
import { MODE_LABEL, type PermissionMode } from "../../data/permissions";
import { Icon } from "../kit";
import type { MobileEnv } from "./env";
import { PillButton, TOUCH } from "./kit";
import { confirmCopy, modeCards, modeRows, needsConfirmation, type ModeRow } from "./modeSheetModel";
import { touch } from "./touch";

export function ModeSheet(props: { env: MobileEnv }) {
  const { store: s, nav } = props.env;
  const view = () => s.modePicker();
  const asking = signal<PermissionMode | null>(null);
  const busy = signal(false);
  const failed = signal(false);

  const confirmation = (mode: PermissionMode) => {
    if (s.summary()?.location.runtime !== "Codex") return confirmCopy[mode];
    return mode === "full_access" ? codexFullAccessWarning : modeMenuDescription(mode, false, "Codex");
  };

  const apply = async (mode: PermissionMode) => {
    busy.set(true);
    failed.set(false);
    try {
      await s.changeMode(mode);
      if (mode === "full_access") s.confirmFullAccess();
      nav.dismiss();
    } catch {
      failed.set(true);
    } finally {
      busy.set(false);
    }
  };
  const choose = (mode: PermissionMode) => {
    const picker = view();
    const row = picker && modeRows(picker).find((r) => r.mode === mode);
    if (!picker || !row || busy()) return;
    if (needsConfirmation(row, s.fullAccessConfirmed())) {
      failed.set(false);
      asking.set(mode);
    } else void apply(mode);
  };

  const Row = (rowProps: { row: ModeRow; first: boolean; canChange: boolean }) => {
    const desc = () => modeMenuDescription(rowProps.row.mode, s.supportsMidTurnModeSwitch(), s.summary()?.location.runtime);
    return (
      <View ref={touch(`mode-option:${rowProps.row.mode}`)} role="radio" testID={`mode-option:${rowProps.row.mode}`}
        accessibilityLabel={`${rowProps.row.label}，${desc()}`}
        accessibilityState={{ checked: rowProps.row.current, disabled: busy() || !rowProps.canChange }}
        onPress={() => { if (rowProps.canChange) choose(rowProps.row.mode); }}
        class="flex-row items-center gap-3 px-4 py-2.5 active:bg-fill-weak" classList={{ "border-t border-hairline": !rowProps.first }} style={{ minHeight: 56 }}>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-[17px]" classList={{ "text-title": rowProps.row.mode !== "full_access", "text-danger": rowProps.row.mode === "full_access" }}>
            {rowProps.row.label}
          </Text>
          <Text testID={`mode-desc:${rowProps.row.mode}`} class="text-[13px] leading-[18px] text-description">{desc()}</Text>
        </View>
        <If when={rowProps.row.current}>
          <View role="image" accessibilityLabel="当前" class="shrink-0"><Icon name="check" size={18} color={token("title")} /></View>
        </If>
      </View>
    );
  };

  return (
    <Sheet open accessibilityLabel="权限模式" closeOnSwipe grabber grabberAccessibilityLabel="拖动关闭"
      grabberClass="mb-1 mt-1.5 h-[5px] w-9 self-center rounded-full bg-fill-strong"
      popupClass="max-h-[85%] rounded-t-[20px] bg-background px-4"
      popupStyle={{ paddingBottom: Math.max(safeArea().bottom, 20) }} backdropClass="bg-overlay"
      onOpenChange={(event) => { if (!event.open && !busy()) nav.dismiss(); }}>
      <View testID="mode-sheet" class="min-h-0 shrink">
        <View class="flex-row items-center gap-2 px-1" style={{ minHeight: 52 }}>
          <Text role="header" class="min-w-0 flex-1 text-[22px] font-bold leading-7 text-title">{asking() ? `切换到${MODE_LABEL[asking()!]}` : "权限"}</Text>
          <View ref={touch("mode-close")} role="button" testID="mode-close" accessibilityLabel="关闭" onPress={() => nav.dismiss()}
            class="shrink-0 items-center justify-center" style={{ width: TOUCH, height: TOUCH }}>
            <View class="h-[30px] w-[30px] items-center justify-center rounded-full bg-fill"><Icon name="x" size={14} color={token("description")} /></View>
          </View>
        </View>
        <Scroll class="min-h-0 shrink">
          <If when={asking()} else={
            <View>
              <If when={view()} else={<Text testID="mode-unavailable" class="px-1 py-3 text-[15px] text-description">这台机器没有提供可切换的模式</Text>}>
                {(picker) => {
                  const cards = () => modeCards(modeRows(picker()));
                  return (
                    <>
                      <View class="mb-3 overflow-hidden rounded-2xl border border-hairline bg-surface">
                        <Each of={cards().main} key={(row) => row.mode}>
                          {(row, i) => <Row row={row()} first={i() === 0} canChange={picker().canChange} />}
                        </Each>
                      </View>
                      <If when={cards().danger}>
                        {(row) => (
                          <View class="mb-3 overflow-hidden rounded-2xl border border-hairline bg-surface">
                            <Row row={row()} first canChange={picker().canChange} />
                          </View>
                        )}
                      </If>
                      <If when={picker().waiting}><Text testID="mode-waiting" class="px-4 pb-1 text-[13px] text-warning-fg">{modeWaitingNotice(s.allDecidableApprovals().length)}</Text></If>
                    </>
                  );
                }}
              </If>
              <If when={failed()}><Text testID="mode-error" class="px-4 pt-1 text-[15px] text-danger">无法切换模式，当前模式未改变。</Text></If>
            </View>
          }>
            {(mode) => (
              <View testID="mode-confirm" class="gap-4 px-1">
                <Text class="text-[17px] leading-6 text-body">{confirmation(mode())}</Text>
                <If when={failed()}><Text testID="mode-error" class="text-[15px] text-danger">无法切换模式，当前模式未改变。</Text></If>
                <View class="gap-2">
                  <PillButton testID="mode-confirm-apply" label={`切换到${MODE_LABEL[mode()]}`} variant="primary" disabled={busy()}
                    onPress={() => void apply(mode())} />
                  <PillButton testID="mode-cancel" label="取消" disabled={busy()} onPress={() => asking.set(null)} />
                </View>
              </View>
            )}
          </If>
        </Scroll>
      </View>
    </Sheet>
  );
}
