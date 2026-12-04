// The interactive body of a preview tab (#249): a WebView on the loopback origin of one PreviewBridge.
// Mounting opens the session; unmounting (tab close, tab switch, thread switch, panel close) and a
// lost connection close it. Navigation off the bridge origin is cancelled as soon as it is reported.
import { cleanup, effect, signal, Text, View, WebView, type JSX, type WebViewProps, type WebViewRef } from "nsh";
import { allowsNavigation, type CloseReason, type PreviewBridge } from "../data/preview-bridge";
import type { Store } from "../store";

type State =
  | { kind: "opening" }
  | { kind: "open"; bridge: PreviewBridge }
  | { kind: "ended"; reason: CloseReason | "failed" };

const endedText: Record<CloseReason | "failed", string> = {
  tab: "预览已关闭",
  selection: "预览已关闭",
  disconnect: "连接已断开，预览已关闭",
  lease: "服务器已不可用，预览已关闭",
  budget: "预览已达到会话上限，请重新打开",
  host: "无法启动预览",
  error: "无法显示此预览",
  failed: "无法打开此服务器的预览",
};

// The page runs with `window.nsh.postMessage` available (measured), so the host never listens:
// `onMessage`, `injectedJavaScript*` and `onDownload` stay unset on this WebView. The rest of
// `window.nsh` is not measured. `web` is only replaced by tests.
export function PreviewFrame(props: {
  store: Store;
  open: () => Promise<PreviewBridge>;
  web?: (props: WebViewProps) => JSX.Element;
}) {
  const Web = props.web ?? WebView;
  const state = signal<State>({ kind: "opening" });
  const blocked = signal(false);
  let frame: WebViewRef | undefined;
  let current: PreviewBridge | undefined;
  let loaded = false;
  let gone = false;

  props.open().then((bridge) => {
    // The tab went away while the session was opening: release it at once.
    if (gone) return bridge.close("tab");
    current = bridge;
    // A bridge that already closed (the lease ended while it was opening) goes straight to the ended
    // state: onClose would report it at once and the open state would then overwrite it.
    if (bridge.closed) return state.set({ kind: "ended", reason: bridge.closed });
    state.set({ kind: "open", bridge });
    bridge.onClose((reason) => { if (!gone) state.set({ kind: "ended", reason }); });
    // A disconnect during the open is not seen by the effect below, which only reacts to changes.
    if (props.store.connection() !== "connected") bridge.close("disconnect");
  }, () => { if (!gone) state.set({ kind: "ended", reason: "failed" }); });
  cleanup(() => {
    gone = true;
    current?.close("tab");
  });
  effect(() => {
    if (props.store.connection() !== "connected") current?.close("disconnect");
  });

  const bridge = () => {
    const value = state();
    return value.kind === "open" ? value.bridge : undefined;
  };
  const ended = () => {
    const value = state();
    return value.kind === "ended" ? value.reason : undefined;
  };
  const guard = (origin: string, url: string) => {
    if (allowsNavigation(url, origin)) return;
    frame?.stopLoading();
    blocked.set(true);
  };

  return (
    <View testID="split-preview" class="min-h-0 flex-1">
      <If when={bridge()} else={
        <If when={ended()}>
          {(reason) => <Text testID="preview-ended" class="p-4 text-xs text-description">{endedText[reason()]}</Text>}
        </If>
      }>
        {(live) => (
          <>
            <Web
              ref={(node) => { frame = node; }}
              testID="preview-web"
              class="min-h-0 flex-1"
              src={live().url}
              incognito
              onLoadStart={(e) => guard(live().origin, e.url)}
              onNavigationStateChange={(e) => guard(live().origin, e.url)}
              onLoad={(e) => {
                if (allowsNavigation(e.url, live().origin)) { loaded = true; blocked.set(false); }
              }}
              onError={(e) => {
                // A refused host reports ERR_ACCESS_DENIED; before the first load it means the app
                // is not allowed to show the loopback origin at all.
                if (e.code === "ERR_ACCESS_DENIED" && loaded) blocked.set(true);
                else if (e.code === "ERR_ACCESS_DENIED" || e.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" ||
                    e.code === "ERR_NSH_WEBVIEW_TERMINATED") live().close("error");
              }}
            />
            <If when={blocked()}>
              <Text testID="preview-blocked" class="border-t border-hairline px-3 py-2 text-xs text-description">
                已阻止离开此服务器的导航
              </Text>
            </If>
          </>
        )}
      </If>
    </View>
  );
}
