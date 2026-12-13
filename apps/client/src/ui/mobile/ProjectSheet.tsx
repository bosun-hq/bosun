// Mobile-Picker: the project and machine sheet over the new-thread page. A grabber, 选择项目 with a 30pt close, a search field,
// machine chips (全部 and each machine with its presence dot), then the project rows of the shared picker model: one row per
// project, a same-repository group that expands to its machines, 无项目 · 临时目录, and the directories a machine found.
// An offline machine stays selectable: its rows say the task waits and sends when it is back.
import { keyboardFrame, safeArea, Scroll, signal, Text, token, View } from "nsh";
import { Input, Sheet } from "nsh/base";
import { projectKey, type DiscoveredProject } from "../../data/projects";
import { addErrorText, discoveredKey, groupMembers, type Picker, type PickerEntry, type PickerRow } from "../../projects/picker";
import { BrowseFolders, FolderBrowser, type FolderMachine } from "../ProjectFolders";
import { Dot, Icon } from "../kit";
import type { MobileEnv } from "./env";
import { MIcon, ProjectMark, TOUCH } from "./kit";
import { entryLine, groupLine, groupOnline, machineChips, memberDetail } from "./newThreadModel";
import { touch } from "./touch";
import { machineName } from "../../data/machine-name";

/** Opens the sheet. `machines` opens it on the machine choice: the current project's same-repository group is unfolded to its machines. */
export function presentProjectSheet(env: MobileEnv, options: { machines?: boolean } = {}) {
  const picker = env.picker;
  if (!picker) return;
  picker.show();
  if (options.machines) {
    const current = picker.choice();
    const key = current?.kind === "project" ? projectKey(current.project) : null;
    const group = key ? picker.rows().find((row) => row.kind === "group" && row.entries.some((e) => projectKey(e.project) === key)) : undefined;
    if (group && !picker.expanded().has(group.key)) picker.toggleGroup(group.key);
  }
  env.nav.present({ kind: "project" });
}

const presence = (online: boolean) => online ? "bg-success" : "bg-fill-strong";

export function ProjectSheet(props: { env: MobileEnv }) {
  const { nav, picker, store } = props.env;
  const close = () => { picker?.hide(); nav.dismiss(); };
  return (
    <Sheet open side="bottom" closeOnSwipe accessibilityLabel="选择项目" detents={[{ fraction: 0.82 }]}
      grabber grabberClass="mt-1.5 h-[5px] w-9 self-center rounded-full bg-fill-strong"
      popupClass="rounded-t-[20px] bg-background" backdropClass="bg-overlay"
      onOpenChange={(event) => { if (!event.open) close(); }}>
      <View testID="project-sheet" class="min-h-0 flex-1">
        <View class="min-h-[52px] flex-row items-center gap-2 pl-5 pr-2">
          <Text role="header" class="min-w-0 flex-1 truncate text-xl font-bold text-title">选择项目</Text>
          <View ref={touch("project-sheet-close")} role="button" testID="project-sheet-close" accessibilityLabel="关闭" onPress={close}
            class="shrink-0 items-center justify-center" style={{ width: TOUCH, height: TOUCH }}>
            <View class="h-[30px] w-[30px] items-center justify-center rounded-full bg-fill"><Icon name="x" size={14} color={token("subtitle")} /></View>
          </View>
        </View>
        <If when={picker} else={<Text testID="project-sheet-waiting" class="px-5 py-6 text-[15px] text-description">等待同步已登记的项目。</Text>}>
          {(model) => <Body picker={model()} machines={store.machines()} onChosen={close} />}
        </If>
      </View>
    </Sheet>
  );
}

