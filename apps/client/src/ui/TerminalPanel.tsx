// The thread's terminals (Desktop-Panels figures 2 and 4): a tab strip with +, maximize and close
// over one terminal, in Ghostty's default look (its own dark colours in both app themes). The PTY
// runs on the thread's machine; this view only renders bytes and sends keys.
import { cleanup, effect, signal, Text, token, untracked, View, windowSize } from "nsh";
import { Terminal, type TerminalRef } from "nsh/base";
import type { TerminalErrorCode, TerminalSink, TerminalTabs } from "../data/terminal";
import type { Store } from "../store";
import { Glyph } from "./glyphs";
import { Icon } from "./kit";
import { createLoadPhase } from "./loadState";
import { measured } from "./measure";

/** Ghostty's default font; CJK falls back through the system cascade. */
const FONT = "FiraCode Nerd Font";
const encoder = new TextEncoder();

function Surface(props: { tabs: TerminalTabs; id: string }) {
  let term: TerminalRef | undefined;
  let tookInitialFocus = false;
  let decoder = new TextDecoder();
  const sink: TerminalSink = {
    write: (bytes) => term?.write(decoder.decode(bytes, { stream: true })),
    gap: () => {
      decoder = new TextDecoder();
      term?.reset();
      term?.write("\r\n\u001b[2m[输出已丢失]\u001b[0m\r\n");
    },
    end: () => {
      const tail = decoder.decode();
      if (tail) term?.write(tail);
    },
    reset: () => {
      decoder = new TextDecoder();
      term?.reset();
    },
  };
  let detach: (() => void) | undefined;
  cleanup(() => detach?.());
  return (
    <Terminal
      testID={`terminal-surface:${props.id}`}
      ref={(ref) => {
        term = ref;
        if (ref) {
          detach?.();
          // Registering a renderer asks the daemon for the whole scrollback again.
          detach = props.tabs.attachSink(props.id, sink);
        }
      }}
      onLayout={({ bounds }) => {
        // The ref is available before AppKit attaches the terminal's input field.
        if (!tookInitialFocus && term && bounds.size.width > 0 && bounds.size.height > 0) {
          tookInitialFocus = true;
          term.focus();
        }
      }}
      accessibilityLabel="终端"
      fontFamily={FONT}
      fontSize={13}
      lineHeight={20}
      scrollback={5000}
      cursorClass="bg-terminal-fg/50"
      class="min-h-0 flex-1 bg-terminal-bg px-4 pb-3 text-terminal-fg"
      onData={({ data }) => void props.tabs.input(props.id, encoder.encode(data))}
      onResize={({ cols, rows }) => void props.tabs.resize(props.id, cols, rows)}
      onTitleChange={({ title }) => void props.tabs.setTitle(props.id, title, "terminal")}
    />
  );
}

const addFailure = {
  unsupported: "这台机器不提供终端",
  offline: "机器离线，暂时无法打开终端",
  limit: "终端数量已达上限",
  invalid_size: "终端尺寸无效",
  disposed: "终端已关闭",
} as const;

/** One message per error code: a new protocol code is a type error here until it has its words. */
export const terminalFailure: Record<TerminalErrorCode, string> = {
  denied: "这台设备没有此项目的终端权限",
  terminal_disabled: "这台机器已关闭终端访问",
  terminal_denied: "这台设备没有此项目的终端权限",
  terminal_unpinned: "无法验证项目文件夹。请在目标机器上检查文件夹是否存在，以及 Bosun 是否有访问权限。",
  stale: "终端已失效，请新建终端",
  busy: "机器暂时无法打开更多终端，请稍后重试",
  unavailable: "终端无法连接，请新建终端",
  invalid_cursor: "无法恢复终端输出，请新建终端",
  unknown_project: "找不到这个项目，无法在此打开终端",
  project_removed: "项目已移除，无法打开终端",
  relay_upgrade_required: "升级 Bosun 后再连接终端",
  relay_origin_mismatch: "中继地址不匹配，请检查 Bosun 的服务器配置",
} as const;

function StripButton(props: { testID: string; label: string; onPress: () => void; measureKey?: string; children: import("nsh").JSX.Element }) {
  return (
    <View ref={props.measureKey ? measured(props.measureKey) : undefined} role="button" testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress}
      class="h-7 w-7 shrink-0 items-center justify-center rounded-lg hover:bg-terminal-fill active:bg-terminal-fill">
      {props.children}
    </View>
  );
}

