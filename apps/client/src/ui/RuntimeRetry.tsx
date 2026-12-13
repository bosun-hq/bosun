import { signal, Text, View } from "nsh";
import { Button } from "./kit";
import type { Store } from "../store";

export async function recheckRuntimes(store: Store, id: string) {
  const actions = store.source.commandActions;
  if (!actions?.refreshRuntimes) {
    store.openSettingsSection("runtimes");
    return;
  }
  await actions.refreshRuntimes(id);
  await store.reloadMachines();
}

/** Retry verifies the current machine, without falling back to a different provider. */
export function RuntimeRetry(props: { id: string; machine?: string; offline: boolean; onRetry: () => Promise<void> }) {
  const busy = signal(false);
  const failed = signal(false);
  const retry = async () => {
    if (busy() || props.offline) return;
    failed.set(false);
    busy.set(true);
    try { await props.onRetry(); }
    catch { failed.set(true); }
    finally { busy.set(false); }
  };
  return <View class="min-w-0 flex-1 flex-row items-center gap-2">
    <Text class="min-w-0 flex-1 text-xs leading-4 text-description">
      {props.machine ? props.machine + " · " : ""}{props.offline ? "机器离线，暂时无法检测 Codex" :
        failed() ? "Codex 检测失败，请重试" : "Codex 登录状态暂时无法确认"}
    </Text>
    <Button testID={props.id} label={busy() ? "正在检测…" : "重新检测"} compact variant="secondary"
      disabled={busy() || props.offline} onPress={() => void retry()} />
  </View>;
}
