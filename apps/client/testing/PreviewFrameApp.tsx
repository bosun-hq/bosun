import { effect, mount, signal, Text, View, type WebViewProps, type WebViewRef } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { openPreviewSession, type InteractivePreviewPort, type ListenerConnection } from "../src/data/preview-bridge";
import { createStore } from "../src/store";
import { PreviewFrame } from "../src/ui/PreviewFrame";

const ORIGIN = "http://127.0.0.1:49152";

// A stream lease and a loopback host that only count what the pane does to them, and a stand-in for
// the WebView (no capability, no page) that forwards the events a real one reports.
mount(() => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const store = createStore(source);
  const shown = signal(true);
  // The pane opens once the store is connected, and stays mounted when the connection later drops.
  const ready = signal(false);
  effect(() => { if (store.connection() === "connected") ready.set(true); });
  const log = signal("idle");
  const web = signal("stops=0");
  const failing = signal(false);
  const slow = signal(false);
  let release: (() => void) | undefined;
  let endLease: ((reason: string) => void) | undefined;
  const count = { opens: 0, leaseCloses: 0, hostCloses: 0, stops: 0 };
  const report = () => log.set(`opens=${count.opens} lease=${count.leaseCloses} host=${count.hostCloses}`);
  const port: InteractivePreviewPort = {
    supports: () => true,
    available: async () => true,
    host: {
      async listen() {
        return { origin: ORIGIN, close: () => { count.hostCloses += 1; report(); } };
      },
    },
    async connect(_target, _listener, onEnd) {
      endLease = onEnd;
      if (slow()) await new Promise<void>((resolve) => { release = resolve; });
      if (failing()) throw new Error("denied");
      count.opens += 1;
      const connection: ListenerConnection = {
        async exchange() { throw Object.assign(new Error("unused"), { code: "unavailable" }); },
        close: () => { count.leaseCloses += 1; report(); },
      };
      report();
      return connection;
    },
  };
  const open = () => openPreviewSession(port, { threadId: "thr", machineId: "mac" }, { listener: "handle", port: 5173, expiresAt: 1 });

  const StubWeb = (props: WebViewProps) => {
    (props.ref as ((node: WebViewRef) => void) | undefined)?.(
      { stopLoading: () => { count.stops += 1; web.set(`stops=${count.stops}`); } } as unknown as WebViewRef);
    const nav = (url: string) => {
      const event = { url, title: "", loading: true, canGoBack: false, canGoForward: false };
      props.onLoadStart?.(event);
      props.onNavigationStateChange?.(event);
    };
    return (
      <View testID="preview-web">
        <Text testID="web-props">
          {`src=${String(props.src).startsWith(`${ORIGIN}/__bosun_preview/start?t=`)} ` +
            `incognito=${props.incognito === true} message=${props.onMessage === undefined} js=${props.injectedJavaScript === undefined && props.injectedJavaScriptBeforeContentLoaded === undefined} download=${props.onDownload === undefined}`}
        </Text>
        <View role="button" testID="nav-away" onPress={() => nav("http://127.0.0.1:8124/other")}><Text>Away</Text></View>
        <View role="button" testID="nav-inside" onPress={() => {
          nav(`${ORIGIN}/page`);
          props.onLoad?.({ url: `${ORIGIN}/page`, title: "", loading: false, canGoBack: false, canGoForward: false });
        }}><Text>Inside</Text></View>
        <View role="button" testID="web-denied" onPress={() => props.onError?.({ message: "no", code: "ERR_ACCESS_DENIED" })}><Text>Denied</Text></View>
      </View>
    );
  };

  void store.load();
  return (
    <View class="flex-1">
      <View role="button" testID="hide" onPress={() => shown.set(false)}><Text>Hide</Text></View>
      <View role="button" testID="show" onPress={() => shown.set(true)}><Text>Show</Text></View>
      <View role="button" testID="fail" onPress={() => failing.set(true)}><Text>Fail</Text></View>
      <View role="button" testID="slow" onPress={() => slow.set(true)}><Text>Slow</Text></View>
      <View role="button" testID="release" onPress={() => release?.()}><Text>Release</Text></View>
      <View role="button" testID="end-lease" onPress={() => endLease?.("revoked")}><Text>End</Text></View>
      <View role="button" testID="disconnect" onPress={() => source.setConnection("offline")}><Text>Disconnect</Text></View>
      <Text testID="preview-log">{log()}</Text>
      <Text testID="web-log">{web()}</Text>
      <If when={shown() && ready()}>
        <View class="h-64"><PreviewFrame store={store} open={open} web={StubWeb} /></View>
      </If>
    </View>
  );
});
