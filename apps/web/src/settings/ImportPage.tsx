import React, { useEffect, useRef, useState } from "react";
import {
  nativeHistoryConsent, nativeImportRows, type BosunDataSource, type NativeHistoryConsent, type NativeHistoryPort, type NativeHistoryState,
} from "@bosun/client-core";
import { ErrorLine, Toggle } from "../components/kit.tsx";
import { Group } from "./phone-kit.tsx";
import { Row, Section } from "./parts.tsx";
import { machinesInUse } from "../state/machine-roster.ts";
import "../styles/settings.css";

const TITLE = "导入 Claude Code 与 Codex 的会话";

/** 导入: the sessions of Claude Code and Codex from before Bosun, which each machine brings in by itself once that is allowed on it. */
export function ImportPage({ source, phone = false }: { source: BosunDataSource; phone?: boolean }) {
  const machines = machinesInUse(source).filter(machine => machine.nativeImportConsent !== undefined);
  const local = source.nativeHistory;
  const parts = machines.map(machine => ({
    machine,
    rows: machine.nativeImport ? nativeImportRows(machine.nativeImport, machine.projects) : [],
    state: machine.nativeImportConsent ? "已开启" : "未开启",
  }));
  const how = "导入只能在那台机器上开启：在装了 Bosun 桌面版的 Mac 上，打开设置里的“隐私、存储与导入”，再选“导入”。";
  if (phone) {
    return <>
      {parts.map(({ machine, rows, state }) => (
        <Group key={machine.id} label={machine.name} testId={`native-import:${machine.id}`}>
          <Fact label={TITLE} value={state} />
          {rows.map(row => <Fact key={row.key} label={row.label} value={`${row.count} 个${row.unit}`} />)}
        </Group>
      ))}
      {parts.length === 0 && <p className="settings-page__missing">还没有能导入会话的机器</p>}
      <p className="settings-note">{how}</p>
    </>;
  }
  return (
    <div data-testid="settings-import-page" className="bosun-settings-body">
      {local && <LocalConsent port={local} />}
      {parts.map(({ machine, rows, state }) => (
        <div key={machine.id} data-testid={`native-import:${machine.id}`}>
          <Section title={`${machine.name} · Claude Code 与 Codex`}>
            <Row label="导入以前的会话" last={rows.length === 0}><span className="set-value">{state}</span></Row>
            {rows.map((row, index) => (
              <Row key={row.key} label={row.label} last={index === rows.length - 1}><span className="set-value">{row.count} 个{row.unit}</span></Row>
            ))}
          </Section>
        </div>
      ))}
      {parts.length === 0 && !local && <p className="set-empty">还没有能导入会话的机器。</p>}
      {!local && <p className="set-note">{how}</p>}
    </div>
  );
}

const Fact = ({ label, value }: { label: string; value: string }) => (
  <div className="settings-row">
    <span className="settings-row__title">{label}</span>
    <span className="settings-row__value">{value}</span>
  </div>
);

/** Asks the daemon on this computer. Nothing is drawn while there is none to answer. */
function LocalConsent({ port }: { port: NativeHistoryPort }) {
  const [state, setState] = useState<NativeHistoryState>({ kind: "loading" });
  const consent = useRef<NativeHistoryConsent>(undefined);
  useEffect(() => {
    const asked = consent.current = nativeHistoryConsent(port);
    asked.subscribe(() => setState(asked.state()));
    void asked.refresh();
    return () => asked.dispose();
  }, [port]);
  if (state.kind !== "ready") return null;
  return (
    <div data-testid="native-history-consent">
      <Section title="这台 Mac">
        <Row label={TITLE} detail="加密导入这台 Mac 上已有的会话，导入后的原会话不可修改。关闭后不再读取新会话，已导入的会话保留。" last>
          <Toggle testId="native-history-consent-switch" label={TITLE} checked={state.enabled} disabled={state.busy || state.stale}
            onChange={enabled => consent.current?.set(enabled)} />
        </Row>
        {state.failed && <ErrorLine testId="native-history-consent-failed">没有改成功，请重试。</ErrorLine>}
      </Section>
    </div>
  );
}
