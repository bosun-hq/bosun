// "How to sign in" for one runtime on one machine: the runtime's own command as text with a copy button, and where §5.12
// allows a terminal there, a shortcut that opens one. There is no input of any kind and Bosun types nothing: the person
// signs in with the runtime's own tool.
import { cleanup, Clipboard, platform, Scroll, signal, Text, token, View, windowSize } from "nsh";
import { Dialog } from "nsh/base";
import type { RuntimeSummary } from "@bosun/identity";
import { threadReadOnly } from "../data/child-approvals";
import { runtimeNames } from "../data/runtime-labels";
import { signInCommands, type SignInCommand } from "../data/sign-in-commands";
import { signInTerminalTarget, type SignInTerminalTarget } from "../data/terminal";
import type { Machine, ThreadId } from "../data/types";
import type { Store } from "../store";
import { closeGuard } from "./closeGuard";
import { guardedDialog } from "./closePolicy";
import { Button, Icon } from "./kit";

export type SignInSubject = { machine: string; runtime: RuntimeSummary["id"] };

/** The sheet the desktop settings show; the runtime rows ask for it and `SignInDialog` draws it. */
const asked = signal<SignInSubject | null>(null);

/** The row's way in. Drawn only for an installed runtime that has a command to show. */
export function SignInButton(props: { machine: Machine; runtime: RuntimeSummary["id"] }) {
  const offered = () => signInCommands(props.runtime).length > 0 &&
    !!props.machine.runtimes?.some(runtime => runtime.id === props.runtime);
  return <If when={offered()}>
    <View class="shrink-0">
      <Button testID={`sign-in:${props.machine.id}:${props.runtime}`} label="登录方式" variant="tertiary" compact
        onPress={() => asked.set({ machine: props.machine.id, runtime: props.runtime })} />
    </View>
  </If>;
}

