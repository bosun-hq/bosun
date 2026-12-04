// 检查 (Desktop-PR-Issue figure 5): the summary line, one row per check (status icon, name, the time beside it) with the failed
// ones first, and 在 GitHub 查看 for the PR's checks page. The shell has already asked for every `checks` page
// (TAB_SECTIONS.pr.checks); the rules are in src/data/pr-checks.ts and the classification in src/data/pr-panel.ts.
//
// A version 2 check run (§5.6.2, #749) also draws what the board's row has: the provider label beside the name (the check run's app
// name), its duration instead of the age, and 日志, a link to the run's page. They come only from a row that passes the protocol's
// version 2 check for this repository (src/data/pr-checks.ts); a version 1 row, a commit status or a run without the fields draws
// as it always did, with no empty column. Under the list, a ranking of this commit's durations when at least two rows have one.
//
// What the board draws and the data cannot: the failed run's log lines, 在 GitHub 重新运行失败项 (there is no rerun command) and the
// "最近 12 次运行" duration line (no run history, §5.6.2). None of them is drawn or faked.
import { computed, Image, signal, Text, View, type ImageAsset } from "nsh";
import { asGroup } from "../../a11y";
import { checksLine, checksTone, summarizeChecks } from "../../../data/pr-panel";
import {
  CHECKS_TRUNCATED, checkLabel, checkRunUrl, checksUrl, checkTime, dedupeChecks, formatDuration, groupChecks, isFailedKind, rankingKey, rankingToDraw,
  workflowLabels, type CheckKind,
} from "../../../data/pr-checks";
import circleCheck from "../../../../assets/icons/circle-check.svg";
import circleClock from "../../../../assets/icons/circle-clock.svg";
import circleMinus from "../../../../assets/icons/circle-minus.svg";
import circleSlash from "../../../../assets/icons/circle-slash.svg";
import circleX from "../../../../assets/icons/circle-x.svg";
import errorCircle from "../../../../assets/icons/error-circle.svg";
import help from "../../../../assets/icons/help.svg";
import stopCircle from "../../../../assets/icons/stop-circle.svg";
import { FishCard } from "../../charts/fish/Card";
import { HBarChart } from "../../charts/fish/HBarChart";
import { Icon, ink } from "../../kit";
import { openExternalLink } from "../../web-url";
import { Live, SectionState, toneClass } from "../parts";
import type { PrViewProps } from "../PrPanel";

/** How the shell lays this view out: `scroll` (its one Scroll and gutters) or `full` (the whole body, the view scrolls itself). */
export const LAYOUT = "scroll" as const;

const KIND_ICON: Record<CheckKind, ImageAsset> = {
  failed: circleX, action_required: errorCircle, expired: circleMinus, cancelled: stopCircle, pending: circleClock, unknown: help,
  passed: circleCheck, skipped: circleSlash, neutral: circleMinus,
};
// The kinds the summary line counts as failed are red, each with its own icon, so a row and the line agree.
const kindInk = (kind: CheckKind): string =>
  kind === "passed" ? ink.success : isFailedKind(kind) ? ink.danger : kind === "pending" ? ink.warningFg : ink.description;

