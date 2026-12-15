// Mobile-NewThread: "在 <project> 里做点什么？" with the project underlined (it opens the picker sheet), the machine it runs on,
// and at the bottom the folder and branch, the permission mode and the composer pill (描述任务, the runtime chip that opens the
// model sheet, send). Creating the thread is the desktop's flow: `store.startProjectThread` opens the thread page at once and
// shows the first message as pending there, so after sending this page is replaced by the thread page.
import { type InputRef, keyboardFrame, Picker, Scroll, signal, Text, token, View, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import { buildLocalCommands } from "../../data/composer-menu";
import { LOGIN_PROBE_RUNTIME } from "../../data/runtime-registry";
import { DIRTY_WORKTREE_REASON, WORKSPACE_CHOICE_LABEL, type NewThreadWorkspaceChoice } from "../../data/new-thread-workspace";
import { runningWarning, sharedLabel } from "../../data/workspace-sharing";
import { scratchUnsupportedText } from "../../projects/scratch";
import { MODE_LABEL, type PermissionMode } from "../../data/permissions";
import { offlineText } from "../../projects/picker";
import { ComposerMenuPopup, createComposerMenu } from "../ComposerMenu";
import { Dot, Icon } from "../kit";
import { RuntimeLogo } from "../RuntimeLogo";
import { measured } from "../measure";
import { AttachmentListTray, StorageUnavailableBanner } from "../media/Attachments";
import { sendBlockedHint } from "../media/model";
import { ChoiceSheet } from "./ChoiceSheet";
import { denied, pendingFromPicked } from "./composerModel";
import type { MobileEnv } from "./env";
import { MIcon, NavHeader, PillButton, TOUCH } from "./kit";
import { Consequences, SheetFrame } from "./settings/parts";
import { runtimeShort } from "./newThreadModel";
import { newThreadSession } from "./newThreadSession";
import { presentProjectSheet } from "./ProjectSheet";
import { touch } from "./touch";
import { machineName } from "../../data/machine-name";
import { baseLabel } from "../../data/attach-workspace";
import { AttachPicker, BaseChoices } from "../AttachWorkspace";

export function NewThreadScreen(props: { env: MobileEnv }) {
  const { env } = props;
  const { store, nav } = env;
  const modeOpen = signal(false);
  const workspaceOpen = signal(false);
  const worktreeOpen = signal(false);
  const baseOpen = signal(false);
  const attachOpen = signal(false);
  const photosDenied = signal(false);
  const filesDenied = signal(false);
  const addPicked = async (pick: () => Promise<Parameters<typeof pendingFromPicked>[0]>, gate: typeof photosDenied) => {
    const picked = await pick().catch((error: unknown) => {
      if (denied(error)) gate.set(true);
      return [];
    });
    if (picked.length) {
      const machineId = env.picker ? newThreadSession(env).machine()?.id : undefined;
      void store.addNewThreadAttachments(await pendingFromPicked(picked), machineId);
    }
  };
  const pickPhotos = () => addPicked(async () => (await Picker.pickImages({ multiple: true, maxDimension: 2560 }))
    .map(({ file }) => ({ name: file.name, type: file.type, size: file.size, file })), photosDenied);
  const pickFiles = () => addPicked(async () => (await Picker.pickFiles({ multiple: true, maxSize: 50_000_000 }))
    .map(({ file, name, type, size }) => ({ name, type, size, file })), filesDenied);
  const attachChoices = () => [
    ...(photosDenied() ? [] : [{ id: "photos", label: "照片" }]),
    ...(filesDenied() ? [] : [{ id: "files", label: "文件" }]),
  ];
  const chooseAttach = (id: string | null) => void (id === "photos" ? pickPhotos() : id === "files" ? pickFiles() : undefined);
  const openAttach = async () => {
    const availability = await store.checkAttachmentStorage();
    if (!availability.available) return;
    const list = attachChoices();
    if (list.length === 1) chooseAttach(list[0]!.id);
    else if (list.length > 1) attachOpen.set(true);
  };
  return (
    <View testID="new-thread-screen" class="min-h-0 flex-1">
      <NavHeader title="新线程" onBack={nav.pop} />
      <If when={env.picker} else={
        <View class="min-h-0 flex-1 items-center justify-center px-6">
          <Text testID="new-thread-waiting" class="text-center text-[15px] text-description">等待同步已登记的项目。</Text>
        </View>
      }>
        {() => {
          const session = newThreadSession(env);
          const project = () => session.chosen();
          const machine = () => session.machine();
          const missingLabel = () => session.needsProbe() ? `${LOGIN_PROBE_RUNTIME.label} · 重新检测` :
            session.modelPicker().loading ? "正在读取模型…" : "暂无可用运行时 · 查看机器";
          const openModel = () => {
            if (!session.placed()) return;
            if (session.selection() || session.needsProbe() || session.modelPicker().loading) nav.present({ kind: "model" });
            else if (machine()) nav.push({ kind: "machine", id: machine()!.id });
          };
          const note = () => {
            if (!store.canStartThread()) return "当前不能新建线程";
            if (store.connection() !== "connected") return "连接中继后可发送任务";
            if (session.workspace.scratch() && !session.placed()) return scratchUnsupportedText;
            if (session.placed() && machine() && !machine()!.online) return `${offlineText(machine()!)}，上线后发送`;
            return null;
          };
          const send = () => {
            menu.setComposing(false);
            const started = session.submit((id) => nav.stack.replace({ kind: "thread", id }));
            if (started) nav.stack.replace({ kind: "thread", id: started.id });
          };
          const confirmConsent = () => {
            const started = session.confirmConsent();
            if (started) nav.stack.replace({ kind: "thread", id: started.id });
          };
          let input: InputRef | undefined;
          let pillRef: ViewRef | undefined;
          const pillWidth = signal(0);
          const menu = createComposerMenu({
            draft: session.state.draft,
            setDraft: (value) => session.state.draft.set(value),
            getInput: () => input,
            commands: () => buildLocalCommands({
              canModel: session.placed(),
              canMode: session.modes().length > 1,
              canNew: false,
              stopState: "omit",
              canTerminal: false,
            }),
            onCommand: (id) => {
              if (id === "model") openModel();
              else if (id === "mode") modeOpen.set(true);
            },
            covered: () =>
              modeOpen() ||
              workspaceOpen() ||
              worktreeOpen() ||
              baseOpen() ||
              attachOpen() ||
              nav.sheet() !== null ||
              nav.stack.routes().at(-1)?.kind !== "new" ||
              store.lightbox() !== null ||
              store.preview() !== null ||
              store.chartFullscreen() !== null,
            enterInsertsNewline: () => true,
            testIDPrefix: "new-thread-menu",
          });
          const bottom = () => keyboardFrame().height > 0 ? keyboardFrame().height + 12 : Math.max(env.bottomInset(), 12);
          return (
            <>
              <Scroll testID="new-thread-body" keyboardShouldPersistTaps="handled" class="min-h-0 flex-1" contentClass="grow items-center justify-center px-6 py-4">
                <If when={project()} else={
                  <View class="w-full items-center gap-3">
                    <Text role="header" class="text-center text-[28px] font-semibold leading-9 text-title">想做什么？</Text>
                    <If when={session.workspace.scratch() ? machine() : null} else={<PlaceLine testID="new-thread-pick" label="选择项目" onPress={() => presentProjectSheet(env)} />}>
                      {(m) => <PlaceLine testID="new-thread-scratch" dot={m().online ? "bg-success" : "bg-fill-strong"}
                        label={`临时对话 · 在 ${machineName(m(), m().id)} 上运行`} onPress={() => workspaceOpen.set(true)} />}
                    </If>
                  </View>
                }>
                  {(chosen) => (
                    <View class="w-full items-center gap-1">
                      <View class="max-w-full flex-row items-center justify-center" style={{ minHeight: TOUCH }}>
                        <Text class="shrink-0 pr-2 text-[28px] font-semibold leading-9 text-title">在</Text>
                        <View ref={touch("new-thread-project")} role="button" testID="new-thread-project" accessibilityLabel={`项目：${env.picker!.displayName(chosen())}`}
                          onPress={() => presentProjectSheet(env)} class="min-w-0 shrink justify-center" style={{ minHeight: TOUCH, minWidth: TOUCH }}>
                          <View class="min-w-0 border-b-[1.5px] border-helper pb-0.5">
                            <Text class="min-w-0 text-[28px] font-semibold leading-9 text-title">{env.picker!.displayName(chosen())}</Text>
                          </View>
                        </View>
                        <Text class="shrink-0 pl-2 text-[28px] font-semibold leading-9 text-title">里</Text>
                      </View>
                      <Text class="text-center text-[28px] font-semibold leading-9 text-title">做点什么？</Text>
                      <PlaceLine testID="new-thread-machine" dot={machine()?.online ? "bg-success" : "bg-fill-strong"}
                        label={`在 ${machineName(machine(), chosen().machineId)} 上运行`} onPress={() => presentProjectSheet(env, { machines: true })} />
                    </View>
                  )}
                </If>
                <If when={note()}>{(text) => <Text testID="new-thread-note" class="max-w-full pt-1 text-center text-[13px] leading-[18px] text-description">{text()}</Text>}</If>
              </Scroll>
              <View class="gap-2 px-3" style={{ paddingBottom: bottom() }}>
                <StorageUnavailableBanner store={store} />
                <If when={store.newThreadAttachments().length > 0}>
                  <AttachmentListTray
                    testID="new-thread-attachments"
                    items={store.newThreadAttachments}
                    sending={() => !!session.waitingUploadSend()}
                    onRetry={(id) => void store.retryNewThreadAttachment(id, machine()?.id)}
                    onRemove={(id) => store.removeNewThreadAttachment(id)}
                  />
                </If>
                <If when={session.waitingUploadSend() && !store.failedNewThreadUploads()}>
                  <Text testID="new-thread-send-waiting" class="px-2 text-[13px] text-description">
                    附件上传完成后发送
                  </Text>
                </If>
                <If when={sendBlockedHint(store.failedNewThreadUploads())}>
                  {(hint) => <Text testID="new-thread-send-blocked" class="px-2 text-[13px] text-description">{hint()}</Text>}
                </If>
                <View class="flex-row items-start justify-between gap-3 px-2">
                  <View class="min-w-0 flex-1 flex-row flex-wrap items-start gap-x-3 gap-y-1 py-2.5">
                    <If when={project()?.path}>
                      {(path) => (
                        <View ref={measured("row:new-thread-path")} testID="new-thread-path" class="min-w-0 max-w-full flex-row items-start gap-1.5">
                          <View class="mt-[1px] shrink-0"><Icon name="folder" size={14} color={token("subtitle")} /></View>
                          <Text class="min-w-0 shrink font-mono text-[13px] text-subtitle">{path()}</Text>
                        </View>
                      )}
                    </If>
                    <If when={project()?.branch}>
                      {(branch) => (
                        <View ref={measured("row:new-thread-branch")} testID="new-thread-branch" class="min-w-0 max-w-full flex-row items-start gap-1.5">
                          <View class="mt-[1px] shrink-0"><Icon name="branch" size={14} color={token("subtitle")} /></View>
                          <Text class="min-w-0 shrink text-[15px] text-subtitle">{branch()}</Text>
                        </View>
                      )}
                    </If>
                  </View>
                  <ModeControl modes={session.modes()} shown={session.modeLabel()} onPress={() => modeOpen.set(true)} />
                </View>
                {/* 工作区: the pill names the choice and opens the sheet of the three. */}
                <If when={session.workspace.shown()}>
                  <View class="gap-1 px-2">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <View ref={touch("new-thread-workspace")} role="button" testID="new-thread-workspace"
                        accessibilityLabel={`工作区：${workspaceLabel(session.workspaceChoice())}`} onPress={() => workspaceOpen.set(true)}
                        class="shrink-0 justify-center" style={{ minHeight: TOUCH }}>
                        <View class="h-8 flex-row items-center gap-1.5 rounded-full bg-fill-weak px-3 active:bg-fill-medium">
                          <Icon name="branch" size={12} color={token("subtitle")} />
                          <Text class="text-[13px] font-medium text-subtitle">{workspaceLabel(session.workspaceChoice())}</Text>
                          <If when={session.workspaceChoice() === "shared" && session.workspace.running().length > 0}>
                            <View testID="new-thread-workspace-running" accessibilityLabel="有线程正在主目录运行" class="h-1.5 w-1.5 rounded-full bg-warning" />
                          </If>
                          <View class="shrink-0"><Icon name="chevronDown" size={12} color={token("subtitle")} /></View>
                        </View>
                      </View>
                      <If when={session.workspace.dirtyDefault()}>
                        <Text testID="new-thread-worktree-reason" class="min-w-0 shrink text-xs leading-4 text-warning-fg">{DIRTY_WORKTREE_REASON}</Text>
                      </If>
                    </View>
                    <If when={session.workspaceChoice() === "shared" ? runningWarning(session.workspace.running().length) : null}>
                      {(warning) => <Text testID="new-thread-shared-warning" class="text-xs leading-4 text-warning-fg">{warning()}</Text>}
                    </If>
                    {/* 已有工作树 names its worktree; 新工作树 on a machine that lists them names its base. Each opens a sheet. */}
                    <If when={session.workspaceChoice() === "attach"}>
                      <View ref={touch("new-thread-target")} role="button" testID="new-thread-target" accessibilityLabel={session.workspace.line() ?? "选择工作树"}
                        onPress={() => worktreeOpen.set(true)} class="flex-row items-center gap-1 px-1" style={{ minHeight: TOUCH }}>
                        <Text class="min-w-0 shrink truncate text-[13px] text-subtitle">{session.workspace.line() ?? "选择工作树"}</Text>
                        <Icon name="chevronRight" size={12} color={token("helper")} />
                      </View>
                    </If>
                    <If when={session.workspaceChoice() === "worktree" ? session.workspace.base() : null}>
                      {(menu) => (
                        <View class="gap-0.5">
                          <View ref={touch("new-thread-base")} role="button" testID="new-thread-base" accessibilityLabel={baseLabel(menu())}
                            onPress={() => baseOpen.set(true)} class="flex-row items-center gap-1 px-1" style={{ minHeight: TOUCH }}>
                            <Text class="min-w-0 shrink truncate text-[13px] text-subtitle">{baseLabel(menu())}</Text>
                            <Icon name="chevronRight" size={12} color={token("helper")} />
                          </View>
                          <If when={menu().note}>{(note) => <Text testID="base-note" class="px-1 text-xs leading-4 text-description">{note()}</Text>}</If>
                        </View>
                      )}
                    </If>
                  </View>
                </If>
                <View ref={(v) => { pillRef = v; }} onLayout={({ bounds }) => pillWidth.set(bounds.size.width)}
                  class="min-h-[56px] flex-row items-center gap-1 rounded-[28px] border border-hairline bg-surface p-1.5 shadow-sm"
                  classList={{ "pl-4": attachChoices().length === 0, "pl-1.5": attachChoices().length > 0 }}>
                  <If when={attachChoices().length > 0}>
                    <View ref={touch("new-thread-attach")} role="button" testID="new-thread-attach" accessibilityLabel="添加附件"
                      onPress={() => void openAttach()}
                      class="shrink-0 items-center justify-center rounded-full active:bg-fill-weak" style={{ width: TOUCH, height: TOUCH }}>
                      <Icon name="plus" size={22} color={token("title")} />
                    </View>
                  </If>
                  <Input ref={(ref) => { input = ref; }} testID="new-thread-input" accessibilityLabel="任务" multiline autoCorrect={false} placeholder="描述任务" value={session.state.draft()}
                    pasteBehavior="report" onPaste={event => void session.paste?.(event, input)}
                    onChange={({ value }) => menu.onChange(value)}
                    onSelectionChange={menu.onSelectionChange}
                    onCaretMove={menu.onCaretMove}
                    onCompositionChange={({ composing }) => menu.setComposing(composing)}
                    onFocus={menu.onFocus}
                    onBlur={menu.onBlur}
                    class="max-h-[120px] min-w-0 flex-1 text-[17px] text-body placeholder:text-helper" />
                  <If when={session.placed()}>
                    <View ref={touch("runtime-chip")} role="button" testID="runtime-chip"
                      accessibilityLabel={session.selection() ? `运行时：${runtimeShort(session.selection()!.runtime)}` : missingLabel()}
                      onPress={openModel} class="shrink-0 justify-center" style={{ minHeight: TOUCH, minWidth: TOUCH }}>
                      <View class="h-9 flex-row items-center gap-1.5 rounded-full bg-fill-weak px-2.5 active:bg-fill">
                        <If when={session.selection()} else={
                          <Text class="text-[13px] text-subtitle">{missingLabel()}</Text>
                        }>{choice => <>
                          <RuntimeLogo runtime={choice().runtime} size={16} />
                          <Text class="text-[15px] text-title">{runtimeShort(choice().runtime)}</Text>
                          <Icon name="chevronDown" size={12} color={token("subtitle")} />
                        </>}</If>
                      </View>
                    </View>
                  </If>
                  <View ref={touch("send")} role="button" testID="send" accessibilityLabel="发送" disabled={!session.ready()}
                    accessibilityState={{ disabled: !session.ready() }} onPress={send}
                    class="shrink-0 items-center justify-center rounded-full" classList={{ "bg-primary": session.ready(), "bg-fill": !session.ready() }}
                    style={{ width: TOUCH, height: TOUCH }}>
                    <Icon name="arrowUp" size={18} color={session.ready() ? token("primary-foreground") : token("helper")} />
                  </View>
                </View>
                <ComposerMenuPopup controller={menu} anchorRef={() => pillRef} width={pillWidth} mobile />
              </View>
              <ChoiceSheet open={modeOpen()} title="运行模式" testID="mode-sheet" selected={session.mode()}
                choices={session.modes().map((mode) => ({ id: mode, label: MODE_LABEL[mode] }))}
                onSelect={(id) => session.requestedMode.set(id as PermissionMode | null)} onClose={() => modeOpen.set(false)} />
              <ChoiceSheet variant="card" open={workspaceOpen() || worktreeOpen()}
                title={worktreeOpen() ? "已有工作树" : "工作区"}
                testID={worktreeOpen() ? "attach-sheet" : "workspace-choice-sheet"} selected={session.workspaceChoice()}
                choices={worktreeOpen() ? [] : session.workspace.options().map((option) => ({
                  id: option.id, label: option.id === "shared" ? sharedLabel(session.workspace.sharers().length) : option.label,
                  description: option.description, disabled: option.disabled,
                  note: option.reason ?? (option.id === "shared" ? runningWarning(session.workspace.running().length) ?? undefined : undefined),
                }))}
                onSelect={(id) => {
                  if (!id) return;
                  session.setWorkspace(id as NewThreadWorkspaceChoice);
                  if (id === "attach") worktreeOpen.set(true);
                }}
                onClose={() => {
                  if (workspaceOpen()) workspaceOpen.set(false);
                  else worktreeOpen.set(false);
                }}>
                <If when={worktreeOpen()}>
                  <View class="pb-3"><AttachPicker ws={session.workspace} roomy choose={() => worktreeOpen.set(false)} /></View>
                </If>
              </ChoiceSheet>
              <ChoiceSheet variant="card" open={baseOpen()} title="基于" testID="base-sheet" selected={null} choices={[]}
                onSelect={() => {}} onClose={() => baseOpen.set(false)}>
                <If when={baseOpen() && session.workspace.base()}>
                  <View class="pb-3"><BaseChoices ws={session.workspace} chosen={() => baseOpen.set(false)} searchable /></View>
                </If>
              </ChoiceSheet>
              <ChoiceSheet variant="card" open={attachOpen()} title="添加附件" choices={attachChoices()} selected={null}
                onSelect={chooseAttach} onClose={() => attachOpen.set(false)} />
              {/* 使用 DSH: shown every time before a DSH thread is created; cancel sends nothing. */}
              <If when={session.consent()}>
                {(open) => (
                  <SheetFrame open title={open().sheet.title} onClose={() => session.consent.set(null)} testID="new-thread-profile-consent" footer={
                      <View class="shrink-0 gap-2 px-5 pt-1">
                        <PillButton label={open().sheet.confirm} testID="new-thread-profile-confirm" variant="primary" onPress={confirmConsent} />
                        <PillButton label={open().sheet.cancel} testID="new-thread-profile-cancel" onPress={() => session.consent.set(null)} />
                      </View>
                    }>
                    <View class="gap-3">
                      <Text class="text-[15px] leading-[22px] text-body">{open().sheet.intro}</Text>
                      <Consequences lines={open().sheet.lines} />
                      <Text class="text-[13px] leading-[18px] text-description">{open().sheet.footer}</Text>
                    </View>
                  </SheetFrame>
                )}
              </If>
            </>
          );
        }}
      </If>
    </View>
  );
}

/** A subtitle line under the headline that opens the picker sheet: "在 Mac mini 上运行 >", with the machine's presence dot. */
function PlaceLine(props: { label: string; onPress: () => void; testID: string; dot?: string }) {
  return (
    <View ref={touch(props.testID)} role="button" testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress}
      class="max-w-full flex-row items-center justify-center gap-1.5 py-1.5" style={{ minHeight: TOUCH }}>
      <If when={props.dot}>{(color) => <View class="shrink-0"><Dot color={color()} size={6} /></View>}</If>
      <Text class="min-w-0 shrink text-center text-[15px] text-subtitle">{props.label}</Text>
      <View class="shrink-0"><Icon name="chevronRight" size={14} color={token("subtitle")} /></View>
    </View>
  );
}

