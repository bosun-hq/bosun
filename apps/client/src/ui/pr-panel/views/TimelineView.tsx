// 动态 (Desktop-PR-Issue figure 2): what happened on the PR, oldest first, one icon and one line per event, with the body of a
// comment or review under it. The rows are the `timeline` section; the bodies are joined from `comments` and `reviews` and the
// first row from the overview (src/data/pr-timeline.ts says how). No avatars: the board draws an icon per event.
import { Image, Text, View, computed } from "nsh";
import commitIcon from "../../../../assets/icons/git-commit.svg";
import messageIcon from "../../../../assets/icons/message.svg";
import { ago, sectionNote } from "../../../data/pr-panel";
import { folded, timelineRows, type TimelineIcon, type TimelineRow, type TimelineTone } from "../../../data/pr-timeline";
import { Glyph } from "../../glyphs";
import { Icon, ink } from "../../kit";
import { cardMarkdown } from "../../markdown";
import { SafeMarkdown } from "../../SafeMarkdown";
import { Live } from "../parts";
import type { PrViewProps } from "../PrPanel";

/** The board's `.evsub`: 13pt in 20pt lines, in the description ink. */
const eventMarkdown = { ...cardMarkdown, root: "text-[13px] text-description" };

/** How the shell lays this view out: `scroll` (its one Scroll and gutters) or `full` (the view scrolls itself). */
export const LAYOUT = "scroll" as const;

const toneInk = (tone: TimelineTone): string =>
  tone === "info" ? ink.dsh : tone === "success" ? ink.successFg : tone === "danger" ? ink.danger : tone === "warning" ? ink.warningFg : ink.subtitle;

/** The icon of an event in the tone's ink: the board's own shapes where Bosun has them, a dot for the rest. */
function glyph(icon: TimelineIcon, color: string) {
  switch (icon) {
    case "pullRequest": return <Icon name="pullRequest" size={14} color={color} />;
    case "commit": return <Image src={commitIcon} style={{ width: 14, height: 14, tintColor: color }} />;
    case "comment": return <Image src={messageIcon} style={{ width: 14, height: 14, tintColor: color }} />;
    case "approve": return <Icon name="eye" size={14} color={color} />;
    case "changes": case "close": return <Glyph name="circleX" size={14} color={color} />;
    case "branch": return <Icon name="branch" size={14} color={color} />;
    case "people": return <Icon name="users" size={14} color={color} />;
    case "label": return <Icon name="list" size={14} color={color} />;
    case "link": return <Icon name="link" size={14} color={color} />;
    case "edit": return <Icon name="edit" size={14} color={color} />;
    case "dot": return <View class="h-1.5 w-1.5 rounded-full bg-subtitle" />;
  }
}

function EventIcon(props: { icon: TimelineIcon; tone: TimelineTone }) {
  const color = () => toneInk(props.tone);
  return (
    <View class="h-7 w-7 shrink-0 items-center justify-center rounded-full"
      classList={{
        "bg-info-bg": props.tone === "info", "bg-fill": props.tone === "neutral", "bg-success-bg": props.tone === "success",
        "bg-danger-bg": props.tone === "danger", "bg-warning-bg": props.tone === "warning",
      }}>
      {glyph(props.icon, color())}
    </View>
  );
}

