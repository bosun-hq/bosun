import { cleanup, computed, effect, Image, type InputRef, platform, Scroll, signal, Text, untracked, View } from "nsh";
import { Input, TextView } from "nsh/base";
import { localUrl } from "../data/attachments";
import { changedFileStatus, type FileStatus } from "../data/file-status";
import { previewLines, releasePreview, searchFiles, type FileMatch, type FileNode, type FilePreview, type FilePreviewSource } from "../data/files";
import type { ProjectFileViewState, ResourceBadge } from "../data/resource-preview";
import type { ThreadId } from "../data/types";
import type { Store } from "../store";
import { CodeText, PlainCodeBlock } from "./Code";
import { openExternalLink, openMessageLink } from "./links";
import { Button, Icon, IconButton, ink, Spinner } from "./kit";
import { formatBytes } from "./media/model";
import { SafeMarkdown } from "./SafeMarkdown";
import { compositionTracker } from "./ime";
import { bindShortcut } from "./shortcuts";

type TreeRow = { node: FileNode; depth: number };
type Selection = {
  path: string;
  line?: number;
  state: ProjectFileViewState;
  ownedPreview?: FilePreview;
};

const statusLabel: Record<FileStatus, string> = { M: "已修改", A: "新建" };

function visibleTree(nodes: FileNode[], open: ReadonlySet<string>, depth = 0): TreeRow[] {
  return nodes.flatMap((node) => [
    { node, depth },
    ...(node.kind === "directory" && open.has(node.path) ? visibleTree(node.children, open, depth + 1) : []),
  ]);
}

