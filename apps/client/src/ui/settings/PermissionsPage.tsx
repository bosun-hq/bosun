import { effect, platform, signal, Text, View } from "nsh";
import { MODE_LABEL, ruleEffect, ruleText, type ManagedPermissionRule, type PermissionSource } from "../../data/permissions";
import type { ProjectSource } from "../../data/projects";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";
import { Dot } from "../kit";
import { Choice, Section, SettingRow } from "./parts";
import {
  EFFECT_LABEL, groupByProject, offeredModes, ruleMachines, ruleSourceText, shownMode, type RuleDevice,
} from "./permissions-model";

const effectDot = { allow: "bg-success", ask: "bg-helper", deny: "bg-danger" } as const;
/** Rules come in pages of 32; a machine with more than this many pages shows what it has loaded. */
const MAX_PAGES = 20;

function RuleRow(props: { rule: ManagedPermissionRule; source: string; last: boolean; revoke: () => void }) {
  return <View testID={`permission-rule:${props.rule.id}`}
    class={`min-h-12 flex-row items-center gap-4 px-1 py-2 ${props.last ? "" : "border-b border-hairline"}`}>
    <View class="w-[64px] shrink-0 flex-row items-center gap-1.5">
      <Dot color={effectDot[ruleEffect(props.rule)]} />
      <Text class="text-sm" classList={{ "text-subtitle": ruleEffect(props.rule) !== "deny", "text-danger": ruleEffect(props.rule) === "deny" }}>{EFFECT_LABEL[ruleEffect(props.rule)]}</Text>
    </View>
    <View class="min-w-0 flex-1 gap-0.5">
      <Text class="font-mono text-[13px] text-title">{ruleText(props.rule)}</Text>
      <Text class="text-xs text-description">{props.source}</Text>
    </View>
    <View testID={`permission-revoke:${props.rule.id}`} role="button" accessibilityLabel={`撤销 ${ruleText(props.rule)}`} onPress={props.revoke}
      class="h-7 shrink-0 items-center justify-center rounded-full px-3 hover:bg-fill-weak active:bg-fill focus-visible:ring-2 focus-visible:ring-ring">
      <Text class="text-sm font-medium text-subtitle">撤销</Text>
    </View>
  </View>;
}

async function loadRules(source: PermissionSource, machine: string): Promise<readonly ManagedPermissionRule[]> {
  const all: ManagedPermissionRule[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await source.rules(machine, cursor);
    all.push(...result.rules);
    if (!result.next) break;
    cursor = result.next;
  }
  return all;
}

/** 默认模式 (the account setting for new threads) and the rules, by machine and project; session rules apart.
 * Only what a machine advertises is drawn. */
export function PermissionsPage(props: {
  store: Store; source: PermissionSource; machines: readonly Machine[]; devices?: readonly RuleDevice[]; projects?: ProjectSource;
}) {
  const tick = signal(0);
  const rules = signal<Record<string, readonly ManagedPermissionRule[]>>({});
  const projectNames = signal<Record<string, string>>({});
  const machines = () => { tick(); return ruleMachines(props.store.permissionCaps, props.machines); };
  const refresh = () => tick.set(tick() + 1);
  let generation = 0;
  effect(() => props.source.subscribe(refresh));
  effect(() => {
    tick();
    const run = ++generation;
    for (const machine of ruleMachines(props.store.permissionCaps, props.machines)) {
      void loadRules(props.source, machine.id).then(list => { if (run === generation) rules.set({ ...rules(), [machine.id]: list }); }).catch(() => {});
    }
  });
  effect(() => {
    const load = () => { void props.projects?.projects().then(list => projectNames.set(Object.fromEntries(list.map(project => [project.id, project.name])))).catch(() => {}); };
    load();
    return props.projects?.subscribeProjects?.(load);
  });
  const rulesOf = (machine: string) => rules()[machine] ?? [];
  const revoke = (machine: string, rule: ManagedPermissionRule) => {
    rules.set({ ...rules(), [machine]: rulesOf(machine).filter(entry => entry.id !== rule.id) });
    // stale_rule: the rule changed since this list was read, so read it again. unknown_rule: it is already gone.
    void props.source.revoke(machine, rule.id, rule.revision).catch(error => { if ((error as { code?: string })?.code !== "unknown_rule") refresh(); });
  };
  const row = (machine: string, rule: ManagedPermissionRule, last: boolean) =>
    <RuleRow rule={rule} source={ruleSourceText(rule, props.devices, platform.os)} last={last} revoke={() => revoke(machine, rule)} />;
  const sessionGroups = () => machines().map(machine => ({ machine, rules: rulesOf(machine.id).filter(rule => rule.scope === "session") }))
    .filter(group => group.rules.length > 0);
  const modes = () => { tick(); return offeredModes(props.store.permissionCaps, props.machines); };
  const { state, actions } = props.store.preferences;
  const modeDisabled = () => !actions?.hasAccount || !state().ready.account || state().busy.account;
  return <View testID="settings-permissions-page" class="gap-7">
    <If when={modes().length > 1}>
      <Section title="默认模式">
        <SettingRow label="新线程" last>
          <Choice id="permission-default" label="新线程的默认模式" value={shownMode(state().value.account.defaultPermissionMode, modes()) ?? modes()[0]!}
            disabled={modeDisabled()} options={modes().map(mode => ({ value: mode, label: MODE_LABEL[mode] }))}
            onChange={defaultPermissionMode => void actions?.setAccount({ defaultPermissionMode })} />
        </SettingRow>
      </Section>
    </If>
    <Each of={machines()}>{machine => {
      const groups = () => groupByProject(rulesOf(machine().id), id => projectNames()[id]);
      return <If when={groups().length > 0}><Section title={machine().name}>
        <Each of={groups()}>{(group, g) => <View testID={`permission-group:${machine().id}:${group().key || "machine"}`} class="gap-1" classList={{ "pt-3": g() > 0 }}>
          <Text class="min-h-6 px-1 text-xs font-medium text-description">{group().label}</Text>
          <Each of={group().rules}>{(rule, i) => row(machine().id, rule(), i() === group().rules.length - 1 && g() === groups().length - 1)}</Each>
        </View>}</Each>
      </Section></If>;
    }}</Each>
    <If when={sessionGroups().length > 0}>
      <Section title="本会话">
        <Each of={sessionGroups()}>{group => <View class="gap-1">
          <If when={machines().length > 1}><Text class="min-h-6 px-1 text-xs font-medium text-description">{group().machine.name}</Text></If>
          <Each of={group().rules}>{(rule, i) => row(group().machine.id, rule(), i() === group().rules.length - 1)}</Each>
        </View>}</Each>
      </Section>
    </If>
  </View>;
}
