// Test app for ApprovalChoices.test.tsx: the app shell (no native module, so it runs headless) with pending approvals
// and probes. The records are what the daemon writes: the scopes they list decide the choices. One offers session,
// project and machine, one only session, a read only once, a program that can delete things machine, an MCP tool
// project; two (shell text, a network grant) list scopes that are never remembered; the last is decided on another
// device and names the rule it made (撤销 goes through the source's signed native_rule_revoke, stubbed here).
// Probes: `probe-calls` lists every signed approval the card sent (item, decision, scope, the bind it was reviewed
// against), and the rewrite buttons re-write a pending request the way the writer does (new bind, other scopes).
// The thread is the demo's t-pay on ~/work/pay-gateway, so in-project paths are relative to it.
import { host, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import type { ApprovalItem, TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { approvalAlerts } from "../src/ui/cards/approvalQueue";

const record = (item: string, kind: string, status: string, data: Record<string, unknown>, native?: Record<string, unknown>) =>
  timelineItem({ item, kind, status, ts: 1, data, native } as never)!;
const FULL = { choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session", "project", "machine"] };
const ONCE = { choices: ["approve_once", "decline"], scope: ["once"] };
const DEVICE = "dev_hnyccfuco4y7l3maun36zswrpd";
const ROOT = "~/work/pay-gateway";
const rows = [
  record("itm_c1", "approval_request", "waiting", { request: "apr_c1", bind: "bind_c1", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: ["bun", "test", "src/math.test.ts"], action: { command: ["bun", "test", "src/math.test.ts"], cwd: ROOT }, ...FULL }),
  record("itm_c2", "approval_request", "waiting", { request: "apr_c2", bind: "bind_c2", type: "file_change", tool: "Edit", reason: null, cwd: ".",
    changes: [{ path: "src/ui/panel.ts", kind: "update", additions: 1, deletions: 1, diff: "--- a/src/ui/panel.ts\n+++ b/src/ui/panel.ts\n@@ -1 +1 @@\n-a\n+b\n" }],
    choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session"] }),
  record("itm_c3", "approval_request", "waiting", { request: "apr_c3", bind: "bind_c3", type: "tool", tool: "Read", reason: null,
    action: { server: "claude", name: "Read", input: { file_path: `${ROOT}/src/math.ts` } }, choices: ["approve_once", "decline"], scope: ["once"] }),
  record("itm_c4", "approval_request", "waiting", { request: "apr_c4", bind: "bind_c4", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: ["rm", "-rf", "build dir"], action: {}, choices: ["approve_once", "decline"], scope: ["once", "machine"] }),
  record("itm_c5", "approval_request", "waiting", { request: "apr_c5", bind: "bind_c5", type: "tool", tool: "berth.deploy", reason: null,
    action: { server: "berth", name: "deploy", input: { service: "relay" } }, choices: ["approve_once", "decline"], scope: ["once", "project"] }),
  // Shell text and network grants are never remembered, whatever scopes the record lists.
  record("itm_c7", "approval_request", "waiting", { request: "apr_c7", bind: "bind_c7", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: { shell: "git log && rm -rf build" }, action: {}, ...FULL }),
  record("itm_c8", "approval_request", "waiting", { request: "apr_c8", bind: "bind_c8", type: "network", reason: null,
    action: { hosts: ["api.github.com"] }, ...FULL }),
  // A read-only MCP tool: the server's read-only tools are offered, so the dropdown also lists it (本会话都允许 ⌄).
  record("itm_c12", "approval_request", "waiting", { request: "apr_c12", bind: "bind_c12", type: "tool", tool: "mcp__berth__list_logs", reason: null,
    action: { server: "berth", registration: "mcp_berth", risk: "read", name: "list_logs", input: { service: "relay" } },
    choices: ["approve_once", "approve_session", "decline"], scope: ["once", "session", "machine", "server_readonly"] }),
  // A long exact action: its start is shown with how much is hidden, and a remembered scope needs it expanded first.
  record("itm_c10", "approval_request", "waiting", { request: "apr_c10", bind: "bind_c10", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: ["bun", "test", "--filter", "x".repeat(520)], action: { command: ["bun", "test", "--filter", "x".repeat(520)], cwd: ROOT }, ...FULL }),
  record("itm_c11", "approval_request", "waiting", { request: "apr_c11", bind: "bind_c11", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: { shell: ["cd services/callback", "rm -rf build dist", "bun install --frozen-lockfile", "bun run typecheck", "bun run lint", "bun run build", "bun test --coverage", "echo done"].join("\n") }, action: {}, ...ONCE }),
  ...(host.params.nativeBrowser ? [record("itm_native_browser", "approval_request", "waiting", {
    request: "apr_browser", bind: "bind_browser", type: "tool", actionKind: "mcp", tool: "mcp:chrome-devtools.new_page",
    action: { server: "chrome-devtools", name: "new_page", input: { url: "https://example.test/" }, inputDigest: "A".repeat(43) }, ...ONCE,
  })] : []),
  ...(host.params.nextTurnFeedback ? [record("itm_native_feedback", "approval_request", "waiting", {
    request: "apr_native_feedback", bind: "bind_native_feedback", type: "command", tool: "Bash",
    command: { shell: "echo fixture" }, action: { declineFeedback: "next_turn" }, ...ONCE,
  }, { provider: "codex", thread: "native_thread", item: "native_command" })] : []),
  // Decided on another device, which remembered it: the resolution carries the opaque rule id.
  record("itm_c6", "approval_request", "completed", { request: "apr_c6", bind: "bind_c6", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: ["bun", "run", "typecheck"], action: {}, ...FULL, resolution: { decision: "approve_once", by: DEVICE, at: 1700000000000, rule: "rul_native1" } }),
];

const calls = signal<string[]>([]);
// What the cards told the screen reader: `probe-heard`. (They never ask for the keyboard focus.)
const heard = signal<string[]>([]);
approvalAlerts.announce = (message) => heard.update((list) => [...list, message]);

const mode = { slow: false, fail: false, stale: false, hold: false };
let release: (() => void) | undefined;
/** Decisions the writer accepted whose record has not changed yet (probe-hold), landed by probe-land. */
const held: { item: string; decision: Parameters<FakeDataSource["approve"]>[2]; options?: Parameters<FakeDataSource["approve"]>[3] }[] = [];

/** The fake source, with what the signed source does on `approve`: refuse a request that no longer matches the bind the person reviewed. */
class Source extends FakeDataSource {
  override async approve(thread: string, item: string, decision: Parameters<FakeDataSource["approve"]>[2], options?: Parameters<FakeDataSource["approve"]>[3]) {
    const current = this.pending(thread, item);
    const expected = options?.expectedBinding;
    if (expected && current && (current.request !== expected.request || current.approvalBind !== expected.bind)) {
      throw Object.assign(new Error("Approval no longer matches the reviewed request"), { code: "bind_mismatch" });
    }
    calls.update((list) => [...list, `${item}:${decision}:${options?.scope ?? "once"}:${expected?.bind ?? "-"}`]);
    // Probes: hold the result of the signed command, or make the next one fail the way the signed source can.
    if (mode.slow) await new Promise<void>((resolve) => { release = resolve; });
    if (mode.fail) {
      mode.fail = false;
      throw Object.assign(new Error("boom"), { code: "internal_error" });
    }
    if (mode.stale) {
      mode.stale = false;
      throw Object.assign(new Error("Approval no longer matches the reviewed request"), { code: "bind_mismatch" });
    }
    // The writer took the decision, but its record does not show it yet: the card stays locked until probe-land.
    if (mode.hold) {
      held.push({ item, decision, options });
      return;
    }
    return super.approve(thread, item, decision, options);
  }

  /** The records catch up with the decisions the writer took. */
  async land(thread: string) {
    for (const entry of held.splice(0)) await super.approve(thread, entry.item, entry.decision, entry.options);
  }

  /** A new request arrives while the thread is open. */
  arrive(item: TimelineItem) {
    const inner = this as unknown as { writable(id: string): unknown; push(t: unknown, item: TimelineItem): void };
    inner.push(inner.writable("t-pay"), item);
  }

  private pending(thread: string, item: string): ApprovalItem | undefined {
    const inner = this as unknown as { writable(id: string): unknown; items(t: unknown): TimelineItem[] };
    return inner.items(inner.writable(thread)).find((i): i is ApprovalItem => i.kind === "approval" && i.id === item);
  }

  /** The writer re-writes a pending request: another bind and other scopes. */
  rewrite(item: string, patch: Partial<ApprovalItem>) {
    const inner = this as unknown as { writable(id: string): unknown; replace(t: unknown, item: TimelineItem): void };
    const current = this.pending("t-pay", item);
    if (current) inner.replace(inner.writable("t-pay"), { ...current, ...patch });
  }
}

const source = new Source({
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items.filter((item) => item.kind !== "approval"), ...rows] : items,
});
// The live source revokes with a signed native_rule_revoke; this stub only answers.
Object.assign(source, { commandActions: { revokeRememberedApproval: async () => {} } });

const Probe = (props: { id: string; run: () => void }) => (
  <View role="button" testID={props.id} onPress={props.run} class="bg-surface px-1"><Text class="text-[10px]">{props.id}</Text></View>
);

mount(() => {
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1">
      <AppShell store={store} />
      <View class="absolute bottom-1 left-1 flex-row gap-2">
        {/* c1 loses its project scope and gets a new bind: a machine rule must never replace the project one the person confirmed. */}
        <Probe id="probe-drop-project" run={() => source.rewrite("itm_c1", { approvalBind: "bind_c1_new", offeredScopes: ["once", "session", "machine"], scopes: ["session"] })} />
        <Probe id="probe-new-bind" run={() => source.rewrite("itm_c5", { approvalBind: "bind_c5_new" })} />
        <Probe id="probe-resolve" run={() => source.rewrite("itm_c2", { state: "approved" })} />
        <Probe id="probe-slow" run={() => { mode.slow = true; }} />
        <Probe id="probe-release" run={() => { mode.slow = false; release?.(); }} />
        <Probe id="probe-fail" run={() => { mode.fail = true; }} />
        <Probe id="probe-stale" run={() => { mode.stale = true; }} />
        <Probe id="probe-hold" run={() => { mode.hold = true; }} />
        <Probe id="probe-land" run={() => { mode.hold = false; void source.land("t-pay"); }} />
        <Probe id="probe-arrive" run={() => source.arrive(record("itm_c9", "approval_request", "waiting", { request: "apr_c9", bind: "bind_c9", type: "command", tool: "Bash", reason: null, cwd: ".",
          command: ["echo", "hi"], action: {}, choices: ["approve_once", "decline"], scope: ["once"] }))} />
        <Text testID="probe-calls" class="text-[10px]">{calls().join(" | ")}</Text>
        <Text testID="probe-heard" class="text-[10px]">{heard().join(" | ")}</Text>
      </View>
    </View>
  );
})
