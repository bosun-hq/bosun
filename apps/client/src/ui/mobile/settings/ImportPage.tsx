// 从 T3 导入: the import runs on the machine that has T3 (`bosun import t3`); the client has no operation that starts it, so
// there is no import button. The page shows each machine's latest report, as the desktop page does.
import { effect, Text, untracked, View } from "nsh";
import type { T3ImportReport } from "../../../data/t3";
import type { Store } from "../../../store";
import { skippedReasons } from "../../settings/ImportPage";
import { GroupRow } from "../kit";
import { Block, LabelAction, PageFrame, Rule } from "./parts";

function Stat(props: { label: string; value: string; detail?: string; mono?: boolean }) {
  return (
    <GroupRow>
      <View class="min-h-12 min-w-0 flex-1 flex-row items-center gap-2 py-2">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-[17px] text-body">{props.label}</Text>
          <If when={props.detail}><Text class="text-[13px] leading-[18px] text-description" classList={{ "select-text font-mono": !!props.mono }}>{props.detail}</Text></If>
        </View>
        <If when={props.value}><Text class="shrink-0 text-[17px] text-description">{props.value}</Text></If>
      </View>
    </GroupRow>
  );
}

function skippedRows(report: T3ImportReport): { label: string; detail: string }[] {
  return [
    ...(report.threads.deletedSkipped > 0 ? [{ label: `${report.threads.deletedSkipped} 个线程`, detail: "已在 T3 删除" }] : []),
    ...Object.entries(report.items.skipped).map(([kind, count]) => ({ label: `${count} 条 ${kind}`, detail: skippedReasons[kind] ?? "导入器跳过此类型" })),
    ...Object.entries(report.items.unknown).map(([kind, count]) => ({ label: `${count} 条 ${kind}`, detail: "导入器无法识别此类型" })),
  ];
}

function Report(props: { name: string; report: T3ImportReport }) {
  const r = () => props.report;
  return (
    <>
      <Block label={props.name} testID={`import-report:${props.name}`}>
        <Stat label="项目" value={`${r().projects.total} 个`} detail={`新增 ${r().projects.new} · 更新 ${r().projects.changed}`} />
        <Rule />
        <Stat label="线程" value={`${r().threads.total} 个`} detail={`新增 ${r().threads.new} · 更新 ${r().threads.changed} · 未变更 ${r().threads.unchanged}`} />
        <Rule />
        <Stat label="已导入条目" value={`${r().items.mapped} / ${r().items.total}`} />
      </Block>
      <If when={skippedRows(r()).length > 0}>
        <Block label="跳过的内容">
          <Each of={skippedRows(r())} key={(row) => row.label}>{(row, index) => <>
            <If when={index() > 0}><Rule /></If>
            <Stat label={row().label} value="" detail={row().detail} />
          </>}</Each>
        </Block>
      </If>
    </>
  );
}

export function ImportPage(props: { store: Store; onBack: () => void }) {
  const s = props.store;
  effect(() => { untracked(() => { void s.refreshT3Reports(); }); });
  return (
    <PageFrame title="从 T3 导入" testID="settings-page:import" onBack={props.onBack}>
      <>
        <Block label="导入" labelTrailing={<If when={s.t3ReportState() !== "unavailable"}>
          <LabelAction label="刷新" testID="refresh-t3-report" disabled={s.t3ReportState() === "loading"} onPress={() => void s.refreshT3Reports()} />
        </If>}>
          <Stat label="在装有 T3 的机器上运行" value="" detail="bosun import t3" mono />
        </Block>
        <If when={s.t3ReportState() === "loading"}><Text class="px-1 text-[15px] text-description">正在读取导入结果…</Text></If>
        <If when={s.t3ReportState() === "error"}><Text testID="import-error" class="px-1 text-[15px] text-danger">无法读取导入结果，请刷新重试。</Text></If>
        <If when={s.t3ReportState() === "ready" && s.t3Reports().length === 0}><Text testID="import-empty" class="px-1 text-[15px] text-description">还没有导入结果</Text></If>
        <Each of={s.t3Reports().filter((entry) => s.machine(entry.machineId))} key={(entry) => entry.machineId}>
          {(entry) => <Report report={entry().report} name={s.machine(entry().machineId)!.name} />}
        </Each>
      </>
    </PageFrame>
  );
}
