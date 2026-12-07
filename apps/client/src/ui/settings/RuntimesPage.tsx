import { Text, View } from "nsh";
import type { Store } from "../../store";
import { reportsAgy, RuntimeRow } from "./MachinePage";
import { Section } from "./parts";

/** Settings → 运行时 (no board): the machine page's runtimes section, once per machine that reported an inventory. */
export function RuntimesPage(props: { store: Store }) {
  const machines = () => props.store.machines().filter(machine => machine.runtimes);
  return <View testID="settings-runtimes-page" class="gap-8">
    <If when={machines().length > 0} else={<Text class="px-1 text-sm text-description">还没有机器上报运行时</Text>}>
      <Each of={machines()}>{machine => <Section title={machine().name}>
        <RuntimeRow id="claude" machine={machine()} />
        <RuntimeRow id="dsh" machine={machine()} />
        <RuntimeRow id="codex" machine={machine()} last={!reportsAgy(machine())} />
        <If when={reportsAgy(machine())}><RuntimeRow id="agy" machine={machine()} last /></If>
      </Section>}</Each>
    </If>
  </View>;
}
