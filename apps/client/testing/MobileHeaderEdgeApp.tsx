// For MobileHeaderEdge.test.tsx: the iPhone shell on the fake source (the thread page's real header, timeline and composer), plus a probe
// that prints where the header, its bottom edge and the timeline are. Pressing `probe-frames` writes one JSON text,
// `frames:{"header:root": [x, y, w, h], "header:edge": ..., "thread:timeline": ...}`; pressing `probe-reopen` opens the open thread again,
// which makes its timeline anew (what 回到最新消息 does). No native `bosun/*` module, so it runs headless.
import { mount, signal, Text, View } from "nsh";
import { createStore, type Store } from "../src/store";
import { rectsOf } from "../src/ui/measure";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

function Probe(props: { store: Store }) {
  const out = signal("");
  const read = async () => {
    out.set("");
    const frames: Record<string, number[]> = {};
    for (const prefix of ["header:", "thread:"]) {
      for (const [name, f] of Object.entries(await rectsOf(prefix))) frames[prefix + name] = [f.x, f.y, f.width, f.height].map((n) => Math.round(n * 100) / 100);
    }
    out.set(`frames:${JSON.stringify(frames)}`);
  };
  return (
    <View class="absolute left-0 top-0" style={{ width: 1, height: 1 }}>
      <View testID="probe-frames" onPress={() => void read()} style={{ width: 1, height: 1 }} />
      <View testID="probe-reopen" onPress={() => { const id = props.store.selectedId(); if (id) void props.store.select(id); }} style={{ width: 1, height: 1, left: 2 }} />
      <Text testID="probe-out" class="absolute opacity-0" style={{ pointerEvents: "none" }}>{out()}</Text>
    </View>
  );
}

mount(() => {
  const store = createStore(new FakeDataSource({ connectDelayMs: 0 }));
  void store.load();
  return <><MobileShell store={store} projectSource={new FakeProjectSource()} /><Probe store={store} /></>;
});
