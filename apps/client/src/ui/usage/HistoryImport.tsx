import { effect, signal, Storage, Text } from "nsh";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";
import { Button } from "../kit";
import { Modal } from "../settings/AccountPage";
import { SettingRow } from "../settings/parts";

const introductionKey = (store: Store) => `bosun.usage.history-import-intro.v1:${store.source.accountId ?? "local"}`;
const markIntroductionSeen = (store: Store) => Storage.setItem(introductionKey(store), "seen").catch(() => {});

export function canImportHistory(store: Store, machine: Machine) {
  return machine.usageImport !== undefined && store.usageConsent.canImportFrom(machine) &&
    !!store.source.commandActions?.importUsageHistory && !store.source.readOnly;
}

export function HistoryImport(props: { store: Store; machine: Machine; last: boolean }) {
  const sending = signal<string | null>(null);
  const failed = signal<string | null>(null);
  const active = () => props.machine.usageImport === "running";
  const unavailable = () => !props.machine.online || !!props.machine.presenceUnknown || props.store.connection() !== "connected";
  const busy = () => sending() !== null || active();
  const start = async () => {
    const { store, machine } = props;
    const actions = store.source.commandActions;
    if (!actions?.importUsageHistory || !canImportHistory(store, machine) || busy() || unavailable()) return;
    sending.set(machine.id);
    failed.set(null);
    try {
      await actions.importUsageHistory(machine.id);
      void markIntroductionSeen(store);
      await store.reloadMachines().catch(() => {});
    } catch {
      failed.set(machine.id);
    } finally {
      sending.set(null);
    }
  };
  const detail = () => {
    if (unavailable()) return "等待这台机器上线后可导入。";
    if (active()) return "正在后台导入历史用量，可以离开此页。";
    if (failed() === props.machine.id || props.machine.usageImport === "failed") return "历史用量导入失败，可重试。";
    if (props.machine.usageImport === "complete") return "上次导入已完成。再次导入可更新历史统计。";
    return "读取所选机器上已启用 Agent 的本地历史用量。";
  };

  return <SettingRow label={props.machine.name} detail={detail()} last={props.last}>
    <Button testID={`usage-import-start:${props.machine.id}`} label={active() || sending() === props.machine.id ? "导入中…" : "导入历史用量"}
      compact variant="secondary" disabled={busy() || unavailable()} onPress={() => void start()} />
  </SettingRow>;
}

export function HistoryImportIntroduction(props: { store: Store }) {
  const { store } = props;
  const seen = signal<boolean | undefined>(undefined);
  const open = signal(false);

  effect(() => {
    let mounted = true;
    void Storage.getItem(introductionKey(store)).then(value => {
      if (mounted) seen.set(value === "seen");
    }, () => {});
    return () => { mounted = false; };
  });

  effect(() => {
    if (seen() !== false || store.view() !== "usage" || store.chatSettingsOpen() || store.connection() !== "connected") return;
    // The daemon can complete an automatic startup scan before the first visit.
    // Only a previously viewed introduction or an explicit import dismisses this guide.
    if (!store.machines().some(machine => machine.online &&
      !machine.presenceUnknown && canImportHistory(store, machine))) return;
    seen.set(true);
    open.set(true);
    void markIntroductionSeen(store);
  });

  return <If when={open()}>
    <Modal id="usage-import-intro" title="导入历史用量" close={() => open.set(false)} width={400}
      footer={request => <>
        <Button testID="usage-import-intro-later" label="稍后" variant="tertiary" onPress={request} />
        <Button testID="usage-import-intro-settings" label="前往设置" variant="primary" onPress={() => {
          open.set(false);
          store.openSettingsSection("usage-sources");
        }} />
      </>}>
      <Text class="text-sm leading-5 text-description">你可以在「设置 → 用量与来源」中导入本地运行时的历史用量。导入会读取本地日志中的用量字段，不导入对话内容。</Text>
    </Modal>
  </If>;
}
