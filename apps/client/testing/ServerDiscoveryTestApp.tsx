import { mount, signal, Text, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import type { VerifiedServerSnapshot } from "../src/data/server-discovery";
import { createStore } from "../src/store";
import { DetailsPanel } from "../src/ui/DetailsPanel";

class TestSource extends FakeDataSource {
  readonly servers = signal<VerifiedServerSnapshot | undefined>(undefined);

  override async thread(id: string) {
    return { ...await super.thread(id), details: null };
  }

  serverSnapshot() {
    return this.servers();
  }
}

mount(() => {
  const source = new TestSource({ connectDelayMs: 0 });
  const store = createStore(source);
  const discover = (port?: number) => {
    const thread = store.summary();
    if (!thread) return;
    const expiresAt = Date.now() + 3_000;
    source.servers.set({
      threadId: thread.id,
      machineId: thread.location.machineId,
      expiresAt,
      listeners: port === undefined ? [] : [{ listener: "opaque-test-handle", port, expiresAt }],
    });
  };
  void store.load();
  return (
    <View class="flex-1">
      <View role="button" testID="discover" onPress={() => discover(8080)}><Text>Discover</Text></View>
      <View role="button" testID="discover-empty" onPress={() => discover()}><Text>Empty</Text></View>
      <View role="button" testID="disconnect" onPress={() => source.setConnection("offline")}><Text>Disconnect</Text></View>
      <View role="button" testID="switch" onPress={() => void store.select("t-berth")}><Text>Switch thread</Text></View>
      <If when={store.settled()}><Text testID="server-test-thread-ready">Ready</Text></If>
      <DetailsPanel store={store} />
    </View>
  );
});
