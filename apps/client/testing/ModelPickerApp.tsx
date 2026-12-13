import { cleanup, host, Image, keymap, mount, signal, Text, token, View } from "nsh";
import paperclip from "../assets/icons/paperclip.svg";
import { Input } from "nsh/base";
import { ProjectModelSource } from "./fixtures/projectModels";
import { rectsOf } from "../src/ui/measure";
import { FakeProjectSource } from "./fixtures/projects";
import type { ModelCatalog, ModelChoice } from "../src/models";
import { createPicker } from "../src/projects/picker";
import { createStore } from "../src/store";
import { ModelChangeNotice, ModelPicker } from "../src/ui/ModelPicker";
import { createNewThreadState, NewThreadView } from "../src/ui/NewThread";
import { Icon, ink } from "../src/ui/kit";
import { longModelCatalogs, modelCatalogs } from "./modelCatalogs";

class ModelSource extends ProjectModelSource {
  probeFailed = !!host.params.probe;
  override async machines() {
    const machines = await super.machines();
    const other = machines.find(m => m.id === "dev-vm")?.runtimes ?? [];
    if (this.probeFailed) return machines.map(m => ({ ...m, online: true, runtimes: [
      ...(m.runtimes ?? []).filter(r => r.id !== "codex"),
      { id: "codex" as const, login: "unknown" as const, loginProbeFailed: true as const, version: null, accountCount: null, limits: [] },
    ] }));
    return machines.map(m => m.id === "mac-mini" ? { ...m, runtimes: [...(m.runtimes ?? []), ...other] } : m);
  }
}

