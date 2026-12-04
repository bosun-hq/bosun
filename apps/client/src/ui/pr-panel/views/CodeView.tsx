// 代码 (Desktop-PR-Issue figures 3 and 4): the changed files on the left, the selected file's diff on the right, unified or side
// by side. The shell has already asked for the `files` section (TAB_SECTIONS.pr.code); the diff rows come from `ctx.show("diff")`
// and `ctx.more("diff")` (25 rows a page, a patch of at most 64 KiB each), read here until the selected file's row turns up.
// What is drawn is what the machine returned: a patch as text (never interpreted), or a sentence saying why there is none.
import { computed, effect, keymap, List, signal, Text, untracked, View, type JSX } from "nsh";
import { Input, Tab, Tabs } from "nsh/base";
import {
  BODY_COPY, codeBody, diffStep, fileRows, filesUrl, highlightRows, listAfterMode, parsePatch, selectedPath, splitRows,
  stepFile, type CodeBody, type CodeMode, type FileRow, type SplitRow, type UnifiedRow,
} from "../../../data/pr-code";
import { DIFF_LINE_HEIGHT, DiffCodeLine } from "../../Code";
import { Glyph } from "../../glyphs";
import { Icon, ink } from "../../kit";
import { measured } from "../../measure";
import { openExternalLink } from "../../web-url";
import { CopyButton, SectionState } from "../parts";
import type { PrViewProps } from "../PrPanel";

/** The view scrolls itself: a file list and a diff, each with its own scroll, filling the body. */
export const LAYOUT = "full" as const;

const MODES: readonly CodeMode[] = ["unified", "split"];
const MODE_LABEL: Record<CodeMode, string> = { unified: "统一", split: "分栏" };

function FileItem(props: { row: () => FileRow; selected: () => boolean; onSelect: () => void }) {
  const row = props.row;
  return (
    <View role="button" testID={`pr-code:file:${row().path}`} accessibilityLabel={row().label} accessibilityState={{ selected: props.selected() }} onPress={props.onSelect}
      class="h-8 flex-row items-center gap-1.5 rounded-lg pl-6 pr-2 hover:bg-fill-weak active:bg-fill"
      classList={{ "bg-fill": props.selected() }}>
      <Text class="min-w-0 flex-1 truncate text-[13px] text-body"><Text class="text-description">{row().dir}</Text>{row().name}</Text>
      <Text class="shrink-0 font-mono text-xs font-semibold text-success-fg">{`+${row().additions}`}</Text>
      <Text class="shrink-0 font-mono text-xs font-semibold text-danger">{`−${row().deletions}`}</Text>
    </View>
  );
}

function LinkLine(props: { text: string; url: string; testID: string }) {
  return (
    <View role="link" testID={props.testID} accessibilityLabel={props.text} onPress={() => openExternalLink(props.url)}
      class="min-w-0 max-w-full flex-row items-center gap-1.5 self-start rounded-full py-1 active:opacity-70">
      <Text class="min-w-0 shrink text-[13px] text-description">{props.text}</Text>
      <View class="shrink-0"><Icon name="external" size={12} color={ink.description} /></View>
    </View>
  );
}

/** A hunk header: the range in the info colours, the code it sits in (`impl Grant`) in the description colour. */
function HunkRow(props: { row: () => UnifiedRow; indent: number }) {
  const hunk = () => props.row() as Extract<UnifiedRow, { kind: "hunk" }>;
  return (
    <View class="flex-row bg-info-bg" style={{ minHeight: DIFF_LINE_HEIGHT }}>
      <View style={{ width: props.indent }} />
      <Text class="min-w-0 flex-1 truncate pr-3 font-mono text-[13px] leading-[22px] text-info-fg">
        {hunk().range}
        <If when={hunk().context}>{(context) => <Text class="text-description">{` ${context()}`}</Text>}</If>
      </Text>
    </View>
  );
}

function NoteRow(props: { row: () => UnifiedRow; indent: number }) {
  const note = () => props.row() as Extract<UnifiedRow, { kind: "note" }>;
  return (
    <View class="flex-row" style={{ minHeight: DIFF_LINE_HEIGHT }}>
      <View style={{ width: props.indent }} />
      <Text class="min-w-0 flex-1 font-mono text-xs leading-[22px] text-description">{note().text}</Text>
    </View>
  );
}

// The gutter of the unified rows: the bar (4), two numbers (36 each) and the sign (16); of the split rows: the bar and one number.
const UNIFIED_INDENT = 92;
const SPLIT_INDENT = 40;

