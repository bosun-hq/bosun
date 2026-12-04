// File changes in the thread (Desktop-Interactions 工具调用 rows, Desktop-Thread's diff block): one card per changed file,
// collapsed to a row with its icon (新建 / 修改 / 删除 / 重命名, the old name struck through), the file's name, +added −removed,
// 复制 diff and a chevron; a diff the signed record says was cut off says "diff 已截断" and offers nothing it does not have.
// The row opens the diff in place (mounted only then, a box of at most 18rem that scrolls and takes the keyboard's focus);
// 在差异面板中查看 opens it beside the thread, where lines are selected and quoted, and a line opens the editor.
// Several files, or several consecutive records, are one collapsed "修改了 N 个文件" line that opens to its cards. A turn
// that changed several files ends with a rollup, "N 个文件已修改", with the totals and the first 20 files.
import { cleanup, Clipboard, Text, token, View } from "nsh";
import { patchText } from "../../data/diff-text";
import type { FileChangeRow, TokenizedDiff, TurnRollup, WorkLogItem } from "../../data/types";
import type { Store } from "../../store";
import { DiffBlock } from "../Code";
import { Icon, ink } from "../kit";
import { openFileChange } from "../LiveDiffLinks";

/** The diff box shows at most this many lines (the panel beside the thread scrolls all of them). */
export const DIFF_LINE_CAP = 2_000;
/** The first files of a turn's rollup; the rest are behind 显示更多. */
export const ROLLUP_FILE_LIMIT = 20;
const DIFF_BOX_HEIGHT = 288;

const kindVerb: Record<FileChangeRow["kind"], string> = { add: "新建", update: "修改", delete: "删除" };
const kindIcon = { add: "plus", update: "edit", delete: "file" } as const;
const statusNote: Partial<Record<FileChangeRow["status"], string>> = { interrupted: "已中断", failed: "失败", running: "未完成" };

const verb = (row: FileChangeRow) => row.moved ? "重命名" : kindVerb[row.kind];

function Counts(props: { added: () => number | undefined; removed: () => number | undefined }) {
  return (
    <If when={props.added() !== undefined && props.removed() !== undefined}>
      <Text class="shrink-0 text-xs tabular-nums text-success-fg">{`+${props.added()}`}</Text>
      <Text class="shrink-0 text-xs tabular-nums text-danger">{`−${props.removed()}`}</Text>
    </If>
  );
}

/** A change that says "running" spins only while its turn works; a restored record that never settled is neither running nor done. */
function RowIcon(props: { row: () => FileChangeRow; live: () => boolean }) {
  const running = () => props.row().status === "running";
  return (
    <View class="shrink-0">
      <If when={running() && props.live()}>
        <View class="animate-spin">
          <Icon name="spinner" size={14} color={ink.infoFg} />
        </View>
      </If>
      <If when={running() && !props.live()}>
        <View class="h-1.5 w-1.5 rounded-full border border-helper" />
      </If>
      <If when={props.row().status === "failed"}>
        <Icon name="x" size={14} color={ink.danger} />
      </If>
      <If when={props.row().status === "ok" || props.row().status === "interrupted"}>
        <Icon name={props.row().moved ? "file" : kindIcon[props.row().kind]} size={14} color={props.row().kind === "delete" ? ink.danger : ink.subtitle} />
      </If>
    </View>
  );
}