mount(() => {
  const models = new ModelSource();
  if (models.probeFailed) Object.assign(models, { commandActions: { async refreshRuntimes(id: string) {
    if (id !== "mac-mini") throw new Error("wrong machine");
    models.probeFailed = false;
  } } });
  const store = createStore(models);
  cleanup(() => store.dispose());
  void store.load();
  const source = new FakeProjectSource();
  const picker = createPicker({ projects: async () => {
      const all = (await source.projects()).filter(p => !["prj_bosun", "prj_fish"].includes(p.id)).map(p => ({ ...p, runtimes: p.machineId === "mac-mini" ? ["Claude Code", "Codex"] as const : p.runtimes })).map(p => ({ ...p, runtimes: [...p.runtimes] }));
      // Board state 2 lists pay-gateway, pay-core, berth, platform-web (most recently used first), so berth is used just before pay-core.
      const core = all.find(p => p.id === "prj_pay-core")?.lastUsedAt;
      return core == null ? all : all.map(p => p.id === "prj_berth" ? { ...p, lastUsedAt: p.lastUsedAt == null ? null : Math.min(p.lastUsedAt, core - 60_000) } : p);
    },
    // Board state 2: 发现的项目 with 添加, no add-by-path footer.
    discovered: () => source.discovered(), addDiscovered: (machine, path) => source.addProject(machine, path) }, store.machines);
  const state = createNewThreadState();
  const thread = signal(false);
  const running = signal(false);
  const disabled = signal(false);
  const changedCatalog = signal(false);
  const machine = signal("Mac mini");
  const context = signal("fixture-thread");
  const fail = signal(false);
  const missingSummary = signal(false);
  const calls = signal(0);
  const sameRuntime = signal(false);
  const readOnly = signal(false);
  const value = signal<ModelChoice>({ runtime: "Claude Code", model: "opus", effort: "medium" });
  const nextTurn = signal<ModelChoice | undefined>(undefined);
  const notice = signal<ModelChoice | null>(null);
  const longCatalog = signal(false);
  const many = signal(false);
  const four = signal(false);
  const fourCatalogs: ModelCatalog[] = [modelCatalogs[1]!, ...(["Antigravity", "OpenCode", "Grok"] as const).map(runtime =>
    ({ runtime, models: [{ id: runtime, name: `${runtime} model` }] }))];
  const extra: ModelCatalog[] = (["Antigravity", "Cursor", "OpenCode", "DSH"] as const).map(runtime => ({ runtime, models: [] }));
  const catalogs = () => {
    if (four()) return fourCatalogs;
    if (many()) return [...modelCatalogs, ...extra];
    const all = longCatalog() ? longModelCatalogs : modelCatalogs;
    return changedCatalog() ? all.filter(c => c.runtime === "Claude Code") : all;
  };
  const frames = signal("");
  let probe = 0;
  keymap.bind({
    "alt+p": () => { models.probeFailed = true; void store.reloadMachines(); },
    "alt+w": () => many.set(true),
    "alt+g": () => { value.set({ runtime: "Codex", model: "sol", effort: "medium" }); four.set(true); },
    f9: async () => { frames.set(`${++probe}:${JSON.stringify(await rectsOf("desk:"))}`); },
    "alt+t": () => thread.set(true),
    "alt+r": () => running.set(true),
    "alt+d": () => disabled.set(true),
    "alt+c": () => changedCatalog.set(true),
    "alt+l": () => longCatalog.set(true),
    "alt+m": () => machine.set("dev-vm"),
    "alt+x": () => context.set("another-thread"),
    "alt+f": () => fail.set(true),
    "alt+s": () => missingSummary.set(true),
    "alt+n": () => thread.set(false),
    "alt+u": () => sameRuntime.set(true),
    "alt+o": () => readOnly.set(true),
    // A thread whose settings were never acknowledged: its model is known, its effort is not.
    "alt+e": () => value.set({ runtime: "Claude Code", model: "opus" }),
  }, { when: "always" });
  const select = async (choice: ModelChoice) => {
    if (fail()) throw new Error("fixture failure");
    calls.update(n => n + 1);
    if (running()) nextTurn.set(choice); else value.set(choice);
    notice.set(choice);
  };
  return <View accessibilityLabel={`fixture:${calls()}:${value().model}`} class="flex-1 bg-background">
    <Text class="absolute h-px w-px opacity-0">{`frames:${frames()}`}</Text>
    <View class="h-9 flex-row items-center border-b border-hairline px-4">
      <View class="flex-row gap-2"><View class="h-3 w-3 rounded-full bg-fill" /><View class="h-3 w-3 rounded-full bg-fill" /><View class="h-3 w-3 rounded-full bg-fill" /></View>
      <Text class="flex-1 pr-14 text-center text-xs text-description">{thread() ? "Bosun — 支付回调超时" : "Bosun — 新线程"}</Text>
    </View>
    <If when={!thread()} else={<View class="flex-1 justify-end gap-4 px-8 pb-8">
      <View class="self-end rounded-xl bg-fill-weak px-3 py-2"><Text class="text-sm text-body">把支付回调的超时改成可配置</Text></View>
      <Text class="text-sm text-body">已在 config/payment.ts 加了 callbackTimeoutMs，默认 5000。</Text>
      <If when={notice()}>{choice => <ModelChangeNotice choice={choice()} catalogs={catalogs()} />}</If>
      <View class="self-end rounded-xl bg-fill-weak px-3 py-2"><Text class="text-sm text-body">再补一个单测</Text></View>
      <View class="gap-2">
        <View class="gap-4 rounded-2xl border border-border bg-surface p-4">
          <Input placeholder="描述任务" class="h-10 text-sm text-body placeholder:text-helper" />
          <View class="flex-row items-center justify-end gap-2">
            <Image src={paperclip} style={{ width: 14, height: 14, tintColor: ink.description }} /><View class="flex-1" />
            <ModelPicker machine={machine()} contextKey={context()} catalogs={catalogs()} value={value()} nextTurn={nextTurn()} inThread running={running()} runtimeSwitch={!sameRuntime()}
              onSelect={readOnly() ? undefined : select} disabledReason={disabled() ? "这台机器尚不支持在线切换模型" : undefined}
              handoffSummary={missingSummary() ? undefined : "42 条消息 · 6 个文件 · 约 18k tokens"} />
            <View class="h-7 w-7 items-center justify-center rounded-full bg-fill-medium"><Icon name="arrowUp" size={14} color={ink.onPrimary} /></View>
          </View>
        </View>
        <View class="flex-row items-center justify-between px-2">
          <View class="flex-row items-center gap-1.5">
            <Icon name="monitor" size={13} color={token("description")} /><Text class="text-xs text-description">Mac mini</Text>
            <Text class="text-xs text-description">/</Text><Icon name="folder" size={13} color={token("description")} /><Text class="text-xs text-description">pay-gateway</Text>
          </View>
          <View class="flex-row items-center gap-1"><Icon name="shield" size={13} color={token("description")} /><Text class="text-xs text-description">需审批</Text></View>
        </View>
      </View>
    </View>}>
      <NewThreadView store={store} picker={picker} state={state} catalogs={() => catalogs()} />
    </If>
  </View>;
});
