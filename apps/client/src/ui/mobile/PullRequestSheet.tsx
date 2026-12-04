// The thread's pull requests as a list: the header's PR button opens it when the thread tracks more than one (the desktop's details card
// lists the same PRs). A row opens that PR's page.
import { safeArea, Scroll, Text, token, View } from "nsh";
import { Sheet } from "nsh/base";
import type { PullRequest } from "../../data/types";
import type { Store } from "../../store";
import { Icon, ink } from "../kit";
import { openPr } from "../PullRequests";
import { SheetHeader } from "./ThreadSheets";
import { touch } from "./touch";

const stateText: Record<PullRequest["state"], string> = { open: "", merged: " · 已合并", closed: " · 已关闭" };

export function PullRequestSheet(props: { store: Store; pullRequests: readonly PullRequest[]; open: boolean; onClose: () => void }) {
  const tint = (pr: PullRequest) => pr.state === "merged" ? ink.dsh : pr.state === "closed" ? ink.helper : ink.success;
  return (
    <Sheet open={props.open} accessibilityLabel="拉取请求" closeOnSwipe popupClass="max-h-[75%] rounded-t-[20px] bg-background"
      popupStyle={{ paddingBottom: Math.max(safeArea().bottom, 20) }} backdropClass="bg-overlay"
      onOpenChange={(event) => { if (!event.open) props.onClose(); }}>
      <View testID="pull-requests-sheet" class="min-h-0 shrink">
        <SheetHeader title="拉取请求" closeID="pull-requests-close" onClose={props.onClose} />
        <Scroll class="min-h-0 shrink px-5">
          <Each of={props.pullRequests} key={(pr) => `${pr.repo}#${pr.number}`}>
            {(pr) => (
              <View ref={touch(`thread-pr:${pr().number}`)} role="button" testID={`thread-pr:${pr().number}`}
                accessibilityLabel={`查看 PR #${pr().number} ${pr().title}`}
                onPress={() => { props.onClose(); openPr(props.store, pr()); }}
                class="flex-row items-center gap-3 border-b border-hairline py-2.5 active:bg-fill-weak" style={{ minHeight: 52 }}>
                <View class="shrink-0"><Icon name="pullRequest" size={18} color={tint(pr())} /></View>
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="truncate text-[17px] text-title">{pr().title}</Text>
                  <Text class="truncate text-[13px] text-description">{`#${pr().number}${stateText[pr().state]}`}</Text>
                </View>
                <View class="shrink-0"><Icon name="chevronRight" size={14} color={token("helper")} /></View>
              </View>
            )}
          </Each>
        </Scroll>
      </View>
    </Sheet>
  );
}
