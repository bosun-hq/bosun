import { signal, Text, View } from "nsh";
import type { Machine } from "../../data/types";
import { LOGIN_PROBE_RUNTIME } from "../../data/runtime-registry";
import type { Store } from "../../store";
import { RuntimeLogo } from "../RuntimeLogo";
import { recheckRuntimes } from "../RuntimeRetry";
import { PillButton } from "./kit";

/** A failed probe is not a model or an account. Keep the retry separate from both lists. */
export function CodexProbeRetry(props: { store: Store; machine: Machine; showName?: boolean }) {
  const busy = signal(false);
  const failed = signal(false);
  const offline = () => props.store.connection() !== "connected" || !props.machine.online || props.machine.presenceUnknown;
  const enabled = () => !busy() && !offline() && !!props.store.source.commandActions?.refreshRuntimes;
  const retry = async () => {
    if (!enabled()) return;
    const id = props.machine.id;
    failed.set(false);
    busy.set(true);
    try {
      await recheckRuntimes(props.store, id);
    } catch {
      failed.set(true);
    } finally { busy.set(false); }
  };
  return (
    <View class="flex-row items-center gap-2 py-1">
      <View class="shrink-0"><RuntimeLogo runtime={LOGIN_PROBE_RUNTIME.label} size={16} /></View>
      <View class="min-w-0 flex-1">
        <If when={props.showName}><Text class="truncate text-xs text-description">{props.machine.name}</Text></If>
        <Text class="text-[13px] leading-[18px] text-subtitle">{offline() ? `机器离线，暂时无法检测 ${LOGIN_PROBE_RUNTIME.label}` :
          failed() ? `${LOGIN_PROBE_RUNTIME.label} 检测失败，请重试` : `${LOGIN_PROBE_RUNTIME.label} 登录状态暂时无法确认`}</Text>
      </View>
      <View class="shrink-0">
        <PillButton testID={`codex-probe-retry:${props.machine.id}`} label={busy() ? "检测中…" : "重新检测"}
          disabled={!enabled()} onPress={() => void retry()} />
      </View>
    </View>
  );
}
