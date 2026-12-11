// 已有工作树 and 新工作树「基于」 on the new-thread screens (workspace design §3.1, §3.2): the writer's listing as a
// picker and as the base menu. The desktop draws them under the workspace control, the phone in its own sheets.
import { signal, Text, token, View } from "nsh";
import { Input, Popover } from "nsh/base";
import {
  ATTACH_EMPTY, ATTACH_FOOTER, ATTACH_RECHECK, ATTACH_TRUNCATED, BASE_SEARCH_OVER, baseLabel, MISSING_COMPOSER_TEXT, searchBase,
  type BaseSection,
} from "../data/attach-workspace";
import type { Store } from "../store";
import { runningWarning, SHARING_LIMITS } from "../data/workspace-sharing";
import { Badge, Button, Icon } from "./kit";
import type { WorkspaceChoiceModel } from "./newThreadWorkspace";

/** The rows of the picker, with the chosen worktree's line and the footer. `choose` closes a sheet after a pick. */
export function AttachPicker(props: { ws: WorkspaceChoiceModel; choose?: () => void; roomy?: boolean }) {
  const ws = props.ws;
  const entry = () => ws.listing();
  const text = () => props.roomy ? "text-[15px]" : "text-sm";
  const detail = () => props.roomy ? "text-[13px] leading-[18px]" : "text-xs leading-5";
  return (
    <View testID="attach-picker" class="gap-1">
      <If when={entry()?.listing} else={
        <View class="flex-row items-center gap-2 px-1">
          <Text testID="attach-state" class={`${detail()} text-description`}>{entry()?.failed ? "无法读取工作树，稍后再试" : "正在读取工作树…"}</Text>
          <If when={entry()?.failed}><Button testID="attach-retry" label="重试" compact variant="tertiary" onPress={ws.recheck} /></If>
        </View>
      }>
        {(listing) => (
          <View class="gap-1">
            <If when={ws.rows().length === 0}><Text testID="attach-empty" class={`${detail()} px-1 text-description`}>{ATTACH_EMPTY}</Text></If>
            <View role="radiogroup" accessibilityLabel="已有工作树" class="gap-0.5">
              <Each of={ws.rows()} key={(row) => row.id}>
                {(row) => {
                  const selected = () => ws.worktree()?.worktree === row().id;
                  return (
                    <View class="flex-row items-start rounded-lg"
                      classList={{ "bg-fill": selected(), "hover:bg-fill-weak": !selected() && !row().blocked }}>
                    <View role="radio" testID={`attach-row:${row().id}`}
                      accessibilityLabel={[row().title, row().detail, row().blocked].filter(Boolean).join("，")}
                      accessibilityState={{ selected: selected(), disabled: !!row().blocked }}
                      onPress={() => { if (row().blocked) return; ws.pick(row().id); props.choose?.(); }}
                      class="min-w-0 flex-1 flex-row items-start gap-2 rounded-lg px-2 py-1.5"
                      classList={{ "active:bg-fill-weak": !selected() && !row().blocked }}>
                      <View class="mt-[3px] shrink-0"><Icon name={selected() ? "check" : "branch"} size={13} color={token("subtitle")} /></View>
                      <View class="min-w-0 flex-1 gap-0.5" classList={{ "opacity-50": !!row().blocked }}>
                        <View class="flex-row items-center gap-1.5">
                          <Text class={`${text()} min-w-0 shrink truncate text-title`}>{row().title}</Text>
                          <Each of={row().badges}>{(badge) => <Badge text={badge()} tone="muted" />}</Each>
                        </View>
                        <Text class={`${detail()} text-description`}>{row().detail}</Text>
                        <If when={row().blocked}>{(reason) => <Text testID={`attach-blocked:${row().id}`} class={`${detail()} text-warning-fg`}>{reason()}</Text>}</If>
                      </View>
                    </View>
                    <If when={row().recheck}><Button testID={`attach-recheck:${row().id}`} label={ATTACH_RECHECK} compact variant="tertiary" onPress={ws.recheck} /></If>
                    </View>
                  );
                }}
              </Each>
            </View>
            <If when={listing().truncated.worktrees}><Text testID="attach-truncated" class={`${detail()} px-1 text-helper`}>{ATTACH_TRUNCATED}</Text></If>
          </View>
        )}
      </If>
      <If when={ws.line()}>
        {(line) => <Text testID="attach-line" class={`${detail()} px-1 text-title`} tooltip={SHARING_LIMITS}>{line()}</Text>}
      </If>
      <If when={ws.pickedRunning() ? runningWarning(1) : null}>
        <Text testID="attach-running" class={`${detail()} px-1 text-warning-fg`}>有已同步的线程正在这个工作树运行，可能互相改动文件</Text>
      </If>
      <Text testID="attach-footer" class={`${detail()} px-1 text-helper`}>{ATTACH_FOOTER}</Text>
    </View>
  );
}

