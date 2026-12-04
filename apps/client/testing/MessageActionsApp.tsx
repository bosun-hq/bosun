// Test app for MessageActions.test.tsx: tests desktop message action bar (Copy, Quote, Time,
// Retry, hover/focus/last visibility, streaming hidden, zero height jump) and mobile long-press menu.
import { host, mount, signal, Text, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";
import { Composer } from "../src/ui/Composer";
import { ThreadTimeline } from "../src/ui/mobile/ThreadTimeline";
import { MobileComposer } from "../src/ui/mobile/MobileComposer";
import { createMobileNav } from "../src/ui/mobile/nav";
import { framesOf } from "../src/ui/measure";
import type { TimelineItem } from "../src/data/types";

const TS_EARLY = Date.UTC(2026, 11, 1, 6, 5, 9);
const TS_LATE = Date.UTC(2026, 11, 1, 6, 12, 30);

export const U1_MD = "**检查** `sign.py` 为什么 500";
export const A1_MD = "## 根因\n用 `json.dumps` 改变了字节序。";
export const A2_MD = "没有时间戳的最后一条回复";

const fixtureRows: TimelineItem[] = [
  { kind: "user", id: "msg-u1", md: U1_MD, ts: TS_EARLY },
  { kind: "assistant", id: "msg-a1", md: A1_MD, streaming: false, ts: TS_LATE },
  { kind: "user", id: "msg-u2", md: "再看一下另一处" },
  { kind: "assistant", id: "msg-a2", md: A2_MD, streaming: false },
];

mount(() => {
  const phone = host.params.phone === "1";
  const failCount = signal(0);
  const sendCalls = signal(0);
  let resolveSlow: (() => void) | undefined;

  const source = new FakeDataSource({
    connectDelayMs: 0,
    timelineFixture: (thread, items) => thread === "t-pay" ? [...fixtureRows] : items,
  });

  const baseSend = source.sendMessage.bind(source);
  source.sendMessage = async (threadId, text, attachments, refs) => {
    const n = sendCalls() + 1;
    sendCalls.set(n);
    if (failCount() > 0) {
      failCount.set(failCount() - 1);
      throw new Error("network_down");
    }
    if (host.params.slowRetry === "1") {
      await new Promise<void>((resolve) => { resolveSlow = resolve; });
    }
    return baseSend(threadId, text, attachments, refs);
  };

  const store = createStore(source);
  void store.load();
  const report = signal("");
  let eventSeq = 1000;
  const emitEvent = (event: Parameters<typeof source["emit"]>[0]) => (source as unknown as { emit: (e: typeof event) => void }).emit(event);

  const startStream = () => {
    const seq = ++eventSeq;
    emitEvent({
      type: "item",
      threadId: "t-pay",
      seq,
      position: { epoch: 0, seq, itemId: "msg-a2" },
      item: { kind: "assistant", id: "msg-a2", md: A2_MD, streaming: true },
    });
  };
  const endStream = () => {
    const seq = ++eventSeq;
    emitEvent({
      type: "item",
      threadId: "t-pay",
      seq,
      position: { epoch: 0, seq, itemId: "msg-a2" },
      item: { kind: "assistant", id: "msg-a2", md: A2_MD, streaming: false },
    });
  };
  const sendFailing = () => {
    failCount.set(1);
    void store.submit("需要重试的消息").catch(() => {});
  };
  const sendFailingAttachmentOnly = () => {
    failCount.set(1);
    store.attachments.set([{
      id: "att-only-1",
      name: "report.pdf",
      kind: "file",
      status: "encrypted",
      bytes: 128,
      mime: "application/pdf",
      committed: { size: 128, blob: "blob-att-only-1", fileKey: "key-att-only-1" },
    }]);
    void store.submit("").catch(() => {});
  };
  const selectMsgA1 = () => {
    store.selectMessageText("msg-a1", "根因");
  };
  const clearSelection = () => {
    store.selectMessageText("msg-a1", "");
  };
  const finishSlow = () => {
    resolveSlow?.();
    resolveSlow = undefined;
  };
  const doubleRetry = () => {
    // Simulates rapid double-click / double-dispatch in the same tick.
    void store.retryFailedMessage("local:echo:1");
    void store.retryFailedMessage("local:echo:1");
  };
  const measureRows = () => {
    void framesOf("timeline-row:").then((frames) => {
      report.set(JSON.stringify(Object.fromEntries(
        Object.entries(frames).map(([id, rect]) => [id, Math.round(rect.height)]),
      )));
    });
  };

  if (phone) {
    const nav = createMobileNav();
    nav.push({ kind: "thread", id: "t-pay" });
    const env = { store, nav, now: () => Date.now(), bottomInset: () => 0 };
    return (
      <View class="flex-1 bg-background">
        <View class="flex-row gap-2 px-2 py-1">
          <View testID="send-failing" role="button" onPress={sendFailing}><Text>fail</Text></View>
          <View testID="send-failing-att" role="button" onPress={sendFailingAttachmentOnly}><Text>fail-att</Text></View>
          <View testID="select-msg-a1" role="button" onPress={selectMsgA1}><Text>sel</Text></View>
          <View testID="clear-selection" role="button" onPress={clearSelection}><Text>unsel</Text></View>
          <View testID="finish-slow" role="button" onPress={finishSlow}><Text>finish</Text></View>
          <Text testID="send-calls">{`calls:${sendCalls()}`}</Text>
        </View>
        <ThreadTimeline store={store} nav={nav} onScrollOffset={() => {}} />
        <MobileComposer env={env} thread="t-pay" />
      </View>
    );
  }

  return (
    <View class="flex-1 bg-background p-4">
      <View class="flex-row gap-2 pb-2">
        <View testID="start-stream" role="button" onPress={startStream}><Text>stream</Text></View>
        <View testID="end-stream" role="button" onPress={endStream}><Text>done</Text></View>
        <View testID="send-failing" role="button" onPress={sendFailing}><Text>fail</Text></View>
        <View testID="double-retry" role="button" onPress={doubleRetry}><Text>double-retry</Text></View>
        <View testID="finish-slow" role="button" onPress={finishSlow}><Text>finish</Text></View>
        <View testID="measure-rows" role="button" onPress={measureRows}><Text>measure</Text></View>
        <Text testID="send-calls">{`calls:${sendCalls()}`}</Text>
        <Text testID="row-heights">{report()}</Text>
      </View>
      <View class="flex-1 gap-1">
        <Each of={store.displayItems()} key={(item) => item.id}>
          {(item) => <TimelineRow item={item} store={store} />}
        </Each>
      </View>
      <Composer store={store} />
    </View>
  );
});
