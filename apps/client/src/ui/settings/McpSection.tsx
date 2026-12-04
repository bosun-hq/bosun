// Settings → 机器 → MCP 服务器 and 权限规则 (Desktop-MCP "设置 · 机器 · MCP", protocol §5.10): the machine's MCP servers with each tool's
// 每次询问 / 始终允许 / 禁止, and the rules the machine holds with 撤销. Drawn only for a machine that advertised `mcpServers` in its signed
// inventory. Every value is the verified inventory's, never the one just pressed; the signed commands, their gating and every refusal's
// wording are in ./mcp-editor.ts, src/data/mcp-guards.ts and src/data/mcp-settings.ts. 始终允许, and 撤销 of a deny or ask rule (which can
// widen what runs), need the person's confirmation. Names come from the machine: they are drawn through `displayName` and clipped in
// titles, buttons and labels; the row keeps the full name.
import { effect, signal, Text, token, untracked, View, windowSize } from "nsh";
import {
  allowConfirmLabel, allowLines, allowRequest, allowTitle, capRows, clip, decisionLabels, decisionTones, dialogHeight, displayName, mcpFailureMessages,
  openByDefault, revokeConfirmLabel, revokeLines, revokeRequest, revokeTitle, riskLabels, ruleRows, ruleTitle, ruleWhere, rulesFooter, serverMark,
  serversFooter, serverSummary, settingOffered, settingOptions, statusBadges, toolWritable,
  type AllowRequest, type McpFailureKind, type McpRuleRow, type McpSettingValue, type RevokeRequest,
} from "../../data/mcp-settings";
import { allowStillHolds, revokeStillHolds } from "../../data/mcp-guards";
import type { McpServerSummary, McpToolSummary } from "../../data/mcp-inventory";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";
import { Badge, Button } from "../kit";
import { Bullets, Modal } from "./AccountPage";
import { canRetry, mcpEditor, ruleKey, toolKey, type McpEditor, type Outcome } from "./mcp-editor";
import { Section } from "./parts";

/** The board's three segments: the raised one is what the machine reports. A segment the tool cannot take is disabled. */
function Segmented(props: { id: string; label: string; value: McpSettingValue; enabled: boolean; tool: McpToolSummary; pick: (value: McpSettingValue) => void }) {
  return <View role="radiogroup" accessibilityLabel={props.label} class="h-8 shrink-0 flex-row items-center gap-0.5 rounded-full bg-fill-weak p-0.5"
    classList={{ "opacity-60": !props.enabled }}>
    <Each of={settingOptions}>{option => {
      const on = () => props.value === option().value;
      const usable = () => props.enabled && settingOffered(props.tool, option().value);
      return <View role="radio" testID={`${props.id}:${option().value}`} accessibilityLabel={`${props.label}：${option().label}`}
        accessibilityState={{ checked: on(), selected: on() }} disabled={!usable()}
        onPress={() => { if (usable() && !on()) props.pick(option().value); }}
        class="h-7 shrink-0 justify-center rounded-full px-2.5" classList={{ "bg-surface shadow-xs": on() }}
        focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") }}>
        <Text class="text-xs font-medium" classList={{ "text-title": on(), "text-description": !on(), "opacity-40": !settingOffered(props.tool, option().value) }}>{option().label}</Text>
      </View>;
    }}</Each>
  </View>;
}

function Note(props: { id: string; text: string | undefined; failed: boolean }) {
  return <If when={props.text}>{text =>
    <Text testID={props.id} class="text-xs leading-4" classList={{ "text-danger": props.failed, "text-description": !props.failed }}>{text()}</Text>}</If>;
}

