// Shared window chrome. Traffic lights belong to AppKit, never to the TSX tree.
import { batch, platform, Text, View, type JSX } from "nsh";
import { titleBar } from "nsh/desktop";
import type { Store } from "../store";
import { isImported } from "../data/t3";
import { IconButton } from "./kit";
import { ThreadMenu } from "./ThreadMenu";
import { shortcutHint } from "./shortcuts";

export function WindowNav(props: { store: Store; brand?: boolean; onBack?: () => void }) {
  const s = props.store;
  return <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center gap-1"
    style={{ paddingLeft: platform.os === "macos" ? Math.max(80, titleBar().left + 8) : 8 }}>
    <IconButton testID="toggle-sidebar" icon="panelLeft" label={`${s.sidebarOpen() ? "隐藏侧边栏" : "显示侧边栏"} ${shortcutHint("sidebar")}`}
      toggle pressed={s.sidebarOpen()} onPress={() => s.sidebarOpen.update(value => !value)} />
    <If when={props.brand}><>
      <Text class="ml-2 shrink-0 text-[15px] font-semibold leading-5 text-title">Bosun</Text>
      <View class="min-w-2 flex-1" />
    </></If>
    <IconButton testID={props.onBack ? "settings-back" : "nav-back"} icon="chevronLeft" label={props.onBack ? "返回聊天" : "后退"}
      toggle disabled={!props.onBack && !s.canGoBack()} onPress={props.onBack ?? s.back} />
    <IconButton testID="nav-forward" icon="chevronRight" label="前进" toggle disabled={!!props.onBack || !s.canGoForward()} onPress={s.forward} />
    <If when={!props.brand && !props.onBack}>
      <IconButton
        testID="search-toggle"
        icon="search"
        label={`搜索线程、消息和命令 ${shortcutHint("search")}`}
        onPress={() => {
          s.findOpen.set(false);
          s.searchOpen.set(true);
        }}
      />
    </If>
  </View>;
}

/** The one sidebar header (Desktop-Window-Chrome): traffic-light inset, sidebar toggle, Bosun and back / forward.
 * The main and the settings sidebars both mount this, so the row is identical on every page. */
export function SidebarHeader(props: { store: Store; onBack?: () => void }) {
  return <View desktop={{ windowDrag: true }} class="-mx-3 -mb-1 h-12 shrink-0 pr-3">
    <WindowNav store={props.store} brand onBack={props.onBack} />
  </View>;
}

/** `actions` replaces the thread panel toggles on pages that have their own right side (Usage). */
export function ChromeBar(props: { store: Store; children?: JSX.Element; onBack?: () => void; actions?: JSX.Element }) {
  const s = props.store;
  const thread = () => s.screen() === "thread" && !s.chatSettingsOpen();
  const details = () => thread() && !isImported(s.summary()) && !s.diffReview() && s.detailsCard.mode() !== "hidden";
  return <View testID="topbar" desktop={{ windowDrag: true }} class="h-12 flex-row items-center gap-2 pr-3"
    classList={{ "pl-5": s.sidebarOpen() }}>
    <If when={!s.sidebarOpen()}><View class="mr-4 shrink-0"><WindowNav store={s} onBack={props.onBack} /></View></If>
    {props.children}
    <View class="min-w-0 flex-1" />
    <If when={props.actions}>{actions => <View desktop={{ windowDrag: false }} class="shrink-0 flex-row items-center gap-2">{actions()}</View>}</If>
    <If when={!props.actions}><View desktop={{ windowDrag: false }} class="shrink-0 flex-row items-center gap-0.5">
      {/* Archive and delete live in the thread's "…" menu; a thread still being created has none. */}
      <If when={thread() && !s.firstMessage() ? s.summary() : null}>{summary =>
        <ThreadMenu store={s} id={summary().id} archived={!!summary().archived} name={summary().title.trim() || "线程"} variant="bar" idPrefix="thread-header-menu" />}</If>
      <IconButton testID="toggle-details" icon="details" label="线程详情" toggle pressed={details()}
        disabled={!thread() || isImported(s.summary())} onPress={() => batch(() => {
          // The details card floats over the thread column: bring the column back (⤢) before showing or hiding it.
          s.split.restoreMain();
          if (s.diffReview()) {
            s.diffReview.set(null);
            s.detailsCard.show();
          } else {
            s.detailsCard.toggle();
          }
        })} />
      <If when={s.terminalEntry()}>
        <IconButton testID="toggle-terminal" icon="panelBottom" label="底部面板" toggle pressed={thread() && s.terminalOpen()}
          disabled={!thread() || s.readOnly()} onPress={() => batch(() => { s.split.restoreMain(); s.toggleTerminal(); })} />
      </If>
      <IconButton testID="toggle-split" icon="panelRight" label={`右侧面板 ${shortcutHint("split")}`} toggle pressed={thread() && s.split.layout().open}
        disabled={!thread()} onPress={s.split.toggle} />
    </View></If>
  </View>;
}
