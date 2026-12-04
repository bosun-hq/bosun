// Shared desktop right-panel and mobile viewer for internal E2E encrypted Artifacts.
// Renders markdown/text natively (TextView / monospace lines) and html/site inside a single
// sandboxed <WebView incognito> backed by ext/artifact-host + ArtifactBridge + live theme sync.
import {
  cleanup,
  colorScheme,
  computed,
  effect,
  Scroll,
  signal,
  Text,
  token,
  untracked,
  View,
  WebView,
  type JSX,
  type WebViewProps,
  type WebViewRef,
} from "nsh";
import { Popover, TextView } from "nsh/base";
import {
  allowsArtifactNavigation,
  ArtifactBridge,
  buildArtifactThemeCss,
  formatArtifactBytes,
  type ArtifactReplyStatus,
  type ArtifactThemeTokens,
} from "../data/artifacts";
import type { ArtifactItem, ThreadId } from "../data/types";
import type { Store } from "../store";
import { artifactIcon, artifactKindLabel } from "./cards/ArtifactCard";
import { PlainCodeBlock } from "./Code";
import { Button, Dot, Icon, IconButton, ink, Spinner } from "./kit";
import { openExternalLink } from "./links";
import { Bullets, DangerButton, Glyph, Modal } from "./settings/AccountPage";
import { createArtifactPublishing, PublishDialog } from "./ArtifactPublish";
import { publishOffered } from "../data/publish-flow";

type LoadedState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "text"; text: string }
  | {
      kind: "web";
      sessionId: number;
      origin: string;
      shellUrl: string;
      bridge: ArtifactBridge;
      sourceText?: string;
    }
  | { kind: "host_unavailable"; sourceText?: string };

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const MAX_SOURCE_LINES = 4_000;

function currentThemeTokens(): ArtifactThemeTokens {
  return {
    background: token("background"),
    surface: token("surface"),
    border: token("border"),
    textTitle: token("title"),
    textBody: token("body"),
    textSubtitle: token("subtitle"),
    textDescription: token("description"),
    primary: token("primary"),
    success: token("success"),
    warning: token("warning"),
    danger: token("danger"),
    info: token("info-fg"),
  };
}

function headerSummary(item: ArtifactItem): string {
  const parts: string[] = [artifactKindLabel(item.artifactKind), `v${item.version}`];
  if (item.artifactKind === "site" && item.files !== undefined) {
    parts.push(`${item.files} 个文件`);
  }
  const size = formatArtifactBytes(item.bytes);
  if (size) parts.push(size);
  return parts.join(" · ");
}

