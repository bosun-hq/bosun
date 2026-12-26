import React, { useState } from "react";
import { mcp, type BosunDataSource, type Machine, type MachineTools } from "@bosun/client-core";
import { Icon } from "../components/Icon.tsx";
import { Bullets, Button, ErrorLine, Modal } from "../components/kit.tsx";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { MachineTabs, reachable, Section } from "./parts.tsx";
import { ruleKey, toolKey, useMcpEditor, type McpEditor, type Outcome } from "./useMcpEditor.ts";
import { machinesInUse } from "../state/machine-roster.ts";
import "../styles/settings.css";

type Server = NonNullable<Machine["mcpServers"]>[number];
type Tool = Server["tools"][number];
type Confirming = { kind: "allow"; request: mcp.AllowRequest } | { kind: "revoke"; request: mcp.RevokeRequest };

/** MCP 服务器: what each tool of a machine's servers may do, and the rules that machine keeps about them. */
export function McpPage({ source, machineId, onSelectMachine }: {
  source: BosunDataSource; machineId: string | undefined; onSelectMachine: (id: string) => void;
}) {
  const machines = source.machineTools ? machinesInUse(source).filter(machine => machine.mcpServers) : [];
  const machine = machines.find(candidate => candidate.id === machineId) ?? machines[0];
  return (
    <div data-testid="settings-mcp-page" className="bosun-settings-body">
      {machine ? <>
        <MachineTabs id="mcp-machine" machines={machines} value={machine.id} onChange={onSelectMachine} />
        <MachineMcp key={machine.id} machine={machine} tools={source.machineTools!} />
      </> : <p className="set-empty">连接上报 MCP 服务器的机器后，可在这里管理工具权限。</p>}
    </div>
  );
}

