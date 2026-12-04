// Exercises the real source -> store -> native timeline path without a provider or relay.
import { mount, signal, View } from "nsh";
import { FakeDataSource } from "../testing/fixtures/fake";
import type { DataEvent } from "../src/data/types";
import { createStore } from "../src/store";
import { Button } from "../src/ui/kit";
import { ThreadView, TopBar } from "../src/ui/ThreadView";

const a = "先检查**原始请求体**。\n\n1. 读取回调日志。\n2. 对比签名。";
const b = "同时检查测试。\n\n- 中文商品名\n- 空请求体";
const bTail = "\n\n测试 **12 passed**。";

class StreamSource extends FakeDataSource {
  private observers = new Set<(event: DataEvent) => void>();
  override subscribe(observer: (event: DataEvent) => void) {
    const stop = super.subscribe(observer);
    this.observers.add(observer);
    return () => { this.observers.delete(observer); stop(); };
  }
  publish(event: DataEvent) { for (const observer of this.observers) observer(event); }
  emitItem(id: string, md: string, streaming: boolean, seq: number) {
    this.publish({ type: "item", threadId: "t-pay", item: { kind: "assistant", id, md, streaming }, seq,
      position: { epoch: 0, seq, firstEpoch: 0, firstSeq: id === "interleave-a" ? 100 : 101, itemId: id } });
  }
  delta(itemId: string, text: string) { this.publish({ type: "delta", threadId: "t-pay", itemId, text }); }
}

mount(() => {
  const source = new StreamSource({ timelineFixture: (thread, items) => thread === "t-pay" ? items.slice(0, 1) : items });
  const store = createStore(source);
  const ready = signal(false);
  void store.load().then(() => ready.set(true));
  const start = () => {
    source.emitItem("interleave-a", "", true, 100);
    source.delta("interleave-a", a.slice(0, 8));
    source.emitItem("interleave-b", "", true, 101);
    source.delta("interleave-b", b.slice(0, 7));
    // Both streams receive more text before the next display frame.
    source.delta("interleave-a", a.slice(8));
    source.delta("interleave-b", b.slice(7));
  };
  const finishA = () => {
    source.emitItem("interleave-a", a, true, 102); // durable running checkpoint for A only
    source.delta("interleave-b", bTail);
    source.emitItem("interleave-a", a, false, 103);
  };
  return <View class="flex-1 bg-background">
    <TopBar store={store} />
    <View class="flex-row gap-2 px-6 py-2">
      <Button testID="start-interleaved" label="开始两段回复" disabled={!ready()} onPress={start} />
      <Button testID="finish-a" label="完成第一段" onPress={finishA} />
      <Button testID="finish-b" label="完成第二段" onPress={() => source.emitItem("interleave-b", b + bTail, false, 104)} />
    </View>
    <ThreadView store={store} />
  </View>;
});
