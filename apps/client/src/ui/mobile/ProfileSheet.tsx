// The phone's execution profile line and its sheet (§§3.3, 5.9, 10.5): the desktop's chip and explainer (../ProfileChip) as a line
// above the composer and a bottom sheet. Both read the same store entries (`profileChip`, `profileExplainerView`, `adoptionView`),
// so what is explained, what the adoption confirmation says and what is signed cannot differ between the two.
import { Text, View } from "nsh";
import type { Store } from "../../store";
import { imeComposing } from "../ime";
import { PillButton } from "./kit";
import { Consequences, SheetFrame } from "./settings/parts";
import { touch } from "./touch";

/** The chip or marker of the open thread, and the last adoption's answer; nothing on a thread whose runtime needs no profile. */
export function MobileProfileLine(props: { store: Store }) {
  const s = props.store;
  return (
    <If when={s.profileChip()}>
      {(chip) => (
        <View class="gap-1 px-4 pb-1">
          <View ref={touch("profile-chip")} testID="profile-chip" role="button" accessibilityLabel={`${chip().text}，查看说明`}
            onPress={() => s.openProfileExplainer()} class="min-h-[44px] flex-row items-center self-start rounded-full px-3"
            classList={{ "bg-warning-bg": chip().tone === "warning", "bg-fill-weak": chip().tone !== "warning" }}>
            <Text class="text-[13px]" classList={{ "text-warning-fg": chip().tone === "warning", "text-subtitle": chip().tone !== "warning" }}>{chip().text}</Text>
          </View>
          <If when={s.adoptionNotice()}>
            {(notice) => <Text testID="profile-adoption-notice" class="text-[13px] leading-[18px] text-description">{notice().text}</Text>}
          </If>
        </View>
      )}
    </If>
  );
}

/** The explainer, and the adoption confirmation it leads to, as one sheet. */
export function MobileProfileSheet(props: { store: Store }) {
  const s = props.store;
  const close = () => s.profileExplainer.set(null);
  const confirm = () => { if (!imeComposing()) void s.confirmAdoption(); };
  const ready = () => { const view = s.adoptionView(); return view?.kind === "ready" ? view.confirmation : undefined; };
  const adopting = () => s.profileExplainer()?.step === "adopt";
  const title = () => adopting() ? ready()?.title ?? "线程已经变化" : s.profileExplainerView()?.title ?? "执行配置";
  return (
    <SheetFrame open title={title()} onClose={close} testID="profile-sheet" footer={<If when={adopting() ? ready() : undefined}>{(c) => (
        <View class="shrink-0 gap-2 px-5 pt-1">
          <PillButton label={c().confirm} testID="profile-adoption-confirm" variant="primary" onPress={confirm} />
          <PillButton label={c().cancel} testID="profile-adoption-cancel" onPress={close} />
        </View>
      )}</If>}>
      <If when={adopting()} else={
        <If when={s.profileExplainerView()}>
          {(view) => (
            <View class="gap-3">
              <Consequences lines={view().lines} />
              <If when={view().unavailable}>
                {(reason) => <Text testID="profile-adoption-unavailable" class="text-[15px] leading-[22px] text-warning-fg">{reason()}</Text>}
              </If>
              <View class="gap-2 pt-1">
                <If when={view().adopt}>
                  {(label) => <PillButton label={label()} testID="profile-adopt" variant="primary" onPress={() => s.requestAdoption()} />}
                </If>
                <PillButton label="关闭" testID="profile-explainer-close" onPress={close} />
              </View>
            </View>
          )}
        </If>
      }>
        <If when={ready()} else={
          <View class="gap-3">
            <Text testID="profile-adoption-changed" class="text-[15px] leading-[22px] text-subtitle">
              线程已经变化（运行时、执行配置的记录或写入机器不同了），这次什么都没有发出。看过线程现在的状态再决定。
            </Text>
            <PillButton label="关闭" testID="profile-adoption-cancel" onPress={close} />
          </View>
        }>
          {(c) => (
            <View class="gap-3">
              <Consequences lines={c().lines} />
              <Text class="text-[13px] font-medium leading-[18px] text-subtitle">{c().meaning}</Text>
              <Consequences lines={c().statement} />
              <Each of={c().warnings}>{(line) => <Text class="text-[15px] leading-[22px] text-warning-fg">{line()}</Text>}</Each>
            </View>
          )}
        </If>
      </If>
    </SheetFrame>
  );
}
