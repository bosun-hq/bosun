// Settings → 从 T3 导入. The T3 import runs on the machine that has T3 (`bosun import t3`); the client has no
// operation that starts it, so there is no import button. Claude Code and Codex sessions are imported by each
// machine's daemon on its own and are listed first, by machine and project. The page shows the latest reports.
import { cleanup, signal, Text, View } from "nsh";
import { nativeImportRows } from "../../data/native-import";
import { nativeHistoryConsent, type NativeHistoryPort } from "../../data/native-history-consent";
import type { T3ImportReport } from "../../data/t3";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";
import { Button } from "../kit";
import { Section, SettingRow, Toggle } from "./parts";

export const skippedReasons: Record<string, string> = {
  checkpoint: "Git 检查点保存在原仓库的隐藏引用中",
  link_request: "T3 的机器互链请求无法迁移",
};

const value = (text: string) => <Text class="text-sm text-subtitle">{text}</Text>;

function Skipped(props: { report: T3ImportReport }) {
  const skipped = () => Object.entries(props.report.items.skipped);
  const unknown = () => Object.entries(props.report.items.unknown);
  const count = () => (props.report.threads.deletedSkipped > 0 ? 1 : 0) + skipped().length + unknown().length;
  return <If when={count() > 0}>
    <View class="mt-5 gap-1">
      <Text class="px-1 text-xs font-medium text-description">跳过的内容</Text>
      <View>
        <If when={props.report.threads.deletedSkipped > 0}>
          <SettingRow label={`${props.report.threads.deletedSkipped} 个线程`} detail="已在 T3 删除" last={skipped().length + unknown().length === 0}><View /></SettingRow>
        </If>
        <Each of={skipped()} key={entry => entry[0]}>{(entry, index) =>
          <SettingRow label={`${entry()[1]} 条 ${entry()[0]}`} detail={skippedReasons[entry()[0]] ?? "导入器跳过此类型"}
            last={index() === skipped().length - 1 && unknown().length === 0}><View /></SettingRow>}
        </Each>
        <Each of={unknown()} key={entry => entry[0]}>{(entry, index) =>
          <SettingRow label={`${entry()[1]} 条 ${entry()[0]}`} detail="导入器无法识别此类型" last={index() === unknown().length - 1}><View /></SettingRow>}
        </Each>
      </View>
    </View>
  </If>;
}

function ReportSection(props: { name: string; report: T3ImportReport }) {
  const r = () => props.report;
  return <Section title={props.name}>
    <SettingRow label="项目" detail={`新增 ${r().projects.new} · 更新 ${r().projects.changed}`}>{value(`${r().projects.total} 个`)}</SettingRow>
    <SettingRow label="线程" detail={`新增 ${r().threads.new} · 更新 ${r().threads.changed} · 未变更 ${r().threads.unchanged}`}>{value(`${r().threads.total} 个`)}</SettingRow>
    <SettingRow label="已导入条目" last={Object.keys(r().items.skipped).length + Object.keys(r().items.unknown).length + r().threads.deletedSkipped === 0}>
      {value(`${r().items.mapped} / ${r().items.total}`)}
    </SettingRow>
    <Skipped report={r()} />
  </Section>;
}

/** One machine's Claude Code and Codex sessions by project, from its sealed report. */
function NativeSection(props: { store: Store; machineId: string; name: string; report: NonNullable<Machine["nativeImport"]> }) {
  const rows = () => nativeImportRows(props.report, props.machineId, props.store.registeredProjects(), props.store.registeredProjectsLoaded());
  return <Section title={`${props.name} · Claude Code 与 Codex`}>
    <Each of={rows()} key={row => row.key}>{(row, index) =>
      <SettingRow label={row().label} last={index() === rows().length - 1}>{value(`${row().count} 个${row().unit}`)}</SettingRow>}
    </Each>
  </Section>;
}

/**
 * This Mac's own bosund imports the Claude Code and Codex sessions that already sit on it only after the owner says so here. The
 * choice is made over the same-UID local control (never the relay); until the daemon answers, and when no paired daemon does,
 * nothing is drawn.
 */
function ConsentSection(props: { port: NativeHistoryPort }) {
  const consent = nativeHistoryConsent(props.port);
  const state = signal(consent.state());
  cleanup(consent.subscribe(() => state.set(consent.state())));
  cleanup(consent.dispose);
  void consent.refresh();
  const ready = () => { const current = state(); return current.kind === "ready" ? current : null; };
  return <If when={ready()}>{current =>
    <View testID="native-history-consent">
      <Section title="这台 Mac">
        <SettingRow label="导入 Claude Code 与 Codex 的会话" detail="加密导入这台 Mac 上已有的会话，导入后的原会话不可修改。关闭后不再读取新会话，已导入的会话保留。" last>
          <Toggle id="native-history-consent-switch" label="导入 Claude Code 与 Codex 的会话" value={current().enabled}
            disabled={current().busy || current().stale} onChange={enabled => void consent.set(enabled)} />
        </SettingRow>
        <If when={current().failed}><Text testID="native-history-consent-failed" class="px-1 pt-3 text-sm text-danger">没有改成功，请重试。</Text></If>
      </Section>
    </View>}</If>;
}

export function ImportPage(props: { store: Store }) {
  const s = props.store;
  const native = () => s.machines().flatMap(m => m.nativeImport && nativeImportRows(m.nativeImport, m.id, s.registeredProjects(), s.registeredProjectsLoaded()).length > 0
    ? [{ id: m.id, name: m.name, report: m.nativeImport }] : []);
  return <View testID="settings-import-page" class="gap-7">
    <If when={s.nativeHistoryConsent}>{port => <ConsentSection port={port()} />}</If>
    <Each of={native()} key={entry => entry.id}>
      {entry => <View testID={`native-import:${entry().id}`}><NativeSection store={s} machineId={entry().id} name={entry().name} report={entry().report} /></View>}
    </Each>
    <Section title="导入" action={<If when={s.t3ReportState() !== "unavailable"}>
      <Button testID="refresh-t3-report" label="刷新" disabled={s.t3ReportState() === "loading"} onPress={() => void s.refreshT3Reports()} />
    </If>}>
      <SettingRow label="在装有 T3 的机器上运行" last>
        <Text class="select-text font-mono text-[13px] text-subtitle">bosun import t3</Text>
      </SettingRow>
      <If when={s.t3ReportState() === "loading"}><Text class="px-1 pt-3 text-sm text-description">正在读取导入结果…</Text></If>
      <If when={s.t3ReportState() === "error"}><Text class="px-1 pt-3 text-sm text-danger">无法读取导入结果，请刷新重试。</Text></If>
      <If when={s.t3ReportState() === "ready" && s.t3Reports().length === 0}><Text class="px-1 pt-3 text-sm text-description">还没有导入结果</Text></If>
    </Section>
    <Each of={s.t3Reports().filter(entry => s.machine(entry.machineId))} key={entry => entry.machineId}>
      {entry => <ReportSection report={entry().report} name={s.machine(entry().machineId)!.name} />}
    </Each>
  </View>;
}