function TerminalAccessHint(props: { store: Store; onAllowed?: () => void }) {
  const access = props.store.localTerminalAccess;
  const location = () => props.store.summary()?.location;
  const local = signal<string | undefined>(undefined);
  const requesting = signal(false);
  const failed = signal(false);
  let alive = true;
  cleanup(() => { alive = false; });
  effect(() => {
    if (props.store.connection() !== "connected" || !access) return;
    let current = true;
    void access.identify().then(machine => { if (current) local.set(machine); });
    return () => { current = false; local.set(undefined); };
  });
  const allow = async () => {
    const target = location();
    if (!target?.projectId || !access || requesting() || target.machineId !== local()) return;
    requesting.set(true);
    try {
      await access.allow(target.machineId, target.projectId);
      if (alive) props.onAllowed?.();
    } catch {
      if (alive) failed.set(true);
    } finally {
      if (alive) requesting.set(false);
    }
  };
  const localChoice = () => !failed() && !!location()?.projectId && local() === location()?.machineId;
  const command = () => `bosun terminal allow ${location()?.projectId ?? "<项目 ID>"} --device ${props.store.terminalClientId ?? "<设备 ID>"}`;
  return (
    <View class="items-start px-4 pb-3">
      <If when={localChoice()} else={
        <View selectable class="max-w-full">
          <Text testID="terminal-access-instruction" class="font-mono text-xs text-terminal-dim">
            {props.store.connection() === "connected" ? `在工作机器上运行 ${command()}` : "重新连接后可检查此项目的终端权限"}
          </Text>
        </View>
      }>
        <View role="button" testID="terminal-access-allow" accessibilityLabel="允许此设备使用项目终端"
          disabled={requesting()} onPress={() => void allow()}
          class="min-h-7 justify-center rounded-lg bg-terminal-fill px-2"
          classList={{ "opacity-50": requesting() }}
          focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("terminal-fg") }}>
          <Text class="text-xs font-medium text-terminal-fg">{requesting() ? "正在授权…" : "允许此设备使用项目终端"}</Text>
        </View>
      </If>
    </View>
  );
}

export function TerminalSetup(props: { store: Store }) {
  return <View testID="terminal-setup" class="min-h-0 flex-1 bg-terminal-bg">
    <View class="h-11 flex-row items-center justify-end px-2">
      <StripButton testID="terminal-hide" label="关闭终端面板" onPress={props.store.closeTerminal}>
        <Icon name="x" size={14} color={token("terminal-dim")} />
      </StripButton>
    </View>
    <TerminalAccessHint store={props.store} />
  </View>;
}

