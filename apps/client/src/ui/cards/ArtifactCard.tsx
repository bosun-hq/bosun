// Lightweight timeline card for internal E2E encrypted Artifacts.
// Never mounts a WebView inside the timeline List; clicking opens the artifact in the right panel (or mobile screen).
import { Text, token, View } from "nsh";
import { formatArtifactBytes } from "../../data/artifacts";
import type { ArtifactItem } from "../../data/types";
import type { Store } from "../../store";
import { openArtifact } from "../artifact-opener";
import { Icon, type IconName, ink } from "../kit";

export function artifactKindLabel(kind: ArtifactItem["artifactKind"]): string {
  switch (kind) {
    case "html":
      return "HTML";
    case "site":
      return "站点";
    case "markdown":
      return "Markdown";
    case "text":
      return "文本";
  }
}

export function artifactIcon(kind: ArtifactItem["artifactKind"]): IconName {
  return kind === "site" ? "globe" : "file";
}

export function artifactMetaLine(item: ArtifactItem): string {
  const parts: string[] = [artifactKindLabel(item.artifactKind)];
  if (item.artifactKind === "site" && item.files !== undefined) {
    parts.push(`${item.files} 个文件`);
  }
  parts.push(item.version > 1 ? `已更新 v${item.version}` : "v1");
  const size = formatArtifactBytes(item.bytes);
  if (size) parts.push(size);
  if (item.replies) parts.push("可回复");
  return parts.join(" · ");
}

export function ArtifactCard(props: { item: () => ArtifactItem; store: Store }) {
  const item = props.item;
  const threadId = () => props.store.loadedId() ?? props.store.selectedId();
  const isOpen = () => {
    const tab = props.store.split.active();
    return (
      props.store.split.layout().open &&
      tab?.kind === "artifact" &&
      tab.artifactId === item().artifact &&
      tab.threadId === threadId()
    );
  };
  const canOpen = () => !props.store.isSecondary && item().state === "active";
  const open = () => {
    const id = threadId();
    if (!id || !canOpen()) return;
    openArtifact(props.store, id, item().artifact);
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
          <Icon name={artifactIcon(item().artifactKind)} size={15} color={ink.description} />
          <Text class="min-w-0 flex-1 truncate text-sm text-description">{item().title}</Text>
          <Text class="shrink-0 text-xs text-description">已删除</Text>
        </View>
      }
    >
      <View
        accessible
        role={canOpen() ? "button" : undefined}
        testID={`artifact-card:${item().artifact}`}
        accessibilityLabel={canOpen() ? `打开产物 ${item().title}` : `${item().title}，${artifactMetaLine(item())}`}
        accessibilityState={canOpen() ? { selected: isOpen() } : undefined}
        onPress={canOpen() ? open : undefined}
        class="flex-row items-center gap-3 rounded-2xl border bg-surface px-3.5 py-3 shadow-xs"
        classList={{
          "hover:bg-fill-weak active:bg-fill": canOpen(),
          "border-primary": isOpen(),
          "border-hairline": !isOpen(),
        }}
        focusVisibleStyle={canOpen() ? { outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") } : undefined}
      >
        <View class="h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-fill-weak">
          <Icon name={artifactIcon(item().artifactKind)} size={16} color={isOpen() ? ink.title : ink.subtitle} />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text testID={`artifact-title:${item().artifact}`} class="truncate text-sm font-medium leading-5 text-title">
            {item().title}
          </Text>
          <Text testID={`artifact-meta:${item().artifact}`} class="truncate text-xs leading-4 tabular-nums text-description">
            {artifactMetaLine(item())}
          </Text>
        </View>
        <If when={canOpen()}>
          <View class="shrink-0 flex-row items-center gap-1">
            <If when={isOpen()} else={
              <>
                <Text class="text-xs font-medium text-subtitle">打开</Text>
                <Icon name="chevronRight" size={14} color={ink.description} />
              </>
            }>
              <Icon name="panelRight" size={14} color={ink.title} />
              <Text class="text-xs font-medium text-title">已打开</Text>
            </If>
          </View>
        </If>
      </View>
    </If>
  );
}