function ToolRow(props: { server: McpServerSummary; tool: McpToolSummary; editor: McpEditor; enabled: boolean; ask: (server: string, tool: string) => void }) {
  const key = () => toolKey(props.server.id, props.tool.id);
  const id = () => `mcp-set:${props.server.id}:${props.tool.id}`;
  const failed = () => props.editor.failure(key()) !== undefined;
  const pick = (value: McpSettingValue) => {
    if (value === "always_allow") props.ask(props.server.id, props.tool.id);
    else void props.editor.set(props.server.id, props.tool.id, value);
  };
  const narrow = () => windowSize().width < 640;
  return <View testID={`mcp-tool:${props.server.id}:${props.tool.id}`}
    class={`min-h-[60px] border-b border-hairline py-2.5 pl-[44px] pr-1 ${narrow() ? "items-start gap-2" : "flex-row items-center gap-4"}`}>
    <View class="min-w-0 gap-0.5" classList={{ "flex-1": !narrow() }}>
      <Text class="min-w-0 font-mono text-[13px] leading-5 text-title">{displayName(props.tool.name)}</Text>
      <Text class="text-xs leading-4 text-description">{riskLabels[props.tool.risk]}</Text>
      <Note id={`mcp-note:${props.server.id}:${props.tool.id}`} text={props.editor.note(key())} failed={failed()} />
    </View>
    <Segmented id={id()} label={`${clip(displayName(props.server.name), 32)} 的 ${clip(displayName(props.tool.name), 32)} 的权限`} value={props.tool.setting} tool={props.tool}
      enabled={props.enabled && toolWritable(props.server) && !props.editor.busy(key())} pick={pick} />
  </View>;
}

function ServerRow(props: { server: McpServerSummary; open: boolean; toggle: () => void; projectName: (project: string) => string | undefined; editor: McpEditor;
  ask: (server: string, tool: string) => void }) {
  const badge = () => statusBadges[props.server.status];
  const all = signal(false);
  const tools = () => capRows(props.server.tools, all());
  return <View testID={`mcp-server:${props.server.id}`}>
    <View class="min-h-[65px] flex-row items-center gap-3 border-b border-hairline px-1 py-3">
      <View class="h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-fill">
        <Text class="text-xs font-semibold text-title">{serverMark(props.server.name)}</Text>
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
          <Text class="min-w-0 shrink truncate text-sm font-medium leading-[22px] text-title">{displayName(props.server.name)}</Text>
          <View class="shrink-0"><Badge testID={`mcp-status:${props.server.id}`} text={badge().text} tone={badge().tone} /></View>
        </View>
        <Text class="text-xs leading-4 text-description">{serverSummary(props.server, props.server.scope === "project" ? props.projectName(props.server.project) : undefined)}</Text>
      </View>
      <If when={props.server.tools.length > 0}>
        <View class="shrink-0">
          <Button testID={`mcp-toggle:${props.server.id}`} label={props.open ? "收起" : "展开"} variant="tertiary" compact
            trailing="chevronDown" onPress={props.toggle} />
        </View>
      </If>
    </View>
    <If when={props.open}>
      <Each of={tools().shown} key={tool => tool.id}>{tool =>
        <ToolRow server={props.server} tool={tool()} editor={props.editor} enabled={props.editor.controls().toolEnabled} ask={props.ask} />}</Each>
      <If when={tools().hidden > 0}>
        <View class="items-start border-b border-hairline py-2 pl-[44px] pr-1">
          <Button testID={`mcp-more:${props.server.id}`} label={`显示全部 ${props.server.tools.length} 个工具`} variant="tertiary" compact onPress={() => all.set(true)} />
        </View>
      </If>
    </If>
  </View>;
}

/**
 * One confirmation, for 始终允许 or for revoking a deny/ask rule. It shows the text of the request it was opened with only while that is
 * still true of the inventory; when it is not (another machine, the tool or rule gone, the risk changed) the text is replaced by the
 * reason and the only way on is to close it, so the old text never sits beside a confirm button. A refusal of its own press shows here,
 * not an earlier press's refusal on the row.
 */
