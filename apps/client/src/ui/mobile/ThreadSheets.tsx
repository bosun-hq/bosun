// The two header buttons of Mobile-Thread open a sheet each: 子任务 lists the thread's child sessions (a row shows its card in the
// conversation), 文件 browses the thread's project files with the desktop's file panel, which lays itself out as a column on a phone.
import { computed, safeArea, Scroll, Text, token, View } from "nsh";
import { Sheet } from "nsh/base";
import { runningRelationships, threadRelationships, type RelationshipRow } from "../../data/threadRelationships";
import type { SubtaskState } from "../../data/types";
import type { Store } from "../../store";
import { Dot, Icon, seriesColor } from "../kit";
import { FilePanel } from "../FilePanel";
import { subtaskLook } from "../SubtaskCard";
import { StatePill, TOUCH } from "./kit";
import { touch } from "./touch";
import { WorkspaceStrip } from "./WorkspaceSheet";

/** The rows of the open thread's 会话关系, once its snapshot is the one loaded. */
export function relationshipRows(store: Store): RelationshipRow[] {
  const summary = store.summary();
  const ready = !!summary && store.settled() && summary.id === store.loadedId() && summary.id === store.selectedId();
  return ready ? threadRelationships(summary, store.relationships(), store.threads()) : [];
}

/** The card a row shows in the conversation: a task's card, or a native subagent's (when it is loaded). */
const destination = (store: Store, row: RelationshipRow): string | undefined =>
  row.revealItem ?? (row.subagentItem && store.subagent(row.subagentItem) ? row.subagentItem : undefined);

export function SheetHeader(props: { title: string; closeID: string; onClose: () => void }) {
  return (
    <View class="min-h-[52px] flex-row items-center gap-2 px-5">
      <Text role="header" class="min-w-0 flex-1 truncate text-xl font-bold text-title">{props.title}</Text>
      <View ref={touch(props.closeID)} role="button" testID={props.closeID} accessibilityLabel="关闭" onPress={props.onClose}
        class="shrink-0 items-center justify-center" style={{ width: TOUCH, height: TOUCH }}>
        <View class="h-[30px] w-[30px] items-center justify-center rounded-full bg-fill"><Icon name="x" size={14} /></View>
      </View>
    </View>
  );
}

export function RelationshipsSheet(props: { store: Store; open: boolean; onClose: () => void }) {
  const s = props.store;
  const rows = computed(() => relationshipRows(s));
  const running = () => runningRelationships(rows());
  const look = (state: string) => Object.hasOwn(subtaskLook, state) ? subtaskLook[state as SubtaskState] : { label: state, tone: "neutral" as const };
  const reveal = (item: string) => {
    props.onClose();
    s.reveal(item);
  };
  return (
    <Sheet open={props.open} accessibilityLabel="子任务" closeOnSwipe popupClass="max-h-[75%] rounded-t-[20px] bg-background"
      popupStyle={{ paddingBottom: Math.max(safeArea().bottom, 20) }} backdropClass="bg-overlay"
      onOpenChange={(event) => { if (!event.open) props.onClose(); }}>
      <View testID="relationships-sheet" class="min-h-0 shrink">
        <SheetHeader title={running() ? `子任务 · ${running()} 个运行中` : "子任务"} closeID="relationships-close" onClose={props.onClose} />
        <Scroll class="min-h-0 shrink px-5">
          <Each of={rows()} key={(row) => row.id}>
            {(row) => {
              const target = () => destination(s, row());
              return (
                <View ref={touch(`child:${row().id}`)} role={target() ? "button" : undefined} accessible testID={`child:${row().id}`}
                  accessibilityLabel={row().title} onPress={target() ? () => reveal(target()!) : undefined}
                  class="flex-row items-center gap-3 border-b border-hairline py-2.5 active:bg-fill-weak" style={{ minHeight: 52 }}>
                  <Dot color={seriesColor(row().runtime || row().title)} size={8} />
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="truncate text-[17px] text-title">{row().title}</Text>
                    <Text class="truncate text-[13px] text-description">{[s.machineLabel(row().machine), row().runtime].filter(Boolean).join(" · ")}</Text>
                  </View>
                  <If when={row().state}>{(state) => <View class="shrink-0"><StatePill text={look(state()).label} tone={look(state()).tone} /></View>}</If>
                  <If when={target()}><View class="shrink-0"><Icon name="chevronRight" size={14} color={token("helper")} /></View></If>
                </View>
              );
            }}
          </Each>
        </Scroll>
      </View>
    </Sheet>
  );
}

export function FilesSheet(props: {
  store: Store;
  open: boolean;
  path?: () => string | undefined;
  line?: () => number | undefined;
  onClose: () => void;
  /** The strip at the top opens the 工作区 sheet. */
  onWorkspace?: () => void;
}) {
  const s = props.store;
  return (
    <Sheet open={props.open} accessibilityLabel="文件" detents={["large"]} defaultDetent="large" closeOnSwipe
      popupClass="rounded-t-[20px] bg-background" backdropClass="bg-overlay"
      onOpenChange={(event) => { if (!event.open) props.onClose(); }}>
      <View testID="files-sheet" class="min-h-0 flex-1">
        <SheetHeader title="文件" closeID="files-close" onClose={props.onClose} />
        <If when={props.onWorkspace}>{(open) => <WorkspaceStrip store={s} onOpen={open()} />}</If>
        <If when={props.open ? s.selectedId() : null}>
          {(thread) => (
            <Each of={[thread()]} key={(id) => id}>
              {(id) => <FilePanel store={s} thread={id()} path={props.path} line={props.line} />}
            </Each>
          )}
        </If>
      </View>
    </Sheet>
  );
}