export function ChecksView(props: PrViewProps) {
  const { ctx } = props;
  const checks = () => ctx.section("checks");
  // A commit status reported once per update shows once, its newest (the summary line counts what the list shows).
  const rows = () => dedupeChecks(checks().items);
  const summary = () => summarizeChecks({ items: rows(), more: checks().more, truncated: checks().truncated });
  // What is shown is not a live read (offline, a refresh that failed, or the previous snapshot's rows): time stands still at the capture.
  const snapshotAt = () => {
    const view = ctx.view();
    return ctx.offline() || checks().stale || (view.kind === "ready" && view.notice !== null) ? checks().fetchedAt : null;
  };
  const url = () => checksUrl(ctx.target);
  const repo = () => ctx.target.repo;
  // A provider label every row shares is not drawn (it would repeat on each row).
  const labels = computed(() => workflowLabels(rows(), repo()));
  // The ranking compares what was read (none for a prefix); drawing that failed hides these data, new data is tried again.
  const failedKey = signal<string | null>(null);
  const ranking = computed(() => rankingToDraw({ items: rows(), more: checks().more, truncated: checks().truncated }, repo(), failedKey()));
  return (
    <View testID="pr-slot:checks" class="gap-1">
      <If when={checks().loaded && rows().length > 0}>
        <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1.5 pb-1">
          <Text class="text-[15px] font-semibold text-title">检查</Text>
          <Text testID="pr-checks-summary" class={`text-sm ${toneClass(checksTone(summary()))}`}>{checksLine(summary())}</Text>
          <View class="flex-1" />
          <If when={url()}>
            {(href) => (
              <View role="link" testID="pr-checks-github" accessibilityLabel="在 GitHub 查看" onPress={() => openExternalLink(href())}
                class="h-7 shrink-0 flex-row items-center gap-1.5 rounded-full bg-fill px-3 active:bg-fill-medium">
                <Text class="text-[13px] font-medium text-title">在 GitHub 查看</Text>
                <View class="shrink-0"><Icon name="external" size={12} color={ink.subtitle} /></View>
              </View>
            )}
          </If>
        </View>
      </If>
      <Each of={groupChecks(rows())} key={(group) => group.kind}>
        {(group) => (
          <Each of={group().rows} key={(row) => row.id}>
            {(row) => (
              <View {...asGroup} testID={`pr-check:${row().id}`} accessibilityLabel={checkLabel(row(), group().kind)}
                class="min-h-11 flex-row items-center gap-2 border-b border-hairline">
                <Image src={KIND_ICON[group().kind]} style={{ width: 16, height: 16, flexShrink: 0, tintColor: kindInk(group().kind) }} />
                <View class="min-w-0 flex-1 flex-row items-center gap-2">
                  {/* The name keeps a floor; the label, which says less, gives way first. */}
                  <Text class="min-w-[72px] shrink truncate text-sm font-semibold text-title">{row().name}</Text>
                  <If when={labels().get(row().id)}>
                    {(workflow) => <Text testID={`pr-check-workflow:${row().id}`} class="min-w-0 max-w-[160px] shrink-[20] truncate text-[13px] text-description">{workflow()}</Text>}
                  </If>
                </View>
                <Live class="text-[13px] text-subtitle" read={(now) => checkTime(row(), group().kind, now || Date.now(), snapshotAt(), repo()) ?? undefined} />
                <If when={checkRunUrl(row(), repo())}>
                  {(href) => (
                    <View role="link" testID={`pr-check-link:${row().id}`} accessibilityLabel={`${row().name} 日志`} onPress={() => openExternalLink(href())}
                      class="h-9 shrink-0 flex-row items-center gap-1 rounded-full px-2 active:bg-fill-weak">
                      <Text class="text-[13px] text-info-fg">日志</Text>
                      <View class="shrink-0"><Icon name="external" size={12} color={ink.infoFg} /></View>
                    </View>
                  )}
                </If>
              </View>
            )}
          </Each>
        )}
      </Each>
      <If when={ranking().length > 0}>
        <FishCard testID="pr-checks-chart" title="检查用时" class="mt-3">
          <HBarChart
            testID="pr-checks-ranking"
            tooltipTestID="pr-checks-ranking:tooltip"
            rows={ranking}
            valueText={formatDuration}
            summary={() => `检查用时：${ranking().map((r) => `${r.label} ${formatDuration(r.value)}`).join("，")}`}
            rowTestID={(i) => `pr-checks-ranking:row:${i}`}
            onError={() => failedKey.set(rankingKey(ranking()))}
          />
        </FishCard>
      </If>
      <If when={checks().loaded && rows().length === 0}>
        <Text testID="pr-checks-empty" class="py-2 text-[13px] text-description">没有检查</Text>
      </If>
      <If when={checks().truncated}>
        <Text testID="pr-checks-truncated" class="pt-1 text-xs text-description">{CHECKS_TRUNCATED}</Text>
      </If>
      <SectionState ctx={ctx} section="checks" testID="pr-slot:checks" />
    </View>
  );
}
