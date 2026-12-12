// Right-hand thread details:
// machine, editor, project scripts (run / stop through the data source), PRs, servers, relations.
import { cleanup, computed, effect, keymap, lifecycle, platform, Scroll, signal, Text, token, untracked, View } from "nsh";
import { asGroup } from "./a11y";
import type { Child } from "../data/children";
import { formatArtifactBytes } from "../data/artifacts";
import { hostPollDelay } from "../data/thisDevice";
import { threadDisplayTitle } from "../data/threadTitle";
import { revealLabel } from "../editors";
import type { Store } from "../store";
import { runtimeNames } from "../data/runtime-labels";
import { quotaUpdatedText } from "../data/status";
import { compact, grouped, percent } from "../data/usageModel";
import { visibleRuntimes } from "../models";
import { followValue, opacityTransition } from "./motion";
import type { Machine, ProjectScript, Runtime, SubtaskState } from "../data/types";
import { openArtifact } from "./artifact-opener";
import { artifactIcon, artifactKindLabel } from "./cards/ArtifactCard";
import { Badge, type Tone, Icon, IconButton, ink } from "./kit";
import { measured } from "./measure";
import { OpenInEditor } from "./OpenInEditor";
import { PullRequestCard } from "./PullRequests";
import { subtaskLook } from "./SubtaskCard";
import { ThreadRelationships } from "./ThreadRelationships";
import { ThreadServers } from "./ThreadServers";
import { WorkspaceSection } from "./WorkspaceChip";

/** A group of the details card: rows on the panel, a hairline between groups, no cards inside. */
function Section(props: { title?: string; children: import("nsh").JSX.Element }) {
  return (
    <View class="mx-3.5 gap-1 border-t border-hairline py-3">
      <If when={props.title}>{(title) => <Text class="pb-1 text-xs text-description">{title()}</Text>}</If>
      {props.children}
    </View>
  );
}

// A legacy runtime-wide reading has no thread attribution and belongs only on the usage page.
export function RuntimeContext(props: { machine: Machine | null | undefined; runtime?: Runtime; threadId: string | null; now: number }) {
  const reading = computed(() => {
    if (!props.threadId) return;
    const runtime = visibleRuntimes(props.machine).find(row => runtimeNames[row.id] === props.runtime);
    const usage = runtime?.contextUsage?.threadId === props.threadId ? runtime.contextUsage :
      runtime?.contextUsages?.find(row => row.threadId === props.threadId);
    if (!usage || !Number.isFinite(usage.used) || usage.used < 0 || !Number.isFinite(usage.size) || usage.size <= 0) return;
    return { ...usage, ratio: usage.used / usage.size, remaining: Math.max(0, usage.size - usage.used) };
  });
  const narrow = signal(!platform.desktop);
  const focus = signal<"used" | "remaining" | null>(null);
  const tones = { used: "bg-subtitle", remaining: "bg-fill-medium" };
  const fade = (part: keyof typeof tones) => ({
    ...opacityTransition(160), opacity: focus() && focus() !== part ? 0.22 : 1,
  });
  const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };
  const rows = [0, 1, 2, 3];
  const columns = Array.from({ length: 10 }, (_, i) => i);
  return (
    <Each of={reading() ? [reading()!] : []} key={row => row.threadId!}>{data =>
      <Section>
        <View testID="runtime-context" class="gap-2" onMouseLeave={() => focus.set(null)}
          onLayout={e => narrow.set(!platform.desktop || e.bounds.size.width < 224)}>
          <View class="flex-row flex-wrap items-center justify-between gap-1">
            <Text class="text-xs font-medium text-title">上下文占用</Text>
            <Text class="text-xs text-subtitle" style={num} tooltip={`${grouped(data().used)} / ${grouped(data().size)} token`}>
              {`${compact(data().used)} / ${compact(data().size)} · ${percent(data().ratio)}`}
            </Text>
          </View>
          <View testID={narrow() ? "context-strip" : "context-grid"} class="gap-0.5"
            accessible accessibilityLabel={`已用 ${grouped(data().used)}，剩余 ${grouped(data().remaining)} token`}>
            <Each of={narrow() ? [0] : rows}>{row =>
              <View class="flex-row gap-0.5">
                <Each of={narrow() ? [0] : columns}>{col => {
                  const index = row() * 10 + col();
                  const used = () => Math.max(0, Math.min(1, data().ratio * (narrow() ? 1 : 40) - index));
                  const scaleX = followValue(used, 220);
                  const rest = followValue(() => 1 - used(), 220);
                  return <View class={`relative flex-1 overflow-hidden ${narrow() ? "h-1.5 rounded-full" : "h-2 rounded-[2px]"}`}>
                    <View class={`absolute inset-0 ${tones.used}`} testID={`context-used:${index}`}
                      style={{ ...fade("used"), transformOrigin: "left center", transform: [{ scaleX }] }} />
                    <View class={`absolute inset-0 ${tones.remaining}`} testID={`context-remaining:${index}`}
                      style={{ ...fade("remaining"), transformOrigin: "right center", transform: [{ scaleX: rest }] }} />
                  </View>;
                }}</Each>
              </View>
            }</Each>
          </View>
          <View class="flex-row flex-wrap gap-x-3 gap-y-1">
            <Each of={["used", "remaining"] as const}>{part => {
              const label = () => part() === "used" ? "已用" : "剩余";
              const amount = () => part() === "used" ? data().used : data().remaining;
              return <View class="flex-row items-center gap-1" testID={`context-legend:${part()}`}
                tooltip={`${label()} ${grouped(amount())} token`} onMouseEnter={() => focus.set(part())} onMouseLeave={() => focus.set(null)}>
                <View class={`h-2 w-2 rounded-[2px] ${tones[part()]}`} />
                <Text class="text-[11px] text-description" style={num}>{`${label()} ${compact(amount())}`}</Text>
              </View>;
            }}</Each>
          </View>
          <Text class="text-[11px] text-description">{`${props.runtime} 上报 · ${quotaUpdatedText(data().at, props.now)}`}</Text>
        </View>
      </Section>
    }</Each>
  );
}

