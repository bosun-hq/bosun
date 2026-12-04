// Test app for NetworkApproval.test.tsx: Claude's network permission as the thread draws it (the real TimelineRow: one open
// card, a row for each other waiting request, a receipt for a decided one), on the fake source, from the recorded shape
// (testing/networkApprovals.ts).
import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { BIDI, IDN, KEYWORDS, PLAIN, SELECT, sandboxRecord, toolSearchRecord } from "./networkApprovals";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";

const rows = [
  sandboxRecord("itm_net_plain", { host: PLAIN }),
  sandboxRecord("itm_net_bidi", { host: BIDI }),
  sandboxRecord("itm_net_idn", { host: IDN }),
  sandboxRecord("itm_net_done", { host: PLAIN, port: 8443 }, "completed", { resolution: { decision: "approve_once", by: "policy", at: 1700000000000 } }),
  sandboxRecord("itm_net_no", { host: IDN }, "declined", { resolution: { decision: "decline", by: "policy", at: 1700000000000 } }),
  toolSearchRecord("itm_ts_select", { query: SELECT, max_results: 5 }),
  toolSearchRecord("itm_ts_words", { query: KEYWORDS }),
  toolSearchRecord("itm_ts_done", { query: KEYWORDS }, "completed", { resolution: { decision: "approve_once", by: "policy", at: 1700000000000 } }),
];
const source = new FakeDataSource({
  connectDelayMs: 0,
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items.filter((item) => item.kind !== "approval"), ...rows] : items,
});

mount(() => {
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1 p-4">
      <Each of={store.displayItems().filter((row) => rows.some((r) => r.id === row.id))} key={(row) => row.id}>
        {(item) => <TimelineRow item={item} store={store} />}
      </Each>
    </View>
  );
});