const HIT_SLOP = { top: 8, bottom: 8, left: 4, right: 4 };
const focusRing = () => ({ outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") });

/** A quiet text action at the end of a row: 12pt, no fill until pointed at. */
function QuietAction(props: { label: string; testID: string; onPress: () => void }) {
  return (
    <View role="button" testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress} hitSlop={HIT_SLOP}
      class="h-7 shrink-0 justify-center rounded-lg px-2 hover:bg-fill-weak active:bg-fill" focusVisibleStyle={focusRing()}>
      <Text class="text-xs text-description">{props.label}</Text>
    </View>
  );
}

/** An icon action that does something once (not a toggle): the diff beside the thread. */
function OpenAction(props: { label: string; testID: string; onPress: () => void }) {
  return (
    <View role="button" testID={props.testID} accessibilityLabel={props.label} tooltip={props.label} onPress={props.onPress} hitSlop={HIT_SLOP}
      class="h-7 w-7 shrink-0 items-center justify-center rounded-lg hover:bg-fill-weak active:bg-fill" focusVisibleStyle={focusRing()}>
      <Icon name="external" size={15} color={ink.description} />
    </View>
  );
}

/** The diff capped at the lines the box shows. */
function capDiff(diff: TokenizedDiff): TokenizedDiff {
  return diff.lines.length > DIFF_LINE_CAP ? { ...diff, lines: diff.lines.slice(0, DIFF_LINE_CAP) } : diff;
}

/** One changed file as a card. `owner` is the item its open state is kept under (the record's own, or a rollup's). */
function FileCard(props: { row: () => FileChangeRow; store: Store; secondary: boolean; nested: boolean; owner: string }) {
  const s = props.store;
  const row = props.row;
  const key = () => `file:${row().item}:${row().index}`;
  const hasDiff = () => !!row().diff;
  const shown = () => s.card<boolean>(props.owner, key(), false);
  const copied = () => s.card<string>(props.owner, `${key()}:copied`, "");
  const live = () => s.working() && s.liveRuns().files.has(row().item);
  const capped = () => (row().diff?.diff.lines.length ?? 0) > DIFF_LINE_CAP;
  // A pane with neither a diff view nor a files panel for this row has nothing to open beside the thread.
  const panel = () => !s.readOnly() && (!props.secondary || hasDiff());
  const toggles = () => hasDiff();
  const press = () => {
    if (toggles()) s.setCard(props.owner, { [key()]: !shown() });
    else openFileChange(s, row());
  };
  // The whole signed diff is copied, shown or not; the button says so when the box shows fewer lines.
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  const flash = (state: "ok" | "failed") => {
    s.setCard(props.owner, { [`${key()}:copied`]: state });
    clearTimeout(timer);
    timer = setTimeout(() => s.setCard(props.owner, { [`${key()}:copied`]: "" }), 1500);
  };
  const copy = () => {
    const change = row().diff;
    if (!change) return;
    void Clipboard.writeText(patchText({ path: row().path, kind: row().kind, diff: change.diff, patch: change.patch })).then(
      () => flash("ok"), () => flash("failed"));
  };
  const openEditor = () => {
    const thread = s.summary();
    const path = row().previewPath;
    if (!thread || !path || s.loadedId() !== thread.id || row().kind === "delete") return undefined;
    const machine = s.machine(thread.location.machineId);
    if (s.editors?.visible && machine) {
      const editors = s.editors;
      return (line?: number) => void editors.open({ location: thread.location, machine, file: { path, line } });
    }
    if (!s.canBrowseFiles()) return undefined;
    const root = thread.location.path.replace(/\/+$/, "");
    const rel = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path.replace(/^(?:\.\/)+/, "");
    return (line?: number) => s.openFiles(rel, line);
  };
  const label = () => [`${verb(row())} ${row().moved ? `${row().name} → ${row().moved}` : row().name}`.trim(), row().path ? `路径 ${row().path}` : "",
    (row().status === "running" && live() ? "进行中" : statusNote[row().status]) ?? "", row().truncated ? "diff 已截断" : "",
    row().added !== undefined && row().removed !== undefined ? `新增 ${row().added} 行，删除 ${row().removed} 行` : ""].filter(Boolean).join("，");
  return (
    <>
      <View class="flex-row flex-wrap items-center gap-x-1" classList={{ "ml-[22px]": props.nested }}>
        <View
          role={toggles() || panel() ? "button" : undefined}
          accessible
          testID={`file-row:${row().item}:${row().index}`}
          accessibilityLabel={label()}
          accessibilityState={toggles() ? { expanded: shown() } : undefined}
          tooltip={row().path || undefined}
          onPress={toggles() || panel() ? press : undefined}
          class="min-h-[30px] min-w-0 shrink flex-row items-center gap-2 rounded-lg px-2.5"
          classList={{ "active:bg-fill-weak": toggles() || panel(), "bg-fill-weak": shown() && toggles() }}
        >
          <RowIcon row={row} live={live} />
          <If when={row().path} else={<Text class="min-w-0 shrink truncate text-[13px] text-subtitle">修改了文件</Text>}>
            <Text class="min-w-0 shrink truncate text-[13px] text-subtitle">
              <Text class="text-description">{`${verb(row())} `}</Text>
              <If when={row().moved} else={row().name}>
                <Text class="text-description" style={{ textDecorationLine: "line-through" }}>{row().name}</Text>
                {` → ${row().moved}`}
              </If>
              <If when={row().status === "running" && live() ? undefined : statusNote[row().status]}>{(note) => <Text class="text-description">{` · ${note()}`}</Text>}</If>
            </Text>
          </If>
          <If when={row().truncated}><Text testID={`file-cut:${row().item}:${row().index}`} class="shrink-0 text-xs text-description">diff 已截断</Text></If>
          <Counts added={() => row().added} removed={() => row().removed} />
          <If when={toggles() || panel()}>
            <View class="shrink-0"><Icon name={toggles() && shown() ? "chevronDown" : "chevronRight"} size={14} color={ink.description} /></View>
          </If>
        </View>
        <If when={hasDiff()}>
          <QuietAction testID={`file-copy:${row().item}:${row().index}`} label={copied() === "ok" ? "已复制" : copied() === "failed" ? "复制失败" : capped() ? "复制完整 diff" : "复制 diff"} onPress={copy} />
          <If when={panel()}>
            <OpenAction testID={`file-open:${row().item}:${row().index}`} label="在差异面板中查看" onPress={() => openFileChange(s, row())} />
          </If>
        </If>
        <View class="min-w-0 flex-1" />
      </View>
      <If when={shown() ? row().diff : undefined}>
        {(change) => {
          const lines = () => capDiff(change().diff);
          return (
            <View class="mb-1.5 ml-[34px] mr-2.5 gap-1">
              <DiffBlock testID={`file-diff:${row().item}:${row().index}`} bare maxHeight={DIFF_BOX_HEIGHT} diff={lines}
                onOpen={openEditor()} />
              <If when={change().diff.lines.length > DIFF_LINE_CAP}>
                <Text testID={`file-cap:${row().item}:${row().index}`} class="text-xs text-description">
                  {`仅显示前 ${DIFF_LINE_CAP.toLocaleString("en-US")} 行，复制的是完整 diff${panel() ? "；差异面板可查看全部" : ""}`}
                </Text>
              </If>
            </View>
          );
        }}
      </If>
    </>
  );
}

/** One file of the rollup: its name and totals; opened, a card for each of its edits, in the order they were made. */
function RollupFile(props: { id: string; file: () => TurnRollup["files"][number]; store: Store; secondary: boolean }) {
  const s = props.store;
  const file = props.file;
  const name = () => file().path.split("/").filter(Boolean).at(-1) ?? file().path;
  const dir = () => file().path.slice(0, file().path.length - name().length);
  const key = () => `rollup-file:${file().path}`;
  const open = () => s.card<boolean>(props.id, key(), false);
  return (
    <>
      <View
        role="button"
        testID={`rollup-file:${props.id}:${file().path}`}
        accessibilityLabel={`${file().path}，新增 ${file().added} 行，删除 ${file().removed} 行${file().partial ? "，部分差异" : ""}`}
        accessibilityState={{ expanded: open() }}
        tooltip={file().path}
        onPress={() => s.setCard(props.id, { [key()]: !open() })}
        class="min-h-[30px] flex-row items-center gap-2 rounded-lg px-2.5 active:bg-fill-weak"
        classList={{ "bg-fill-weak": open() }}
      >
        <View class="shrink-0"><Icon name="file" size={14} color={ink.subtitle} /></View>
        <Text class="min-w-0 flex-1 truncate text-[13px] text-subtitle">
          {name()}
          <Text class="text-xs text-description">{dir() ? `  ${dir()}` : ""}</Text>
        </Text>
        <If when={file().partial}><Text class="shrink-0 text-xs text-description">部分差异</Text></If>
        <Counts added={() => file().rows.some(r => r.added !== undefined) ? file().added : undefined} removed={() => file().rows.some(r => r.added !== undefined) ? file().removed : undefined} />
        <View class="shrink-0"><Icon name={open() ? "chevronDown" : "chevronRight"} size={14} color={ink.description} /></View>
      </View>
      <If when={open()}>
        <Each of={file().rows} key={(row) => `${row.item}:${row.index}`}>
          {(row) => <FileCard row={row} store={s} secondary={props.secondary} nested owner={props.id} />}
        </Each>
      </If>
    </>
  );
}

/** The end of a turn that changed several files: how many, the totals and the first 20; 显示更多 for the rest. */
function Rollup(props: { item: () => WorkLogItem; store: Store; secondary: boolean }) {
  const s = props.store;
  const id = () => props.item().id;
  const rollup = () => props.item().rollup!;
  const all = () => s.card<boolean>(id(), "all", false);
  const shown = () => all() ? rollup().files : rollup().files.slice(0, ROLLUP_FILE_LIMIT);
  const more = () => rollup().files.length - shown().length;
  return (
    <View testID={`rollup:${id()}`} class="gap-0.5 rounded-2xl border border-hairline bg-surface p-2 shadow-xs">
      <View class="min-h-[30px] flex-row items-center gap-2 px-2.5">
        <View class="shrink-0"><Icon name="diff" size={14} color={ink.subtitle} /></View>
        <Text class="min-w-0 flex-1 truncate text-[13px] text-subtitle">{`${rollup().files.length} 个文件已修改`}</Text>
        <If when={rollup().partial}><Text testID={`rollup-partial:${id()}`} class="shrink-0 text-xs text-description">部分差异</Text></If>
        <Counts added={() => rollup().added} removed={() => rollup().removed} />
      </View>
      <Each of={shown()} key={(file) => file.path}>
        {(file) => <RollupFile id={id()} file={file} store={s} secondary={props.secondary} />}
      </Each>
      <If when={more() > 0}>
        <View class="self-start px-1.5">
          <QuietAction testID={`rollup-more:${id()}`} label={`显示更多（${more()}）`}
            onPress={() => s.setCard(id(), { all: true })} />
        </View>
      </If>
    </View>
  );
}

export function FileChanges(props: { item: () => WorkLogItem; store: Store; secondary?: boolean }) {
  const s = props.store;
  const rows = () => props.item().files ?? [];
  const grouped = () => rows().length > 1;
  const open = () => s.card<boolean>(props.item().id, "files", false);
  const total = (side: "added" | "removed") => rows().reduce((sum, row) => sum + (row[side] ?? 0), 0);
  const counted = () => rows().every(row => row.added !== undefined && row.removed !== undefined);
  return (
    <If when={props.item().rollup} else={
      <View testID={`files:${props.item().id}`} class="gap-0.5 rounded-2xl border border-hairline bg-surface p-2 shadow-xs">
        <If when={grouped()}>
          <View
            role="button"
            testID={`file-group:${props.item().id}`}
            accessibilityState={{ expanded: open() }}
            onPress={() => s.setCard(props.item().id, { files: !open() })}
            class="min-h-[30px] flex-row items-center gap-2 rounded-lg px-2.5 active:bg-fill-weak"
            classList={{ "bg-fill-weak": open() }}
          >
            <View class="shrink-0"><Icon name="file" size={14} color={ink.subtitle} /></View>
            <Text class="min-w-0 flex-1 truncate text-[13px] text-subtitle">{`修改了 ${rows().length} 个文件`}</Text>
            <Counts added={() => counted() ? total("added") : undefined} removed={() => counted() ? total("removed") : undefined} />
            <View class="shrink-0"><Icon name={open() ? "chevronDown" : "chevronRight"} size={14} color={ink.description} /></View>
          </View>
        </If>
        <If when={!grouped() || open()}>
          <Each of={rows()} key={(row) => `${row.item}:${row.index}`}>
            {(row) => <FileCard row={row} store={s} secondary={!!props.secondary} nested={grouped()} owner={row().item} />}
          </Each>
        </If>
      </View>
    }>
      <Rollup item={props.item} store={s} secondary={!!props.secondary} />
    </If>
  );
}
