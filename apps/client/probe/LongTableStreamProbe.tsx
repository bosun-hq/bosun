// A reply with a table of 20 rows streamed into the real thread page, three rows at a time, then the durable record, for
// LongTableStream.test.tsx. Fixtures only.
import { mount, signal, View } from "nsh";
import type { DataEvent } from "../src/data/types";
import { createStore } from "../src/store";
import { Button } from "../src/ui/kit";
import { ThreadView } from "../src/ui/ThreadView";
import { FakeDataSource } from "../testing/fixtures/fake";

const ID = "lt-a";
const rows = Array.from({ length: 20 }, (_, i) => `| item_${i + 1} | ${i + 1} |`);
const head = "统计：\n\n| 名称 | 次数 |\n| --- | ---: |\n";
const FULL = `${head}${rows.join("\n")}\n\n完。`;

class StreamSource extends FakeDataSource {
  private observers = new Set<(event: DataEvent) => void>();
  override subscribe(observer: (event: DataEvent) => void) {
    const stop = super.subscribe(observer);
    this.observers.add(observer);
    return () => { this.observers.delete(observer); stop(); };
  }
  publish(event: DataEvent) { for (const observer of this.observers) observer(event); }
  emitItem(md: string, streaming: boolean, seq: number) {
    this.publish({ type: "item", threadId: "t-pay", item: { kind: "assistant", id: ID, md, streaming }, seq,
      position: { epoch: 0, seq, firstEpoch: 0, firstSeq: 100, itemId: ID } });
  }
  delta(text: string) { this.publish({ type: "delta", threadId: "t-pay", itemId: ID, text }); }
}

mount(() => {
  const source = new StreamSource({ timelineFixture: (thread, items) => thread === "t-pay" ? items.slice(0, 1) : items });
  const store = createStore(source);
  const ready = signal(false);
  const next = signal(0);
  void store.load().then(() => ready.set(true));
  const chunk = () => {
    const at = next();
    if (at === 0) {
      source.emitItem("", true, 100);
      source.delta(head);
    } else source.delta(`${rows.slice((at - 1) * 3, at * 3).join("\n")}\n`);
    next.set(at + 1);
  };
  return <View class="flex-1 bg-background">
    <View class="flex-row gap-2 px-6 py-2">
      <Button testID="chunk" label="下一段" disabled={!ready()} onPress={chunk} />
      <Button testID="finish" label="完成" onPress={() => source.emitItem(FULL, false, 101)} />
    </View>
    <ThreadView store={store} />
  </View>;
});
