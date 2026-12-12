import { Text, View } from "nsh";
import { RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES } from "../../data/sign-in-commands";
import { runnableRuntimes } from "../../models";
import type { Store } from "../../store";
import { RuntimeRows } from "./RuntimeList";
import { MachineTabs } from "./parts";
import { RuntimeUpdateSettingRow, RuntimeUpdateSuggestion } from "../RuntimeUpdate";

export function RuntimesPage(props: { store: Store; machine: string; selectMachine: (id: string) => void; leave: () => void }) {
  const machines = () => props.store.machines().filter(machine => machine.installedRuntimes || machine.runtimes);
  const current = () => machines().find(m => m.id === props.machine) ?? machines()[0];
  return <View testID="settings-runtimes-page" class="gap-8">
    <View class="gap-4">
      <Text class="text-[13.5px] leading-5 text-description">只有已开启且已登录的运行时，才会出现在首页和模型选择器中。</Text>
      <If when={current()}>{machine =>
        <MachineTabs id="runtime-machine" machines={machines()} value={machine().id} onChange={props.selectMachine} />
      }</If>
    </View>
    <If when={current()} else={<Text class="text-sm text-description">还没有机器上报运行时</Text>}>
      {machine => <>
        <RuntimeRows machine={machine()} store={props.store} leave={props.leave} header={
          <View class="flex-row items-center gap-2">
            <Text class="text-[15px] font-medium text-title">已检测运行时</Text>
            <Text class="text-xs tabular-nums text-description">{`${runnableRuntimes(machine()).length} 个已就绪`}</Text>
          </View>
        } />
        <View class="gap-3 border-t border-hairline pt-4">
          <RuntimeUpdateSuggestion machine={machine()} store={props.store} />
          <RuntimeUpdateSettingRow machine={machine()} store={props.store} />
          <Text testID="settings-runtimes-statement" class="text-[12.5px] leading-[18px] text-description">{RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES}</Text>
        </View>
      </>}
    </If>
  </View>;
}