function MachineMcp({ machine, tools }: { machine: Machine; tools: MachineTools }) {
  const editor = useMcpEditor(machine, tools);
  /** The servers that the user opened or closed against the default. */
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  const [allRules, setAllRules] = useState(false);
  const [confirming, setConfirming] = useState<Confirming>();
  const servers = machine.mcpServers ?? [];
  const projectName = (id: string) => machine.projects.find(project => project.id === id)?.name;
  const rows = mcp.ruleRows(servers, projectName);
  const rules = mcp.capRows(rows, allRules);
  const toggle = (id: string) => setFlipped(prev => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const pick = (server: Server, tool: Tool, value: mcp.McpSettingValue) => {
    if (value !== "always_allow") return void editor.set(server.id, tool.id, value);
    const request = mcp.allowRequest(servers, server.id, tool.id, machine, projectName);
    if (!request) return;
    editor.clear(toolKey(server.id, tool.id));
    setConfirming({ kind: "allow", request });
  };
  // Without an allow rule less runs by itself. Without one of the others more can, so that asks first.
  const revoke = (row: mcp.McpRuleRow) => {
    if (row.decision === "allow") return void editor.revoke(row.id);
    const request = mcp.revokeRequest(servers, row.id, machine, projectName);
    if (!request) return;
    editor.clear(ruleKey(row.id));
    setConfirming({ kind: "revoke", request });
  };
  return <>
    <Section title="MCP 服务器">
      {servers.length === 0 ? <p className="set-note" data-testid="mcp-empty">这台机器上没有 MCP 服务器。</p> : <>
        {servers.map(server => (
          <ServerRow key={server.id} server={server} project={server.scope === "project" ? projectName(server.project) : undefined} editor={editor}
            online={reachable(machine)} open={mcp.openByDefault(servers) !== flipped.has(server.id)} onToggle={() => toggle(server.id)}
            onPick={(tool, value) => pick(server, tool, value)} />
        ))}
        <p className="set-hint">{mcp.serversFooter}</p>
      </>}
    </Section>
    {rows.length > 0 && (
      <Section title="权限规则">
        {rules.shown.map(row => (
          <RuleRow key={row.id} row={row} machine={machine} editor={editor} onRevoke={() => revoke(row)}
            offered={row.decision === "allow" || mcp.revokeRequest(servers, row.id, machine, projectName) !== undefined} />
        ))}
        {rules.hidden > 0 && <Button testId="mcp-more-rules" label={`显示全部 ${rows.length} 条规则`} variant="tertiary" compact onClick={() => setAllRules(true)} />}
        <p className="set-hint">{mcp.rulesFooter}</p>
      </Section>
    )}
    {confirming && <Confirm confirming={confirming} editor={editor} onClose={() => setConfirming(undefined)} />}
  </>;
}

function Note({ editor, id, testId }: { editor: McpEditor; id: string; testId: string }) {
  const text = editor.note(id);
  return text ? <small data-testid={testId} data-failed={editor.failed(id) || undefined} role="status">{text}</small> : null;
}

function ServerRow({ server, project, editor, online, open, onToggle, onPick }: {
  server: Server; project: string | undefined; editor: McpEditor; online: boolean; open: boolean; onToggle: () => void;
  onPick: (tool: Tool, value: mcp.McpSettingValue) => void;
}) {
  const [all, setAll] = useState(false);
  const badge = mcp.statusBadges[server.status];
  const tools = mcp.capRows(server.tools, all);
  return (
    <div data-testid={`mcp-server:${server.id}`}>
      <div className="set-mcp">
        <span className="set-mcp__mark" aria-hidden="true">{mcp.serverMark(server.name)}</span>
        <div className="set-mcp__text">
          <b>{mcp.displayName(server.name)}<span className={`badge badge--${badge.tone}`} data-testid={`mcp-status:${server.id}`}>{badge.text}</span></b>
          <small>{mcp.serverSummary(server, project)}</small>
        </div>
        {server.tools.length > 0 && (
          <button type="button" className="set-mcp__toggle" data-testid={`mcp-toggle:${server.id}`} aria-expanded={open} onClick={onToggle}>
            {open ? "收起" : "展开"}<Icon name="chevron-down" size={14} />
          </button>
        )}
      </div>
      {open && tools.shown.map(tool => {
        const key = toolKey(server.id, tool.id);
        const off = !online || !mcp.toolWritable(server) || editor.busy(key);
        return (
          <div key={tool.id} className="set-mcp-tool" data-testid={`mcp-tool:${server.id}:${tool.id}`}>
            <div className="set-mcp__text">
              <code>{mcp.displayName(tool.name)}</code>
              <small>{mcp.riskLabels[tool.risk]}</small>
              <Note editor={editor} id={key} testId={`mcp-note:${server.id}:${tool.id}`} />
            </div>
            <DesktopSegGroup label={`${mcp.clip(mcp.displayName(server.name), 32)} 的 ${mcp.clip(mcp.displayName(tool.name), 32)} 的权限`}
              testId={`mcp-set:${server.id}:${tool.id}`} value={tool.setting} onChange={value => onPick(tool, value)}
              options={mcp.settingOptions.map(({ value, label }) => ({ id: value, label, disabled: off || !mcp.settingOffered(tool, value) }))} />
          </div>
        );
      })}
      {open && tools.hidden > 0 && (
        <div className="set-mcp-tool"><Button testId={`mcp-more:${server.id}`} label={`显示全部 ${server.tools.length} 个工具`} variant="tertiary" compact onClick={() => setAll(true)} /></div>
      )}
    </div>
  );
}

function RuleRow({ row, machine, editor, offered, onRevoke }: { row: mcp.McpRuleRow; machine: Machine; editor: McpEditor; offered: boolean; onRevoke: () => void }) {
  const key = ruleKey(row.id);
  const title = mcp.ruleTitle(row);
  return (
    <div className="set-rule set-rule--mcp" data-testid={`mcp-rule:${row.id}`}>
      <span className={`badge badge--${mcp.decisionTones[row.decision]}`}>{mcp.decisionLabels[row.decision]}</span>
      <div>
        <p>{title.map((part, index) => part.mono ? <code key={index}>{part.text}</code> : <span key={index}>{part.text}</span>)}</p>
        <small>{mcp.ruleWhere(row, machine.name)}</small>
        <Note editor={editor} id={key} testId={`mcp-rule-note:${row.id}`} />
      </div>
      <Button testId={`mcp-revoke:${row.id}`} ariaLabel={`撤销 ${mcp.clip(title.map(part => part.text).join(" "), 80)}`} label="撤销" variant="tertiary" compact
        disabled={!offered || !reachable(machine) || editor.busy(key)} onClick={onRevoke} />
    </div>
  );
}

/** Shows what was asked about only while that is still true of the machine. After that the reason stands in its place and nothing can be confirmed. */
function Confirm({ confirming, editor, onClose }: { confirming: Confirming; editor: McpEditor; onClose: () => void }) {
  const [attempt, setAttempt] = useState<mcp.McpFailureKind>();
  const allowing = confirming.kind === "allow";
  const { request } = confirming;
  const key = allowing ? toolKey(confirming.request.server, confirming.request.tool) : ruleKey(confirming.request.rule);
  const sending = editor.busy(key);
  const held = allowing ? mcp.allowStillHolds(editor.state(), confirming.request) : mcp.revokeStillHolds(editor.state(), confirming.request);
  const gone = sending ? undefined : held;
  const open = !gone && (!attempt || mcp.mcpCanRetry(attempt));
  const id = allowing ? "mcp-allow" : "mcp-revoke";
  const confirm = async () => {
    setAttempt(undefined);
    const outcome: Outcome = await (allowing ? editor.allow(confirming.request) : editor.revoke(confirming.request.rule, confirming.request));
    if (outcome.ok) onClose();
    else setAttempt(outcome.kind);
  };
  return (
    <Modal id={`${id}-dialog`} title={allowing ? mcp.allowTitle(confirming.request) : mcp.revokeTitle(confirming.request)} onClose={onClose} busy={sending}
      footer={close => <>
        <Button testId={`${id}-cancel`} label={open ? "取消" : "关闭"} variant="tertiary" disabled={sending} onClick={close} />
        {open && <Button testId={`${id}-confirm`} label={allowing ? mcp.allowConfirmLabel(confirming.request) : mcp.revokeConfirmLabel} busyLabel="正在发送…"
          variant="primary" busy={sending} onClick={() => confirm()} />}
      </>}>
      {gone ? <ErrorLine testId={`${id}-gone`}>{mcp.mcpFailureText(gone)}</ErrorLine>
        : <Bullets key={request.machineId} lines={allowing ? mcp.allowLines(confirming.request) : mcp.revokeLines(confirming.request)} />}
      {!gone && attempt && <ErrorLine testId={`${id}-error`}>{mcp.mcpFailureText(attempt)}</ErrorLine>}
    </Modal>
  );
}
