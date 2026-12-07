// The open thread's execution profile (§§3.3, 5.9, 10.5) beside the composer's mode: a chip on a thread whose header holds a valid
// profile, a marker on a DSH thread without one. Either opens the explainer; on a thread without a profile, where the writer
// advertises it, the explainer leads to the full adoption confirmation, and only its 记录执行配置 signs. The explainer is mounted
// once per window (`ProfileExplainerDialog`): opening another thread closes it, and it never signs for a thread it was not opened on.
import { Text, View } from "nsh";
import type { Store } from "../store";
import { imeComposing } from "./ime";
import { Button } from "./kit";
import { Bullets, Modal } from "./settings/AccountPage";

/** The chip or marker; nothing on a thread whose runtime needs no profile. */
export function ProfileChip(props: { store: Store; compact?: boolean }) {
  const s = props.store;
  return (
    <If when={s.profileChip()}>
      {(chip) => (
        <View testID="profile-chip" role="button" accessibilityLabel={`${chip().text}，查看说明`} onPress={() => s.openProfileExplainer()}
          class="h-7 shrink-0 flex-row items-center rounded-full px-2.5"
          classList={{ "bg-warning-bg": chip().tone === "warning", "bg-fill-weak": chip().tone !== "warning" }}>
          <Text class="text-xs" classList={{ "text-warning-fg": chip().tone === "warning", "text-subtitle": chip().tone !== "warning" }}>
            {props.compact && chip().tone === "warning" ? "未记录执行配置" : chip().text}
          </Text>
        </View>
      )}
    </If>
  );
}

/** The adoption's progress or answer, under the composer while the thread is open. */
export function AdoptionNotice(props: { store: Store }) {
  return (
    <If when={props.store.adoptionNotice()}>
      {(notice) => <Text testID="profile-adoption-notice" class="px-1 text-xs text-description">{notice().text}</Text>}
    </If>
  );
}

/** The one explainer and adoption confirmation of a window. */
export function ProfileExplainerDialog(props: { store: Store }) {
  const s = props.store;
  const close = () => s.profileExplainer.set(null);
  const confirm = () => { if (!imeComposing()) void s.confirmAdoption(); };
  const ready = () => { const view = s.adoptionView(); return view?.kind === "ready" ? view.confirmation : undefined; };
  return (
    <If when={s.profileExplainer()}>
      {(open) => (
        <If when={open().step === "adopt"} else={
          <If when={s.profileExplainerView()}>
            {(view) => (
              <Modal id="profile-explainer" title={view().title} close={close} height={520} constrainHeight>
                <Bullets lines={view().lines} />
                <If when={view().unavailable}>
                  {(reason) => <Text testID="profile-adoption-unavailable" class="text-sm leading-[22px] text-warning-fg">{reason()}</Text>}
                </If>
                <View class="mt-1.5 flex-row justify-end gap-2">
                  <Button testID="profile-explainer-close" label="关闭" variant="tertiary" onPress={close} />
                  <If when={view().adopt}>
                    {(label) => <Button testID="profile-adopt" label={label()} variant="primary" onPress={() => s.requestAdoption()} />}
                  </If>
                </View>
              </Modal>
            )}
          </If>
        }>
          <Modal id="profile-adoption" title={ready()?.title ?? "线程已经变化"} close={close} height={680} constrainHeight footer={<If when={ready()}>{(c) => (
            <View class="shrink-0 flex-row justify-end gap-2">
              <Button testID="profile-adoption-cancel" label={c().cancel} variant="tertiary" onPress={close} />
              <Button testID="profile-adoption-confirm" label={c().confirm} variant="primary" onPress={confirm} />
            </View>
          )}</If>}>
            <If when={ready()} else={
              <View class="gap-3.5">
                <Text testID="profile-adoption-changed" class="text-sm leading-[22px] text-subtitle">
                  线程已经变化（运行时、执行配置的记录或写入机器不同了），这次什么都没有发出。看过线程现在的状态再决定。
                </Text>
                <View class="mt-1.5 flex-row justify-end gap-2">
                  <Button testID="profile-adoption-cancel" label="关闭" variant="tertiary" onPress={close} />
                </View>
              </View>
            }>
              {(c) => (
                <View class="gap-3.5">
                  <Bullets lines={c().lines} />
                  <View class="gap-1.5">
                    <Text class="text-xs font-medium leading-4 text-subtitle">{c().meaning}</Text>
                    <Bullets lines={c().statement} />
                  </View>
                  <View testID="profile-adoption-warnings" class="gap-1">
                    <Each of={c().warnings}>{(line) => <Text class="text-sm leading-[22px] text-warning-fg">{line()}</Text>}</Each>
                  </View>
                </View>
              )}
            </If>
          </Modal>
        </If>
      )}
    </If>
  );
}