function Preview(props: {
  store: Store;
  thread: ThreadId;
  path: () => string;
  state: () => Extract<ProjectFileViewState, { phase: "ready" }>;
  line?: number;
  onSave?: () => void;
  saveLabel?: () => string;
}) {
  const file = () => props.state().preview;
  const text = () => {
    const f = file();
    return f.kind === "text" ? f : undefined;
  };
  const raster = () => {
    const f = file();
    return f.kind === "raster" ? f.image : undefined;
  };
  const pdf = () => {
    const f = file();
    return f.kind === "pdf-raster" ? f : undefined;
  };
  const baseDir = () => {
    const p = props.path();
    const slash = p.lastIndexOf("/");
    return slash > 0 ? p.slice(0, slash) : undefined;
  };
  const lines = computed(() => text()?.format === "code" ? previewLines(text()!.text, text()!.lines) : []);
  // Wide enough for the last line number (3 digits at least), so the code column never moves.
  const gutter = () => Math.max(3, String(lines().length).length) * 8;
  const openRasterLightbox = () => {
    const img = raster();
    const ready = props.state();
    if (!img) return;
    const sum = props.store.summary();
    const machine = sum ? props.store.machine(sum.location.machineId)?.name : undefined;
    const name = props.path().split("/").at(-1) ?? props.path();
    const f = file();
    const width = ready.width ?? (f.kind === "raster" ? f.width : undefined) ?? 1;
    const height = ready.height ?? (f.kind === "raster" ? f.height : undefined) ?? 1;
    props.store.openLightbox(`file:${props.thread}:${props.path()}`, [{
      id: `project:${props.path()}`,
      name,
      width,
      height,
      bytes: ready.bytes ?? img.bytes,
      local: img,
      machine,
      badge: ready.badge,
      projectPath: props.path(),
    }], 0);
  };
  return (
    <Scroll testID="file-preview" class="min-h-0 flex-1">
      <If when={props.state().note && file().kind !== "binary"}>
        <Text testID="file-preview-note" class="border-b border-hairline bg-fill-weak px-3 py-1.5 text-xs text-description">
          {props.state().note}
        </Text>
      </If>
      <If when={text()}>
        {(content) => (
          <>
            <If when={content().truncated}><Text class="px-3 py-2 text-xs text-description">预览已截断</Text></If>
            <If when={content().format === "markdown"} else={
              <View class="py-2" selectable>
                <Each of={lines()} key="index">
                  {(spans, i) => (
                    <View
                      testID={props.line === i() + 1 ? `file-line-highlight:${i() + 1}` : undefined}
                      class="flex-row gap-3 pl-3"
                      classList={{ "bg-success-bg": props.line === i() + 1 }}
                      ref={props.line === i() + 1 ? (view) => view.reveal({ animated: false }) : undefined}
                    >
                      <Text class="shrink-0 text-right font-mono text-xs leading-[22px] text-description" style={{ width: gutter() }}>{String(i() + 1)}</Text>
                      <CodeText spans={spans()} />
                    </View>
                  )}
                </Each>
              </View>
            }>
              <View class="p-3">
                <If
                  when={!!props.store.source.readProjectBlob}
                  else={
                    <TextView
                      markdown={content().text}
                      options={{ html: false }}
                      links="report"
                      renderImage={(image) => <Text testID="markdown-image-placeholder" class="text-sm text-description">{image.alt || "图片"}</Text>}
                      selectable
                      classes={{ root: "text-sm text-body" }}
                      renderCodeBlock={PlainCodeBlock}
                      onLinkPress={({ url }) => openExternalLink(url)}
                    />
                  }
                >
                  <SafeMarkdown
                    pullRequests={props.store}
                    scope={`file:${props.thread}:${props.path()}`}
                    baseDir={baseDir()}
                    markdown={content().text}
                    selectable
                    classes={{ root: "text-sm text-body" }}
                    renderCodeBlock={PlainCodeBlock}
                    onLinkPress={({ url }) => openMessageLink(props.store, url)}
                  />
                </If>
              </View>
            </If>
          </>
        )}
      </If>
      <If when={raster() ? localUrl(raster()) : null}>
        {(local) => (
          <View
            role="button"
            accessible
            testID="file-preview-open-lightbox"
            accessibilityLabel={`查看大图 ${props.path()}`}
            onPress={openRasterLightbox}
            class="p-2"
          >
            <Image testID="preview-image:0" src={local()} style={{ objectFit: "contain" }} class="h-[280px] w-full" />
          </View>
        )}
      </If>
      <If when={pdf()}>
        {(content) => (
          <View class="gap-2 py-2">
            <If when={content().truncated}><Text class="px-3 text-xs text-description">仅预览前 {content().pages.length} 页</Text></If>
            <Each of={content().pages} key="index">
              {(page, i) => (
                <If when={localUrl(page().image)}>
                  {(local) => <Image testID={`preview-image:${i()}`} src={local()} class="w-full"
                    style={{ objectFit: "contain", aspectRatio: page().width / page().height, maxHeight: 640 }} />}
                </If>
              )}
            </Each>
          </View>
        )}
      </If>
      <If when={file().kind === "binary"}>
        <View testID="file-preview-binary" class="items-start gap-2.5 p-4">
          <Text class="text-sm font-medium text-title">{props.path().split("/").at(-1) ?? props.path()}</Text>
          <Text class="text-xs text-description">
            {[
              props.state().bytes !== undefined ? formatBytes(props.state().bytes!) : "",
              props.state().mime || "",
            ].filter(Boolean).join(" · ")}
          </Text>
          <Text class="text-sm text-subtitle">
            {props.state().note ?? "此文件类型不支持内嵌预览"}
          </Text>
          <If when={props.state().saveable && props.store.canSaveBytes && props.onSave}>
            <Button
              testID="file-preview-save"
              compact
              variant="secondary"
              label={props.saveLabel?.() || "保存到本机"}
              onPress={props.onSave!}
            />
          </If>
        </View>
      </If>
    </Scroll>
  );
}

/** The files tab of the right panel (Desktop-Panels figure 5) and mobile Files sheet: the tree beside the file.
 * `path` and `line` name the file a link asked for; a new value shows that file. */