function Body(props: { picker: Picker; machines: FolderMachine[]; onChosen: () => void }) {
  const p = props.picker;
  const browsing = signal(false);
  const query = () => p.query().trim();
  const empty = () => p.rows().length === 0 && p.discovered().length === 0;
  const bottom = () => Math.max(safeArea().bottom, 24) + keyboardFrame().height;
  return (
    <If when={!browsing()} else={
      <FolderBrowser picker={p} machines={props.machines} selected={p.machineFilter()} sheet
        back={() => browsing.set(false)} onAdded={project => { p.choose({ kind: "project", project }); props.onChosen(); }} />
    }>
    <View class="min-h-0 flex-1">
      <View class="gap-1 pb-2">
        <View class="mx-5 flex-row items-center gap-1.5 rounded-[10px] bg-fill px-2.5">
          <View class="shrink-0"><Icon name="search" size={16} color={token("description")} /></View>
          <Input ref={touch("project-query")} testID="project-query" accessibilityLabel="搜索项目" placeholder="项目、机器或路径" autoCorrect={false}
            class="h-11 min-w-0 flex-1 text-[17px] text-body" value={p.query()} onChange={({ value }) => p.setQuery(value)} />
        </View>
        <Scroll horizontal keyboardShouldPersistTaps="handled" scrollbar={false} class="shrink-0" contentClass="flex-row gap-2 px-5">
          <Each of={machineChips(props.machines)} key={(chip) => chip.id ?? "all"}>
            {(chip) => {
              const on = () => p.machineFilter() === chip().id;
              const dim = () => chip().online === false;
              const id = `machine-chip:${chip().id ?? "all"}`;
              return (
                <View ref={touch(id)} role="button" testID={id} accessibilityLabel={chip().label} accessibilityState={{ selected: on() }}
                  onPress={() => p.setMachine(chip().id)} class="shrink-0 justify-center" style={{ minHeight: TOUCH, minWidth: TOUCH }}>
                  <View class="h-8 flex-row items-center justify-center gap-1.5 rounded-full px-3" classList={{ "bg-primary": on(), "bg-fill": !on() }}>
                    <If when={chip().online !== null && !on()}><Dot color={presence(!dim())} size={6} /></If>
                    <Text class="text-[15px]" classList={{ "text-primary-foreground": on(), "text-body": !on() && !dim(), "text-description": !on() && dim() }}>{chip().label}</Text>
                  </View>
                </View>
              );
            }}
          </Each>
        </Scroll>
      </View>
      <Scroll testID="project-list" keyboardShouldPersistTaps="handled" class="min-h-0 flex-1" contentClass="px-5" contentStyle={{ paddingBottom: bottom() }}>
        <BrowseFolders picker={p} machines={props.machines} selected={p.machineFilter()} sheet open={() => browsing.set(true)} disabled={p.addBusy()} />
        <Each of={p.rows()} key={(row) => row.key}>
          {(row) => <Row picker={p} row={row()} onChosen={props.onChosen} />}
        </Each>
        <If when={p.canAddDiscovered && p.discovered().length > 0}>
          <Text class="pb-1 pt-4 text-[13px] leading-[18px] text-description">发现的项目</Text>
          <Each of={p.discovered()} key={discoveredKey}>
            {(found) => <Found picker={p} found={found()} onChosen={props.onChosen} machineName={machineName(props.machines.find((m) => m.id === found().machineId), found().machineId)} />}
          </Each>
        </If>
        <If when={empty()}>
          <Text testID="project-list-empty" class="py-8 text-center text-[15px] text-description">
            {query() || p.machineFilter() ? "没有符合条件的项目" : "还没有登记的项目"}
          </Text>
        </If>
        <If when={p.scratchOffered() && !query()}><NoProject picker={p} onChosen={props.onChosen} /></If>
      </Scroll>
    </View>
    </If>
  );
}

const isChosen = (picker: Picker, entry: PickerEntry) => {
  const c = picker.choice();
  return c?.kind === "project" && projectKey(c.project) === projectKey(entry.project);
};