/** Where the composer would be for a thread whose worktree is gone (§3.3). */
export function MissingWorktreeBar(props: { store: Store; onNewThread?: () => void }) {
  const s = props.store;
  return (
    <View testID="missing-worktree" class="w-full max-w-[808px] flex-row flex-wrap items-center gap-2 self-center px-6 pb-4">
      <Text class="min-w-0 flex-1 text-sm text-danger">{MISSING_COMPOSER_TEXT}</Text>
      <Button testID="missing-new-thread" label="新建线程" compact variant="secondary" onPress={() => {
        const thread = s.summary();
        if (thread?.location.projectId) s.startThreadIn(thread.location.machineId, thread.location.projectId);
        props.onNewThread?.();
      }} />
    </View>
  );
}

/** The sections of the base menu; the first entry is the default, which omits `base`. */
export function BaseChoices(props: { ws: WorkspaceChoiceModel; chosen: () => void; searchable?: boolean }) {
  const ws = props.ws;
  const query = signal("");
  const menu = () => ws.base()!;
  const many = () => menu().sections.reduce((count, section) => count + section.entries.length, 0) > BASE_SEARCH_OVER;
  const sections = (): BaseSection[] => searchBase(menu().sections, query());
  const choose = (value: string | null) => { ws.pickBase(value); props.chosen(); };
  const row = (value: string | null, label: () => string, detail: () => string | undefined) => (
    <View testID={`base-entry:${value ?? "default"}`} role="radio" accessibilityLabel={[label(), detail()].filter(Boolean).join(" ")}
      accessibilityState={{ selected: menu().selected === value }} onPress={() => choose(value)}
      class="min-h-8 flex-row items-center gap-2 rounded-lg px-2 hover:bg-fill-weak active:bg-fill-weak">
      <Text class="shrink-0 text-sm text-title">{label()}</Text>
      <Text class="min-w-0 flex-1 truncate text-xs text-description">{detail() ?? ""}</Text>
      <If when={menu().selected === value}><Icon name="check" size={13} color={token("title")} /></If>
    </View>
  );
  return (
    <View testID="base-menu" role="radiogroup" accessibilityLabel="基于" class="gap-1">
      <If when={props.searchable && many()}>
        <Input testID="base-search" accessibilityLabel="搜索分支或提交" placeholder="搜索分支或提交" autoCorrect={false} value={query()}
          onChange={({ value }) => query.set(value)}
          class="h-8 rounded-lg border border-hairline bg-surface px-2 text-sm text-title" />
      </If>
      {row(null, () => menu().defaultLabel, () => undefined)}
      <If when={menu().unlisted}>{(entry) => row(entry().value, () => entry().label, () => undefined)}</If>
      <Each of={sections()} key={(section) => section.id}>
        {(section) => (
          <View class="gap-0.5">
            <Text class="px-2 pt-1 text-xs font-medium text-description">{[section().title, section().subtitle].filter(Boolean).join(" · ")}</Text>
            <Each of={section().entries} key={(entry) => entry.value}>{(entry) => row(entry().value, () => entry().label, () => entry().detail)}</Each>
          </View>
        )}
      </Each>
    </View>
  );
}

/** The desktop's `基于 main` under 新工作树, with the note of what that base does to cleanup. */
export function BaseControl(props: { ws: WorkspaceChoiceModel }) {
  const open = signal(false);
  const menu = () => props.ws.base();
  return (
    <If when={menu()}>
      {(current) => (
        <View class="gap-1">
          <Popover open={open()} onOpenChange={(state) => open.set(state.open)} placement="bottom" align="start"
            trigger={
              <View testID="base-trigger" role="button" accessibilityLabel={baseLabel(current())}
                class="h-7 flex-row items-center gap-1 self-start rounded-full px-2 hover:bg-fill-weak active:bg-fill">
                <Text class="text-xs text-subtitle">{baseLabel(current())}</Text>
                <Icon name="chevronDown" size={11} color={token("description")} />
              </View>
            }
            popupClass="max-h-[360px] w-[340px] overflow-y-auto rounded-2xl border border-hairline bg-popover p-2 shadow-lg">
            <BaseChoices ws={props.ws} chosen={() => open.set(false)} searchable />
          </Popover>
          <If when={current().note}>{(note) => <Text testID="base-note" class="px-2 text-xs text-description">{note()}</Text>}</If>
        </View>
      )}
    </If>
  );
}
