import { mount, signal, Text, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import type { DevelopmentPorts, DiscoveredListener } from "../src/data/server-discovery";
import { createStore } from "../src/store";
import { DetailsPanel } from "../src/ui/DetailsPanel";

// A development-port source whose optional interactive port can be switched on, to see which tab the
// server row opens. Nothing here touches a stream, a socket or a WebView.
const interactiveOn = signal(false);
const unsupported = signal(false);
const stops = signal(0);

class PortSource extends FakeDataSource {
  readonly developmentPorts: DevelopmentPorts = {
    get interactive() {
      return interactiveOn() ? {
        supports: () => !unsupported(),
        available: async () => true,
        host: { listen: async () => ({ origin: "http://127.0.0.1:49152", close: () => {} }) },
        connect: async () => ({ exchange: async () => { throw new Error("unused"); }, close: () => {} }),
      } : undefined;
    },
    watch: (target, publish) => {
      const listener: DiscoveredListener = { listener: "opaque-test-handle", port: 5173, expiresAt: Date.now() + 60_000 };
      publish({ ...target, expiresAt: Date.now() + 60_000, listeners: [listener] });
      return () => {};
    },
    preview: async () => "HTTP/1.0 200 OK\n\nsnapshot",
    stop: async () => { stops.update((n) => n + 1); },
  };
}

mount(() => {
  const source = new PortSource({ connectDelayMs: 0 });
  const store = createStore(source);
  void store.load();
  const tab = () => {
    const active = store.split.active();
    if (!active) return "none";
    if (active.kind !== "preview") return active.kind;
    return active.interactive ? "interactive" : active.textSnapshot !== undefined ? "snapshot" : "fixture";
  };
  return (
    <View class="flex-1">
      <View role="button" testID="interactive-on" onPress={() => interactiveOn.set(true)}><Text>On</Text></View>
      <View role="button" testID="unsupported" onPress={() => unsupported.set(true)}><Text>Unsupported</Text></View>
      {/* t-sync runs on dev-vm, a Linux writer: the only kind that can stop a server. */}
      <View role="button" testID="linux" onPress={() => void store.select("t-sync")}><Text>Linux</Text></View>
      <Text testID="stops">{`stops=${stops()}`}</Text>
      <Text testID="tab-title">{`title=${store.split.active()?.kind === "preview" ? (store.split.active() as { address: string }).address : "none"}`}</Text>
      <Text testID="tab-kind">{`tab=${tab()}`}</Text>
      <If when={store.settled()}><Text testID="server-test-thread-ready">Ready</Text></If>
      <DetailsPanel store={store} />
    </View>
  );
});
