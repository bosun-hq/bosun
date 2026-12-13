import { effect, type ListRef, Scroll, Text, untracked, View, type ViewRef } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { headerControls } from "../data/rightPanel";
import { tabKey, type SplitTab } from "../data/split";
import type { Store } from "../store";
import { shortPath } from "../projects/label";
import { Composer, DraftRecovery } from "./Composer";
import { ArtifactPanel } from "./ArtifactPanel";
import { artifactIcon } from "./cards/ArtifactCard";
import { Launcher } from "./Launcher";
import { DiffReview } from "./DiffReview";
import { PrPanel } from "./pr-panel/PrPanel";
import { PreviewFrame } from "./PreviewFrame";
import { PreviewSources, ReferencePreview } from "./References";
import { QuietRun } from "./QuietRun";
import { RunProgress } from "./RunProgress";
import { SafeMarkdown } from "./SafeMarkdown";
import { Button, Icon, IconButton } from "./kit";
import { RuntimeLogo } from "./RuntimeLogo";
import { FilePanel } from "./FilePanel";
import { SplitBreadcrumb } from "./SplitBreadcrumb";
import { SubagentSession } from "./SubagentSession";
import { TerminalSetup, TerminalView } from "./TerminalPanel";
import { TimelinePaging, TimelineViewport } from "./ThreadView";
import { openExternalLink } from "./links";
import { shortcutHint } from "./shortcuts";

function TabButton(props: { tab: SplitTab; store: Store }) {
  const split = props.store.split;
  const key = tabKey(props.tab);
  const id = props.tab.kind === "thread" ? props.tab.id : props.tab.kind === "preview" || props.tab.kind === "subagent" ? props.tab.threadId : "";
  const thread = () => props.store.threads().find((t) => t.id === id);
  const task = () => props.store.threads().flatMap((t) => t.subtasks).find((t) => t.childThreadId === id);
  const subagent = () => props.tab.kind === "subagent" ? props.store.subagent(props.tab.item) : undefined;
  const artifact = () => props.tab.kind === "artifact" ? props.store.artifact(props.tab.artifactId) : undefined;
  // A thread's tab names the thread's runtime now; a subagent's names the one it ran on (its record's, else where it began).
  const runtime = () => subagent()
    ? subagent()?.runtime || (props.tab.kind === "subagent" ? props.store.runLabelOf(props.tab.item).runtime : undefined)
    : thread()?.location.runtime ?? task()?.runtime;
  const title = () => props.tab.kind === "preview" ? props.tab.address
    : props.tab.kind === "files" ? "文件"
    : props.tab.kind === "pr" ? `PR #${props.tab.number}`
    : props.tab.kind === "issue" ? `Issue #${props.tab.number}`
    : props.tab.kind === "terminal" ? "终端"
    : props.tab.kind === "subagent" ? subagent()?.title ?? "子智能体"
    : props.tab.kind === "artifact" ? artifact()?.title ?? "产物"
    : thread()?.title ?? task()?.title ?? "会话";
  const selected = () => split.layout().active === key;
  let ref: ViewRef | undefined;
  effect(() => {
    if (selected()) requestAnimationFrame(() => ref?.reveal({ horizontal: "nearest", animated: false }));
  });

  return (
    <View class="h-8 max-w-[178px] shrink-0 flex-row items-center rounded-lg" classList={{ "bg-fill": selected() }}>
      <Tab
        ref={(r) => { ref = r }}
        testID={`split-tab:${key}`}
        accessibilityLabel={title()}
        selected={selected()}
        onPress={() => split.focus(key)}
        class="min-w-0 shrink flex-row items-center gap-1.5 rounded-lg pl-2 pr-0.5"
      >
        <If when={runtime()}>
          {(r) => <RuntimeLogo runtime={r()} size={14} label={r()} />}
        </If>
        <If when={props.tab.kind === "files"}><Icon name="file" size={14} /></If>
        <If when={props.tab.kind === "pr"}><Icon name="pullRequest" size={14} /></If>
        <If when={props.tab.kind === "issue"}><Icon name="hexagonDot" size={14} /></If>
        <If when={props.tab.kind === "terminal"}><Icon name="terminalPrompt" size={14} /></If>
        <If when={props.tab.kind === "artifact"}><Icon name={artifactIcon(artifact()?.artifactKind ?? "html")} size={14} /></If>
        <Text testID={`split-tab-title:${key}`} class="truncate shrink text-xs text-title">{title()}</Text>
      </Tab>
      <IconButton testID={`split-close:${key}`} icon="x" label={`关闭 ${title()}`} size={24} onPress={() => split.close(key)} />
    </View>
  );
}

