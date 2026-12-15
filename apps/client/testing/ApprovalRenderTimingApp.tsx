import { host, mount, Scroll, signal, Text, View } from "nsh";
import { createStore } from "../src/store";
import { timelineItem } from "../src/data/record-view";
import type { ApprovalItem } from "../src/data/types";
import { ApprovalCard } from "../src/ui/cards/ApprovalCard";
import { commandRenderTest, type LayoutRect } from "../src/ui/cards/commandRender";
import { MobileApprovalCard } from "../src/ui/mobile/cards/ApprovalCard";
import { FakeDataSource } from "./fixtures/fake";

const phone = host.params.phone === "1";
const fault = host.params.fault;
const shell = fault === "folded"
  ? Array.from({ length: 8 }, (_, index) => `echo fixture-line-${index}`).join("\n")
  : "echo fixture-preview-ok";

let releaseFallback: (() => void) | undefined;
if (fault === "stalled" || fault === "recovering") {
  commandRenderTest.watchdogMs = fault === "recovering" ? 1000 : undefined;
  commandRenderTest.measure = ({ mode, role, view }) => {
    const measure = () => (view as { measure(): Promise<LayoutRect> }).measure();
    if (role !== "text") return measure();
    return new Promise((resolve) => {
      if (mode === "lines" && fault === "recovering") {
        releaseFallback = () => resolve(measure());
      }
    });
  };
}

const approval = timelineItem({
  item: "itm_timing", kind: "approval_request", status: "waiting", ts: 1,
  data: {
    type: "command", tool: "Bash", request: "apr_timing", bind: "fixture_timing_bind",
    command: { shell }, action: { command: { shell }, cwd: "/fixture" },
    scope: ["once"], choices: ["approve_once", "decline"],
  },
});
if (!approval || approval.kind !== "approval") throw new Error("Could not build the timing fixture");

mount(() => {
  const decisions = signal<string[]>([]);
  class TrackedSource extends FakeDataSource {
    override async approve(...[thread, item, decision, options]: Parameters<FakeDataSource["approve"]>) {
      decisions.update((list) => [...list, `${item}:${decision}`]);
      return super.approve(thread, item, decision, options);
    }
  }
  const source = new TrackedSource({
    connectDelayMs: 0,
    timelineFixture: (id, items) => id === "t-pay" ? [approval] : items,
  });
  const store = createStore(source);
  void store.load().then(() => store.select("t-pay"));
  const item = () => store.displayItems().find((value): value is ApprovalItem => value.kind === "approval");

  return (
    <Scroll class="flex-1" contentClass="gap-3 p-4">
      <If when={item()}>{(current) => phone
        ? <MobileApprovalCard store={store} item={current} />
        : <ApprovalCard store={store} item={current} />}
      </If>
      <If when={fault === "recovering"}>
        <View role="button" testID="release-preview-measurement" onPress={() => releaseFallback?.()}>
          <Text>Release preview measurement</Text>
        </View>
      </If>
      <Text testID="decision-log">{`approvals:${decisions().join("|")}`}</Text>
    </Scroll>
  );
});