function SourceLines(props: { text: string }) {
  const parsed = computed(() => {
    const all = props.text.split(/\r?\n/);
    const truncated = all.length > MAX_SOURCE_LINES;
    return { lines: truncated ? all.slice(0, MAX_SOURCE_LINES) : all, truncated };
  });
  const gutter = () => Math.max(3, String(parsed().lines.length).length) * 8;
  return (
    <Scroll testID="artifact-source" class="min-h-0 flex-1">
      <If when={parsed().truncated}>
        <Text class="px-3.5 py-2 text-xs text-description">{`仅显示前 ${MAX_SOURCE_LINES} 行源码`}</Text>
      </If>
      <View class="py-2" selectable>
        <Each of={parsed().lines} key="index">
          {(line, idx) => (
            <View class="flex-row gap-3 px-3.5">
              <Text
                class="shrink-0 text-right font-mono text-xs leading-[22px] tabular-nums text-description"
                style={{ width: gutter() }}
              >
                {String(idx() + 1)}
              </Text>
              <Text class="min-w-0 flex-1 font-mono text-xs leading-[22px] text-code-fg">{line()}</Text>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

function DeleteArtifactDialog(props: {
  title: string;
  busy: () => boolean;
  error: () => string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      id="artifact-delete-dialog"
      title={`删除产物“${props.title}”？`}
      close={props.onCancel}
      height={260}
      dismissable={!props.busy()}
    >
      <Bullets lines={["删除后所有设备都将无法再打开此产物", "此操作无法撤销"]} />
      <If when={props.error()}>
        {(msg) => (
          <Text testID="artifact-delete-error" class="text-sm text-danger">
            {msg()}
          </Text>
        )}
      </If>
      <View class="mt-1.5 flex-row justify-end gap-2">
        <Button
          testID="artifact-delete-cancel"
          label="取消"
          variant="tertiary"
          onPress={props.onCancel}
          disabled={props.busy()}
        />
        <DangerButton
          id="artifact-delete-confirm"
          label="删除产物"
          text={props.busy() ? "正在删除…" : "删除产物"}
          busy={props.busy()}
          onPress={props.onConfirm}
        />
      </View>
    </Modal>
  );
}

function ArtifactLoadingView() {
  return (
    <View testID="artifact-loading" class="min-h-0 flex-1 items-center justify-center gap-2.5 px-6">
      <Spinner size={20} />
      <Text class="text-xs text-description">正在加载并校验产物…</Text>
    </View>
  );
}

function ArtifactMissingView() {
  return (
    <View testID="artifact-missing" class="min-h-0 flex-1 items-center justify-center gap-2 px-6 py-10">
      <View class="h-12 w-12 items-center justify-center rounded-2xl border border-hairline bg-surface shadow-xs">
        <Icon name="file" size={20} color={ink.description} />
      </View>
      <Text class="text-sm font-medium text-title">未找到此产物</Text>
      <Text class="text-center text-xs text-description">请从会话时间线重新打开。</Text>
    </View>
  );
}

function ArtifactDeletedView(props: { kind: () => ArtifactItem["artifactKind"] }) {
  return (
    <View testID="artifact-deleted" class="min-h-0 flex-1 items-center justify-center gap-2 px-6 py-10">
      <View class="h-12 w-12 items-center justify-center rounded-2xl border border-hairline bg-fill-weak">
        <Icon name={artifactIcon(props.kind())} size={20} color={ink.description} />
      </View>
      <Text class="text-sm font-medium text-title">此产物已删除</Text>
      <Text class="text-center text-xs text-description">删除后无法再查看内容。</Text>
    </View>
  );
}

function ArtifactErrorView(props: { message: () => string; onRetry: () => void }) {
  return (
    <View testID="artifact-error" class="min-h-0 flex-1 items-center justify-center gap-2.5 px-6 py-10">
      <View class="h-12 w-12 items-center justify-center rounded-2xl border border-danger-border bg-danger-bg">
        <Icon name="alert" size={20} color={ink.danger} />
      </View>
      <Text class="text-sm font-medium text-title">无法加载产物</Text>
      <Text class="max-w-[360px] text-center text-xs leading-5 text-description">{props.message()}</Text>
      <View class="pt-1">
        <Button testID="artifact-retry" label="重试" variant="secondary" compact onPress={props.onRetry} />
      </View>
    </View>
  );
}

function ArtifactHostUnavailableView(props: {
  kind: () => ArtifactItem["artifactKind"];
  hasSource: () => boolean;
  canExport: () => boolean;
  onShowSource: () => void;
  onExport: () => void;
}) {
  return (
    <View testID="artifact-host-unavailable" class="min-h-0 flex-1 items-center justify-center gap-2.5 px-6 py-10">
      <View class="h-12 w-12 items-center justify-center rounded-2xl border border-hairline bg-surface shadow-xs">
        <Icon name={artifactIcon(props.kind())} size={20} color={ink.description} />
      </View>
      <Text class="text-sm font-medium text-title">当前环境暂不支持交互预览</Text>
      <Text class="max-w-[360px] text-center text-xs leading-5 text-description">
        可查看源码或导出文件后在本地打开。
      </Text>
      <View class="flex-row items-center gap-2 pt-1">
        <If when={props.hasSource()}>
          <Button testID="artifact-fallback-source" label="查看源码" variant="secondary" compact onPress={props.onShowSource} />
        </If>
        <If when={props.canExport()}>
          <Button testID="artifact-fallback-export" label="导出文件" variant="secondary" compact onPress={props.onExport} />
        </If>
      </View>
    </View>
  );
}

function ArtifactToolbarActions(props: {
  mobile?: boolean;
  canToggleSource: () => boolean;
  showSource: () => boolean;
  isActive: () => boolean;
  canExport: () => boolean;
  canDelete: () => boolean;
  /** 发布网站 (desktop only): absent or false draws no button at all. */
  canPublish?: () => boolean;
  onPublish?: () => void;
  menuOpen: () => boolean;
  onMenuOpenChange: (open: boolean) => void;
  onToggleSource: () => void;
  onRefresh: () => void;
  onExport: () => void;
  onRequestDelete: () => void;
}) {
  const mobileBtnSize = props.mobile ? 40 : undefined;
  return (
    <View class="shrink-0 flex-row items-center gap-1">
      <If when={props.canPublish?.() && props.onPublish}>
        <Button testID="artifact-publish" label="发布网站" variant="tertiary" compact onPress={() => props.onPublish?.()} />
      </If>
      <If when={props.canToggleSource()}>
        <IconButton
          testID="artifact-toggle-source"
          icon={props.showSource() ? "eye" : "terminalPrompt"}
          label={props.showSource() ? "切换为渲染预览" : "查看源码"}
          toggle
          pressed={props.showSource()}
          size={mobileBtnSize}
          onPress={props.onToggleSource}
        />
      </If>
      <If when={props.isActive()}>
        <IconButton
          testID="artifact-refresh"
          icon="refresh"
          label="重新加载产物"
          size={props.mobile ? 40 : 28}
          quiet
          onPress={props.onRefresh}
        />
      </If>
      <If when={props.canExport() || props.canDelete()}>
        <Popover
          open={props.menuOpen()}
          onOpenChange={({ open }) => props.onMenuOpenChange(open)}
          placement="bottom"
          align="end"
          trigger={
            <View
              testID="artifact-more"
              role="button"
              accessibilityLabel="产物更多操作"
              desktop={{ windowDrag: false }}
              focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
              class={`items-center justify-center rounded-lg hover:bg-fill-weak active:bg-fill ${props.mobile ? "h-10 w-10" : "h-7 w-7"}`}
              classList={{ "bg-fill": props.menuOpen() }}
            >
              <Glyph name="more" size={16} tint="subtitle" />
            </View>
          }
          popupClass="w-[180px] gap-0.5 rounded-xl border border-hairline bg-popover p-1 shadow-md"
        >
          <If when={props.canExport()}>
            <View
              testID="artifact-export"
              role="button"
              accessibilityLabel="导出产物"
              onPress={props.onExport}
              focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
              class={`${props.mobile ? "min-h-11" : "h-8"} flex-row items-center gap-2 rounded-lg px-2.5 hover:bg-fill-weak active:bg-fill-weak`}
            >
              <Icon name="download" size={14} color={ink.subtitle} />
              <Text class="text-sm text-title">导出文件</Text>
            </View>
          </If>
          <If when={props.canDelete()}>
            <View
              testID="artifact-delete"
              role="button"
              accessibilityLabel="删除产物"
              onPress={props.onRequestDelete}
              focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
              class={`${props.mobile ? "min-h-11" : "h-8"} flex-row items-center gap-2 rounded-lg px-2.5 hover:bg-fill-weak active:bg-fill-weak`}
            >
              <Icon name="x" size={14} color={ink.danger} />
              <Text class="text-sm text-danger">删除产物</Text>
            </View>
          </If>
        </Popover>
      </If>
    </View>
  );
}

function ArtifactStatusBanners(props: {
  bannerDismissSize: number;
  replyStatus: () => ArtifactReplyStatus;
  storageNotice: () => string | null;
  exportNotice: () => string | null;
  navBlocked: () => boolean;
  onDismissReply: () => void;
  onDismissStorage: () => void;
  onDismissExport: () => void;
  onDismissNavBlocked: () => void;
}) {
  const sentStatus = () => {
    const st = props.replyStatus();
    return st.state === "sent" ? st : null;
  };
  const errorReplyStatus = () => {
    const st = props.replyStatus();
    return st.state === "error" ? st : null;
  };
  return (
    <>
      <If when={props.replyStatus().state !== "idle"}>
        <View testID="artifact-reply-status" class="flex-row items-center gap-2 border-b border-hairline bg-fill-weak px-3.5 py-2">
          <If when={props.replyStatus().state === "sending"}>
            <Spinner size={13} />
            <Text class="min-w-0 flex-1 text-xs text-body">正在发送回复至原会话…</Text>
          </If>
          <If when={sentStatus()}>
            {(st) => (
              <>
                <Dot color="bg-success" size={6} />
                <Text class="min-w-0 flex-1 text-xs text-body">
                  {st().disposition === "queued" ? "回复已加入会话队列" : "回复已送达会话"}
                </Text>
                <IconButton icon="x" label="关闭提示" size={props.bannerDismissSize} quiet onPress={props.onDismissReply} />
              </>
            )}
          </If>
          <If when={errorReplyStatus()}>
            {(st) => (
              <>
                <Dot color="bg-danger" size={6} />
                <Text class="min-w-0 flex-1 text-xs text-danger">{st().message}</Text>
                <IconButton icon="x" label="关闭提示" size={props.bannerDismissSize} quiet onPress={props.onDismissReply} />
              </>
            )}
          </If>
        </View>
      </If>

      <If when={props.storageNotice()}>
        {(msg) => (
          <View testID="artifact-storage-notice" class="flex-row items-center gap-2 border-b border-warning-border bg-warning-bg px-3.5 py-2">
            <Icon name="alert" size={14} color={ink.warningFg} />
            <Text class="min-w-0 flex-1 text-xs text-warning-fg">{msg()}</Text>
            <IconButton icon="x" label="关闭提示" size={props.bannerDismissSize} quiet onPress={props.onDismissStorage} />
          </View>
        )}
      </If>

      <If when={props.exportNotice()}>
        {(msg) => (
          <View testID="artifact-export-notice" class="flex-row items-center gap-2 border-b border-hairline bg-fill-weak px-3.5 py-2">
            <Text class="min-w-0 flex-1 text-xs text-subtitle">{msg()}</Text>
            <IconButton icon="x" label="关闭提示" size={props.bannerDismissSize} quiet onPress={props.onDismissExport} />
          </View>
        )}
      </If>

      <If when={props.navBlocked()}>
        <View testID="artifact-nav-blocked" class="flex-row items-center gap-2 border-b border-hairline bg-fill-weak px-3.5 py-2">
          <Text class="min-w-0 flex-1 text-xs text-description">已阻止离开此产物的页面跳转</Text>
          <IconButton icon="x" label="关闭提示" size={props.bannerDismissSize} quiet onPress={props.onDismissNavBlocked} />
        </View>
      </If>
    </>
  );
}

function ArtifactActiveBody(props: {
  cur: () => ArtifactItem;
  state: () => LoadedState;
  showSource: () => boolean;
  canExport: () => boolean;
  Web: (props: WebViewProps) => JSX.Element;
  onWebRef: (node: WebViewRef | undefined) => void;
  onGuardNavigation: (origin: string, url: string) => void;
  onWebLoad: (origin: string, url?: string) => void;
  onWebError: (code: string | undefined, sourceText: string | undefined) => void;
  onRefresh: () => void;
  onShowSource: () => void;
  onExport: () => void;
}) {
  const Web = props.Web;
  const webState = () => { const cur = props.state(); return cur.kind === "web" ? cur : null; };
  const textState = () => { const cur = props.state(); return cur.kind === "text" ? cur : null; };
  const errorState = () => { const cur = props.state(); return cur.kind === "error" ? cur : null; };
  const unavailableState = () => { const cur = props.state(); return cur.kind === "host_unavailable" ? cur : null; };
  return (
    <>
      <If when={props.state().kind === "loading"}>
        <ArtifactLoadingView />
      </If>

      <If when={errorState()}>
        {(err) => <ArtifactErrorView message={() => err().message} onRetry={props.onRefresh} />}
      </If>

      <If when={textState()}>
        {(doc) => (
          <If when={props.cur().artifactKind === "markdown" && !props.showSource()} else={<SourceLines text={doc().text} />}>
            <Scroll testID="artifact-markdown" class="min-h-0 flex-1" contentClass="p-4">
              <TextView
                markdown={doc().text}
                options={{ html: false }}
                links="report"
                renderImage={(image) => <Text class="text-xs text-description">{image.alt || "图片"}</Text>}
                selectable
                classes={{ root: "text-sm leading-6 text-body" }}
                renderCodeBlock={PlainCodeBlock}
                onLinkPress={({ url }) => openExternalLink(url)}
              />
            </Scroll>
          </If>
        )}
      </If>

      <If when={webState()}>
        {(live) => (
          <If
            when={props.showSource() ? live().sourceText : undefined}
            else={
              <Web
                ref={props.onWebRef}
                testID="artifact-webview"
                class="min-h-0 flex-1"
                src={live().shellUrl}
                incognito
                onMessage={(e) => void live().bridge.handleMessage(e.data)}
                onLoadStart={(e) => props.onGuardNavigation(live().origin, e.url)}
                onNavigationStateChange={(e) => props.onGuardNavigation(live().origin, e.url)}
                onLoad={(e) => props.onWebLoad(live().origin, e.url)}
                onError={(e) => props.onWebError(e.code, live().sourceText)}
              />
            }
          >
            {(src) => <SourceLines text={src()} />}
          </If>
        )}
      </If>

      <If when={unavailableState()}>
        {(fallback) => (
          <If
            when={props.showSource() ? fallback().sourceText : undefined}
            else={
              <ArtifactHostUnavailableView
                kind={() => props.cur().artifactKind}
                hasSource={() => fallback().sourceText !== undefined}
                canExport={props.canExport}
                onShowSource={props.onShowSource}
                onExport={props.onExport}
              />
            }
          >
            {(src) => <SourceLines text={src()} />}
          </If>
        )}
      </If>
    </>
  );
}

export function ArtifactPanel(props: {
  store: Store;
  threadId: ThreadId;
  artifactId: string;
  mobile?: boolean;
  onClose?: () => void;
  /** Test seam replacing the native WebView component in headless unit tests. */
  web?: (props: WebViewProps) => JSX.Element;
}) {
  const Web = props.web ?? WebView;
  const threadReady = () => props.store.loadedId() === props.threadId;
  const item = () => (threadReady() ? props.store.artifact(props.artifactId) : undefined);
  const state = signal<LoadedState>({ kind: "loading" });
  const showSource = signal(false);
  const reloadTick = signal(0);
  const replyStatus = signal<ArtifactReplyStatus>({ state: "idle" });
  const storageNotice = signal<string | null>(null);
  const exportNotice = signal<string | null>(null);
  const navBlocked = signal(false);
  const menuOpen = signal(false);
  const deleteDialogOpen = signal(false);
  const deleting = signal(false);
  const deleteError = signal<string | null>(null);

  let disposed = false;
  let webRef: WebViewRef | undefined;
  let activeSession: { id: number; bridge: ArtifactBridge } | null = null;
  let loadSeq = 0;
  let webLoaded = false;

  const stopSession = (disposeOptions?: { flush?: boolean }) => {
    webRef = undefined;
    webLoaded = false;
    const current = activeSession;
    activeSession = null;
    if (!current) return;
    current.bridge.dispose(disposeOptions);
    try {
      props.store.source.artifacts?.host?.stop(current.id);
    } catch {
      /* Session already stopped. */
    }
  };

  cleanup(() => {
    disposed = true;
    loadSeq++;
    stopSession();
  });

  // Memoized primitive key: only re-runs load when thread readiness, artifact content/version, or reloadTick changes.
  // Unrelated timeline messages (including delivered bosun.reply items) never trigger a WebView reload (C1).
  const loadKey = computed(() => {
    const ready = threadReady();
    const tick = reloadTick();
    if (!ready) return `pending:${props.threadId}`;
    const cur = item();
    if (!cur) return `missing:${props.threadId}:${props.artifactId}`;
    if (cur.state !== "active") return `deleted:${props.threadId}:${cur.artifact}:${cur.version}`;
    return `active:${props.threadId}:${cur.artifact}:${cur.version}:${cur.artifactKind}:${cur.blob ?? ""}:${cur.sha256 ?? ""}:${tick}`;
  });

  effect(() => {
    const key = loadKey();
    void key;

    untracked(() => {
      const current = item();
      const seq = ++loadSeq;
      stopSession();
      navBlocked.set(false);
      replyStatus.set({ state: "idle" });
      storageNotice.set(null);

      if (!current || current.state !== "active") {
        showSource.set(false);
        state.set({ kind: "loading" });
        return;
      }
      if (current.artifactKind !== "html" && current.artifactKind !== "markdown") {
        showSource.set(false);
      }

      const port = props.store.source.artifacts;
      if (!port) {
        state.set({ kind: "error", message: "当前数据源不支持加载产物。" });
        return;
      }

      state.set({ kind: "loading" });
      void (async () => {
        try {
          const bytes = await port.loadBytes(props.threadId, current);
          if (disposed || seq !== loadSeq) return;

          const kind = current.artifactKind;
          if (kind === "markdown" || kind === "text") {
            state.set({ kind: "text", text: utf8Decoder.decode(bytes) });
            return;
          }

          const sourceText = kind === "html" ? utf8Decoder.decode(bytes) : undefined;
          const host = port.host;
          const webAvailable = props.web ? true : await WebView.available().catch(() => false);
          if (disposed || seq !== loadSeq) return;
          if (!host || !host.available() || !webAvailable) {
            state.set({ kind: "host_unavailable", ...(sourceText !== undefined && { sourceText }) });
            return;
          }

          const account = port.account ?? "default";
          let initialStorage: { local: Record<string, string>; session: Record<string, string> } = {
            local: {},
            session: {},
          };
          if (port.storage) {
            try {
              initialStorage = await port.storage.getArtifactStorage(account, current.artifact, Date.now());
            } catch {
              /* Non-fatal: fall back to empty storage seed. */
            }
            if (disposed || seq !== loadSeq) return;
          }

          const dark = colorScheme() === "dark";
          const scheme = dark ? "dark" : "light";
          const themeCss = buildArtifactThemeCss(currentThemeTokens(), dark);
          const seedJson = JSON.stringify({
            v: 1,
            id: current.artifact,
            local: initialStorage.local,
            session: initialStorage.session,
          });
          const filePath = host.writeCache(
            account,
            current.artifact,
            current.version,
            current.sha256 ?? current.blob ?? "",
            bytes,
          );
          if (disposed || seq !== loadSeq) return;

          const started = host.start({
            filePath,
            kind: kind === "site" ? "site" : "html",
            ...(current.entry && { entry: current.entry }),
            artifactId: current.artifact,
            title: current.title,
            themeCss,
            colorScheme: scheme,
            storageSeedJson: seedJson,
          });
          if (disposed || seq !== loadSeq) {
            try { host.stop(started.id); } catch { /* ignore */ }
            return;
          }

          const bridge = new ArtifactBridge({
            account,
            threadId: props.threadId,
            artifact: current,
            hostToken: started.hostToken,
            initialStorage,
            ...(port.storage && { storage: port.storage }),
            replyPort: port,
            postToWebView: (raw) => { webRef?.postMessage(raw); },
            onReplyStatus: (st) => { if (!disposed && seq === loadSeq) replyStatus.set(st); },
            onStorageNotice: (msg) => { if (!disposed && seq === loadSeq) storageNotice.set(msg); },
            onStorageChange: (nextSeed) => {
              if (disposed || seq !== loadSeq) return;
              try { host.updateStorageSeed?.(started.id, nextSeed); } catch { /* ignore */ }
            },
            onReady: () => {
              if (disposed || seq !== loadSeq) return;
              const isDark = colorScheme() === "dark";
              const sch = isDark ? "dark" : "light";
              bridge.sendTheme(buildArtifactThemeCss(currentThemeTokens(), isDark), sch);
            },
            onOpenExternalLink: (url) => { openExternalLink(url); },
          });

          activeSession = { id: started.id, bridge };
          state.set({
            kind: "web",
            sessionId: started.id,
            origin: started.origin,
            shellUrl: started.shellUrl,
            bridge,
            ...(sourceText !== undefined && { sourceText }),
          });
        } catch {
          if (!disposed && seq === loadSeq) {
            state.set({ kind: "error", message: "产物内容已过期、校验失败或无法从服务器读取。" });
          }
        }
      })();
    });
  });

  // Live theme synchronization into active HTML/site WebView without reloading the page.
  effect(() => {
    const scheme = colorScheme() === "dark" ? "dark" : "light";
    const currentState = state();
    if (currentState.kind !== "web") return;
    const css = buildArtifactThemeCss(currentThemeTokens(), scheme === "dark");
    currentState.bridge.sendTheme(css, scheme);
    try {
      props.store.source.artifacts?.host?.updateTheme(currentState.sessionId, css, scheme);
    } catch {
      /* Session closed while theme changed. */
    }
  });

  const canToggleSource = () => {
    const cur = item();
    if (!cur || cur.state !== "active") return false;
    const st = state();
    if (cur.artifactKind === "markdown") return st.kind === "text";
    if (cur.artifactKind === "html") {
      return (st.kind === "web" || st.kind === "host_unavailable") && st.sourceText !== undefined;
    }
    return false;
  };

  const handleToggleSource = () => {
    const next = !showSource();
    const st = state();
    if (st.kind === "web") {
      if (next) {
        webRef = undefined;
        webLoaded = false;
      } else {
        // Ensure remounted WebView shell receives the latest in-memory localStorage/sessionStorage seed (H15).
        try {
          props.store.source.artifacts?.host?.updateStorageSeed?.(st.sessionId, st.bridge.storageSeedJson());
        } catch {
          /* ignore */
        }
      }
    }
    showSource.set(next);
  };

  const canDelete = () =>
    !props.store.readOnly() && item()?.state === "active" && !!props.store.source.artifacts;

  const canExport = () => props.store.canExportArtifact && item()?.state === "active";

  // 发布网站: desktop only, and only with a publish port (the macOS live client); the flow outlives this panel.
  const activeItem = () => { const cur = item(); return cur?.state === "active" ? cur : undefined; };
  const publishing = createArtifactPublishing({
    port: () => props.store.source.artifactPublisher,
    thread: props.threadId,
    artifact: activeItem,
  });
  const canPublish = () => !props.mobile && publishOffered({
    port: !!props.store.source.artifactPublisher, readOnly: props.store.readOnly(), artifact: item(),
  });

  const handleRefresh = () => {
    exportNotice.set(null);
    reloadTick.update((n) => n + 1);
  };

  const handleExport = async () => {
    menuOpen.set(false);
    const cur = item();
    if (!cur || cur.state !== "active") return;
    exportNotice.set("正在导出…");
    const outcome = await props.store.exportArtifact(props.threadId, cur);
    if (disposed) return;
    if (outcome === "saved") exportNotice.set("已保存导出文件");
    else if (outcome === "cancelled") exportNotice.set(null);
    else if (outcome === "unavailable") exportNotice.set("产物内容已过期或校验失败");
    else exportNotice.set("导出文件失败，请重试");
  };

  const handleDeleteConfirm = async () => {
    const cur = item();
    const port = props.store.source.artifacts;
    if (!cur || !port || deleting()) return;
    deleting.set(true);
    deleteError.set(null);
    try {
      await port.delete(props.threadId, cur.artifact);
      // Stop host and discard pending debounced storage flushes BEFORE deleting storage/cache (M5).
      stopSession({ flush: false });
      const account = port.account ?? "default";
      try { port.host?.deleteCacheEntry?.(account, cur.artifact); } catch { /* ignore */ }
      if (port.storage) {
        await port.storage.deleteArtifactStorage(account, cur.artifact).catch(() => {});
      }
      if (disposed) return;
      deleteDialogOpen.set(false);
      props.onClose?.();
    } catch {
      if (!disposed) deleteError.set("删除失败，请检查网络连接后重试。");
    } finally {
      if (!disposed) deleting.set(false);
    }
  };

  const guardNavigation = (origin: string, url: string) => {
    if (allowsArtifactNavigation(url, origin)) return;
    webRef?.stopLoading();
    navBlocked.set(true);
  };

  const handleWebLoad = (origin: string, url?: string) => {
    if (url && url !== "about:blank" && allowsArtifactNavigation(url, origin)) {
      webLoaded = true;
      navBlocked.set(false);
    }
  };

  const handleWebError = (code: string | undefined, sourceText: string | undefined) => {
    if (code === "ERR_ACCESS_DENIED" && webLoaded) {
      navBlocked.set(true);
      return;
    }
    if (code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") {
      stopSession();
      state.set({
        kind: "host_unavailable",
        ...(sourceText !== undefined && { sourceText }),
      });
      return;
    }
    if (code === "ERR_ACCESS_DENIED" || code === "ERR_NSH_WEBVIEW_TERMINATED") {
      stopSession();
      state.set({
        kind: "error",
        message: "交互视图渲染中断，请重试加载。",
      });
    }
  };

  const handleRequestDelete = () => {
    menuOpen.set(false);
    deleteError.set(null);
    deleteDialogOpen.set(true);
  };

  const activeMobileItem = () => {
    if (!props.mobile) return null;
    const cur = item();
    return cur?.state === "active" ? cur : null;
  };
  const activeDeleteItem = () => {
    if (!deleteDialogOpen()) return null;
    const cur = item();
    return cur?.state === "active" ? cur : null;
  };
  const bannerDismissSize = props.mobile ? 40 : 22;

  return (
    <View testID={`artifact-panel:${props.artifactId}`} class="min-h-0 flex-1 bg-surface">
      {/* Desktop sub-header; mobile draws its own NavHeader above and uses the compact action strip only when needed */}
      <If when={!props.mobile ? item() : null}>
        {(cur) => (
          <View class="flex-row items-center gap-2 border-b border-hairline px-3.5 py-2">
            <Icon name={artifactIcon(cur().artifactKind)} size={15} color={ink.description} />
            <View class="min-w-0 flex-1">
              <Text testID="artifact-panel-title" class="truncate text-sm font-medium leading-5 text-title">
                {cur().title}
              </Text>
              <Text testID="artifact-panel-meta" class="truncate text-xs leading-4 tabular-nums text-description">
                {cur().state === "deleted" ? "已删除" : headerSummary(cur())}
              </Text>
            </View>
            <ArtifactToolbarActions
              mobile={props.mobile}
              canToggleSource={canToggleSource}
              showSource={showSource}
              isActive={() => item()?.state === "active"}
              canExport={canExport}
              canDelete={canDelete}
              canPublish={canPublish}
              onPublish={publishing.press}
              menuOpen={menuOpen}
              onMenuOpenChange={menuOpen.set}
              onToggleSource={handleToggleSource}
              onRefresh={handleRefresh}
              onExport={() => void handleExport()}
              onRequestDelete={handleRequestDelete}
            />
          </View>
        )}
      </If>

      <If when={activeMobileItem()}>
        {(cur) => (
          <View class="flex-row items-center justify-between border-b border-hairline px-4 py-1.5">
            <Text testID="artifact-panel-meta" class="min-w-0 flex-1 truncate text-xs tabular-nums text-description">
              {headerSummary(cur())}
            </Text>
            <ArtifactToolbarActions
              mobile={props.mobile}
              canToggleSource={canToggleSource}
              showSource={showSource}
              isActive={() => item()?.state === "active"}
              canExport={canExport}
              canDelete={canDelete}
              menuOpen={menuOpen}
              onMenuOpenChange={menuOpen.set}
              onToggleSource={handleToggleSource}
              onRefresh={handleRefresh}
              onExport={() => void handleExport()}
              onRequestDelete={handleRequestDelete}
            />
          </View>
        )}
      </If>

      {/* Live status bars: only mounted when active (bosun.reply / storage LRU / export / nav guard) */}
      <ArtifactStatusBanners
        bannerDismissSize={bannerDismissSize}
        replyStatus={replyStatus}
        storageNotice={storageNotice}
        exportNotice={exportNotice}
        navBlocked={navBlocked}
        onDismissReply={() => replyStatus.set({ state: "idle" })}
        onDismissStorage={() => storageNotice.set(null)}
        onDismissExport={() => exportNotice.set(null)}
        onDismissNavBlocked={() => navBlocked.set(false)}
      />

      {/* Main body: pending thread / deleted / missing / loading / error / native text / WebView */}
      <If when={threadReady()} else={<ArtifactLoadingView />}>
        <If when={item()} else={<ArtifactMissingView />}>
          {(cur) => (
            <If when={cur().state === "active"} else={<ArtifactDeletedView kind={() => cur().artifactKind} />}>
              <ArtifactActiveBody
                cur={cur}
                state={state}
                showSource={showSource}
                canExport={canExport}
                Web={Web}
                onWebRef={(node) => { webRef = node; }}
                onGuardNavigation={guardNavigation}
                onWebLoad={handleWebLoad}
                onWebError={handleWebError}
                onRefresh={handleRefresh}
                onShowSource={() => showSource.set(true)}
                onExport={() => void handleExport()}
              />
            </If>
          )}
        </If>
      </If>

      <If when={publishing.open() && canPublish() ? publishing.controller() : undefined}>
        {(controller) => (
          <PublishDialog
            controller={controller()}
            artifact={activeItem}
            close={publishing.close}
            openSettings={() => props.store.openSettingsSection("publish")}
          />
        )}
      </If>

      <If when={activeDeleteItem()}>
        {(cur) => (
          <DeleteArtifactDialog
            title={cur().title}
            busy={deleting}
            error={deleteError}
            onCancel={() => { if (!deleting()) deleteDialogOpen.set(false); }}
            onConfirm={() => void handleDeleteConfirm()}
          />
        )}
      </If>
    </View>
  );
}
