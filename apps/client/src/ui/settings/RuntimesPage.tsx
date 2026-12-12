import { Text, View } from "nsh";
import { RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES } from "../../data/sign-in-commands";
import type { Store } from "../../store";
import { RuntimeRows } from "./MachinePage";
import { UsageSources } from "./UsageSources";
import { Section } from "./parts";
import { RuntimeUpdateSuggestion } from "../RuntimeUpdate";

/** Settings → 运行时 (no board): the machine page's runtimes section, once per machine that reported an inventory. */
export function RuntimesPage(props: { store: Store; leave?: () => void }) {
  const machines = () => props.store.machines().filter(machine => machine.runtimes);
  return <View testID="settings-runtimes-page" class="gap-8">
    <Text testID="settings-runtimes-statement" class="px-1 text-sm leading-5 text-description">{RUNTIME_CREDENTIAL_STATEMENT_ALL_MACHINES}</Text>
    <If when={machines().length > 0} else={<Text class="px-1 text-sm text-description">还没有机器上报运行时</Text>}>
      <Each of={machines()}>{machine => <Section title={machine().name}>
        <RuntimeRows machine={machine()} store={props.store} leave={props.leave} />
        <If when={machine().machineSettings?.usageSources && props.store.source.commandActions?.addUsageSource}><UsageSources machine={machine()} store={props.store} /></If>
        <RuntimeUpdateSuggestion machine={machine()} store={props.store} />
      </Section>}</Each>
    </If>
  </View>;
}
