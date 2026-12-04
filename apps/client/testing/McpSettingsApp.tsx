import { cleanup, host, keymap, mount, signal, Text, View } from "nsh";
import type { CommandActions } from "../src/commands/types";
import { memoryChatSettings } from "../src/data/chatSettings";
import type { McpServerSummary } from "../src/data/mcp-inventory";
import type { Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import { SettingsPage } from "../src/ui/settings/SettingsPage";

// Settings → 机器 → MCP on scripted machine inventories (Desktop-MCP, protocol §5.10). Every command is logged exactly as the signed
// source receives it (`call …`); the machine "publishes" its next inventory only when the fixture says so, because a value shown before
// that would be an optimistic one. Params:
//   machine   the page to open (default mac-mini; `legacy` advertises no mcpServers, `macbook` is offline, `bare` advertises an empty list)
//   ops=none  this client cannot sign any MCP command
//   conn      connection state of the account (default connected; behind = reconnecting, frozen = needs_recovery)
//   reply     how every command ends: applied (default) | stale_registration | not_found | unknown_rule | risk_changed | unclassified_tool |
//             config | unsupported_setting | not_client | fork | missing_checkpoint | wrong_account | expired | invalid | unavailable |
//             busy | unsupported | internal | list_behind | notsent | disconnected | unknown (no signed answer) | indeterminate
//   publish=never   the machine accepts a command but never publishes its next inventory
//   delay     milliseconds a command stays in flight
//   many=1    mac-mini has more tools than a page opens by default
//   huge=1    berth has 60 more tools and 60 more rules than a page draws at once
//   hostile=1 two servers named "tools" (user and project level), one with bidi controls and 256-character names
//   orphan=1  a project-level server whose project is not registered (it cannot be named)
//   alt+k     the machine reclassifies `deploy` as destructive (a newer inventory) while a dialog is open
//   alt+r     the machine drops the deny rule `rule_delete` (a newer inventory) while a dialog is open
//   alt+a     the machine now holds `deploy` as always_allow (a newer inventory) while a dialog is open
//   alt+n     the machine publishes a newer inventory that changes nothing a person sees
//   alt+m     mac-mini disappears from the directory while a dialog is open; the page moves to Studio, which has the same registration ids
const unavailable = async () => { throw new Error("Unavailable in the MCP settings fixture"); };
const calls = signal<string[]>([]);
const note = (entry: string) => calls.update(list => [...list, `call ${entry}`]);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const berth = (): McpServerSummary => ({
  id: "srv_berth", name: "berth", scope: "user", status: "connected",
  tools: [
    { id: "list_services", name: "list_services", risk: "read", setting: "always_allow" },
    { id: "get_logs", name: "get_logs", risk: "read", setting: "always_allow" },
    { id: "deploy", name: "deploy", risk: "write", setting: "ask" },
    { id: "delete_service", name: "delete_service", risk: "destructive", setting: "deny" },
    { id: "mystery", name: "mystery", risk: "unclassified", setting: "ask" },
    ...(host.params.many ? Array.from({ length: 30 }, (_, index): McpServerSummary["tools"][number] =>
      ({ id: `extra_${index}`, name: `extra_${index}`, risk: "read", setting: "ask" })) : []),
    ...(host.params.huge ? Array.from({ length: 60 }, (_, index): McpServerSummary["tools"][number] =>
      ({ id: `bulk_${index}`, name: `bulk_${index}`, risk: "read", setting: "ask" })) : []),
  ],
  rules: [
    { id: "rule_ask", decision: "ask", scope: "machine", tool: "deploy" },
    ...(host.params.huge ? Array.from({ length: 60 }, (_, index): NonNullable<McpServerSummary["rules"]>[number] =>
      ({ id: `rule_bulk_${index}`, decision: "allow", scope: "machine", tool: `bulk_${index}` })) : []),
    { id: "rule_list", decision: "allow", scope: "machine", tool: "list_services" },
    { id: "rule_logs", decision: "allow", scope: "machine", tool: "get_logs" },
    { id: "rule_delete", decision: "deny", scope: "machine", tool: "delete_service" },
    { id: "rule_ro", decision: "allow", scope: "server_readonly" },
  ],
});
const BIDI = String.fromCharCode(0x202e);
const ZERO = String.fromCharCode(0x200b);
const servers = (): McpServerSummary[] => [
  berth(),
  ...(host.params.hostile ? [
    { id: "srv_u", name: "tools", scope: "user", status: "connected", tools: [{ id: "run", name: "run", risk: "write", setting: "ask" }],
      rules: [{ id: "rule_u", decision: "allow", scope: "machine", tool: "run" }] } satisfies McpServerSummary,
    { id: "srv_p", name: "tools", scope: "project", project: "prj_pay", status: "connected", tools: [{ id: "run", name: "run", risk: "write", setting: "ask" }],
      rules: [{ id: "rule_p", decision: "allow", scope: "project", tool: "run" }] } satisfies McpServerSummary,
    { id: "srv_h", name: `ev${BIDI}il${ZERO}`, scope: "user", status: "connected", tools: [{ id: "long", name: "L".repeat(256), risk: "destructive", setting: "ask" }] } satisfies McpServerSummary,
  ] : []),
  ...(host.params.orphan ? [
    { id: "srv_o", name: "orphan", scope: "project", project: "prj_unknown", status: "connected", tools: [{ id: "go", name: "go", risk: "write", setting: "ask" }],
      rules: [{ id: "rule_o", decision: "deny", scope: "project", tool: "go" }] } satisfies McpServerSummary,
  ] : []),
  { id: "srv_gh", name: "github", scope: "user", status: "needs_auth", tools: [] },
  { id: "srv_pw", name: "playwright", scope: "project", project: "prj_pay", status: "failed",
    tools: [{ id: "navigate", name: "navigate", risk: "write", setting: "ask" }] },
  { id: "srv_fs", name: "filesystem", scope: "user", status: "disabled", tools: [{ id: "read_file", name: "read_file", risk: "read", setting: "ask" }] },
];
const machines = (): Machine[] => [
  { id: "mac-mini", name: "Mac mini", os: "macOS", online: true, lastSeen: "刚刚", inventorySeq: 10, mcpServers: servers() },
  { id: "studio", name: "Studio", os: "macOS", online: true, lastSeen: "刚刚", inventorySeq: 7, mcpServers: servers() },
  { id: "macbook", name: "MacBook Pro", os: "macOS", online: false, lastSeen: "2 小时前", inventorySeq: 4, mcpServers: servers() },
  { id: "bare", name: "dev-vm", os: "Linux", online: true, lastSeen: "刚刚", inventorySeq: 2, mcpServers: [] },
  { id: "legacy", name: "Old Linux", os: "Linux", online: true, lastSeen: "刚刚" },
];

/** The signed source throws a `CommandOutcomeError` for a refusal (a code and the signed result) or a bare `ProtocolError`. */
function failure(reply: string): unknown {
  const signed = (reason: string) => Object.assign(new Error(reason), { code: reason, result: { outcome: "rejected", reason } });
  switch (reply) {
    case "config": return signed("mcp_config_update_failed");
    case "unsupported": return signed("unsupported_op");
    case "internal": return signed("internal_error");
    case "list_behind": return Object.assign(new Error("list_behind"), { code: "list_behind" });
    case "notsent": return Object.assign(new Error("not_sent"), { code: "not_sent" });
    case "disconnected": return Object.assign(new Error("unavailable"), { code: "unavailable" });
    // The wait ran out with no signed answer: a bare `expired`, which is NOT a refusal.
    case "unknown": return Object.assign(new Error("expired"), { code: "expired" });
    case "indeterminate": return Object.assign(new Error("delivery_unknown"), { code: "delivery_unknown", result: { outcome: "indeterminate", reason: "delivery_unknown" } });
    default: return signed(reply);
  }
}

mount(() => {
  const source = new FakeDataSource();
  // The actions below reach the store only when a command runs, after it exists.
  let store!: ReturnType<typeof createStore>;
  const publish = (next: (servers: McpServerSummary[]) => McpServerSummary[]) => store.machines.set(store.machines().map(machine =>
    machine.id === "mac-mini" ? { ...machine, inventorySeq: (machine.inventorySeq ?? 0) + 1, mcpServers: next([...(machine.mcpServers ?? [])]) } : machine));
  /** One command: log what the signed source receives, then answer as the params say. The inventory follows only on `applied`. */
  const command = async (entry: string, change: () => void) => {
    note(entry);
    if (host.params.delay) await sleep(Number(host.params.delay));
    const reply = String(host.params.reply ?? "applied");
    if (reply !== "applied") throw failure(reply);
    if (host.params.publish !== "never") setTimeout(change, 30);
  };
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable, answer: unavailable,
    provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    ...(host.params.ops === "none" ? {} : {
      setMcpTool: (machine, server, tool, setting) => command(JSON.stringify({ op: "mcp_tool_setting", machine, server, tool, ...setting }),
        () => publish(list => list.map(entry => entry.id !== server ? entry : { ...entry, tools: entry.tools.map(item => item.id === tool ? { ...item, setting: setting.setting } : item) }))),
      revokeMcpRule: (machine, rule) => command(JSON.stringify({ op: "mcp_rule_revoke", machine, rule }),
        () => publish(list => list.map(entry => ({ ...entry, ...(entry.rules && { rules: entry.rules.filter(item => item.id !== rule) }) })))),
    }),
  };
  Object.assign(source, { commandActions });
  store = createStore(source, undefined, undefined, memoryChatSettings());
  void store.load().then(() => {
    store.machines.set(machines());
    store.registeredProjects.set([{ id: "prj_pay", name: "pay-gateway", machineId: "mac-mini", remote: null, branch: null, lastUsedAt: null, runtimes: [] }]);
    const conn = String(host.params.conn ?? "connected");
    source.setConnection(conn === "behind" ? "reconnecting" : conn === "frozen" ? "needs_recovery" : "connected");
  });
  keymap.bind({
    "alt+k": () => publish(list => list.map(entry => ({ ...entry, tools: entry.tools.map(tool => tool.id === "deploy" ? { ...tool, risk: "destructive" as const } : tool) }))),
    "alt+a": () => publish(list => list.map(entry => ({ ...entry, tools: entry.tools.map(tool => tool.id === "deploy" ? { ...tool, setting: "always_allow" as const } : tool) }))),
    "alt+r": () => publish(list => list.map(entry => ({ ...entry, ...(entry.rules && { rules: entry.rules.filter(rule => rule.id !== "rule_delete") }) }))),
    "alt+n": () => publish(list => list),
    "alt+m": () => store.machines.set(store.machines().filter(machine => machine.id !== "mac-mini")),
  }, { when: "always" });
  cleanup(() => store.dispose());
  return <View class="flex-1 bg-background">
    <SettingsPage store={store} close={() => {}} initialPage="machines"
      initialMachine={typeof host.params.machine === "string" ? host.params.machine : "mac-mini"} />
    <Each of={calls()}>{entry => <Text testID="call">{entry()}</Text>}</Each>
  </View>;
});