/** `onClose` ends the panel (the last tab was closed, or its close button); `onMaximize` is the bottom panel's size toggle. */
export function TerminalView(props: {
  store: Store;
  tabs: TerminalTabs;
  onClose: () => void;
  onMaximize?: () => void;
}) {
  const tabs = props.tabs;
  const snapshot = signal(tabs.getSnapshot());
  const failure = signal("");
  cleanup(tabs.subscribe(() => snapshot.set(tabs.getSnapshot())));
  // Showing the panel (re)attaches its terminals and replays scrollback; hiding detaches without closing.
  tabs.setPanelVisible(true);
  cleanup(() => tabs.setPanelVisible(false));
  const add = () => {
    const result = tabs.add();
    failure.set(result.ok ? "" : addFailure[result.reason]);
    return result;
  };
  untracked(() => {
    if (tabs.getSnapshot().tabs.length === 0) add();
  });
  const focused = () => {
    const current = snapshot();
    return current.tabs.find((tab) => tab.id === current.focusedId) ?? null;
  };
  const closeTab = (id: string) => {
    tabs.close(id);
    if (tabs.getSnapshot().tabs.length === 0) props.onClose();
  };
  const connectPhase = createLoadPhase(() => {
    const state = focused()?.state;
    return state === "connecting" || state === "reconnecting";
  }, () => focused()?.id);
  const linkStatus = () => {
    const tab = focused();
    if (!tab) return failure();
    if (tab.state === "connecting") return connectPhase() === "slow" ? "正在等待工作机器建立终端连接，已超过 10 秒…" : "正在连接…";
    if (tab.state === "reconnecting") return connectPhase() === "slow" ? "正在等待重新连接到终端会话，已超过 10 秒…" : "正在重新连接…";
    if (tab.error) return terminalFailure[tab.error];
    if (tab.state === "closed") return "终端已关闭";
    if (tab.state === "exited") return tab.exit?.code != null ? `进程已退出 · ${tab.exit.code}` : "进程已退出";
    return failure();
  };
  const canRetryTab = () => {
    const tab = focused();
    return Boolean(tab?.error && tab.error !== "denied" && tab.error !== "terminal_disabled" && tab.error !== "terminal_denied");
  };
  const retryTab = () => {
    const tab = focused();
    if (tab) tabs.close(tab.id);
    add();
  };
  const status = () => {
    const notice = focused()?.inputNotice;
    const input = notice === "clear_input" ? "部分输入未确认，按 Control-C 清除后继续"
      : notice === "queue_full" ? "终端输入缓冲已满，这次输入未发送"
      : notice === "not_sent" ? "部分输入未确认，请检查终端后再输入" : "";
    return [linkStatus(), input].filter(Boolean).join(" · ");
  };

  return (
    <View testID="terminal-view" class="min-h-0 flex-1 bg-terminal-bg">
      <View class="h-11 flex-row items-center gap-1 px-2">
        <Each of={snapshot().tabs} key={(tab) => tab.id}>
          {(tab) => (
            // The tab is a container with its own close button: pressing anywhere on it focuses it, through a button laid under the
            // content (a view that takes a press is one accessibility element and would hide the close button inside it).
            <View testID={`terminal-tab:${tab().id}`} class="relative h-7 min-w-0 max-w-[180px] shrink flex-row items-center gap-1.5 rounded-lg pl-2 pr-1"
              classList={{ "bg-terminal-fill": snapshot().focusedId === tab().id }}>
              <View role="button" testID={`terminal-tab-select:${tab().id}`} accessibilityLabel={tab().title}
                accessibilityState={{ selected: snapshot().focusedId === tab().id }}
                onPress={() => tabs.focus(tab().id)}
                class="absolute bottom-0 left-0 right-0 top-0 rounded-lg" />
              <View style={{ pointerEvents: "none" }} accessibilityElementsHidden class="min-w-0 shrink flex-row items-center gap-1.5">
                <View class="shrink-0"><Icon name="terminalPrompt" size={14} color={token("terminal-dim")} /></View>
                <Text class="min-w-0 shrink truncate text-xs text-terminal-fg">{tab().title}</Text>
              </View>
              <If when={snapshot().focusedId === tab().id}>
                <View role="button" testID={`terminal-close:${tab().id}`} accessibilityLabel={`关闭 ${tab().title}`}
                  onPress={() => closeTab(tab().id)} class="h-5 w-5 shrink-0 items-center justify-center rounded-md">
                  <Icon name="x" size={12} color={token("terminal-dim")} />
                </View>
              </If>
            </View>
          )}
        </Each>
        <If when={snapshot().canAdd}>
          <StripButton testID="terminal-add" label="新建终端" onPress={() => void add()}>
            <Icon name="plus" size={14} color={token("terminal-dim")} />
          </StripButton>
        </If>
        <View class="flex-1" />
        <If when={props.onMaximize}>
          <StripButton testID="terminal-maximize" label="最大化终端" onPress={() => props.onMaximize?.()}>
            <Glyph name="maximize" size={13} color={token("terminal-dim")} />
          </StripButton>
        </If>
        <StripButton measureKey="desk:terminal-hide" testID="terminal-hide" label="关闭终端面板" onPress={props.onClose}>
          <Icon name="x" size={14} color={token("terminal-dim")} />
        </StripButton>
      </View>
      <If when={focused()}>
        {(tab) => (
          <Each of={[tab().id]} key={(id) => id}>
            {(id) => <Surface tabs={tabs} id={id()} />}
          </Each>
        )}
      </If>
      <If when={focused()?.error === "denied"} else={
        <If when={status()}>
          {(text) => (
            <View class="flex-row flex-wrap items-center gap-2 px-4 pb-3">
              <Text testID="terminal-status" class="min-w-0 flex-1 text-xs text-terminal-dim">{text()}</Text>
              <If when={canRetryTab()}>
                <View
                  role="button"
                  testID="terminal-retry"
                  accessibilityLabel="重试连接终端"
                  onPress={retryTab}
                  focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("terminal-fg") }}
                  class="min-h-6 shrink-0 justify-center rounded-md bg-terminal-fill px-2 active:opacity-80"
                >
                  <Text class="text-xs font-medium text-terminal-fg">重试</Text>
                </View>
              </If>
            </View>
          )}
        </If>
      }>
        <TerminalAccessHint store={props.store} onAllowed={() => {
          const tab = focused();
          if (tab?.error === "denied") { tabs.close(tab.id); add(); }
        }} />
      </If>
    </View>
  );
}

/** The bottom terminal panel (figure 2): a dark card under the thread, 260pt tall or maximized. */
export function TerminalDock(props: { store: Store }) {
  const s = props.store;
  const maximized = signal(false);
  const dockHeight = () => {
    const h = windowSize().height;
    return maximized() ? Math.min(520, Math.max(240, h - 160)) : Math.min(260, Math.max(160, Math.floor(h * 0.44)));
  };
  return (
    <View ref={measured("desk:terminal-dock")} testID="terminal-dock" class="mx-3 mb-3 shrink-0 overflow-hidden rounded-2xl"
      style={{ height: dockHeight() }}>
      <Each of={s.selectedId() ? [s.selectedId()!] : []} key={(id) => id}>
        {() => (
          <If when={s.terminal()} else={<TerminalSetup store={s} />}>
            {(tabs) => (
              <TerminalView store={s} tabs={tabs()} onClose={s.closeTerminal}
                onMaximize={() => maximized.update((value) => !value)} />
            )}
          </If>
        )}
      </Each>
    </View>
  );
}