function UnifiedRowView(props: { row: () => UnifiedRow }) {
  const kind = () => props.row().kind;
  return (
    <>
      <If when={kind() === "hunk"}><HunkRow row={props.row} indent={UNIFIED_INDENT} /></If>
      <If when={kind() === "note"}><NoteRow row={props.row} indent={UNIFIED_INDENT} /></If>
      <If when={kind() === "line"}>
        <DiffCodeLine line={() => (props.row() as Extract<UnifiedRow, { kind: "line" }>).line} sign signAfter nowrap />
      </If>
    </>
  );
}

function SplitRowView(props: { row: () => SplitRow }) {
  const kind = () => props.row().kind;
  const pair = () => props.row() as Extract<SplitRow, { kind: "pair" }>;
  return (
    <>
      <If when={kind() === "hunk"}><HunkRow row={props.row as () => UnifiedRow} indent={SPLIT_INDENT} /></If>
      <If when={kind() === "note"}><NoteRow row={props.row as () => UnifiedRow} indent={SPLIT_INDENT} /></If>
      <If when={kind() === "pair"}>
        <View class="flex-row">
          <If when={pair().old} else={<View class="min-w-0 flex-1 bg-fill-weak" style={{ minHeight: DIFF_LINE_HEIGHT }} />}>
            {(line) => <DiffCodeLine line={line} side="old" nowrap />}
          </If>
          <View class="w-px bg-hairline" />
          <If when={pair().new} else={<View class="min-w-0 flex-1 bg-fill-weak" style={{ minHeight: DIFF_LINE_HEIGHT }} />}>
            {(line) => <DiffCodeLine line={line} side="new" nowrap />}
          </If>
        </View>
      </If>
    </>
  );
}

function Message(props: { testID: string; text: string; children?: JSX.Element }) {
  return (
    <View testID={props.testID} class="items-start gap-1 px-4 py-4">
      <Text class="text-[13px] leading-5 text-description">{props.text}</Text>
      {props.children}
    </View>
  );
}

function DiffSkeleton() {
  const widths = ["w-[52%]", "w-[70%]", "w-[40%]", "w-[64%]", "w-[58%]", "w-[34%]", "w-[72%]", "w-[46%]"];
  return (
    <View testID="pr-code:diff-loading" accessibilityLabel="正在读取" class="gap-3 px-4 py-4">
      <Each of={widths} key="index">{(width) => <View class={`h-3.5 rounded-lg bg-fill ${width()}`} />}</Each>
    </View>
  );
}

