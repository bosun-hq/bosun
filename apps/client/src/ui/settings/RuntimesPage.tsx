import { signal, Text, View } from "nsh";
import { RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES } from "../../data/sign-in-commands";
import type { Store } from "../../store";
import { RuntimeRows } from "./RuntimeList";
import { UsageSources } from "./UsageSources";
import { Choice } from "./parts";
import { RuntimeUpdateSuggestion } from "../RuntimeUpdate";

/** Settings → 智能体 opens the selected machine’s installed runtime inventory. */
export function RuntimesPage(props: { store: Store; leave?: () => void }) {
  const machines = () => props.store.machines().filter(machine => machine.runtimes);
  const chosen = signal<string | undefined>(undefined);
  const current = () => machines().find(m => m.id === chosen()) ?? machines()[0];
  return <View testID="settings-runtimes-page" class="gap-3">
    <Text role="header" class="text-2xl font-semibold text-title">智能体</Text>
    <Text testID="settings-runtimes-statement" class="px-1 text-sm leading-5 text-description">{RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES}</Text>
    <If when={current()} else={<Text class="px-1 text-sm text-description">还没有机器上报运行时</Text>}>
      {machine => <View class="gap-3">
        <RuntimeRows machine={machine()} store={props.store} leave={props.leave} header={
          <Choice id="runtime-machine" label="选择机器" value={machine().id} options={machines().map(m => ({value: m.id, label: m.name}))} onChange={id => chosen.set(id)} />
        } />
        <If when={machine().machineSettings?.usageSources && props.store.source.commandActions?.addUsageSource}><UsageSources machine={machine()} store={props.store} /></If>
        <RuntimeUpdateSuggestion machine={machine()} store={props.store} />
      </View>}
    </If>
  </View>;
}