function SplitTimeline(props: { main: Store; right: Store; id: string; nativeCard?: string; composerCovered?: () => boolean }) {
  const s = props.right;
  let list: ListRef | undefined;
  const jump = () => {
    const pending = props.main.split.jump();
    if (!pending || pending.owner !== props.main.selectedId() || pending.tab !== props.id || !s.settled()) return;
    requestAnimationFrame(() => {
      if (!list || !s.settled() || s.selectedId() !== props.id || props.main.split.jump() !== pending) return;
      s.reveal(pending.itemId);
      props.main.split.jump.set(null);
    });
  };
  effect(jump);

  const latest = () => {
    if (s.hasNewer()) void s.select(props.id);
    else list?.scrollToEnd({ animated: true });
  };
  return (
    <>
      <If when={s.timelineError()}>
        <Text class="px-3 py-1 text-xs text-description">{s.timelineError()}</Text>
      </If>
      <Each of={[s.timelineKey()]} key={(key) => key}>
        {() => <TimelineViewport store={s} secondary onLayout={jump} setRef={(ref) => { list = s.timeline.ref = ref }}
          nativeApprovals={props.nativeCard ? { parent: props.main, card: props.nativeCard } : undefined} />}
      </Each>
      <TimelinePaging store={s} latest={latest} />
      <PreviewSources store={s} />
      <ReferencePreview store={s} />
      <If when={!props.nativeCard && s.readOnlyChild()}>
        <RunProgress store={s} />
        <QuietRun store={s} />
        <Text testID="split-subtask-read-only" class="px-4 py-2 text-xs text-description">只读子会话 · 在原聊天的子任务卡片回复</Text>
      </If>
      <If when={!props.nativeCard && !s.readOnly()} else={<If when={s.unresolvedDrafts().length > 0}><DraftRecovery store={s} /></If>}>
        <View testID="split-composer" class="pb-3 pt-1">
          <QuietRun store={s} />
          <Composer
            store={s}
            compact
            secondary
            onSent={latest}
            covered={props.composerCovered}
            onNewThread={() => props.main.view.set("new")}
            canTerminal={() => props.main.terminalEntry()}
            onToggleTerminal={() => { props.main.split.restoreMain(); props.main.toggleTerminal(); }}
          />
        </View>
      </If>
    </>
  );
}

function nativeChild(main: Store, tab: SplitTab | null) {
  if (tab?.kind === "subagent" && main.selectedId() === tab.threadId) return main.subagentThread(tab.item);
}

