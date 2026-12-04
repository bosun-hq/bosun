// iPhone timeline card for internal E2E encrypted Artifacts.
// Never mounts a WebView inside the timeline List; tapping pushes MobileRoute { kind: "artifact" }.
import { Text, token, View } from "nsh";
import type { ArtifactItem } from "../../../data/types";
import type { Store } from "../../../store";
import { openArtifact } from "../../artifact-opener";
import { artifactIcon, artifactMetaLine } from "../../cards/ArtifactCard";
import { Icon } from "../../kit";
import { TOUCH } from "../kit";
import { touch } from "../touch";

export function MobileArtifactCard(props: { item: () => ArtifactItem; store: Store }) {
  const item = props.item;
  const open = () => {
    const threadId = props.store.loadedId() ?? props.store.selectedId();
    if (!threadId || item().state !== "active") return;
    openArtifact(props.store, threadId, item().artifact);
  };

  return (
    <If
      when={item().state === "active"}
      else={
        <View
          accessible
          testID={`artifact-card-deleted:${item().artifact}`}
          accessibilityLabel={`${item().title}，已删除`}
          class="flex-row items-center gap-2.5 rounded-xl border border-hairline bg-fill-weak px-3.5 py-2.5"
        >
          <Icon name={artifactIcon(item().artifactKind)} size={15} color={token("description")} />
          <Text class="min-w-0 flex-1 truncate text-[15px] text-description">{item().title}</Text>
          <Text class="shrink-0 text-[13px] text-description">已删除</Text>
        </View>
      }
    >
      <View
        ref={touch(`artifact-card:${item().artifact}`)}
        role="button"
        testID={`artifact-card:${item().artifact}`}
        accessibilityLabel={`打开产物 ${item().title}`}
        onPress={open}
        class="flex-row items-center gap-3 rounded-2xl border border-hairline bg-surface px-3.5 py-3 shadow-xs active:bg-fill-weak"
        style={{ minHeight: TOUCH + 12 }}
      >
        <View class="h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-fill-weak">
          <Icon name={artifactIcon(item().artifactKind)} size={16} color={token("subtitle")} />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text testID={`artifact-title:${item().artifact}`} class="truncate text-[15px] font-medium leading-5 text-title">
            {item().title}
          </Text>
          <Text testID={`artifact-meta:${item().artifact}`} class="truncate text-[13px] leading-4 tabular-nums text-description">
            {artifactMetaLine(item())}
          </Text>
        </View>
        <Icon name="chevronRight" size={14} color={token("description")} />
      </View>
    </If>
  );
}
