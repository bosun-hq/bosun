// Test app for ApprovalScreenshots.test.tsx: the approval states of Desktop-Interactions · 审批 and Desktop-MCP, drawn from
// the records the runtime adapters write (fixtures for the captures only). The scene is the app's storage `scene`;
// ⌘⌥1 holds the signed decision in flight so the locked card can be captured. It uses only what the card
// shows on origin/main too (TimelineRow, the store, approve/decline buttons), so the same file captures "before".
import { keymap, mount, signal, Storage, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import { createStore, type Store } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";

const record = (item: string, kind: string, status: string, data: Record<string, unknown>) =>
  timelineItem({ item, kind, status, ts: 1, data } as never)!;
const DEVICE = "dev_hnyccfuco4y7l3maun36zswrpd";
const AT = new Date(2026, 10, 27, 14, 32).getTime();
const FULL = { choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session", "project", "machine"] };
const ONCE = { choices: ["approve_once", "decline"], scope: ["once"] };

const rows = [
  record("s_cmd", "approval_request", "waiting", { request: "apr_cmd", bind: "bind_cmd", type: "command", tool: "Bash", reason: "跑签名相关的测试，确认回调修复没有回归", cwd: ".",
    command: { shell: "bun test src/pay_core/sign.test.ts" }, action: { command: { shell: "bun test src/pay_core/sign.test.ts" }, cwd: "~/work/pay-gateway" }, ...FULL }),
  record("s_long", "approval_request", "waiting", { request: "apr_long", bind: "bind_long", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: { shell: ["cd services/callback", "rm -rf build dist", "bun install --frozen-lockfile", "bun run build", "bun test --coverage", "bun run publish:dry"].join("\n") },
    action: {}, ...ONCE }),
  // Three lines and under the preview's length, but wide enough to wrap past three lines in a narrow window: only a
  // measured layout knows it is clamped.
  record("s_wrap", "approval_request", "waiting", { request: "apr_wrap", bind: "bind_wrap", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: { shell: ["bun run build --filter=@bosun/protocol --filter=@bosun/relay --force", "bun test packages/protocol --timeout 30000 --bail --coverage", "bun run typecheck --noEmit --pretty false --incremental"].join("\n") },
    action: {}, ...ONCE }),
  record("s_file", "approval_request", "waiting", { request: "apr_file", bind: "bind_file", type: "file_change", tool: "Edit", reason: null, cwd: ".", ...FULL,
    changes: [{ path: "src/pay_core/sign.py", kind: "update", additions: 2, deletions: 1,
      diff: "--- a/src/pay_core/sign.py\n+++ b/src/pay_core/sign.py\n@@ -10,2 +10,3 @@\n-    raw = json.dumps(body)\n+    raw = request.get_data()\n+    if not raw: raise BadRequest()\n     sig = hmac_sha256(secret, raw)\n" }] }),
  record("s_net", "approval_request", "waiting", { request: "apr_net", bind: "bind_net", type: "network", reason: "拉取 PR 状态并检查依赖版本", ...ONCE,
    action: { network: { host: "api.github.com", port: 443, protocol: "https" } } }),
  record("s_mcp", "approval_request", "waiting", { request: "apr_mcp", bind: "bind_mcp", type: "tool", tool: "mcp__berth__deploy", reason: null, ...FULL,
    action: { server: "berth", registration: "mcp_berth", risk: "write", name: "deploy", input: { service: "relay", branch: "main", env: "production" } } }),
  record("s_q2", "approval_request", "waiting", { request: "apr_q2", bind: "bind_q2", type: "tool", tool: "Read", reason: null, ...ONCE,
    action: { server: "claude", name: "Read", input: { file_path: "/work/demo/README.md" } } }),
  record("s_q3", "approval_request", "waiting", { request: "apr_q3", bind: "bind_q3", type: "network", reason: null, ...ONCE,
    action: { network: { host: "registry.npmjs.org", port: 443, protocol: "https" } } }),
  // Decided: allowed once, for the session, remembered for the project, denied, and withdrawn by the runtime.
  record("r_once", "approval_request", "completed", { request: "apr_r1", bind: "bind_r1", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: { shell: "git log --oneline -5" }, action: {}, ...FULL, resolution: { decision: "approve_once", by: DEVICE, at: AT } }),
  record("r_session", "approval_request", "completed", { request: "apr_r2", bind: "bind_r2", type: "file_change", tool: "Edit", reason: null, cwd: ".", ...FULL,
    changes: [{ path: "math.ts", kind: "update", additions: 2, deletions: 1, diff: "--- a/math.ts\n+++ b/math.ts\n@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d\n" }],
    resolution: { decision: "approve_session", by: DEVICE, at: AT } }),
  record("r_deny", "approval_request", "declined", { request: "apr_r3", bind: "bind_r3", type: "tool", tool: "mcp__berth__deploy", reason: null, ...FULL,
    action: { server: "berth", registration: "mcp_berth", risk: "write", name: "deploy", input: { service: "relay", env: "production" } },
    resolution: { decision: "decline", by: DEVICE, at: AT } }),
  record("r_cancel", "approval_request", "cancelled", { request: "apr_r4", bind: "bind_r4", type: "tool", tool: "spawn_task", reason: "turn_ended", native: null,
    action: { server: "bosun", name: "spawn_task", input: {} }, ...ONCE }),
];

const scenes: Record<string, string[]> = {
  command: ["s_cmd"], long: ["s_long"], wrap: ["s_wrap"], file: ["s_file"], network: ["s_net"], mcp: ["s_mcp"],
  receipts: ["r_once", "r_session", "r_deny", "r_cancel"],
  queue: ["s_cmd", "s_q2", "s_q3"],
};

const slow = { on: false };
let release: (() => void) | undefined;
class Source extends FakeDataSource {
  override async approve(...args: Parameters<FakeDataSource["approve"]>) {
    if (slow.on) await new Promise<void>((resolve) => { release = resolve; });
    return super.approve(...args);
  }
}

/** The scene is in the app's storage (`open`'s `storage`): only its records are in the thread, so the queue counts only them.
 * ⌘⌥1 holds the next signed decision in flight and ⌘⌥2 lets it go (keys, so nothing of the probe is drawn). */
mount(() => {
  keymap.bind({
    "mod+alt+1": () => { slow.on = true; },
    "mod+alt+2": () => { slow.on = false; release?.(); },
  });
  const store = signal<Store | undefined>(undefined);
  void Storage.getItem("scene").then((name) => {
    const ids = scenes[name ?? "command"] ?? [];
    const source = new Source({
      connectDelayMs: 0,
      timelineFixture: (thread, items) => thread === "t-pay" ? [...items.filter((item) => item.kind !== "approval"), ...rows.filter((row) => ids.includes(row.id))] : items,
    });
    const created = createStore(source);
    void created.load();
    store.set(created);
  });
  return (
    <View class="flex-1 bg-background p-4">
      <If when={store()}>
        {(s) => (
          <Each of={s().displayItems().filter((row) => row.kind === "approval")} key={(row) => row.id}>
            {(item) => <TimelineRow item={item} store={s()} />}
          </Each>
        )}
      </If>
    </View>
  );
});
