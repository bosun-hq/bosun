// The fork sheet (docs/protocol.md, Thread fork): what the fork keeps, what it runs in and where, before it is signed.
// Desktop shows it as a dialog and the iPhone as a bottom sheet, from the same store entries.
import { Text, View } from "nsh";
import { FORK_COPY, keptTurns } from "../data/thread-fork";
import { MODE_LABEL } from "../data/permissions";
import { DIRTY_WORKTREE_REASON, type NewThreadWorkspaceChoice } from "../data/new-thread-workspace";
import type { Store } from "../store";
import { Button, Icon, ink } from "./kit";
import { imeComposing } from "./ime";
import { PillButton } from "./mobile/kit";
import { SheetFrame } from "./mobile/settings/parts";
import { touch } from "./mobile/touch";
import { Modal } from "./settings/AccountPage";

type ForkView = NonNullable<ReturnType<Store["forkView"]>>;

function Choice(props: { testID: string; label: string; selected: boolean; phone?: boolean; onPress: () => void }) {
  return (
    <View ref={props.phone ? touch(props.testID) : undefined} testID={props.testID} role="button" accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected }} onPress={props.onPress}
      class="shrink-0 flex-row items-center justify-center rounded-full px-3"
      classList={{ "min-h-[44px]": !!props.phone, "h-7": !props.phone, "bg-fill-medium": props.selected, "bg-fill-weak": !props.selected }}>
      <Text class="text-[13px]" classList={{ "font-medium text-title": props.selected, "text-subtitle": !props.selected }}>{props.label}</Text>
    </View>
  );
}

function Line(props: { text: string; tone?: "warning" | "danger"; testID?: string }) {
  return (
    <Text testID={props.testID} class="text-[13px] leading-5"
      classList={{ "text-subtitle": !props.tone, "text-warning-fg": props.tone === "warning", "text-danger": props.tone === "danger" }}>
      {props.text}
    </Text>
  );
}

function ForkBody(props: { store: Store; view: () => ForkView; phone?: boolean }) {
  const s = props.store;
  const view = props.view;
  const chooseWorkspace = (id: NewThreadWorkspaceChoice) => {
    if (id === "shared" || id === "worktree") s.updateFork({ workspace: id, dirtyDefault: false });
  };
  return (
    <View class="gap-3">
      <View testID="fork-source" class="gap-1 rounded-xl bg-fill-weak px-3 py-2.5">
        <Text class="truncate text-[13px] font-semibold text-title">{view().title}</Text>
        <If when={view().preview?.excerpt}>{(excerpt) => <Text class="text-[13px] leading-5 text-subtitle">{excerpt()}</Text>}</If>
        <If when={view().preview} else={<Text class="text-xs text-description">正在读取这条消息…</Text>}>
          {(preview) => (
            <View class="flex-row flex-wrap items-center gap-2">
              <Text testID="fork-kept" class="text-xs text-description">{keptTurns(preview().kept)}</Text>
              <View class="rounded-full bg-info-bg px-2 py-0.5">
                <Text testID="fork-method" class="text-xs text-info-fg">{preview().kept ? FORK_COPY.excerptChip : FORK_COPY.blankChip}</Text>
              </View>
            </View>
          )}
        </If>
      </View>
      <Line text={FORK_COPY.intro} />
      <Line text={FORK_COPY.files} />
      <Line text={FORK_COPY.firstTurn} />

      <View class="gap-1.5">
        <Text class="text-xs font-medium text-description">运行时与权限模式 · {view().runtime}</Text>
        <View class="flex-row flex-wrap gap-2">
          <Each of={view().modes}>
            {(mode) => <Choice testID={`fork-mode:${mode()}`} label={MODE_LABEL[mode()]} phone={props.phone} selected={view().mode === mode()}
              onPress={() => s.updateFork({ mode: mode() })} />}
          </Each>
        </View>
      </View>

      <If when={view().workspaces.length > 0}>
        <View class="gap-1.5">
          <Text class="text-xs font-medium text-description">工作区</Text>
          <View class="flex-row flex-wrap gap-2">
            <Each of={view().workspaces} key={(option) => option.id}>
              {(option) => <Choice testID={`fork-workspace:${option().id}`} label={option().label} phone={props.phone}
                selected={view().workspace === option().id} onPress={() => chooseWorkspace(option().id)} />}
            </Each>
          </View>
          <If when={view().dirtyDefault}><Line testID="fork-worktree-reason" text={DIRTY_WORKTREE_REASON} tone="warning" /></If>
        </View>
      </If>

      <If when={view().consent}>
        {(consent) => (
          <View testID="fork-consent" class="gap-1.5">
            <Line text={consent().intro} />
            <Each of={consent().lines}>{(line) => <Line text={line()} />}</Each>
            <Line text={consent().footer} tone="warning" />
          </View>
        )}
      </If>

      <If when={view().restart}>
        <View ref={props.phone ? touch("fork-archive") : undefined} testID="fork-archive" role="button"
          accessibilityLabel={FORK_COPY.archive} accessibilityState={{ checked: view().archive }}
          onPress={() => s.updateFork({ archive: !view().archive })} class="flex-row items-start gap-2.5 py-1">
          <View class="mt-0.5 h-4 w-4 shrink-0 items-center justify-center rounded border border-hairline" classList={{ "bg-fill-medium": view().archive }}>
            <If when={view().archive}><Icon name="check" size={12} color={ink.title} /></If>
          </View>
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-[13px] font-medium text-title">{FORK_COPY.archive}</Text>
            <Text class="text-xs leading-[18px] text-description">{FORK_COPY.archiveNote}</Text>
          </View>
        </View>
      </If>

      <If when={view().error}>{(error) => <Line testID="fork-error" text={error()} tone="danger" />}</If>
    </View>
  );
}