function ConfirmDialog(props: {
  prefix: string; title: string; lines: string[]; confirm: string; editor: McpEditor; key: string; machineId: string;
  holds: () => McpFailureKind | undefined; send: () => Promise<Outcome>; close: () => void;
}) {
  const attempt = signal<McpFailureKind | undefined>(undefined);
  const sending = () => props.editor.busy(props.key);
  const gone = () => props.holds();
  const kind = () => gone() ?? attempt();
  const retry = () => { const current = kind(); return current === undefined || (gone() === undefined && canRetry(current)); };
  // The dialog was opened for one machine and signs for that one only.
  effect(() => { if (props.editor.machineId() !== props.machineId) untracked(props.close); });
  const confirm = async () => {
    if (sending() || gone()) return;
    attempt.set(undefined);
    const outcome = await props.send();
    if (outcome.ok) props.close();
    else attempt.set(outcome.kind);
  };
  return <Modal id={`${props.prefix}-dialog`} title={props.title} close={props.close} height={dialogHeight(props.title, gone() ? [mcpFailureMessages[gone()!]] : props.lines)} dismissable={!sending()}>
    <If when={gone() === undefined} else={<Text testID={`${props.prefix}-gone`} class="text-sm leading-[22px] text-danger">{mcpFailureMessages[gone()!]}</Text>}>
      <Bullets lines={props.lines} />
    </If>
    <If when={gone() === undefined && attempt() !== undefined}>
      <Text testID={`${props.prefix}-error`} class="text-sm text-danger">{mcpFailureMessages[attempt()!]}</Text>
    </If>
    <View class="mt-1.5 flex-row flex-wrap justify-end gap-2">
      <View class="shrink-0"><Button testID={`${props.prefix}-cancel`} label={kind() !== undefined && !retry() ? "关闭" : "取消"} variant="tertiary" onPress={props.close} disabled={sending()} /></View>
      <If when={retry()}>
        <View class="shrink-0"><Button testID={`${props.prefix}-confirm`} label={sending() ? "正在发送…" : props.confirm} variant="primary" onPress={() => void confirm()} disabled={sending()} /></View>
      </If>
    </View>
  </Modal>;
}

function RuleRow(props: { row: McpRuleRow; machine: Machine; editor: McpEditor; last: boolean; revoke: (row: McpRuleRow) => void; offered: boolean }) {
  const key = () => ruleKey(props.row.id);
  const failed = () => props.editor.failure(key()) !== undefined;
  const enabled = () => props.offered && props.editor.controls().revokeEnabled && !props.editor.busy(key());
  const label = () => clip(ruleTitle(props.row).map(part => part.text).join(" "), 80);
  return <View testID={`mcp-rule:${props.row.id}`} class={`min-h-[58px] flex-row items-center gap-4 px-1 py-2.5 ${props.last ? "" : "border-b border-hairline"}`}>
    <View class="w-[44px] shrink-0 items-start"><Badge text={decisionLabels[props.row.decision]} tone={decisionTones[props.row.decision]} /></View>
    <View class="min-w-0 flex-1 gap-0.5">
      <View class="flex-row flex-wrap items-baseline gap-x-1">
        <Each of={ruleTitle(props.row)}>{part =>
          <Text class="text-sm leading-[22px] text-title" classList={{ "font-mono text-[13px]": !!part().mono }}>{part().text}</Text>}</Each>
      </View>
      <Text class="text-xs leading-4 text-description">{ruleWhere(props.row, props.machine.name)}</Text>
      <Note id={`mcp-rule-note:${props.row.id}`} text={props.editor.note(key())} failed={failed()} />
    </View>
    <View testID={`mcp-revoke:${props.row.id}`} role="button" accessibilityLabel={`撤销 ${label()}`} disabled={!enabled()}
      onPress={() => { if (enabled()) props.revoke(props.row); }}
      class="h-7 shrink-0 items-center justify-center rounded-full px-3 hover:bg-fill-weak active:bg-fill" classList={{ "opacity-40": !enabled() }}>
      <Text class="text-sm font-medium text-subtitle">撤销</Text>
    </View>
  </View>;
}

type Confirming = { kind: "allow"; request: AllowRequest } | { kind: "revoke"; request: RevokeRequest };