export function CodeView(props: PrViewProps) {
  const { ctx } = props;
  const files = () => ctx.section("files");
  const diff = () => ctx.section("diff");
  const remembered = ctx.remember<string | null>("code:file", null);
  const mode = ctx.remember<CodeMode>("code:mode", "unified");
  const showList = ctx.remember<boolean>("code:list", true);
  const filter = ctx.remember<string>("code:filter", "");
  const width = signal(0);

  const all = computed(() => fileRows(files().items, ""));
  const rows = computed(() => fileRows(files().items, filter()));
  const path = computed(() => selectedPath(files().items, remembered()));
  const file = computed(() => all().find((row) => row.path === path()));
  const entry = computed(() => {
    const target = path();
    return target === null ? undefined : diff().items.find((item) => item.path === target);
  });
  const body = computed((): CodeBody =>
    codeBody({ entry: entry(), file: file(), diff: diff(), canRead: ctx.canRead(), refreshing: ctx.refreshing() }));
  const parsed = computed(() => {
    const current = body();
    const where = path();
    if (current.kind !== "patch" || where === null) return null;
    const result = parsePatch(current.patch);
    highlightRows(where, result.rows);
    return result;
  });
  const lines = computed(() => (parsed()?.rows ?? []) as UnifiedRow[]);
  const sideBySide = computed(() => splitRows(lines()));

  // Read the diff pages until the selected file's row turns up: the rows come in the files' order, 25 to a page.
  effect(() => {
    const step = path() === null ? null : diffStep(diff(), entry() !== undefined, ctx.canRead());
    if (step) untracked(() => void (step === "show" ? ctx.show("diff") : ctx.more("diff")));
  });

  // A filter looks at every file, so it reads the pages that are left (at most the 200 rows of §5.6.2).
  effect(() => {
    const view = files();
    if (filter().trim() && view.more && !view.loading && !view.error && ctx.canRead()) untracked(() => void ctx.more("files"));
  });

  const select = (next: string | null) => {
    if (next !== null) remembered.set(next);
  };
  // Between files with the arrow keys (or j and k), unless a field is being typed in.
  const step = (delta: number) => select(stepFile(rows(), path(), delta));
  keymap.bind({ down: () => step(1), up: () => step(-1), j: () => step(1), k: () => step(-1) }, { when: "notEditing" });
  const choose = (next: CodeMode) => {
    // Side by side needs the width: in a narrow view the file list steps aside (the header's button brings it back), and returns with 统一.
    mode.set(next);
    showList.set(listAfterMode(next, width()));
  };
  const title = () => {
    const current = file();
    if (!current) return "";
    const own = showList() ? current.path : current.name;
    return current.previousPath ? `${current.previousPath} → ${own}` : own;
  };

  return (
    <View testID="pr-code" class="min-h-0 flex-1 flex-row" onLayout={({ bounds }) => width.set(bounds.size.width)}>
      <If when={files().loaded && !files().items.length}>
        <View testID="pr-code:empty" class="min-h-0 flex-1 items-center justify-center gap-2.5 px-10 py-5">
          <View class="h-11 w-11 items-center justify-center rounded-full bg-fill"><Icon name="diff" size={20} color={ink.subtitle} /></View>
          <Text class="text-center text-base font-medium text-title">没有文件变更</Text>
        </View>
      </If>
      <If when={!files().loaded || files().items.length > 0}>
        <If when={showList()}>
          <View testID="pr-code:files" class="shrink-0 border-r border-hairline bg-fill-weak"
            style={{ width: width() > 0 && width() < 600 ? Math.max(120, Math.min(200, Math.round(width() * 0.38))) : 280 }}>
            <View class="m-2.5 h-[34px] flex-row items-center gap-1.5 rounded-lg border border-hairline bg-surface px-2.5">
              <Glyph name="filter" size={13} color={ink.description} />
              <Input testID="pr-code:filter" accessibilityLabel="筛选文件" placeholder="筛选文件" autoCorrect={false} value={filter()}
                onChange={({ value }) => filter.set(value)} class="min-w-0 flex-1 text-[13px] text-body placeholder:text-description" />
            </View>
            <View testID="pr-code:file-list" class="min-h-0 flex-1">
              <List class="min-h-0 flex-1" each={rows()} estimatedItemSize={33} keyExtractor={(row) => row.path}
                contentStyle={{ paddingLeft: 6, paddingRight: 6, paddingBottom: 8 }}
                footer={
                  <View class="px-2">
                    <If when={filter() && files().loaded && !rows().length}>
                      <Text testID="pr-code:no-match" class="py-2 text-[13px] text-description">没有匹配的文件</Text>
                    </If>
                    <SectionState ctx={ctx} section="files" testID="pr-code:files-state" />
                    <If when={files().more}>
                      <View role="button" testID="pr-code:files:more" accessibilityLabel="显示更多" onPress={() => void ctx.more("files")}
                        class="my-1 h-8 items-center justify-center self-start rounded-full bg-fill px-3.5 active:bg-fill-medium">
                        <Text class="text-sm font-medium text-title">{files().loading ? "正在读取…" : "显示更多"}</Text>
                      </View>
                    </If>
                    <If when={files().truncated && !files().more}>
                      <LinkLine testID="pr-code:files:truncated" text={`文件太多，只显示了前 ${files().items.length} 个，在 GitHub 查看`} url={filesUrl(ctx.target)} />
                    </If>
                  </View>
                }>
                {(row) => <FileItem row={row} selected={() => row().path === path()} onSelect={() => select(row().path)} />}
              </List>
            </View>
          </View>
        </If>
        <View ref={measured("desk:pr-code-diff")} testID="pr-code:diff" class="min-w-0 flex-1">
          <If when={file()} else={<DiffSkeleton />}>
            {(current) => (
              <>
                <View class="min-h-11 flex-row flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline px-3 py-1.5">
                  <If when={!showList()}>
                    <View role="button" testID="pr-code:list-toggle" accessibilityLabel="文件列表" onPress={() => showList.set(true)}
                      class="h-7 w-7 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill">
                      <Icon name="panelLeft" size={15} color={ink.subtitle} />
                    </View>
                  </If>
                  <View selectable testID="pr-code:path" class="min-w-0 shrink">
                    <Text class="font-mono text-[13px] text-title">{title()}</Text>
                  </View>
                  <Text class="shrink-0 font-mono text-xs font-semibold text-success-fg">{`+${current().additions}`}</Text>
                  <Text class="shrink-0 font-mono text-xs font-semibold text-danger">{`−${current().deletions}`}</Text>
                  <View class="flex-1" />
                  <Tabs class="h-7 shrink-0 flex-row items-center gap-0.5 rounded-full border border-hairline bg-fill-weak p-0.5">
                    <Each of={MODES as CodeMode[]} key={(item) => item}>
                      {(item) => (
                        <Tab testID={`pr-code:mode:${item()}`} accessibilityLabel={MODE_LABEL[item()]} selected={mode() === item()}
                          onPress={() => choose(item())}
                          class="h-6 shrink-0 items-center justify-center rounded-full px-2.5"
                          classList={{ "border border-hairline bg-surface shadow-xs": mode() === item() }}>
                          <Text class="text-[13px] font-medium" classList={{ "text-title": mode() === item(), "text-description": mode() !== item() }}>{MODE_LABEL[item()]}</Text>
                        </Tab>
                      )}
                    </Each>
                  </Tabs>
                  <View ref={measured("desk:pr-code-copy")} class="shrink-0"><CopyButton iconOnly text={current().path} testID="pr-code:copy-path" /></View>
                </View>
                <Body body={body} parsed={parsed} mode={mode} lines={lines} sideBySide={sideBySide} ctx={ctx} file={current} />
              </>
            )}
          </If>
        </View>
      </If>
    </View>
  );
}