export function FilePanel(props: { store: Store; thread: ThreadId; path?: () => string | undefined; line?: () => number | undefined }) {
  const { source } = props.store;
  const previews: FilePreviewSource = source;
  const tree = signal<FileNode[]>([]);
  const treeStatus = signal("正在加载文件…");
  const connection = signal(source.connection());
  const treeFailed = signal(false);
  const expanded = signal<ReadonlySet<string>>(new Set());
  const query = signal("");
  // Search is not part of the desktop board's chrome: ⌘⇧F opens it (⌘F is the thread's find). A phone has no keyboard
  // for it, so the field stays there.
  const searchOpen = signal(!platform.desktop);
  let searchInput: InputRef | undefined;
  const matches = signal<FileMatch[]>([]);
  const searchStatus = signal("");
  const selection = signal<Selection | null>(null);
  const editorStatus = signal("");
  const saveStatus = signal("");
  const panelWidth = signal(0);
  let activeRead: AbortController | undefined;
  let treeRead: AbortController | undefined;
  let unregisterOfflineRetry: (() => void) | undefined;
  let saveStatusTimer: ReturnType<typeof setTimeout> | undefined;
  let saving = false;
  const autoRetried = new Set<string>();
  let treeLoaded = false;
  const thread = props.thread;
  const changed = computed(() => {
    const store = props.store;
    if (store.loadedId() !== thread) return new Map<string, FileStatus>();
    const summary = store.summary();
    return changedFileStatus(store.items(), summary?.id === thread ? summary.location.path : "",
      { older: store.hasOlder(), newer: store.hasNewer() });
  });

  const canOpenInEditor = () => {
    if (!platform.desktop || !props.store.editors?.visible) return false;
    const summary = props.store.summary();
    if (!summary || summary.id !== thread) return false;
    return !!props.store.machine(summary.location.machineId);
  };

  const loadTree = () => {
    treeRead?.abort();
    const read = treeRead = new AbortController();
    treeFailed.set(false);
    treeStatus.set("正在加载文件…");
    void previews.listFiles(thread, read.signal).then((nodes) => {
      if (read.signal.aborted) return;
      treeLoaded = true;
      tree.set(nodes);
      treeStatus.set(nodes.length ? "" : "没有文件");
      if (query().trim()) search(query());
    }, () => {
      if (read.signal.aborted) return;
      treeFailed.set(true);
      const sum = props.store.summary();
      const machine = sum ? props.store.machine(sum.location.machineId) : undefined;
      treeStatus.set(machine && !machine.online ? `${machine.name} 离线，上线后可查看文件` : "文件列表加载失败");
    });
  };

  // Filename search over the loaded tree. Content search exists only as a source capability (`source.searchFiles`): live it
  // costs one framed file read per file, so the panel does not offer it.
  const search = (value: string) => {
    query.set(value);
    matches.set([]);
    if (!value.trim()) {
      searchStatus.set("");
      return;
    }
    const results = searchFiles(tree(), () => undefined, value, "names");
    matches.set(results);
    searchStatus.set(results.length ? "" : "没有匹配的文件");
  };

  const closePreview = () => {
    activeRead?.abort();
    unregisterOfflineRetry?.();
    unregisterOfflineRetry = undefined;
    clearTimeout(saveStatusTimer);
    releasePreview(selection()?.ownedPreview);
    selection.set(null);
    saveStatus.set("");
  };
  const unsubscribe = source.subscribe(event => {
    if (event.type !== "connection") return;
    connection.set(event.state);
    if (event.state === "connected" && !treeLoaded && treeFailed()) loadTree();
    if (event.state === "needs_recovery") {
      treeRead?.abort();
      treeLoaded = false;
      tree.set([]);
      treeFailed.set(true);
      treeStatus.set("文件列表不可用");
      search(query());
      closePreview();
    }
  });
  cleanup(() => {
    unsubscribe();
    treeRead?.abort();
    activeRead?.abort();
    unregisterOfflineRetry?.();
    clearTimeout(saveStatusTimer);
    releasePreview(selection()?.ownedPreview);
  });
  loadTree();

  const show = (path: string, line?: number, isAutoRetry = false) => {
    closePreview();
    const retryKey = `file-panel:${thread}:${path}`;
    if (!isAutoRetry) autoRetried.delete(retryKey);
    const read = activeRead = new AbortController();
    editorStatus.set("");
    saveStatus.set("");
    const sum = props.store.summary();
    const machineId = sum?.location.machineId ?? "";
    const machineName = machineId ? props.store.machineLabel(machineId) : "目标机器";
    const name = path.split("/").at(-1) ?? path;
    selection.set({ path, line, state: { phase: "loading", progress: 0, text: "读取中…" } });
    const ownedOf = (st: ProjectFileViewState): FilePreview | undefined =>
      st.phase === "ready" && (st.ownedPreview || st.preview.kind === "pdf-raster") ? st.preview : undefined;
    void props.store.resources.loadProjectFile(
      { kind: "project", threadId: thread, machineId, machineName, path, name },
      {
        signal: read.signal,
        onState: (state) => {
          if (read.signal.aborted) return;
          const owned = ownedOf(state);
          selection.set({ path, line, state, ...(owned && { ownedPreview: owned }) });
        },
      },
    ).then((finalState) => {
      const owned = ownedOf(finalState);
      if (read.signal.aborted) {
        if (owned) releasePreview(owned);
        return;
      }
      selection.set({ path, line, state: finalState, ...(owned && { ownedPreview: owned }) });
      if (finalState.phase === "ready") {
        autoRetried.delete(retryKey);
      } else if (finalState.phase === "error" && finalState.autoRetryOnOnline && machineId && !autoRetried.has(retryKey)) {
        unregisterOfflineRetry = props.store.resources.registerOfflineRetry(machineId, retryKey, () => {
          autoRetried.add(retryKey);
          show(path, line, true);
        });
      }
    });
  };

  effect(() => {
    const path = props.path?.();
    const line = props.line?.();
    if (path) untracked(() => show(path, line));
  });

  /** Opens in an editor via `store.editors` (this computer through the local bosund, other machines over SSH), not
   * `source.openFileInEditor`, which on a live thread only answers why it cannot start one. Falls back to the in-app viewer. */
  const openEditor = (path: string, line?: number) => {
    const sum = props.store.summary();
    const machine = sum ? props.store.machine(sum.location.machineId) : undefined;
    if (platform.desktop && props.store.editors?.visible && sum && machine) {
      void props.store.editors.open({ location: sum.location, machine, file: { path, ...(line !== undefined && { line }) } }).then(
        () => editorStatus.set(""),
        () => show(path, line),
      );
      return;
    }
    show(path, line);
  };

  const flashSaveStatus = (text: string) => {
    clearTimeout(saveStatusTimer);
    saveStatus.set(text);
    if (text === "已保存" || text === "保存失败") {
      saveStatusTimer = setTimeout(() => saveStatus.set(""), 1800);
    }
  };

  const saveSelected = async () => {
    const sel = selection();
    if (!sel || !props.store.canSaveBytes || saving) return;
    saving = true;
    const path = sel.path;
    const st = sel.state;
    const name = path.split("/").at(-1) ?? path;
    flashSaveStatus("正在保存…");
    try {
      let bytes: Uint8Array | undefined = st.phase === "ready" ? st.rawBytes : st.phase === "error" ? st.rawBytes : undefined;
      if (!bytes) {
        const sum = props.store.summary();
        const machineId = sum?.location.machineId ?? "";
        const machineName = machineId ? props.store.machineLabel(machineId) : "目标机器";
        const loaded = await props.store.resources.readResourceBytes({
          kind: "project", threadId: thread, machineId, machineName, path, name,
        });
        bytes = loaded.bytes;
      }
      if (selection()?.path !== path) return;
      const outcome = await props.store.saveBytes(name, bytes);
      if (selection()?.path !== path) return;
      flashSaveStatus(outcome === "saved" ? "已保存" : outcome === "cancelled" ? "" : "保存失败");
    } catch {
      if (selection()?.path === path) flashSaveStatus("保存失败");
    } finally {
      saving = false;
    }
  };

  const composition = compositionTracker();
  const closeSearch = () => {
    search("");
    searchOpen.set(false);
  };
  if (platform.desktop) {
    bindShortcut("file-search", () => {
      if (props.store.chatSettingsOpen()) return;
      if (searchOpen()) searchInput?.focus();
      else searchOpen.set(true);
    });
    effect(() => {
      if (searchOpen()) return bindShortcut("dismiss", () => { if (!props.store.chatSettingsOpen()) closeSearch(); });
    });
  }
  const toggle = (path: string) => expanded.update((previous) => {
    const next = new Set(previous);
    if (!next.delete(path)) next.add(path);
    return next;
  });

  const treeWidth = () => {
    const w = panelWidth();
    return selection() && w > 0 && w < 480 ? Math.max(128, Math.round(w * 0.42)) : 212;
  };

  const badgeOf = (sel: Selection): ResourceBadge | undefined =>
    sel.state.phase === "ready" ? sel.state.badge : undefined;

  return (
    <View testID="files-panel" class={`min-h-0 flex-1 ${platform.desktop ? "flex-row" : ""}`}
      onLayout={({ bounds }) => panelWidth.set(bounds.size.width)}>
      <View class={platform.desktop ? "shrink-0 px-1.5 pb-2 pt-2" : "flex-1 gap-2 px-3 pb-3"}
        style={platform.desktop ? { width: treeWidth() } : undefined}>
      <If when={searchOpen()}>
        <View class={`gap-2 ${platform.desktop ? "px-1.5 pb-2" : ""}`}>
          <View class="flex-row items-center gap-1">
            <Input testID="file-search" accessibilityLabel="按文件名搜索" placeholder="按文件名搜索" value={query()} onChange={({ value }) => search(value)}
              onCompositionChange={({ composing }) => composition(composing)} onBlur={() => composition(false)}
              ref={(ref) => { searchInput = ref; }} autoFocus={platform.desktop}
              class={`${platform.desktop ? "h-8 text-sm" : "h-11 text-base"} min-w-0 flex-1 rounded-lg border border-hairline px-2.5 text-body`} />
            <If when={platform.desktop}><View class="shrink-0"><IconButton testID="file-search-close" icon="x" label="关闭搜索" onPress={closeSearch} /></View></If>
          </View>
        </View>
      </If>
      <Scroll class="min-h-0" style={{ flex: !platform.desktop && selection() ? undefined : 1, maxHeight: !platform.desktop && selection() ? 200 : undefined }}>
        <If when={query().trim()} else={
          <>
            <If when={treeStatus()}>{(status) => <Text class="p-2 text-xs text-description">{status()}</Text>}</If>
            <If when={treeFailed() && connection() === "connected"}>
              <Button label="重试文件列表" compact variant="secondary" onPress={loadTree} />
            </If>
            <Each of={visibleTree(tree(), expanded())} key={(row) => row.node.path}>
              {(row) => (
                <View role="button" testID={`file-node:${row().node.path}`} class={`${platform.desktop ? "min-h-[29px]" : "min-h-[44px]"} flex-row items-center gap-2 rounded-lg pr-2 active:bg-fill`}
                  classList={{ "bg-fill": selection()?.path === row().node.path }}
                  accessibilityState={row().node.kind === "directory" ? { expanded: expanded().has(row().node.path) } : undefined}
                  style={{ paddingLeft: 10 + Math.min(row().depth, 6) * 14 }}
                  onPress={(event) => {
                    const node = row().node;
                    if (node.kind === "directory") toggle(node.path);
                    else if (platform.os === "macos" && event.modifiers.platform && canOpenInEditor()) openEditor(node.path);
                    else show(node.path);
                  }}>
                  <View class="shrink-0"><Icon name={row().node.kind === "directory" ? "folder" : "file"} size={14} color={ink.description} /></View>
                  <Text class="min-w-0 flex-1 truncate text-sm text-body">{row().node.name}</Text>
                  <If when={row().node.kind === "file" ? changed().get(row().node.path) : undefined}>
                    {(status) => (
                      <Text testID={`file-status:${status()}:${row().node.path}`} accessibilityLabel={statusLabel[status()]}
                        class={`shrink-0 font-mono text-[11px] font-semibold ${status() === "M" ? "text-warning-fg" : "text-success-fg"}`}>{status()}</Text>
                    )}
                  </If>
                </View>
              )}
            </Each>
          </>
        }>
          <If when={searchStatus()}>{(status) => <Text class="p-2 text-xs text-description">{status()}</Text>}</If>
          <Each of={matches()} key={(match) => `${match.path}:${match.line ?? ""}`}>
            {(match) => (
              <View role="button" testID={`file-match:${match().path}:${match().line ?? "name"}`} class={`${platform.desktop ? "py-1" : "min-h-[44px] justify-center py-2"} rounded-md px-2 active:bg-fill`}
                onPress={(event) => {
                  if (platform.os === "macos" && event.modifiers.platform && canOpenInEditor()) openEditor(match().path, match().line);
                  else show(match().path, match().line);
                }}>
                <Text class="truncate font-mono text-xs text-title">{`${match().path}${match().line ? `:${match().line}` : ""}`}</Text>
                <If when={match().excerpt}>{(excerpt) => <Text class="truncate text-xs text-description">{excerpt()}</Text>}</If>
              </View>
            )}
          </Each>
        </If>
      </Scroll>
      <If when={editorStatus()}>{(status) => <Text testID="file-editor-status" class="text-xs text-description">{status()}</Text>}</If>
      </View>
      <If when={selection()}>
        {(chosen) => (
          <View class={`min-h-0 min-w-0 flex-1 border-hairline ${platform.desktop ? "border-l" : "border-t"}`}>
            <View class={`${platform.desktop ? "min-h-9 py-1.5" : "min-h-[44px] py-1.5"} flex-row items-center gap-1.5 border-b border-hairline pl-3 pr-1`}>
              <Text testID="file-preview-title" class="min-w-0 flex-1 truncate font-mono text-xs leading-4 text-subtitle">{chosen().path}</Text>
              <If when={badgeOf(chosen())}>
                {(badge) => (
                  <View testID="file-preview-badge" class="shrink-0 rounded-full bg-fill px-2 py-0.5">
                    <Text class="text-[11px] text-description">{badge()}</Text>
                  </View>
                )}
              </If>
              <If when={saveStatus() && !(chosen().state.phase === "ready" && (chosen().state as Extract<ProjectFileViewState, { phase: "ready" }>).preview.kind === "binary") && chosen().state.phase !== "error"}>
                <Text testID="file-preview-save-status" class="shrink-0 text-xs text-description">{saveStatus()}</Text>
              </If>
              <If when={chosen().state.phase === "ready" && (chosen().state as Extract<ProjectFileViewState, { phase: "ready" }>).saveable && props.store.canSaveBytes}>
                <View class="shrink-0"><IconButton testID="file-preview-download" icon="download" label={saveStatus() || "保存"} onPress={() => void saveSelected()} /></View>
              </If>
              <If when={canOpenInEditor()}>
                <View class="shrink-0"><IconButton testID="file-open-editor" icon="edit" label="在编辑器中打开" onPress={() => openEditor(chosen().path, chosen().line)} /></View>
              </If>
              <View class="shrink-0"><IconButton icon="x" label="关闭预览" onPress={closePreview} /></View>
            </View>
            <If when={chosen().state.phase === "ready" ? (chosen().state as Extract<ProjectFileViewState, { phase: "ready" }>) : null}>
              {(ready) => (
                <Preview
                  store={props.store}
                  thread={thread}
                  path={() => chosen().path}
                  state={ready}
                  line={chosen().line}
                  onSave={() => void saveSelected()}
                  saveLabel={saveStatus}
                />
              )}
            </If>
            <If when={chosen().state.phase === "queued" || chosen().state.phase === "loading"}>
              <View testID="file-preview-loading" class="flex-1 items-center justify-center gap-2 p-6">
                <Spinner size={18} />
                <Text class="text-xs text-description">
                  {chosen().state.phase === "queued"
                    ? (chosen().state as Extract<ProjectFileViewState, { phase: "queued" }>).text
                    : (chosen().state as Extract<ProjectFileViewState, { phase: "loading" }>).text}
                </Text>
              </View>
            </If>
            <If when={chosen().state.phase === "error" ? (chosen().state as Extract<ProjectFileViewState, { phase: "error" }>) : null}>
              {(err) => (
                <View testID="file-preview-error" class="flex-1 items-center justify-center gap-2.5 p-6">
                  <Icon name="alert" size={18} color={ink.description} />
                  <Text class="text-center text-sm text-subtitle">{err().message}</Text>
                  <View class="flex-row items-center gap-2">
                    <If when={err().retryable}>
                      <Button testID="file-preview-retry" compact variant="secondary" label="重试" onPress={() => show(chosen().path, chosen().line)} />
                    </If>
                    <If when={err().saveable && props.store.canSaveBytes}>
                      <Button testID="file-preview-save" compact variant="secondary" label={saveStatus() || "保存到本机"} onPress={() => void saveSelected()} />
                    </If>
                  </View>
                </View>
              )}
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
