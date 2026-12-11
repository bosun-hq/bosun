// Mobile-Thread's header: the back chevron, the title block (the title with the machine's presence line under it) and the buttons at
// the right (子任务, PR, 文件: none to three). The title block takes what the buttons leave, keeps 8pt from the first one at each
// side, and nothing in it is wider than it: the title and the presence line truncate, the presence dot never shrinks.
import { reduceMotion, Text, View, type JSX } from "nsh";
import { Dot } from "../kit";
import { measured } from "../measure";
import { HeaderButton, TOUCH } from "./kit";
import { headerEdgeOpacity, type Presence } from "./threadHeaderModel";
import { touch } from "./touch";

export function ThreadHeader(props: {
  title: string;
  presence: Presence | null;
  /** The title block opens the permission mode where the machine lets the person change it. */
  onTitle?: () => void;
  onBack: () => void;
  /** How far the timeline under the header is scrolled (pt): the header's bottom edge fades in over the first 8pt of it. */
  scrollOffset: number;
  /** The header's buttons, left to right (`HeaderButton`s). */
  trailing: JSX.Element;
}) {
  return (
    // At a large text size the two lines outgrow 52pt: the header then grows with them.
    <View testID="thread-header" ref={measured("header:root")} class="relative min-h-[52px] flex-row items-center px-2">
      <View class="shrink-0 flex-row items-center" style={{ minWidth: TOUCH }}>
        <HeaderButton icon="chevronLeft" label="返回" testID="mobile-back" onPress={props.onBack} />
      </View>
      <View ref={touch("thread-title")} role={props.onTitle ? "button" : "header"} testID="thread-title"
        accessibilityLabel={props.onTitle ? `${props.title}，权限模式` : props.title} onPress={props.onTitle}
        class="mx-2 min-w-0 flex-1 items-center justify-center" style={{ minHeight: TOUCH }}>
        <Text ref={measured("header:title")} class="max-w-full min-w-0 shrink truncate text-[17px] font-semibold leading-[22px] text-title">{props.title}</Text>
        <If when={props.presence}>
          {(line) => (
            // Keep the workspace suffix readable as the machine and project run out of room.
            <View accessible ref={measured("header:presence")} testID="thread-presence" accessibilityLabel={line().text} class="max-w-full min-w-0 flex-row items-center gap-1">
              <View ref={measured("header:dot")} class="shrink-0"><Dot color={line().online ? "bg-success" : "bg-fill-strong"} size={6} /></View>
              <Text ref={measured("header:presence-text")} class="min-w-0 shrink truncate text-xs leading-4 text-description">
                <Text>{line().machine}</Text>
                <Text>{line().project ? ` · ${line().project}` : ""}</Text>
              </Text>
              <If when={line().workspace}>
                {(workspace) => <Text class="max-w-[65%] min-w-0 shrink-0 truncate text-xs leading-4 text-description">{`· ${workspace()}`}</Text>}
              </If>
            </View>
          )}
        </If>
      </View>
      <View class="shrink-0 flex-row items-center justify-end">{props.trailing}</View>
      {/* The bottom edge of the header: a hairline over its last pixel (no room of its own), drawn once content scrolls under the
          header. Decorative: not read out, takes no touch. */}
      <View testID="thread-header-edge" ref={measured("header:edge")} class="absolute inset-x-0 bottom-0 h-px bg-hairline" accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants" style={{ opacity: headerEdgeOpacity(props.scrollOffset, reduceMotion()), pointerEvents: "none" }} />
    </View>
  );
}