function Body(props: {
  body: () => CodeBody;
  parsed: () => { capped: boolean } | null;
  mode: () => CodeMode;
  lines: () => UnifiedRow[];
  sideBySide: () => SplitRow[];
  ctx: PrViewProps["ctx"];
  file: () => FileRow;
}) {
  const { ctx } = props;
  const kind = () => props.body().kind;
  const link = () => filesUrl(ctx.target);
  return (
    <>
      <If when={kind() === "loading"}><DiffSkeleton /></If>
      <If when={kind() === "error"}>
        <View testID="pr-code:error" class="flex-row flex-wrap items-center gap-2 px-4 py-4">
          <Text class="min-w-0 shrink text-[13px] text-description">无法读取这个文件的差异</Text>
          <View role="button" testID="pr-code:retry" accessibilityLabel="重试" onPress={() => void ctx.retry("diff")}
            class="h-7 shrink-0 items-center justify-center rounded-full bg-fill px-3 active:bg-fill-medium">
            <Text class="text-[13px] font-medium text-title">重试</Text>
          </View>
        </View>
      </If>
      <If when={kind() === "uncached"}><Message testID="pr-code:uncached" text={BODY_COPY.uncached} /></If>
      <If when={kind() === "binary"}><Message testID="pr-code:binary" text={BODY_COPY.binary} /></If>
      <If when={kind() === "empty"}>
        <Message testID="pr-code:no-changes"
          text={(props.body() as Extract<CodeBody, { kind: "empty" }>).renamed ? BODY_COPY.emptyRenamed : BODY_COPY.empty} />
      </If>
      <If when={kind() === "unavailable"}>
        <Message testID="pr-code:unavailable" text={BODY_COPY.unavailable}>
          <LinkLine testID="pr-code:github" text="在 GitHub 查看" url={link()} />
        </Message>
      </If>
      <If when={kind() === "too_large"}>
        <View testID="pr-code:too-large" class="items-start px-4 py-4">
          <LinkLine testID="pr-code:github" text={BODY_COPY.too_large} url={link()} />
        </View>
      </If>
      <If when={kind() === "patch"}>
        <View selectable class="min-h-0 flex-1">
          <If when={props.mode() === "unified"} else={
            <List testID="pr-code:split-lines" class="min-h-0 flex-1" each={props.sideBySide()} estimatedItemSize={DIFF_LINE_HEIGHT}
              keyExtractor={(row) => row.key}
              footer={<Capped capped={() => props.parsed()?.capped === true} url={link()} />}>
              {(row) => <SplitRowView row={row} />}
            </List>
          }>
            <List testID="pr-code:lines" class="min-h-0 flex-1" each={props.lines()} estimatedItemSize={DIFF_LINE_HEIGHT}
              keyExtractor={(row) => row.key}
              footer={<Capped capped={() => props.parsed()?.capped === true} url={link()} />}>
              {(row) => <UnifiedRowView row={row} />}
            </List>
          </If>
        </View>
      </If>
    </>
  );
}

function Capped(props: { capped: () => boolean; url: string }) {
  return (
    <View class="px-4 pb-3 pt-2">
      <If when={props.capped()}>
        <LinkLine testID="pr-code:capped" text={`${BODY_COPY.capped}，在 GitHub 查看`} url={props.url} />
      </If>
    </View>
  );
}