function Row(props: { picker: Picker; row: PickerRow; onChosen: () => void }) {
  const p = props.picker;
  const row = () => props.row;
  return (
    <>
      <If when={row().kind === "single" ? (row() as Extract<PickerRow, { kind: "single" }>) : null}>
        {(single) => {
          const entry = () => single().entry;
          const id = `project:${single().key}`;
          return (
            <View ref={touch(id)} role="button" testID={id} accessibilityState={{ selected: isChosen(p, entry()) }}
              accessibilityLabel={`${p.displayName(entry().project)}，${machineName(entry().machine, entry().project.machineId)}${entry().online ? "" : "，离线，上线后发送"}`}
              onPress={() => { p.choose({ kind: "project", project: entry().project }); props.onChosen(); }}
              class="flex-row items-center gap-3 border-b border-hairline py-3 active:bg-fill-weak" style={{ minHeight: TOUCH }}>
              <View class="shrink-0"><ProjectMark name={single().name} muted={!entry().online} /></View>
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="truncate text-[17px] font-semibold leading-[22px]" classList={{ "text-title": entry().online, "text-subtitle": !entry().online }}>{p.displayName(entry().project)}</Text>
                <View class="flex-row items-center gap-1.5">
                  <Dot color={presence(entry().online)} size={6} />
                  <Text class="min-w-0 shrink truncate text-[13px] leading-[18px] text-description">{entryLine(entry())}</Text>
                </View>
              </View>
              <View style={{ width: 24 }} class="shrink-0 items-end">
                <If when={isChosen(p, entry())}><Icon name="check" size={18} color={token("title")} /></If>
              </View>
            </View>
          );
        }}
      </If>
      <If when={row().kind === "group" ? (row() as Extract<PickerRow, { kind: "group" }>) : null}>
        {(group) => {
          const open = () => p.expanded().has(group().key);
          const id = `project:${group().key}`;
          return (
            <View testID={`group:${group().key}`}>
              <View ref={touch(id)} role="button" testID={id} accessibilityState={{ expanded: open() }} accessibilityLabel={`${group().name}，${groupLine(group())}`}
                onPress={() => p.toggleGroup(group().key)} class="flex-row items-center gap-3 pt-3 active:bg-fill-weak"
                classList={{ "border-b border-hairline pb-3": !open(), "pb-1.5": open() }} style={{ minHeight: TOUCH }}>
                <View class="shrink-0"><ProjectMark name={group().name} muted={!groupOnline(group())} /></View>
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="truncate text-[17px] font-semibold leading-[22px] text-title">{group().name}</Text>
                  <Text class="text-[13px] leading-[18px] text-description">{groupLine(group())}</Text>
                </View>
                <View style={{ width: 24 }} class="shrink-0 items-end"><MIcon name={open() ? "chevronUp" : "chevronDown"} size={16} color={token("description")} /></View>
              </View>
              <If when={open()}>
                <View class="ml-11 border-b border-hairline pb-1.5">
                  <Each of={groupMembers(group())} key={(entry) => projectKey(entry.project)}>
                    {(entry) => {
                      const memberId = `member:${projectKey(entry().project)}`;
                      return (
                        <View ref={touch(memberId)} role="button" testID={memberId} accessibilityState={{ selected: isChosen(p, entry()) }}
                          accessibilityLabel={`${machineName(entry().machine, entry().project.machineId)}${entry().online ? "" : "，离线，上线后发送"}`}
                          onPress={() => { p.choose({ kind: "project", project: entry().project }); props.onChosen(); }}
                          class="flex-row items-center gap-2 py-2 active:bg-fill-weak" style={{ minHeight: TOUCH }}>
                          <View class="min-w-0 flex-1 gap-0.5">
                            <View class="flex-row items-center gap-2">
                              <Dot color={presence(entry().online)} size={6} />
                              <Text class="min-w-0 flex-1 text-[15px]" classList={{ "text-body": entry().online, "text-subtitle": !entry().online }}>{machineName(entry().machine, entry().project.machineId)}</Text>
                            </View>
                            <If when={memberDetail(entry())}>
                              {(detail) => <Text class="pl-3.5 font-mono text-xs text-description">{detail()}</Text>}
                            </If>
                          </View>
                          <If when={isChosen(p, entry())}><View class="shrink-0"><Icon name="check" size={18} color={token("title")} /></View></If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>
            </View>
          );
        }}
      </If>
    </>
  );
}

/** 无项目 · 临时目录: a thread in a scratch directory of the machine. */
function NoProject(props: { picker: Picker; onChosen: () => void }) {
  const p = props.picker;
  return (
    <View ref={touch("project-none")} role="button" testID="project-none" accessibilityLabel="无项目，临时目录" accessibilityState={{ selected: p.choice()?.kind === "none" }}
      onPress={() => { p.chooseScratch(); props.onChosen(); }}
      class="flex-row items-center gap-3 border-b border-hairline py-3 active:bg-fill-weak" style={{ minHeight: TOUCH }}>
      <View class="shrink-0 items-center justify-center rounded-lg border border-dashed border-helper" style={{ width: 32, height: 32 }}>
        <Icon name="plus" size={16} color={token("description")} />
      </View>
      <Text class="min-w-0 flex-1 text-[17px] text-title">
        无项目<Text class="text-[13px] text-description">{" · 临时目录"}</Text>
      </Text>
      <View style={{ width: 24 }} class="shrink-0 items-end"><If when={p.choice()?.kind === "none"}><Icon name="check" size={18} color={token("title")} /></If></View>
    </View>
  );
}

/** A directory a machine found and has not registered: pressing it registers it there (the picker model's 添加) and chooses it. */
function Found(props: { picker: Picker; found: DiscoveredProject; machineName: string; onChosen: () => void }) {
  const p = props.picker;
  const key = () => discoveredKey(props.found);
  const add = async () => {
    const before = p.choice();
    await p.addDiscovered(props.found);
    // A registered directory is chosen; a refused one stays on its row with the reason.
    if (p.choice() !== before) props.onChosen();
  };
  const failed = () => p.foundError()?.key === key() ? addErrorText[p.foundError()!.reason] : null;
  return (
    <View ref={touch(`add-found:${key()}`)} role="button" testID={`add-found:${key()}`} accessibilityLabel={`添加 ${props.found.name}，${props.machineName}`}
      disabled={p.addBusy()} onPress={() => void add()}
      class="flex-row items-center gap-3 border-b border-hairline py-3 active:bg-fill-weak" classList={{ "opacity-[.45]": p.addBusy() }} style={{ minHeight: TOUCH }}>
      <View class="shrink-0"><ProjectMark name={props.found.name} /></View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="truncate text-[17px] font-semibold leading-[22px] text-title">{props.found.name}</Text>
        <Text class="text-[13px] leading-[18px]" classList={{ "text-danger": !!failed(), "text-description": !failed() }}>{failed() ?? `${props.machineName} · ${props.found.path}`}</Text>
      </View>
      <Text class="shrink-0 text-[15px] font-semibold text-title">添加</Text>
    </View>
  );
}