export function McpSections(props: { machine: Machine; store: Store }) {
  const editor = mcpEditor(() => props.machine, props.store);
  const servers = () => editor.controls().servers;
  const projectName = (project: string) =>
    props.store.registeredProjects().find(entry => entry.id === project && entry.machineId === props.machine.id)?.name;
  /** The servers the person opened or closed against the default (see `openByDefault`). */
  const flipped = signal<ReadonlySet<string>>(new Set());
  const open = (id: string) => openByDefault(servers() ?? []) !== flipped().has(id);
  const toggle = (id: string) => flipped.update(prev => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next; });
  /** The request on screen. It carries the machine it was opened for: the page may move to another machine while it is open. */
  const confirming = signal<Confirming | undefined>(undefined);
  const machine = () => ({ id: props.machine.id, name: props.machine.name });
  const askAllow = (server: string, tool: string) => {
    const request = allowRequest(servers(), server, tool, machine(), projectName);
    if (!request || !editor.controls().toolEnabled) return;
    // An earlier press's refusal is not this confirmation's.
    editor.clear(toolKey(server, tool));
    confirming.set({ kind: "allow", request });
  };
  const rows = () => ruleRows(servers() ?? [], projectName);
  const allRules = signal(false);
  const rules = () => capRows(rows(), allRules());
  /** An allow rule only narrows: one press. A deny or ask rule can widen what runs, so it asks first, and cannot when it cannot be named. */
  const revoke = (row: McpRuleRow) => {
    if (row.decision === "allow") { void editor.revoke(row.id); return; }
    const request = revokeRequest(servers(), row.id, machine(), projectName);
    if (!request || !editor.controls().revokeEnabled) return;
    editor.clear(ruleKey(row.id));
    confirming.set({ kind: "revoke", request });
  };
  const offered = (row: McpRuleRow) => row.decision === "allow" || revokeRequest(servers(), row.id, machine(), projectName) !== undefined;
  return <If when={servers()}>{list =>
    <>
      <Section title="MCP 服务器">
        <If when={list().length > 0} else={<Text testID="mcp-empty" class="px-1 text-sm text-description">这台机器上没有 MCP 服务器。</Text>}>
          <Each of={list()} key={server => server.id}>{server =>
            <ServerRow server={server()} open={open(server().id)} toggle={() => toggle(server().id)} projectName={projectName} editor={editor} ask={askAllow} />}</Each>
          <View class="px-1 pt-3"><Text class="text-xs leading-4 text-description">{serversFooter}</Text></View>
        </If>
      </Section>
      <If when={rows().length > 0}>
        <Section title="权限规则">
          <Each of={rules().shown} key={row => row.id}>{(row, index) =>
            <RuleRow row={row()} machine={props.machine} editor={editor} last={index() === rules().shown.length - 1 && rules().hidden === 0}
              revoke={revoke} offered={offered(row())} />}</Each>
          <If when={rules().hidden > 0}>
            <View class="items-start px-1 pt-2">
              <Button testID="mcp-more-rules" label={`显示全部 ${rows().length} 条规则`} variant="tertiary" compact onPress={() => allRules.set(true)} />
            </View>
          </If>
          <View class="px-1 pt-3"><Text class="text-xs leading-4 text-description">{rulesFooter}</Text></View>
        </Section>
      </If>
      <If when={confirming()}>{pending => {
        const current = pending();
        if (current.kind === "allow") {
          const request = current.request;
          return <ConfirmDialog prefix="mcp-allow" title={allowTitle(request)} lines={allowLines(request)} confirm={allowConfirmLabel(request)} editor={editor}
            key={toolKey(request.server, request.tool)} machineId={request.machineId} close={() => confirming.set(undefined)}
            holds={() => allowStillHolds(editor.state(), request)} send={() => editor.allow(request)} />;
        }
        const request = current.request;
        return <ConfirmDialog prefix="mcp-revoke" title={revokeTitle(request)} lines={revokeLines(request)} confirm={revokeConfirmLabel} editor={editor}
          key={ruleKey(request.rule)} machineId={request.machineId} close={() => confirming.set(undefined)}
          holds={() => revokeStillHolds(editor.state(), request)} send={() => editor.revoke(request.rule, request)} />;
      }}</If>
    </>}</If>;
}