/** "0:42", "12:05": time since a script started. */
export function elapsedText(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

export { type Child, childrenOf } from "../data/children";

function stateLook(state: string): { label: string; tone: Tone } {
  if (state === "paused") return { label: "已暂停", tone: "warning" };
  const known = subtaskLook[state as SubtaskState];
  return known ? { label: known.label, tone: known.tone } : { label: state, tone: "neutral" };
}

export function DetailsPanel(props: {
  store: Store;
  onContentHeight?: (height: number) => void;
  onRevealTask?: (item: string) => void;
}) {
  const s = props.store;
  const children = s.relationships;
  const taskTitle = (child: Child | undefined) =>
    threadDisplayTitle({ title: child?.title, id: child?.task, fallback: "未命名任务" });
  const showAllPrs = signal(false);
  const scripts = () => s.details()?.scripts ?? [];
  const pullRequests = () => s.details()?.pullRequests ?? [];
  // Running scripts show their time; the clock ticks once a second while the panel is open.
  const now = signal(Date.now());
  const tick = setInterval(() => now.set(Date.now()), 1000);
  cleanup(() => clearInterval(tick));
  const elapsed = (since: number) => elapsedText(now() - since);
  const toggleScript = (script: ProjectScript) => void (script.running ? s.stopScript(script.name) : s.runScript(script.name));
  // ⌘1… run the scripts that list them (bindings go with the panel).
  keymap.bind(
    Object.fromEntries(
      ["1", "2", "3", "4"].map((n) => [
        `mod+${n}`,
        () => {
          if (s.chatSettingsOpen()) return;
          const script = scripts().find((x) => x.shortcut === `⌘${n}`);
          if (script) toggleScript(script);
        },
      ]),
    ),
  );

  const machine = () => {
    const t = s.summary();
    return t ? s.machine(t.location.machineId) : null;
  };
  const showEditor = () => !s.readOnly() && s.editors?.visible;
  const editorSelection = () => {
    const thread = s.summary();
    const host = machine();
    if (thread && host && s.loadedId() === thread.id) return { location: thread.location, machine: host };
  };
  // The local bosund's identity may have appeared since launch (it started, restarted, or "connect this Mac" just
  // finished): read it again whenever a thread on some machine is shown, so the folder icon follows reality.
  // Read-only threads show no editor row, so they ask nothing. While the id is still unknown (bosund not started,
  // an older bosund) it asks again on a slow timer, and when the app comes back to the front.
  const revealMachine = computed(() => showEditor() ? editorSelection()?.location.machineId : undefined);
  const active = () => lifecycle() === "active";
  effect(() => {
    const editors = s.editors;
    if (!editors || revealMachine() === undefined || !active()) return;
    let attempt = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      await editors.refreshHost();
      if (!stopped && !untracked(editors.hostIdentified)) timer = setTimeout(poll, hostPollDelay(attempt++));
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  });
  return (
    <Scroll {...asGroup} testID="details" accessibilityLabel="线程详情" class="flex-1">
      <View onLayout={(e) => props.onContentHeight?.(e.bounds.size.height)}>
        {/* Only the loaded, selected thread: nothing of the previous one while the next loads. */}
        <If when={s.loadedId() !== null && s.loadedId() === s.selectedId()}>
          <View>
            {/* Machine, open in, project scripts (Desktop-Panels figure 1). */}
            <If when={machine() || showEditor() || scripts().length > 0}>
            <View class="gap-0.5 px-3.5 pb-3 pt-3.5">
              <If when={machine()}>
                {(m) => (
                  <View testID="details-machine" class="min-h-10 flex-row items-center gap-3">
                    <View class="h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-hairline">
                      <Icon name="monitor" size={16} color={ink.description} />
                      <View
                        accessibilityLabel={m().presenceUnknown ? "在线状态未知" : m().online ? "在线" : "离线"}
                        class={`absolute rounded-full border-2 border-surface ${m().online ? "bg-success" : "bg-fill-strong"}`}
                        style={{ width: 11, height: 11, right: -3, bottom: -3 }}
                      />
                    </View>
                    <View class="min-w-0 flex-1">
                      <Text class="text-sm font-medium text-title">{m().name}</Text>
                      <Text class="truncate text-xs leading-4 text-description">
                        {m().presenceUnknown ? "在线状态未知" : !m().lastSeen ? (m().online ? "在线" : "离线") :
                          m().online ? `在线 · 双向可达 · ${m().lastSeen}` : `离线 · 最后在线 ${m().lastSeen}`}
                      </Text>
                    </View>
                    {/* Only for a project on this machine, and only where a native action exists (#605). */}
                    <If when={showEditor() ? s.editors : undefined}>
                      {(editors) => (
                        <If when={editors().canReveal(editorSelection())}>
                          <View class="shrink-0">
                            <IconButton testID="reveal-folder" icon="folder" label={revealLabel()}
                              disabled={editors().busy()} onPress={() => void editors().reveal(editorSelection())} />
                          </View>
                        </If>
                      )}
                    </If>
                  </View>
                )}
              </If>
              {/* Where the thread works: the same block as the composer chip's popover. */}
              <WorkspaceSection store={s} />
              <If when={showEditor() ? s.editors : undefined}>
                {(editors) => <OpenInEditor editors={editors()} selection={editorSelection} />}
              </If>
              {/* Project scripts run on the thread's machine. */}
              <If when={scripts().length > 0}>
              <View testID="details-scripts" class="gap-0.5">
                <Each of={scripts()} key={(x) => x.name}>
                  {(script) => {
                    // Hover or keyboard focus reveals the play button (canvas v39).
                    const hot = signal(false);
                    const focused = signal(false);
                    return (
                      <View {...asGroup}
                        testID={`script:${script().name}`}
                        accessibilityLabel={`项目脚本 ${script().name}`}
                        focusable
                        onMouseEnter={() => hot.set(true)}
                        onMouseLeave={() => hot.set(false)}
                        onFocus={() => focused.set(true)}
                        onBlur={() => focused.set(false)}
                        class="min-h-10 flex-row items-center gap-3 rounded-lg"
                        classList={{ "bg-fill-weak": hot() || focused() }}
                      >
                        <View class="w-4 shrink-0 items-center">
                          <If when={script().running} else={<Icon name="prompt" size={15} color={ink.description} />}>
                            <View class="rounded-full border-[3px] border-success-bg bg-success" style={{ width: 13, height: 13 }} />
                          </If>
                        </View>
                        <Text class="min-w-0 max-w-[45%] shrink text-sm text-title">{script().name}</Text>
                        <Text class="min-w-0 flex-1 truncate font-mono text-[11px] text-description">{script().command}</Text>
                        <If
                          when={script().running}
                          else={
                            <>
                              <Text ref={measured(`desk:script-shortcut:${script().name}`)} class="shrink-0 font-mono text-[11px] text-description">{script().shortcut ?? ""}</Text>
                              <If when={hot() || focused()}>
                                <View
                                  role="button"
                                  testID={`script-run:${script().name}`}
                                  accessibilityLabel={`运行 ${script().name}`}
                                  onPress={() => toggleScript(script())}
                                  class="h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary active:bg-primary/85"
                                >
                                  <Icon name="play" size={11} color={ink.onPrimary} />
                                </View>
                              </If>
                            </>
                          }
                        >
                          {(r) => (
                            <>
                              <Text testID={`script-running:${script().name}`} class="shrink-0 text-xs tabular-nums text-success-fg">
                                {elapsed(r().since)}
                              </Text>
                              <View
                                role="button"
                                testID={`script-stop:${script().name}`}
                                accessibilityLabel={`停止 ${script().name}`}
                                onPress={() => toggleScript(script())}
                                class="h-6 w-6 shrink-0 items-center justify-center rounded-md active:bg-fill"
                              >
                                <Icon name="stop" size={13} />
                              </View>
                            </>
                          )}
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
              </If>
            </View>
            </If>
            <RuntimeContext machine={machine()} threadId={s.loadedId()} runtime={s.summary()?.location.runtime} now={now()} />
            <If when={pullRequests().length > 0}>
              <Section>
                <Each of={showAllPrs() ? pullRequests() : pullRequests().slice(0, 1)} key={(p) => `${p.repo}#${p.number}`}>
                  {(pr) => <PullRequestCard pr={pr} store={s} location="details" />}
                </Each>
                <If when={pullRequests().length > 1}>
                  <View role="button" onPress={() => showAllPrs.update((v) => !v)} class="min-h-8 justify-center">
                    <Text class="text-[13px] text-description">
                      {showAllPrs() ? "⌃ 收起" : `⌄ 再显示 ${pullRequests().length - 1} 个`}
                    </Text>
                  </View>
                </If>
              </Section>
            </If>
            <If when={children().some(child => child.dependsOn?.length || child.blockedBy?.length)}>
              <Section title="任务依赖">
                <View testID="task-dependency-graph" ref={measured("desk:task-dependency-graph")} class="gap-2">
                  <Each of={children().filter(child => child.task)} key={(child) => child.id}>
                    {(child) => (
                      <View class="gap-1.5 rounded-md bg-fill-weak p-2">
                        <View class="flex-row items-center gap-2">
                          <Text class="min-w-0 flex-1 text-xs font-medium text-title">{taskTitle(child())}</Text>
                          <View class="shrink-0"><Badge text={stateLook(child().state).label} tone={stateLook(child().state).tone} /></View>
                        </View>
                        <Each of={[...(child().dependsOn ?? child().blockedBy ?? [])]} key={(id) => id}>
                          {(dependency) => {
                            const matching = () => children().filter(other => other.task === dependency());
                            const node = () => matching().length === 1 ? matching()[0] : undefined;
                            return (
                              <View testID={`task-edge:${child().id}:${dependency()}`} class="flex-row items-center gap-2 pl-2">
                                <Text class="min-w-0 flex-1 text-xs text-description">{`↳ ${taskTitle(node())}`}</Text>
                                <View class="shrink-0">
                                  <Badge text={node() ? stateLook(node()!.state).label : "状态未知"}
                                    tone={node() ? stateLook(node()!.state).tone : "muted"} />
                                </View>
                              </View>
                            );
                          }}
                        </Each>
                      </View>
                    )}
                  </Each>
                </View>
              </Section>
            </If>
            <If when={s.artifacts().length > 0}>
              <Section title="产物">
                <View testID="details-artifacts" class="gap-0.5">
                  <Each of={s.artifacts()} key={(a) => a.artifact}>
                    {(art) => {
                      const open = () => {
                        const threadId = s.loadedId() ?? s.selectedId();
                        if (threadId) openArtifact(s, threadId, art().artifact);
                      };
                      const meta = () => [artifactKindLabel(art().artifactKind), `v${art().version}`, formatArtifactBytes(art().bytes)].filter(Boolean).join(" · ");
                      return (
                        <View
                          role="button"
                          testID={`details-artifact:${art().artifact}`}
                          accessibilityLabel={`打开产物 ${art().title}`}
                          onPress={open}
                          class="min-h-10 flex-row items-center gap-3 rounded-lg px-1 py-1 hover:bg-fill-weak active:bg-fill"
                          focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
                        >
                          <View class="w-4 shrink-0 items-center">
                            <Icon name={artifactIcon(art().artifactKind)} size={15} color={ink.description} />
                          </View>
                          <View class="min-w-0 flex-1">
                            <Text class="truncate text-sm text-title">{art().title}</Text>
                            <Text class="truncate text-xs leading-4 tabular-nums text-description">{meta()}</Text>
                          </View>
                          <Icon name="chevronRight" size={14} color={ink.description} />
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </Section>
            </If>
            {platform.os !== "ios" && <ThreadServers store={s} now={now} />}
            <ThreadRelationships store={s} onReveal={props.onRevealTask} />
          </View>
        </If>
      </View>
    </Scroll>
  );
}