function Row(props: { row: () => TimelineRow; last: () => boolean; view: PrViewProps }) {
  const row = props.row;
  // Kept by the panel, so a tab switch does not fold an opened body again.
  const open = props.view.ctx.remember(`timeline.open:${row().id}`, false);
  const shut = () => folded(row(), open());
  return (
    <View testID={`pr-event:${row().id}`} class="min-h-[42px] flex-row gap-3">
      <View class="w-7 shrink-0 items-center">
        <EventIcon icon={row().icon} tone={row().tone} />
        <If when={!props.last()}><View class="mx-0 my-[3px] w-px flex-1 bg-hairline" /></If>
      </View>
      <View class="min-w-0 flex-1 pb-3.5 pt-[3px]">
        <View class="flex-row flex-wrap items-baseline gap-x-1.5">
          <If when={row().actor}>{(actor) => <Text class="text-sm font-semibold text-title">{actor()}</Text>}</If>
          <Text class="text-sm text-body">{row().text}</Text>
          <Live class="text-[13px] text-description" read={(now) => `· ${ago(row().at, now || Date.now())}`} />
        </View>
        <If when={row().body}>
          {(body) => (
            <View testID={`pr-event-body:${row().id}`} class="gap-1 pt-0.5">
              <If when={body().place}>{(place) => <Text class="font-mono text-xs text-description">{place()}</Text>}</If>
              <View classList={{ "max-h-[120px] overflow-hidden": shut() }}>
                <SafeMarkdown markdown={body().markdown} pullRequests={props.view.store} selectable classes={eventMarkdown} />
              </View>
              <If when={body().truncated}><Text class="text-xs text-description">内容过长，已截断</Text></If>
              <If when={body().long}>
                <View role="button" testID={`pr-event-fold:${row().id}`} accessibilityLabel={shut() ? "展开" : "收起"} onPress={() => open.set(!open())}
                  class="h-6 flex-row items-center gap-1 self-start rounded-full pr-2 active:bg-fill-weak">
                  <Icon name={shut() ? "chevronDown" : "chevronRight"} size={12} color={ink.description} />
                  <Text class="text-[13px] font-medium text-subtitle">{shut() ? "展开" : "收起"}</Text>
                </View>
              </If>
            </View>
          )}
        </If>
      </View>
    </View>
  );
}

/** The board's `.sk` rows: an icon and a line each, where the events will be. */
function RowsSkeleton() {
  return (
    <View testID="pr-slot:timeline:loading" accessibilityLabel="正在读取" class="gap-3.5 pt-1">
      <Each of={["w-[58%]", "w-[74%]", "w-[46%]"]} key={(width) => width}>
        {(width) => (
          <View class="flex-row items-center gap-3">
            <View class="h-7 w-7 rounded-full bg-fill" />
            <View class={`h-3.5 rounded-lg bg-fill ${width()}`} />
          </View>
        )}
      </Each>
    </View>
  );
}

export function TimelineView(props: PrViewProps) {
  const { ctx } = props;
  const section = () => ctx.section("timeline");
  const comments = () => ctx.section("comments");
  const reviews = () => ctx.section("reviews");
  const rows = computed(() => {
    const overview = ctx.overview();
    return timelineRows({
      kind: overview.kind,
      opened: { author: overview.summary.author, createdAt: overview.summary.createdAt },
      events: section().items, comments: comments().items, reviews: reviews().items,
    });
  });
  const note = () => sectionNote(section(), { read: ctx.canRead(), refreshing: ctx.refreshing() });
  return (
    <View testID="pr-slot:timeline" class="pt-1">
      <Each of={rows()} key={(row) => row.id}>
        {(row) => <Row row={row} last={() => row().id === rows().at(-1)?.id && !section().more && !note() && !section().error} view={props} />}
      </Each>
      <If when={section().error}>
        <View testID="pr-slot:timeline:error" class="flex-row flex-wrap items-center gap-2 py-2 pl-10">
          <Text class="min-w-0 shrink text-[13px] text-description">无法读取动态</Text>
          <View role="button" testID="pr-slot:timeline:retry" accessibilityLabel="重试" onPress={() => void ctx.retry("timeline")}
            class="h-7 shrink-0 items-center justify-center rounded-full bg-fill px-3 active:bg-fill-medium">
            <Text class="text-[13px] font-medium text-title">重试</Text>
          </View>
        </View>
      </If>
      <If when={note() === "uncached"}>
        <Text testID="pr-slot:timeline:uncached" class="py-2 pl-10 text-[13px] text-description">现在读不到，也没有缓存这部分</Text>
      </If>
      <If when={note() === "loading"}><RowsSkeleton /></If>
      <If when={section().loaded && section().items.length === 0}>
        <Text testID="pr-slot:timeline:empty" class="pl-10 text-[13px] text-description">还没有其他动态</Text>
      </If>
      <If when={section().more}>
        <View role="button" testID="pr-slot:timeline:more" accessibilityLabel="显示更多" onPress={() => void ctx.more("timeline")}
          class="ml-10 mt-1 h-8 items-center justify-center self-start rounded-full bg-fill px-3.5 active:bg-fill-medium">
          <Text class="text-sm font-medium text-title">{section().loading ? "正在读取…" : "显示更多"}</Text>
        </View>
      </If>
      <If when={section().truncated}>
        <Text testID="pr-slot:timeline:truncated" class="pl-10 pt-1 text-xs text-description">动态过多，只显示前面的部分</Text>
      </If>
    </View>
  );
}
