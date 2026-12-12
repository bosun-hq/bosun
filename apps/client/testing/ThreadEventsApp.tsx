import { mount, Text, View } from "nsh";
import type { RecordBody } from "@bosun/protocol";
import { insertThreadEvents, permissionEvent, threadEvents } from "../src/data/thread-events";
import { timelineItem } from "../src/data/record-view";
import { ThreadEventRow } from "../src/ui/ThreadEventRow";

const at = (seq: number) => ({ epoch: 1, seq });
const row = (seq: number, item: string, kind: RecordBody["kind"], status: RecordBody["status"], data: RecordBody["data"], run?: string) =>
  ({ ...at(seq), item: { kind, status, item, data, ts: seq * 1000, run } });
const records = [
  row(2, "m", "notice", "completed", { code: "settings_changed", model: "model-b", effort: "low" }),
  row(3, "e", "notice", "completed", { code: "settings_changed", model: "model-b", effort: "medium" }),
  row(4, "both", "notice", "completed", { code: "settings_changed", model: "model-c", effort: "high" }),
  row(5, "same", "notice", "completed", { code: "settings_changed", model: "model-c", effort: "high", fast: true }),
  row(7, "request", "notice", "completed", { code: "interrupt_requested" }, "turn"),
  { ...row(9, "turn", "run", "interrupted", { startedAt: 4000 }), firstSeq: 5, firstEpoch: 1 },
  row(10, "failure", "run", "failed", { failure: { class: "transport_error" } }),
  row(11, "restart", "notice", "completed", { code: "session_restarted", reason: "model_changed" }),
  row(13, "ended", "notice", "completed", { code: "limit_ended", reason: "runtime_switched" }),
];
const events = threadEvents([
  { at: at(1), runtimeEpoch: 0, runtime: "Codex", model: "model-a", effort: "low" },
  { at: at(12), runtimeEpoch: 1, runtime: "Claude Code", model: "model-d", effort: "high" },
], records, [permissionEvent("read_only", "auto_edit", at(14), 14000)!]);
const visible = records.flatMap(({ item, ...position }) => {
  const mapped = timelineItem(item);
  return mapped ? [{ item: mapped, position, threadId: "thread", seq: 0 }] : [];
});
visible.push({ item: { kind: "assistant", id: "output", md: "停止前的输出", streaming: false }, position: at(8), threadId: "thread", seq: 0 });
visible.sort((a,b) => a.position.seq - b.position.seq);
const items = insertThreadEvents({ records: visible, older: false, newer: false }, events);
mount(() => <View><Each of={items}>{(get) => {
  const item = get();
  if (item.kind === "thread_event") return <ThreadEventRow item={() => item} />;
  return <Text>{item.kind === "assistant" ? item.md : item.kind === "notice" ? item.title : ""}</Text>;
}}</Each></View>);
