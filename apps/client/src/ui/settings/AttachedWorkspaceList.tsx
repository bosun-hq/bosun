// Settings → 项目's workspace list on a machine that lists its worktrees (`workspaceAttach`, workspace design §3.4): built
// from `project_workspaces` for each registered project. Managed worktrees with their owner's actions, workspaces kept
// after their owner was deleted, and user-made worktrees, which are only shown.
import { effect, signal, Text, token, untracked, View } from "nsh";
import type { ProjectWorktree, RetainedWorktree } from "@bosun/protocol";
import {
  BLOCKED_TEXT, HELD_TEXT, heldRowText, pooledListings, retainedRowText, SETTINGS_PARALLEL, sourceLabel, worktreeBranch,
} from "../../data/attach-workspace";
import type { Project } from "../../data/projects";
import type { Machine } from "../../data/types";
import { ACTION_LABEL, formatBytes, STATE_LABEL, workspaceActions } from "../../data/workspace-chip";
import type { Store } from "../../store";
import { Icon } from "../kit";
import { threadWorkspaceActions, WorkspaceConfirmDialogs } from "../WorkspaceChip";

export function AttachedWorkspaceList(props: {
  store: Store; machine: Machine; projects: () => Project[]; openThread?: (id: string) => void;
}) {
  const s = props.store;
  const expanded = signal(false);
  const registered = () => props.projects().filter(project => project.machineId === props.machine.id);
  effect(() => {
    if (!expanded()) return;
    const projects = registered();
    untracked(() => void pooledListings(projects, project => s.projectListings.request(project.machineId, project.id), SETTINGS_PARALLEL));
  });
  const listings = () => registered().map(project => ({ project, entry: s.projectListings.get(project.machineId, project.id) }));
  const total = () => listings().reduce((count, { entry }) =>
    count + (entry?.listing ? entry.listing.worktrees.length + entry.listing.retained.length : 0), 0);
  return <View testID={`workspace-list:${props.machine.id}`} class="border-b border-hairline px-1 pb-2">
    <View testID={`workspace-list-toggle:${props.machine.id}`} role="button" accessibilityLabel={`${props.machine.name} 的工作区列表`}
      accessibilityState={{ expanded: expanded() }} onPress={() => expanded.update(open => !open)}
      class="min-h-9 flex-row items-center gap-1.5 rounded-lg hover:bg-fill-weak active:bg-fill">
      <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={12} color={token("description")} />
      <Text class="text-xs text-subtitle">{expanded() ? `工作区列表 · ${total()}` : "工作区列表"}</Text>
    </View>
    <If when={expanded()}>
      <View class="gap-1 pl-4">
        <Each of={listings()} key={({ project }) => project.id}>
          {(row) => (
            <View class="gap-0.5">
              <Text class="pt-1 text-xs font-medium text-description">{row().project.name}</Text>
              <If when={row().entry?.listing} else={
                <Text testID={`workspace-list-state:${row().project.id}`} class="text-xs text-helper">
                  {row().entry?.failed ? "无法读取这个项目的工作区" : "正在读取…"}
                </Text>
              }>
                {(listing) => (
                  <View class="gap-0.5">
                    <If when={listing().worktrees.length + listing().retained.length === 0}>
                      <Text class="text-xs text-helper">没有工作区</Text>
                    </If>
                    <Each of={listing().worktrees} key={(worktree) => worktree.worktree}>
                      {(worktree) => <WorktreeRow store={s} machine={props.machine} worktree={worktree()} openThread={props.openThread} />}
                    </Each>
                    <Each of={listing().retained} key={(retained) => retained.worktree}>{(retained) => <RetainedRow row={retained()} />}</Each>
                    <If when={listing().truncated.worktrees || listing().truncated.retained}>
                      <Text class="text-xs text-helper">还有更多工作树未显示</Text>
                    </If>
                  </View>
                )}
              </If>
            </View>
          )}
        </Each>
      </View>
    </If>
  </View>;
}

function WorktreeRow(props: { store: Store; machine: Machine; worktree: ProjectWorktree; openThread?: (id: string) => void }) {
  const s = props.store;
  const row = () => props.worktree;
  const owner = () => row().owner ? s.threads().find(thread => thread.id === row().owner && thread.location.machineId === props.machine.id) ?? null : null;
  const actions = threadWorkspaceActions(s, owner);
  const held = () => row().attachedCount > 0;
  // §3.4: while attached, only pinning; the listing says so even before the owner's item arrives here.
  const offered = () => workspaceActions(owner()?.workspace).filter(action => !held() || action === "pin" || action === "unpin");
  const facts = () => [sourceLabel(row(), id => s.threads().find(thread => thread.id === id)?.title),
    row().state ? STATE_LABEL[row().state!] : "", row().pinned ? "📌" : "", row().dirty === true ? "有改动" : ""].filter(Boolean).join(" · ");
  return <View testID={`workspace-row:${row().worktree}`} class="min-h-10 gap-0.5 py-1">
    <View class="flex-row items-center gap-2">
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="truncate text-sm text-title">{worktreeBranch(row().branch, row().head)}</Text>
        <Text class="text-xs text-helper">{facts()}</Text>
      </View>
      <If when={owner()}>
        <View testID={`workspace-row-open:${row().worktree}`} role="link" accessibilityLabel={`打开 ${owner()?.title ?? ""}`}
          onPress={() => props.openThread?.(row().worktree)} class="shrink-0 rounded px-1 hover:bg-fill-weak">
          <Text class="text-xs text-description underline">打开线程</Text>
        </View>
      </If>
      <If when={actions.available() && offered().length > 0}>
        <View class="shrink-0 flex-row gap-1">
          <Each of={offered()}>{(action) => (
            <View testID={`workspace-row:${row().worktree}-${action()}`} role="button" accessibilityLabel={ACTION_LABEL[action()]}
              onPress={() => actions.press(action())} class="rounded-md px-1.5 py-0.5 hover:bg-fill-weak active:bg-fill">
              <Text class={`text-xs ${action() === "discard" ? "text-danger" : "text-subtitle"}`}>{ACTION_LABEL[action()]}</Text>
            </View>
          )}</Each>
        </View>
      </If>
    </View>
    <If when={held()}>
      <Text testID={`workspace-row-held:${row().worktree}`} class="text-xs text-warning-fg">{heldRowText(row().attachedCount)}</Text>
      <If when={row().source === "managed"}><Text class="text-xs text-helper">{HELD_TEXT}</Text></If>
    </If>
    <If when={row().blocked}>{(reason) => <Text testID={`workspace-row-blocked:${row().worktree}`} class="text-xs text-helper">{BLOCKED_TEXT[reason()]}</Text>}</If>
    <If when={actions.message()}>{(m) => <Text class={`text-xs ${m().tone === "danger" ? "text-danger" : "text-description"}`}>{m().text}</Text>}</If>
    <WorkspaceConfirmDialogs actions={actions} />
  </View>;
}

function RetainedRow(props: { row: RetainedWorktree }) {
  const row = () => props.row;
  return <View testID={`workspace-retained:${row().worktree}`} class="min-h-10 gap-0.5 py-1">
    <Text class="truncate text-sm text-title">{row().branch ? row().branch!.replace("refs/heads/", "") : "游离 HEAD"}</Text>
    <Text class="text-xs text-description">{[retainedRowText(row()), row().bytes !== undefined ? formatBytes(row().bytes!) : ""].filter(Boolean).join(" · ")}</Text>
  </View>;
}