function CommandRow(props: { entry: SignInCommand; touch?: boolean }) {
  const copied = signal<"copied" | "failed" | undefined>(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  const show = (state: "copied" | "failed") => {
    copied.set(state);
    clearTimeout(timer);
    timer = setTimeout(() => copied.set(undefined), 1500);
  };
  return <View class="gap-1">
    <If when={props.entry.note}><Text class="text-description" classList={{ "text-xs": !props.touch, "text-[13px]": props.touch }}>{props.entry.note}</Text></If>
    <View class="flex-row items-center gap-2 rounded-xl border border-hairline bg-fill-weak py-1.5 pl-3 pr-1.5">
      <View selectable class="min-w-0 flex-1">
        <Text testID={`sign-in-command:${props.entry.command}`} class="font-mono text-body" classList={{ "text-sm": !props.touch, "text-[15px]": props.touch }}>{props.entry.command}</Text>
      </View>
      <View role="button" testID={`sign-in-copy:${props.entry.command}`} accessibilityLabel={`复制 ${props.entry.command}`}
        onPress={() => void Clipboard.writeText(props.entry.command).then(() => show("copied"), () => show("failed"))}
        class="shrink-0 items-center justify-center rounded-lg px-2.5 hover:bg-fill active:bg-fill-strong"
        classList={{ "h-7": !props.touch, "h-11": props.touch }}
        focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") }}>
        <Text class="font-medium text-title" classList={{ "text-xs": !props.touch, "text-[13px]": props.touch }}>
          {copied() === "copied" ? "已复制" : copied() === "failed" ? "复制失败" : "复制"}
        </Text>
      </View>
    </View>
  </View>;
}

/** The commands and the line saying where and as whom to run them. Shared by the desktop dialog and the phone sheet. */
export function SignInSteps(props: { machineName: string; runtime: RuntimeSummary["id"]; touch?: boolean }) {
  return <View class="gap-3">
    <Text testID="sign-in-where" class="text-subtitle" classList={{ "text-sm leading-5": !props.touch, "text-[15px] leading-5": props.touch }}>
      {`在「${props.machineName}」上运行下面的命令，使用运行 Bosun 的同一个系统用户。`}
    </Text>
    <Each of={signInCommands(props.runtime)} key={entry => entry.command}>{entry => <CommandRow entry={entry()} touch={!!props.touch} />}</Each>
  </View>;
}

function TerminalShortcut(props: { target: SignInTerminalTarget; machineName: string; open: (thread: ThreadId) => void }) {
  const only = () => props.target.kind === "thread" ? props.target.thread : undefined;
  const candidates = () => props.target.kind === "pick" ? props.target.candidates : [];
  return <View testID="sign-in-terminal" class="gap-2 border-t border-hairline pt-3">
    <If when={only()} else={<>
      <Text class="text-sm text-title">{`在「${props.machineName}」上打开终端，选择项目：`}</Text>
      <Each of={candidates()} key={candidate => candidate.projectId}>{candidate =>
        <Button testID={`sign-in-terminal:${candidate().projectId}`} label={candidate().project} wide
          onPress={() => props.open(candidate().thread)} />}</Each>
    </>}>
      {thread => <Button testID="sign-in-terminal-open" label={`在「${props.machineName}」上打开终端`} wide onPress={() => props.open(thread())} />}
    </If>
    <Text class="text-xs leading-4 text-description">Bosun 不会代你输入任何内容，请自行粘贴命令。</Text>
  </View>;
}

export function SignInTerminal(props: { store: Store; machine: Machine; leave: () => void }) {
  // The thread terminal exists on the desktop only.
  const target = () => platform.os === "ios" || props.store.source.readOnly || !props.store.source.terminalTransport
    ? undefined : signInTerminalTarget(props.machine, {
      threads: props.store.threads(), projects: props.store.registeredProjects(), connection: props.store.connection(),
      writable: thread => !threadReadOnly(props.store.source, thread),
    });
  const open = (thread: ThreadId) => {
    const store = props.store;
    props.leave();
    store.openSignInTerminal(thread);
  };
  return <If when={target()}>{value => <TerminalShortcut target={value()} machineName={props.machine.name} open={open} />}</If>;
}

function SheetBody(props: { store: Store; machine: Machine; runtime: RuntimeSummary["id"]; close: () => void; leave: () => void }) {
  const guard = closeGuard({ close: props.close });
  return <View testID="sign-in-sheet" class="gap-4 rounded-2xl border border-hairline bg-popover p-4 shadow-lg">
    <View class="flex-row items-center justify-between gap-3">
      <Text role="header" class="min-w-0 flex-1 truncate text-base font-medium text-title">{`登录 ${runtimeNames[props.runtime]}`}</Text>
      <View role="button" testID="sign-in-close" accessibilityLabel="关闭" onPress={() => guard.request("button")}
        class="h-7 w-7 shrink-0 items-center justify-center rounded-lg hover:bg-fill active:bg-fill-strong">
        <Icon name="x" size={14} color={token("description")} />
      </View>
    </View>
    <Scroll style={{ maxHeight: Math.max(200, windowSize().height - 220) }} contentClass="gap-4">
      <SignInSteps machineName={props.machine.name} runtime={props.runtime} />
      <SignInTerminal machine={props.machine} store={props.store} leave={() => { props.close(); props.leave(); }} />
    </Scroll>
  </View>;
}

/** Mounted once by the desktop settings page. `leave` closes settings, so that an opened terminal is on screen. */
export function SignInDialog(props: { store: Store; leave: () => void }) {
  // The sheet belongs to this visit to settings.
  cleanup(() => asked.set(null));
  const machine = () => props.store.machines().find(entry => entry.id === asked()?.machine);
  const close = () => asked.set(null);
  return <If when={asked() && machine() ? asked() : undefined}>{subject =>
    <Dialog open accessibilityLabel={`登录 ${runtimeNames[subject().runtime]}`} {...guardedDialog}
      onOpenChange={({ open }) => { if (!open) close(); }} backdropClass="bg-overlay"
      style={{ width: Math.min(480, windowSize().width - 32), marginLeft: Math.max(16, (windowSize().width - 480) / 2), marginTop: Math.max(24, (windowSize().height - 480) / 2) }}>
      <SheetBody store={props.store} machine={machine()!} runtime={subject().runtime} close={close} leave={props.leave} />
    </Dialog>}
  </If>;
}
