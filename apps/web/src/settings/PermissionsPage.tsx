import React, { useCallback, useEffect, useState } from "react";
import {
  offeredModes, PERMISSION_MODE_META, RULE_EFFECT_LABEL, ruleEffect, ruleMachines, rulesByProject, ruleSourceText, ruleText,
  type BosunDataSource, type Machine, type MachineTools, type ManagedPermissionRule,
} from "@bosun/client-core";
import { ChoiceSelect } from "../components/FormControls.tsx";
import { Button, ErrorLine, Waiting } from "../components/kit.tsx";
import { usePreferences } from "../state/preferences.tsx";
import { reachable, Row, Section } from "./parts.tsx";
import { machinesInUse } from "../state/machine-roster.ts";
import "../styles/settings.css";

type Loaded = { rules?: readonly ManagedPermissionRule[]; failed?: boolean };

/** The rules of each machine, read once it can be reached. */
function useMachineRules(tools: MachineTools | undefined, machines: readonly Machine[]) {
  const [loaded, setLoaded] = useState<Readonly<Record<string, Loaded>>>({});
  const read = useCallback(async (id: string) => {
    const next: Loaded = await tools!.permissionRules(id).then(rules => ({ rules }), () => ({ failed: true }));
    setLoaded(prev => ({ ...prev, [id]: next.rules ? next : { ...prev[id], failed: true } }));
  }, [tools]);
  const online = machines.filter(reachable).map(machine => machine.id).join(" ");
  useEffect(() => { for (const id of online.split(" ").filter(Boolean)) void read(id); }, [online, read]);
  const drop = (id: string, rule: string) =>
    setLoaded(prev => ({ ...prev, [id]: { rules: (prev[id]?.rules ?? []).filter(entry => entry.id !== rule) } }));
  return { loaded, read, drop };
}

/** 审批规则: the mode new threads start in, the rules that answer approvals, and what the machines allow at most. */
export function PermissionsPage({ source }: { source: BosunDataSource }) {
  const { defaultMode, setDefaultMode } = usePreferences();
  const tools = source.machineTools;
  const machines = machinesInUse(source);
  const modes = offeredModes(machines);
  const ruled = tools ? ruleMachines(machines) : [];
  const { loaded, read, drop } = useMachineRules(tools, ruled);
  const [revoking, setRevoking] = useState<string>();
  const [error, setError] = useState<{ rule: string; text: string }>();
  const devices = source.devices();
  const deviceName = (id: string) => {
    const device = devices.find(entry => entry.device === id);
    return device?.current ? "这台设备" : device?.name;
  };

  const revoke = async (machine: Machine, rule: ManagedPermissionRule) => {
    setRevoking(rule.id);
    setError(undefined);
    try {
      await tools!.revokePermissionRule(machine.id, rule);
      drop(machine.id, rule.id);
    } catch (reason) {
      const code = (reason as { code?: string }).code;
      // The rule is gone, or changed since it was read.
      if (code === "unknown_rule" || code === "stale_rule") await read(machine.id);
      if (code !== "unknown_rule") setError({ rule: rule.id, text: code === "stale_rule" ? "这条规则刚刚变了，请看过后再撤销。" : "没有撤销，请重试。" });
    }
    setRevoking(undefined);
  };
  const row = (machine: Machine, rule: ManagedPermissionRule) => (
    <div key={rule.id} className="set-rule" data-testid={`permission-rule:${rule.id}`}>
      <span data-effect={ruleEffect(rule)}>{RULE_EFFECT_LABEL[ruleEffect(rule)]}</span>
      <div>
        <code>{ruleText(rule)}</code>
        <small>{ruleSourceText(rule, deviceName)}</small>
        {error?.rule === rule.id && <ErrorLine>{error.text}</ErrorLine>}
      </div>
      <Button testId={`permission-revoke:${rule.id}`} ariaLabel={`撤销 ${ruleText(rule)}`} label="撤销" busyLabel="正在撤销…" variant="tertiary" compact
        busy={revoking === rule.id} disabled={!reachable(machine) || revoking !== undefined} onClick={() => revoke(machine, rule)} />
    </div>
  );
  const sessions = ruled.map(machine => ({ machine, rules: (loaded[machine.id]?.rules ?? []).filter(rule => rule.scope === "session") }))
    .filter(({ rules }) => rules.length > 0);

  return (
    <div data-testid="settings-permissions-page" className="bosun-settings-body">
      {modes.length > 1 && (
        <Section title="默认模式">
          <Row label="新线程" last>
            <ChoiceSelect ariaLabel="新线程的默认模式" testId="permission-default" value={modes.includes(defaultMode) ? defaultMode : modes[0]!}
              options={modes.map(mode => ({ value: mode, label: PERMISSION_MODE_META[mode].label }))} onChange={setDefaultMode} />
          </Row>
        </Section>
      )}
      {ruled.length === 0 && <p className="set-empty">连接支持审批规则的机器后，可在这里管理规则。</p>}
      {ruled.map(machine => {
        const { rules, failed } = loaded[machine.id] ?? {};
        const groups = rulesByProject(rules ?? [], machine);
        return (
          <Section key={machine.id} title={machine.name}>
            {!rules && (!reachable(machine) ? <p className="set-note">机器离线，暂时无法读取规则。</p>
              : !failed ? <p className="set-note"><Waiting>正在读取…</Waiting></p>
              : (
                <div className="set-failed">
                  <ErrorLine testId={`permission-error:${machine.id}`}>无法读取规则。</ErrorLine>
                  <Button testId={`permission-retry:${machine.id}`} label="重试" variant="tertiary" compact onClick={() => read(machine.id)} />
                </div>
              ))}
            {rules && groups.length === 0 && <p className="set-note">还没有规则。</p>}
            <div className="set-rules">
              {groups.map(group => (
                <div key={group.key} data-testid={`permission-group:${machine.id}:${group.key || "machine"}`}>
                  <h3>{group.label}</h3>
                  {group.rules.map(rule => row(machine, rule))}
                </div>
              ))}
            </div>
          </Section>
        );
      })}
      {sessions.length > 0 && (
        <Section title="本会话">
          <div className="set-rules">
            {sessions.map(({ machine, rules }) => (
              <div key={machine.id}>
                {ruled.length > 1 && <h3>{machine.name}</h3>}
                {rules.map(rule => row(machine, rule))}
              </div>
            ))}
          </div>
        </Section>
      )}
      {machines.length > 0 && (
        <Section title="机器权限上限">
          {machines.map((machine, index) => (
            <Row key={machine.id} label={machine.name} detail={`${machine.os} · ${reachable(machine) ? "在线" : "离线"}`} last={index === machines.length - 1}>
              <span className="badge badge--neutral">{PERMISSION_MODE_META[machine.permissionCap ?? "full_access"].label}</span>
            </Row>
          ))}
        </Section>
      )}
    </div>
  );
}