const confirmLabel = (view: ForkView) => view.busy ? "正在分叉…" : view.restart ? FORK_COPY.restart : FORK_COPY.fork;

export function ForkDialog(props: { store: Store }) {
  const s = props.store;
  const confirm = () => { if (!imeComposing()) void s.confirmFork(); };
  return (
    <If when={s.forkView()}>
      {(view) => (
        <Modal id="fork-sheet" title={view().restart ? FORK_COPY.restart : FORK_COPY.fork} close={() => s.closeFork()}
          height={680} constrainHeight dismissable={!view().busy}
          footer={<View class="shrink-0 flex-row justify-end gap-2">
            <Button testID="fork-cancel" label="取消" variant="tertiary" disabled={view().busy} onPress={() => s.closeFork()} />
            <Button testID="fork-confirm" label={confirmLabel(view())} variant="primary" disabled={!view().ready} onPress={confirm} />
          </View>}>
          <ForkBody store={s} view={view} />
        </Modal>
      )}
    </If>
  );
}

export function MobileForkSheet(props: { store: Store }) {
  const s = props.store;
  const confirm = () => { if (!imeComposing()) void s.confirmFork(); };
  return (
    <If when={s.forkView()}>
      {(view) => (
        <SheetFrame open title={view().restart ? FORK_COPY.restart : FORK_COPY.fork} onClose={() => s.closeFork()} testID="fork-sheet"
          footer={<View class="shrink-0 gap-2 px-5 pt-1">
            <PillButton testID="fork-confirm" label={confirmLabel(view())} variant="primary" onPress={confirm} />
            <PillButton testID="fork-cancel" label="取消" onPress={() => s.closeFork()} />
          </View>}>
          <ForkBody store={s} view={view} phone />
        </SheetFrame>
      )}
    </If>
  );
}

/** Above the composer of a fork: where it came from, and what its draft could not carry until the first message is sent. */
export function ForkLines(props: { store: Store; phone?: boolean }) {
  const s = props.store;
  const header = () => s.forkHeader();
  const reattach = () => {
    const id = s.selectedId();
    const names = id ? s.forkReattach().get(id) : undefined;
    return names && !s.items().some((item) => item.kind === "user") ? names.join("、") : undefined;
  };
  return (
    <>
      <If when={header()}>
        {(shown) => (
          <View class="w-full max-w-[808px] flex-row items-center gap-2 self-center pb-2" classList={{ "px-4": !!props.phone, "px-6": !props.phone }}>
            <Text testID="forked-from" class="min-w-0 shrink truncate text-xs text-subtitle">{shown().title}</Text>
            <Text class="shrink-0 text-xs text-description">{shown().chip}</Text>
            <If when={shown().open}>
              {(open) => (
                <View ref={props.phone ? touch("forked-from-open") : undefined} testID="forked-from-open" role="button" accessibilityLabel="查看原消息"
                  onPress={open()} class="shrink-0 justify-center rounded-full px-2" classList={{ "min-h-[44px]": !!props.phone, "h-6": !props.phone }}>
                  <Text class="text-xs font-medium text-title">查看原消息</Text>
                </View>
              )}
            </If>
          </View>
        )}
      </If>
      <If when={reattach()}>
        {(names) => (
          <Text testID="fork-reattach" class="w-full max-w-[808px] self-center pb-2 text-xs leading-[18px] text-warning-fg"
            classList={{ "px-4": !!props.phone, "px-6": !props.phone }}>
            {FORK_COPY.reattach}：{names()}
          </Text>
        )}
      </If>
    </>
  );
}
