// Test app for ApprovalCards.test.tsx: the approval and tool-call rows a live thread has, built from the
// records the runtime adapters write, on the fake source. File-change
// paths are the display labels the adapter records ("math.ts"), not absolute paths.
import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";

const record = (item: string, kind: string, status: string, data: Record<string, unknown>) =>
  timelineItem({ item, kind, status, ts: 1, data } as never)!;
const GENERIC = "Bosun requires approval for this action.";
const DEVICE = "dev_hnyccfuco4y7l3maun36zswrpd";
const rows = [
  record("itm_read", "tool_call", "completed", { server: "claude", name: "Read", input: { file_path: "/work/demo/README.md" }, output: null }),
  // Two parallel Reads: two requests that read alike until the file is shown.
  record("itm_ap1", "approval_request", "waiting", { request: "apr_1", type: "tool", tool: "Read", reason: GENERIC,
    choices: ["approve_once", "decline"],
    action: { server: "claude", name: "Read", input: { file_path: "/work/demo/README.md" } }, scope: ["once"] }),
  record("itm_ap2", "approval_request", "waiting", { request: "apr_2", type: "tool", tool: "Read", reason: GENERIC,
    choices: ["approve_once", "decline"],
    action: { server: "claude", name: "Read", input: { file_path: "/work/demo/math.ts" } }, scope: ["once"] }),
  record("itm_ap3", "approval_request", "waiting", { request: "apr_3", type: "command", tool: "Bash", reason: GENERIC,
    choices: ["approve_once", "cancel"], scope: ["once"],
    command: { shell: "git log --oneline" }, cwd: ".", action: { command: { shell: "git log --oneline" }, cwd: "/work/demo" } }),
  record("itm_ap4", "approval_request", "waiting", { request: "apr_4", bind: "bind_4", type: "file_change", tool: "Edit", reason: GENERIC, cwd: ".",
    choices: ["approve_once", "approve_session", "cancel", "decline"], scope: ["once", "session", "project", "machine"],
    changes: [{ path: "math.ts", kind: "update", additions: 2, deletions: 1, diff: "--- a/math.ts\n+++ b/math.ts\n@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d\n" }] }),
  record("itm_ap5", "approval_request", "waiting", { request: "apr_5", type: "command", tool: "Bash", reason: null, cwd: "scripts",
    choices: ["approve_once", "decline", "cancel"], scope: ["once"],
    command: { shell: ["echo one", "echo two", "echo three", "echo four", "echo five", "echo six", "echo seven-hidden-line"].join("\n") }, action: {} }),
  // A registered MCP tool: its "machine" rule is signed as approve_once with that scope (protocol §5.3).
  record("itm_ap9", "approval_request", "waiting", { request: "apr_9", bind: "bind_9", type: "tool", tool: "mcp__berth__deploy", reason: null,
    choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session", "machine"],
    action: { server: "berth", registration: "mcp_berth", risk: "write", name: "deploy", input: { service: "relay" } } }),
  record("itm_ap8", "approval_request", "waiting", { request: "apr_8", type: "command", tool: "Bash", reason: null, cwd: "/etc/nginx",
    command: { shell: "ls" }, action: {}, choices: ["approve_once"], scope: ["once"] }),
  record("itm_multi", "approval_request", "waiting", { request: "apr_multi", type: "file_change", reason: null,
    choices: ["approve_once", "decline"], scope: ["once"],
    changes: [
      { path: "summary.txt", kind: "update", additions: 1, deletions: 1 },
      { path: "first-new.txt", kind: "add", additions: 1, deletions: 0, diff: "@@ -0,0 +1,1 @@\n+first proposed line\n" },
      { path: "second-new.txt", kind: "add", additions: 1, deletions: 0, diff: "@@ -0,0 +1,1 @@\n+second proposed line\n" },
    ] }),
  record("itm_ap6", "approval_request", "completed", { request: "apr_6", type: "tool", tool: "Read", reason: GENERIC,
    action: { server: "claude", name: "Read", input: { file_path: "/work/demo/README.md" } }, scope: ["once"],
    resolution: { decision: "approve_once", by: DEVICE, at: 1700000000000 } }),
  record("itm_ap7", "approval_request", "declined", { request: "apr_7", type: "file_change", tool: "Write", reason: null,
    changes: [{ path: "math.test.ts", kind: "add", diff: "--- /dev/null\n+++ b/math.test.ts\n@@\n+x\n" }],
    resolution: { decision: "decline", by: "policy", at: 1700000000000 } }),
  ...["turn_ended", "aborted"].map(reason => record(`itm_spawn_${reason}`, "approval_request", "cancelled", {
    request: `apr_spawn_${reason}`, bind: `bind_${reason}`, type: "tool", tool: "spawn_task", reason, native: null,
    action: { server: "bosun", name: "spawn_task", input: {} }, choices: ["approve_once", "decline"], scope: ["once"],
  })),
];
const source = new FakeDataSource({
  connectDelayMs: 0,
  // The demo thread's own approvals are not drawn here: the queue (one open card, a row for each other) counts only these.
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items.filter((item) => item.kind !== "approval"), ...rows] : items,
});

mount(() => {
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1 p-4">
      <Each of={store.displayItems().filter(row => rows.some(r => r.id === row.id))} key={row => row.id}>
        {(item) => <TimelineRow item={item} store={store} />}
      </Each>
    </View>
  );
});