/** `docked` draws the pane as its own card beside the thread (Desktop-Panels); the drawer and the phone page fill their host. */
export function SplitPane(props: { main: Store; right: Store; drawer?: boolean; docked?: boolean; composerCovered?: () => boolean }) {
  const { main, right } = props;
  const split = main.split;
  const summary = () => right.summary();
  const owner = () => main.threads().find((t) => t.id === summary()?.parentThreadId);
  const ready = () => {
    const tab = split.active();
    if (!tab) return null;
    // Files, pull requests, and terminal are views of the main thread; they need no second thread loaded.
    if (tab.kind === "files" || tab.kind === "pr" || tab.kind === "issue" || tab.kind === "terminal") return tab;
    if (tab.kind === "artifact") {
      return main.settled() && main.loadedId() === tab.threadId ? tab : null;
    }
    if (tab.kind === "subagent") {
      const child = nativeChild(main, tab);
      return main.settled() && main.selectedId() === tab.threadId &&
        (!child || (right.settled() && right.selectedId() === child)) ? tab : null;
    }
    return right.settled() && right.selectedId() === (tab.kind === "thread" ? tab.id : tab.threadId) ? tab : null;
  };
  const retry = () => {
    const id = right.selectedId();
    if (id) void right.select(id);
  };
  const renderHeader = () => {
    const t = summary();
    if (!t) return "";
    const machine = main.machine(t.location.machineId);
    const place = shortPath(t.location.path, machine?.homeDirectory) || t.location.project;
    return [main.machineLabel(t.location.machineId), place, t.location.model].filter(Boolean).join(" · ");
  };
  const promote = () => {
    const tab = split.active();
    if (tab?.kind === "thread") void main.select(tab.id);
  };
  const controls = () => headerControls({
    activeKind: split.launcher() ? null : split.active()?.kind ?? null,
    promotable: !right.readOnlyChild(),
    docked: !!props.docked,
    expanded: split.expanded(),
  });

  return (
    <View testID={props.drawer ? "split-drawer" : "split-pane"} class="min-w-0 flex-1 bg-surface"
      classList={{
        "mb-3 mr-3 min-h-0 overflow-hidden rounded-[24px] border border-hairline shadow-xs": !!props.docked,
        "ml-3": !!props.docked && split.expanded(),
      }}>
      {/* The board's order: + beside the tabs, then ↗ (thread tab), ⤢ and × at the right. */}
      <View class="h-12 flex-row items-center gap-1 pl-2.5 pr-2.5">
        <Scroll testID="split-tabs" horizontal class="h-10 min-w-0 shrink" scrollbar>
          <Tabs class="h-10 flex-row items-center gap-1">
            <Each of={split.layout().tabs} key={tabKey}>
              {(tab) => <TabButton tab={tab()} store={main} />}
            </Each>
          </Tabs>
        </Scroll>
        <IconButton testID="split-add" icon="plus" label="打开面板" size={26} quiet onPress={split.showLauncher} />
        <View class="flex-1" />
        <If when={controls().promote}>
          <IconButton testID="split-promote" icon="external" label="在主栏打开" size={26} quiet onPress={promote} />
        </If>
        <If when={controls().expand}>
          <IconButton testID="split-expand" icon={split.expanded() ? "minimize2" : "maximize2"} label={split.expanded() ? "还原右栏" : "展开右栏"}
            size={26} quiet onPress={split.toggleExpanded} />
        </If>
        <IconButton testID="split-hide" icon="x" label={`关闭右栏 ${shortcutHint("split")}`} size={26} quiet onPress={split.hide} />
      </View>
      <If when={!split.launcher()} else={<Launcher store={main} />}>
      <If when={ready()} else={
        <If when={right.timelineError()} else={<Text class="p-4 text-xs text-description">正在加载…</Text>}>
          <View class="flex-row items-center gap-2 p-4">
            <Text class="text-xs text-description">{right.timelineError()}</Text>
            <Button label="重试" compact onPress={retry} />
          </View>
        </If>
      }>
        {(tab) => (
          <View class="min-h-0 flex-1">
            <If when={tab().kind === "thread" || tab().kind === "preview"}>
              <SplitBreadcrumb parent={owner()?.title} detail={renderHeader()} />
            </If>
            <If when={tab().kind === "files" ? main.selectedId() : null}>
              {(thread) => {
                const current = () => {
                  const value = tab();
                  return value.kind === "files" ? value : undefined;
                };
                return (
                  <Each of={[thread()]} key={(id) => id}>
                    {(id) => <FilePanel store={main} thread={id()} path={() => current()?.path} line={() => current()?.line} />}
                  </Each>
                );
              }}
            </If>
            <If when={tab().kind === "terminal"}>
              <If when={main.terminal()} else={<TerminalSetup store={main} />}>
                {(tabs) => <TerminalView store={main} tabs={tabs()} onClose={main.closeTerminal} />}
              </If>
            </If>
            {/* A boolean `when`: the panel stays mounted (one read) while the tab object is replaced. */}
            <If when={tab().kind === "pr"}>
              <PrPanel store={main} target={() => {
                const v = tab();
                return v.kind === "pr" ? { kind: "pr", repo: v.repo, number: v.number } : null;
              }} request={{
                peek: () => {
                  const v = tab();
                  return v.kind === "pr" ? split.prViewFor(tabKey(v)) : undefined;
                },
                done: () => {
                  const v = tab();
                  if (v.kind === "pr") split.takePrView(tabKey(v));
                },
              }} />
            </If>
            <If when={tab().kind === "issue"}>
              <PrPanel store={main} target={() => {
                const v = tab();
                return v.kind === "issue" ? { kind: "issue", repo: v.repo, number: v.number } : null;
              }} />
            </If>
            <Each of={tab().kind === "artifact" ? [tabKey(tab())] : []} key={(k) => k}>
              {(key) => {
                const current = tab();
                if (current.kind !== "artifact") return <View />;
                return (
                  <ArtifactPanel
                    store={main}
                    threadId={current.threadId}
                    artifactId={current.artifactId}
                    onClose={() => split.close(key())}
                  />
                );
              }}
            </Each>
            <If when={tab().kind === "subagent" ? tab() : null}>
              {(value) => {
                const item = () => {
                  const subagent = value();
                  return subagent.kind === "subagent" ? subagent.item : "";
                };
                return (
                  <If when={nativeChild(main, value())} else={<SubagentSession store={main} item={item} />}>
                    {(child) => <>
                      <SplitBreadcrumb parent={main.summary()?.title} detail={renderHeader()} />
                      <Each of={[child()]} key={(id) => id}>
                        {(id) => <SplitTimeline main={main} right={right} id={id()} nativeCard={item()} composerCovered={props.composerCovered} />}
                      </Each>
                    </>}
                  </If>
                );
              }}
            </If>
            <Each of={tab().kind === "thread" ? [tabKey(tab())] : []} key={(id) => id}>
              {(id) => (
                <If when={right.diffReview()} else={
                  <If when={right.activePr()} else={<SplitTimeline main={main} right={right} id={id()} composerCovered={props.composerCovered} />}>
                    {(pr) => <PrPanel store={right} onBack={right.closePr}
                      target={() => ({ kind: "pr", repo: pr().repo, number: pr().number })} />}
                  </If>
                }>
                  {(review) => (
                    <Each of={[review()]} key={(entry) => entry.id}>
                      {(entry) => <DiffReview store={right} review={entry()} fill />}
                    </Each>
                  )}
                </If>
              )}
            </Each>
            <If when={tab().kind === "preview" ? tab() : null}>
              {(value) => {
                const address = () => {
                  const preview = value();
                  return preview.kind === "preview" ? preview.address : "";
                };
                const textSnapshot = () => {
                  const preview = value();
                  return preview.kind === "preview" ? preview.textSnapshot : undefined;
                };
                const interactive = () => {
                  const preview = value();
                  return preview.kind === "preview" ? preview.interactive : undefined;
                };
                const fixture = () => textSnapshot() === undefined
                  ? right.details()?.servers.find((entry) => entry.address === address())
                  : undefined;
                return (
                  <If when={interactive()} else={
                  <Scroll testID="split-preview" class="flex-1" contentClass="gap-3 p-4">
                    <Text class="text-sm font-medium text-title">{address()}</Text>
                    <If when={textSnapshot()} else={
                      <>
                        <Text class="text-xs text-description">{fixture()?.detail ?? "预览已关闭"}</Text>
                        <If when={fixture()?.preview}>
                          {(md) => <SafeMarkdown markdown={md()} selectable onLinkPress={({ url }) => openExternalLink(url)} />}
                        </If>
                      </>
                    }>
                      {(text) => (
                        <View selectable class="gap-2">
                          <Text class="text-xs text-description">HTTP 文本快照</Text>
                          <Text class="font-mono text-xs text-body">{text()}</Text>
                        </View>
                      )}
                    </If>
                  </Scroll>
                  }>
                    {(live) => (
                      <Each of={[live()]} key={(entry) => entry.id}>
                        {(entry) => <PreviewFrame store={right} open={entry().open} />}
                      </Each>
                    )}
                  </If>
                );
              }}
            </If>
          </View>
        )}
      </If>
      </If>
    </View>
  );
}

export function connectSplit(main: Store, right: Store) {
  let composerThread: string | null = null;
  effect(() => {
    const active = main.view() === "thread" && main.split.layout().open ? main.split.active() : null;
    const child = nativeChild(main, active);
    untracked(() => {
      const nextComposer = active?.kind === "thread" ? active.id : null;
      if (composerThread !== nextComposer) {
        main.composerShortcut.right = undefined;
        composerThread = nextComposer;
      }
      if (!active || (active.kind === "subagent" && !child)) {
        if (right.view() === "thread") right.suspend();
        return;
      }
      if (active.kind === "files" || active.kind === "pr" || active.kind === "issue" || active.kind === "terminal" || active.kind === "artifact") {
        if (right.view() === "thread") right.suspend();
        return;
      }
      const id = child ?? (active.kind === "thread" ? active.id : active.threadId);
      if (right.selectedId() === id && right.view() === "thread") return;
      void right.select(id);
    });
  });
}
