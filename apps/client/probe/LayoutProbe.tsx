// Test entry (Layout.test.tsx): the app as App.tsx mounts it, plus a button that measures where
// the timeline's scroll view ends against the window. `app.layout` is not available in NSH 0.6.1,
// so the app measures itself (ViewRef.measure) and prints the result.
import { mount, signal, Text, View, windowSize } from "nsh";
import { FakeProjectSource } from "../testing/fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "../testing/fixtures/fake";
import { createStore } from "../src/store";
import { frameOf } from "../src/ui/measure";

function Probe() {
  const store = createStore(new FakeDataSource({ connectDelayMs: 0 }));
  void store.load();
  const out = signal("");
  const where = async () => {
    const p = await store.timeline.ref?.measureScrollPosition();
    out.set(p ? `row=${p.index} of ${store.items().length} viewport=${store.viewport().first}-${store.viewport().last}` : "no position");
  };
  const measure = async () => {
    const m = await store.timeline.ref?.measure();
    const panel = await frameOf("workspace-panel");
    out.set(m && panel ? `scroll-right=${Math.round(m.pagePosition.x + m.bounds.size.width)} panel-right=${Math.round(panel.x + panel.width)} window=${Math.round(windowSize().width)}` : "no timeline");
  };
  return (
    <View class="flex-1">
      <AppShell store={store} projectSource={new FakeProjectSource()} />
      <View class="absolute bottom-1 left-1 flex-row gap-2">
        <View role="button" testID="probe-measure" onPress={() => void measure()} class="bg-surface px-1">
          <Text class="text-[10px]">measure</Text>
        </View>
        <View role="button" testID="probe-where" onPress={() => void where()} class="bg-surface px-1">
          <Text class="text-[10px]">where</Text>
        </View>
        <Text testID="probe-out" class="text-[10px]">
          {out()}
        </Text>
      </View>
    </View>
  );
}

mount(Probe);
