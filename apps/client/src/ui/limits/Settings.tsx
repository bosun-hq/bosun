// What happens when an account hits its limit (Desktop-Usage-Limit D3): stored on this device
// (limitStore) and, for the two account defaults, synced. There is deliberately no "auto reassign"
// option. It lives in Settings → 聊天 (D3 is labelled 设置 / 聊天).
import { Text, View } from "nsh";
import type { Store } from "../../store";
import { Toggle } from "../settings/parts";

function Radio(props: { id: string; label: string; on: boolean; onPress: () => void }) {
  return (
    <View
      role="radio"
      testID={props.id}
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.on }}
      onPress={props.onPress}
      class="min-h-[33px] flex-row items-center gap-2.5 rounded-lg px-1 hover:bg-fill-weak"
    >
      <View class={`h-4 w-4 shrink-0 items-center justify-center rounded-full border ${props.on ? "border-primary bg-primary" : "border-border bg-surface"}`}>
        <If when={props.on}><View class="h-1.5 w-1.5 rounded-full bg-primary-foreground" /></If>
      </View>
      <Text class="min-w-0 flex-1 text-sm text-body">{props.label}</Text>
    </View>
  );
}

function ToggleRow(props: { id: string; label: string; value: boolean; onChange: (value: boolean) => void }) {
  return (
    <View class="min-h-[33px] flex-row items-center gap-2.5 px-1">
      <Toggle id={props.id} label={props.label} value={props.value} onChange={props.onChange} />
      <Text class="min-w-0 flex-1 text-sm text-body">{props.label}</Text>
    </View>
  );
}

export function UsageLimitSettings(props: { store: Store }) {
  const l = props.store.limits;
  const s = () => l.settings();
  return (
    <View testID="usage-limit-settings" class="gap-2">
      <Text class="px-1 text-[15px] font-semibold leading-5 text-title">达到用量上限时</Text>
      <If when={l.accountControlsAvailable()} else={<Text class="text-xs text-description">已连接并同步账号后可更新自动继续设置。</Text>}>
        <View role="radiogroup" accessibilityLabel="达到用量上限时" class="py-1">
          <Radio id="limit-setting:ask" label="询问我（显示用量条，不自动做任何事）" on={s().onLimit === "ask"} onPress={() => void l.setSettings({ onLimit: "ask" })} />
          <Radio id="limit-setting:auto" label="重置后自动继续（12 小时内重置的）" on={s().onLimit === "auto"} onPress={() => void l.setSettings({ onLimit: "auto" })} />
        </View>
        <View class="border-t border-hairline pt-2">
          <ToggleRow id="limit-setting:subtasks" label="子任务也照此处理" value={s().subtasks} onChange={(subtasks) => void l.setSettings({ subtasks })} />
        </View>
      </If>
      <View>
        <ToggleRow id="limit-setting:remind" label="用量到 90% 时提醒" value={s().remind} onChange={(remind) => void l.setSettings({ remind })} />
      </View>
      <If when={l.settingsError()}><Text class="text-xs text-danger">无法更新用量设置，请重试。</Text></If>
      <Text class="px-1 pt-3 text-xs leading-4 text-description">不提供「自动改派」：换运行时会换权限、换账号、换计费，必须由你点一次。自动继续只会用原来的会话、原来的权限上限。</Text>
    </View>
  );
}