/** 需审批 ⇅: the mode a new thread starts in. It is a button only when the machine offers a narrower mode; otherwise it is the plain label. */
function ModeControl(props: { modes: readonly PermissionMode[]; shown: string; onPress: () => void }) {
  const content = (
    <>
      <Text class="text-[15px] text-subtitle">{props.shown}</Text>
      <If when={props.modes.length > 1}>
        <View class="shrink-0 items-center">
          <MIcon name="chevronUp" size={10} color={token("subtitle")} />
          <Icon name="chevronDown" size={10} color={token("subtitle")} />
        </View>
      </If>
    </>
  );
  return (
    <If when={props.modes.length > 1} else={
      <View ref={measured("row:new-thread-mode")} testID="new-thread-mode" accessibilityLabel={`运行模式：${props.shown}`} class="shrink-0 flex-row items-center justify-end" style={{ minHeight: TOUCH }}>{content}</View>
    }>
      <View ref={touch("new-thread-mode")} role="button" testID="new-thread-mode" accessibilityLabel={`运行模式：${props.shown}`} onPress={props.onPress}
        class="shrink-0 flex-row items-center justify-end gap-1" style={{ minHeight: TOUCH, minWidth: TOUCH }}>{content}</View>
    </If>
  );
}

/** The pill's text: the choice, or 主目录 while nothing is chosen. */
function workspaceLabel(choice: NewThreadWorkspaceChoice | null): string {
  return WORKSPACE_CHOICE_LABEL[choice ?? "shared"];
}
