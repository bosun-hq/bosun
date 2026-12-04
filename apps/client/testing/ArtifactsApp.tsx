// Headless NSH test harness for Desktop & Mobile Artifacts UI (`Artifacts.test.tsx`).
// Uses a deterministic stubbed ArtifactHost + ArtifactStorage + StubWebView so every interaction
// (timeline cards, DetailsPanel, Markdown/Source toggle, WebView bridge, bosun.reply, nav guard,
// LRU eviction notice, delete confirmation, error/retry, and iPhone pushed screen) runs headlessly.
import { host, mount, signal, Text, View, type WebViewProps, type WebViewRef } from "nsh";
import type { ArtifactHostModule, ArtifactStorageStore } from "../src/data/artifacts";
import { createStore } from "../src/store";
import { ArtifactPanel } from "../src/ui/ArtifactPanel";
import { DetailsPanel } from "../src/ui/DetailsPanel";
import { TimelineRow } from "../src/ui/Timeline";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { ArtifactFixtureSource } from "./fixtures/artifacts";
import { FakeProjectSource } from "./fixtures/projects";

const params = host.params;
const mode = String(params.mode ?? "desktop");

mount(() => {
  const failLoad = signal(params.fail === "1");
  const stats = signal({ starts: 0, stops: 0, navStops: 0, replies: 0, deletes: 0, themeUpdates: 0, seedUpdates: 0 });
  const lastPost = signal("");
  let currentHostToken = "";
  let onWebMessage: ((e: { data: string }) => void) | undefined;
  let onNavStart: ((e: { url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean }) => void) | undefined;
  let onWebLoad: ((e: { url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean }) => void) | undefined;
  let onWebError: ((e: { url: string; code: string; message: string }) => void) | undefined;

  const stubHost: ArtifactHostModule = {
    available: () => true,
    writeCache: (_acc, art, ver) => `/tmp/fake-${art}-v${ver}.html`,
    clearCache: () => {},
    deleteCacheEntry: () => {},
    start: (opts) => {
      currentHostToken = `htok_${stats().starts + 1}`;
      stats.update((s) => ({ ...s, starts: s.starts + 1 }));
      return {
        id: stats().starts,
        origin: "http://127.0.0.1:49999",
        shellUrl: `http://127.0.0.1:49999/shell/shelltok#${opts.artifactId}`,
        hostToken: currentHostToken,
        channelToken: "chtok_1",
      };
    },
    updateTheme: () => { stats.update((s) => ({ ...s, themeUpdates: s.themeUpdates + 1 })); },
    updateStorageSeed: () => { stats.update((s) => ({ ...s, seedUpdates: s.seedUpdates + 1 })); },
    stop: () => { stats.update((s) => ({ ...s, stops: s.stops + 1 })); },
  };

  const stubStorage: ArtifactStorageStore = {
    async getArtifactStorage() {
      return { local: { preloaded: "yes" }, session: {} };
    },
    async setArtifactStorage(_acc, _art, area) {
      return { evicted: area === "local" ? ["art_old"] : [], bytes: 128 };
    },
    async deleteArtifactStorage() {},
  };

  const source = new ArtifactFixtureSource({
    host: stubHost,
    storage: stubStorage,
    failLoad: () => failLoad(),
    onReply: () => stats.update((s) => ({ ...s, replies: s.replies + 1 })),
    onDelete: () => stats.update((s) => ({ ...s, deletes: s.deletes + 1 })),
  });

  const store = createStore(source, undefined, undefined, undefined, async () => true);
  void store.load();

  const StubWeb = (wprops: WebViewProps) => {
    onWebMessage = wprops.onMessage as typeof onWebMessage;
    onNavStart = wprops.onLoadStart as typeof onNavStart;
    onWebLoad = wprops.onLoad as typeof onWebLoad;
    onWebError = wprops.onError as typeof onWebError;
    (wprops.ref as ((node: WebViewRef) => void) | undefined)?.({
      postMessage: (raw: string) => { lastPost.set(raw); },
      stopLoading: () => { stats.update((s) => ({ ...s, navStops: s.navStops + 1 })); },
    } as unknown as WebViewRef);
    return (
      <View testID="artifact-webview" class="flex-1 bg-fill-weak p-3">
        <Text testID="stub-web-src">{String(wprops.src ?? "")}</Text>
        <Text testID="stub-web-incognito">{`incognito=${wprops.incognito === true}`}</Text>
        <View
          role="button"
          testID="probe-reply"
          onPress={() => onWebMessage?.({
            data: JSON.stringify({
              hostToken: currentHostToken,
              type: "bosun.reply",
              requestId: "req_1",
              text: "Approve B",
              data: { plan: "B" },
            }),
          })}
        >
          <Text>Send Reply</Text>
        </View>
        <View
          role="button"
          testID="probe-storage"
          onPress={() => onWebMessage?.({
            data: JSON.stringify({
              hostToken: currentHostToken,
              type: "bosun.storageWrite",
              area: "local",
              op: "set",
              key: "k",
              value: "v",
            }),
          })}
        >
          <Text>Write Storage</Text>
        </View>
        <View
          role="button"
          testID="probe-nav-away"
          onPress={() => onNavStart?.({
            url: "https://evil.example/escape",
            title: "",
            loading: true,
            canGoBack: false,
            canGoForward: false,
          })}
        >
          <Text>Nav Away</Text>
        </View>
        <View
          role="button"
          testID="probe-load-blank"
          onPress={() => onWebLoad?.({
            url: "about:blank",
            title: "",
            loading: false,
            canGoBack: false,
            canGoForward: false,
          })}
        >
          <Text>Load Blank</Text>
        </View>
        <View
          role="button"
          testID="probe-webview-crash"
          onPress={() => onWebError?.({
            url: String(wprops.src ?? ""),
            code: "ERR_NSH_WEBVIEW_TERMINATED",
            message: "crashed",
          })}
        >
          <Text>Crash WebView</Text>
        </View>
      </View>
    );
  };

  if (mode === "mobile") {
    return <MobileShell store={store} projectSource={new FakeProjectSource()} />;
  }

  const activeArtifact = () => {
    const tab = store.split.active();
    return store.split.layout().open && tab?.kind === "artifact" ? tab : null;
  };

  return (
    <View testID="artifacts-harness" class="flex-1 bg-background p-3">
      <Text testID="stats-line">
        {`starts=${stats().starts} stops=${stats().stops} navStops=${stats().navStops} replies=${stats().replies} deletes=${stats().deletes} seeds=${stats().seedUpdates}`}
      </Text>
      <Text testID="last-post">{lastPost()}</Text>
      <View class="flex-row gap-2">
        <View role="button" testID="toggle-fail" onPress={() => failLoad.update((v) => !v)}>
          <Text>Toggle Fail</Text>
        </View>
        <View role="button" testID="probe-timeline-msg" onPress={() => void source.sendMessage("t-pay", "live reply message")}>
          <Text>Push Timeline Message</Text>
        </View>
      </View>
      <View class="min-h-0 flex-1 flex-row gap-3">
        <View testID="harness-timeline" class="min-w-0 flex-1 gap-2">
          <Each of={store.displayItems().filter((i) => i.kind === "artifact" || i.id === "msg-via-art")} key={(i) => i.id}>
            {(item) => <TimelineRow item={item} store={store} />}
          </Each>
        </View>
        <View testID="harness-details" class="w-[260px] border border-hairline bg-surface">
          <DetailsPanel store={store} />
        </View>
        <View testID="harness-panel" class="w-[460px] border border-hairline bg-surface">
          <If when={activeArtifact()}>
            {(tab) => (
              <Each of={[`${tab().threadId}:${tab().artifactId}`]} key={(k) => k}>
                {() => (
                  <ArtifactPanel
                    store={store}
                    threadId={tab().threadId}
                    artifactId={tab().artifactId}
                    onClose={() => store.split.close()}
                    web={StubWeb}
                  />
                )}
              </Each>
            )}
          </If>
        </View>
      </View>
    </View>
  );
});
