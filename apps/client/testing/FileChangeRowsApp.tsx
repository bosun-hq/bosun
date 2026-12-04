// Test app for FileChangeRows.test.tsx: the whole window on the fake source with the thread's file-change
// records as a live thread has them. A new file on its own, then three consecutive records (a diff with no
// header, one whose diff was cut off, a second diff) that fold into one line. No command actions, so
// the diff opens as a plain review.
import { mount, View } from "nsh";
import { FakeProjectSource } from "./fixtures/projects";
import type { RecordBody } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import { createStore } from "../src/store";

const change = (item: string, changes: Record<string, unknown>[], status = "completed"): RecordBody =>
  ({ item, kind: "file_change", run: "run_1", status, ts: 1, data: { changes } }) as RecordBody;
const assistant = (item: string, text: string): RecordBody =>
  ({ item, kind: "assistant_message", status: "completed", ts: 1, data: { text } }) as RecordBody;

const records = [
  assistant("fc_say1", "先补测试。"),
  change("fc_add", [{ path: "tests/test_sign.py", kind: "add",
    diff: "--- /dev/null\n+++ b/tests/test_sign.py\n@@ -0,0 +1,2 @@\n+def test_signature():\n+    assert sign_callback(b'order-42')\n" }]),
  assistant("fc_say2", "再改实现和文档。"),
  change("fc_sign", [{ path: "src/pay_core/sign.py", kind: "update",
    diff: "--- a/src/pay_core/sign.py\n+++ b/src/pay_core/sign.py\n@@ -1,2 +1,3 @@\n-raw = json.dumps(body)\n+raw = request.get_data()\n+if raw is None: raise BadRequest()\n keep\n" }]),
  change("fc_readme", [{ path: "README.md", kind: "update", diff: "@@ -1 +1 @@\n-old", diffTruncated: true }]),
  change("fc_doc", [{ path: "docs/callbacks.md", kind: "update",
    diff: "--- a/docs/callbacks.md\n+++ b/docs/callbacks.md\n@@ -1,2 +1,2 @@\n-# Old\n+# Callback verification\n keep\n" }]),
  assistant("fc_say3", "改完了。"),
];
const source = new FakeDataSource({
  connectDelayMs: 0,
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items, ...records.map(record => timelineItem(record)!)] : items,
});

mount(() => {
  const store = createStore(source);
  void store.load();
  return <View class="flex-1"><AppShell store={store} projectSource={new FakeProjectSource()} /></View>;
});
