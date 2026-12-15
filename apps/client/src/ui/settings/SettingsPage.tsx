import { effect, type InputRef, platform, Scroll, type ScrollRef, signal, Text, View, windowSize, type JSX } from "nsh";
import { Input } from "nsh/base";
import type { Notifier } from "../../notify/notifier";
import { NotificationSettings } from "../Notifications";
import { titleBar } from "nsh/desktop";
import { ChromeBar } from "../WindowChrome";
import { closeGuard } from "../closeGuard";
import { Choice, MachineTabs, Segments, Unavailable } from "./parts";
import { VISIBLE_RUNTIMES } from "../../data/runtime-registry";
import { UsageSourcesPage } from "./UsageSources";
import { McpSections } from "./McpSection";
import { ScratchSection } from "./ScratchSection";
import { readChatSettings } from "../../data/chatSettings";
import { DEFAULT_LIMIT_SETTINGS } from "../../data/limits";
import type { Store } from "../../store";
import type { WindowTitlePreference } from "../../windowTitle";
import { Button, Dot, Icon, IconButton, ink } from "../kit";
import { measured } from "../measure";
import { SettingsIcon, type SettingsIconName } from "./icons";
import { AccountPage, type SettingsAccount } from "./AccountPage";
import { LoginMethodsPage } from "./LoginMethodsPage";
import { withLiveState } from "./account-model";
import { ChatPage } from "./ChatPage";
import { MachinePage } from "./MachinePage";
import type { LocalService } from "../local-service/service";
import { ThisMacPage } from "../local-service/SettingsSection";
import { RemoveDialog, type RemovalTarget } from "./MachineIntake";
import { PermissionsPage } from "./PermissionsPage";
import { ruleMachines } from "./permissions-model";
import { AboutPage } from "./AboutPage";
import { AppearancePage } from "./AppearancePage";
import { GeneralPage } from "./GeneralPage";
import { PrivacyPage } from "./PrivacyPage";
import { StoragePage } from "./StoragePage";
import { PublishPage } from "./PublishPage";
import { ImportPage } from "./ImportPage";
import { ProjectsPage } from "./ProjectsPage";
import { RuntimesPage } from "./RuntimesPage";
import { SignInDialog } from "../SignInSheet";
import { createAppearance, type Appearance } from "../../appearance";
import { compositionTracker } from "../ime";
import { bindShortcut, shortcutHint } from "../shortcuts";

type Page = "account" | "runtimes" | "machines" | "projects" | "permissions" | "general" | "chat" | "usage-sources" | "privacy";
// Preserve existing links from notifications, publish, storage, T3 and preference commands.
export type SettingsSection = Page | "appearance" | "notifications" | "storage" | "publish" | "import" | "about" | "mcp";
const groups = ["账号", "Agent 与环境", "应用", "数据与工具"];
type NavItem = { id: Page; label: string; icon: SettingsIconName; group: number; keywords: string };
const navigation: NavItem[] = [
  { id: "account", label: "账号与设备", icon: "user", group: 0, keywords: "登录方式 同步 中继 恢复码 密钥 退出" },
  { id: "runtimes", label: "运行时", icon: "runtimes", group: 1, keywords: "智能体 agent 登录命令 版本更新 执行配置 " + VISIBLE_RUNTIMES.map(rt => rt.label).join(" ") },
  { id: "machines", label: "机器与服务", icon: "monitor", group: 1, keywords: "本机 bosund 重命名 自动清理 防休眠 局域网 私网直连 接收策略" },
  { id: "projects", label: "项目与工作区", icon: "folder", group: 1, keywords: "仓库 工作树 临时目录 scratch" },
  { id: "permissions", label: "权限与 MCP", icon: "shield", group: 1, keywords: "审批规则 服务器 允许 询问 禁止" },
  { id: "general", label: "通用与外观", icon: "contrast", group: 2, keywords: "主题 配色 深色 浅色 跟随系统 发送快捷键 窗口标题" },
  { id: "chat", label: "对话与通知", icon: "chat", group: 2, keywords: "聊天 草稿 排队 插话 子任务 工具调用 执行位置 锁屏 屏幕阅读器 播报 用量上限" },
  { id: "usage-sources", label: "用量与来源", icon: "usage", group: 3, keywords: "用量权限 隐私 授权 Agent 图表样式 泳道 堆叠 累计 矩阵 中转站 HTTP JSON API Key 余额 " + VISIBLE_RUNTIMES.map(rt => rt.label).join(" ") },
  { id: "privacy", label: "隐私、存储与导入", icon: "privacy", group: 3, keywords: "隐私与加密 本地缓存 发布网站 从 T3 Code 导入 关于 版本" },
];
const parent: Partial<Record<SettingsSection, Page>> = {
  mcp: "permissions", appearance: "general", notifications: "chat", storage: "privacy", publish: "privacy", import: "privacy", about: "privacy",
};
const tabs: Partial<Record<Page, {value: SettingsSection; label: string}[]>> = {
  permissions: [{value: "permissions", label: "审批规则"}, {value: "mcp", label: "MCP 服务器"}],
  chat: [{value: "chat", label: "对话"}, {value: "notifications", label: "通知与锁屏"}],
  privacy: [{value: "privacy", label: "隐私与加密"}, {value: "storage", label: "存储"}, {value: "publish", label: "发布网站"},
    {value: "import", label: "从 T3 导入"}, {value: "about", label: "关于"}],
};

export type SettingsPageProps = {
  store: Store; close: () => void; initialPage?: SettingsSection; initialMachine?: string;
  windowTitle?: WindowTitlePreference; account?: SettingsAccount; addDevice?: () => void; addMachine?: () => void; addProject?: () => void; notifier?: Notifier;
  appearance?: Appearance;
  /** This Mac's local service: shown under 设置 › 机器 › 这台 Mac. */
  localService?: LocalService;
  /** Present in signed-out local mode: opens the optional sign-in dialog from 账号与设备. */
  onSignIn?: () => void;
  /** Allows existing pages to be composed without duplicating their state or inventing a design. */
  pages?: Partial<Record<SettingsSection, () => JSX.Element>>;
};

/** The selection of 这台 Mac before it is a machine of the account (not installed yet, or not online yet): its page holds only 本机服务. */
const THIS_MAC = "this-mac";

export function SettingsPage(props: SettingsPageProps) {
  const page = signal<SettingsSection>(props.initialPage ?? "chat");
  const selectedMachine = signal(props.initialMachine ?? props.store.machines()[0]?.id ?? "");
  // Once the service reports a device that is in the account's list, that machine's own page carries 本机服务 instead.
  const thisMacListed = () => { const device = props.localService?.device(); return !!device && props.store.machines().some(machine => machine.id === device); };
  const thisMacEntry = () => !!props.localService && !thisMacListed();
  const thisMacSelected = () => thisMacEntry() && (selectedMachine() === THIS_MAC || props.store.machines().length === 0);
  const search = signal("");
  // 账号与设备 / 登录方式 is a page inside 账号与设备: the sidebar keeps 账号与设备 selected and the breadcrumb gains a level.
  const loginMethods = signal(false);
  const resetError = signal(false);
  // The removal dialog lives here, not in the machine page: removing the last machine unmounts the page, and the result must stay on screen.
  const removal = signal<{ target: RemovalTarget; last: boolean } | null>(null);
  const appearance = props.appearance ?? createAppearance();
  let searchInput: InputRef | undefined;
  bindShortcut("settings-search", () => searchInput?.focus());
  const composition = compositionTracker();
  // The moment the Mac becomes a machine of the account (the install just succeeded), 这台 Mac stays selected as that machine: the person
  // stays on the page where they pressed 安装本机服务 instead of landing on another machine.
  const selectedId = () => selectedMachine() === THIS_MAC && thisMacListed() ? props.localService!.device()! : selectedMachine();
  const machine = () => thisMacSelected() ? undefined : props.store.allMachines().find(machine => machine.id === selectedId()) ?? props.store.machines()[0] ?? props.store.allMachines()[0];
  const servicePage = () => page() === "machines" && !!props.localService
    && (thisMacSelected() || (thisMacListed() && machine()?.id === props.localService.device()));
  const serviceClose = closeGuard({ active: servicePage, close: props.close });
  const permissionsAvailable = () => !!props.store.source.permissions && ruleMachines(props.store.permissionCaps, props.store.machines()).length > 0;
  const currentPage = () => parent[page()] ?? page() as Page;
  const title = () => navigation.find(item => item.id === currentPage())?.label ?? "设置";
  const visibleTabs = () => (tabs[currentPage()] ?? []).filter(tab => tab.value !== "publish" || !!props.store.source.artifactPublisher || !!props.pages?.publish);
  const matches = (label: string) => label.toLowerCase().includes(search().trim().toLowerCase());
  const listed = (item: NavItem) => matches(item.label) || matches(item.keywords)
    || (item.id === "machines" && (props.store.allMachines().some(machine => matches(machine.name)) || (thisMacEntry() && matches("这台 Mac"))));
  const nothingListed = () => !!search().trim() && !navigation.some(listed);
  const compact = () => !platform.desktop || windowSize().width < 768;
  const select = (id: SettingsSection) => {
    loginMethods.set(false);
    page.set(id === "publish" && !props.store.source.artifactPublisher && !props.pages?.publish ? "privacy" : id);
  };
  const selectResult = (item: NavItem) => {
    const hit = search().trim() && tabs[item.id]?.find(tab => matches(tab.label));
    select(hit ? hit.value : item.id);
  };
  const machinesFor = (section: "mcp" | "projects") => props.store.machines().filter(m =>
    m.id === selectedId() || (section === "mcp" ? !!m.mcpServers : m.scratchDirectoryManagement));
  const target = (section: "mcp" | "projects") => machinesFor(section).find(m => m.id === selectedId()) ?? machinesFor(section)[0];
  let scroll: ScrollRef | undefined;
  effect(() => select(props.initialPage ?? "chat"));
  effect(() => {
    if (props.initialMachine) selectedMachine.set(props.initialMachine);
  });
  effect(() => { page(); selectedMachine(); loginMethods(); scroll?.scrollTo({y: 0, animated: false}); });
  effect(() => { if (page() === "import") void props.store.refreshT3Reports(); });
  const reset = async () => {
    resetError.set(false);
    const defaults = readChatSettings(null, null);
    const actions = props.store.preferences.actions;
    // Resetting the conversation preferences must not change the separate usage view.
    const { usageChartStyle: _chart, ...conversation } = defaults.device;
    await actions?.setDevice(conversation);
    if (actions?.hasAccount) await actions.setAccount(defaults.account);
    // 达到用量上限时 is a section of this page, so 恢复默认 restores it too (the account's defaults only where this client can write them).
    const limits = props.store.limits;
    await limits.setSettings(limits.accountControlsAvailable() ? { ...DEFAULT_LIMIT_SETTINGS } : { remind: DEFAULT_LIMIT_SETTINGS.remind });
    try { await props.windowTitle?.set("thread"); } catch { resetError.set(true); }
  };
  const NavButton = (entry: { item: NavItem }) => {
    const current = () => currentPage() === entry.item.id;
    // On the 机器 page the selected machine is the filled row; 机器 itself is then bold but unfilled.
    const filled = () => current() && !(entry.item.id === "machines" && (machine() || thisMacSelected()));
    return <View testID={`settings-nav:${entry.item.id}`} role="button" accessibilityLabel={entry.item.label}
      accessibilityState={{ selected: current() }} onPress={() => selectResult(entry.item)}
      class="h-[34px] flex-row items-center gap-2.5 rounded-[9px] px-2.5 hover:bg-fill-weak active:bg-fill focus-visible:ring-2 focus-visible:ring-ring"
      classList={{ "bg-fill": filled() }}>
      <If when={entry.item.id === "account" ? props.account?.name || props.account?.email : undefined}
        else={<SettingsIcon name={entry.item.icon} size={16} color={current() ? ink.title : ink.subtitle} />}>
        {name => <View class="h-5 w-5 items-center justify-center rounded-full bg-primary">
          <Text class="text-[11px] font-medium text-primary-foreground">{name().slice(0, 1).toUpperCase()}</Text>
        </View>}
      </If>
      <Text class="min-w-0 flex-1 truncate text-[13.5px] font-medium text-subtitle" classList={{ "text-title": current() }}>{entry.item.label}</Text>
    </View>;
  };
  return <View testID="chat-settings" class="absolute inset-0 flex-row bg-background">
    <If when={!compact() && props.store.sidebarOpen()}>
      <View ref={measured("desk:settings-nav")} testID="settings-navigation" class="w-[248px] shrink-0 border-r border-hairline pb-3">
        <View desktop={{ windowDrag: true }} class="h-12 shrink-0 flex-row items-center justify-between pr-3"
          style={{ paddingLeft: platform.os === "macos" ? Math.max(80, titleBar().left + 8) : 12 }}>
          <View testID="settings-back" role="button" accessibilityLabel="返回应用" onPress={props.close}
            class="h-8 flex-row items-center gap-1 rounded-[8px] px-2 hover:bg-fill-weak focus-visible:ring-2 focus-visible:ring-ring">
            <Icon name="chevronLeft" size={16} color={ink.subtitle} />
            <Text class="text-[13px] font-medium text-subtitle">返回应用</Text>
          </View>
          <IconButton testID="toggle-sidebar" icon="panelLeft" label="隐藏侧边栏" toggle pressed onPress={() => props.store.sidebarOpen.set(false)} />
        </View>
        <View class="mx-3 mb-1 mt-2 h-[34px] flex-row items-center gap-2 rounded-full border border-hairline bg-surface pl-3 pr-2">
          <View class="shrink-0"><Icon name="search" size={15} color={ink.description} /></View>
          <Input testID="settings-search" value={search()} onChange={({ value }) => search.set(value)} placeholder="搜索设置" ref={ref => { searchInput = ref; }}
            onCompositionChange={({ composing }) => composition(composing)} onBlur={() => composition(false)}
            accessibilityLabel="搜索设置" class="min-w-0 flex-1 text-[13px] text-title" />
          <Text class="shrink-0 font-mono text-[11px] text-helper">{shortcutHint("settings-search")}</Text>
        </View>
        <Scroll class="min-h-0 flex-1 px-2.5 pt-1">
          <If when={nothingListed()}><Text testID="settings-search-empty" class="px-2.5 pt-2 text-sm text-description">没有匹配的设置</Text></If>
          <Each of={groups}>{(group, index) => <View class="gap-0.5">
            <If when={navigation.some(item => item.group === index() && listed(item))}>
              <View testID={`settings-group:${index()}`} class="px-2.5 pb-1 pt-4">
                <Text class="text-[11.5px] font-medium leading-4 text-description">{group()}</Text>
              </View>
            </If>
            <Each of={navigation.filter(item => item.group === index())}>{item => <>
              <If when={listed(item())}>
                <NavButton item={item()} />
              </If>
              <If when={item().id === "machines" && listed(item()) && (page() === "machines" || !!search().trim())}>
                <View class="mb-1 ml-[18px] mt-0.5 gap-0.5 border-l border-fill-medium pl-2">
                <Each of={props.store.machines().filter(machine => !search().trim() || matches(machine.name) || matches("机器"))}>{entry =>
                  <View testID={`settings-machine:${entry().id}`} role="button" accessibilityLabel={entry().name}
                    accessibilityState={{ selected: page() === "machines" && machine()?.id === entry().id }}
                    onPress={() => { selectedMachine.set(entry().id); select("machines"); }}
                    class="h-7 min-w-0 flex-row items-center gap-2 rounded-[7px] px-2 hover:bg-fill-weak active:bg-fill focus-visible:ring-2 focus-visible:ring-ring"
                    classList={{ "bg-fill": page() === "machines" && machine()?.id === entry().id }}>
                    <Dot color={entry().online && !entry().presenceUnknown ? "bg-success" : "bg-fill-strong"} />
                    <Text ref={measured(`desk:settings-machine-label:${entry().id}`)} class="min-w-0 flex-1 truncate text-[13px] font-medium text-subtitle" classList={{ "text-description": !entry().online, "text-title": page() === "machines" && machine()?.id === entry().id }}>{entry().name}</Text>
                  </View>
                }</Each>
                <If when={props.store.inactiveMachines().some(entry => !search().trim() || matches(entry.machine.name) || matches("机器") || matches("已停用") || matches("已合并"))}>
                  <View testID="settings-inactive-machines" class="mt-1.5 gap-0.5 border-t border-hairline pt-1.5">
                    <Text class="px-2 pb-0.5 text-[11px] font-medium text-description">已停用 / 已合并</Text>
                    <Each of={props.store.inactiveMachines().filter(entry => !search().trim() || matches(entry.machine.name) || matches("机器") || matches("已停用") || matches("已合并"))}>{entry =>
                      <View testID={`settings-machine:${entry().machine.id}`} role="button" accessibilityLabel={`${entry().machine.name}，${entry().reason === "superseded" ? "已合并" : entry().machine.presenceUnknown ? "在线状态未知，已停用" : "已停用"}`}
                        accessibilityState={{ selected: page() === "machines" && machine()?.id === entry().machine.id }}
                        onPress={() => { selectedMachine.set(entry().machine.id); select("machines"); }}
                        class="h-7 min-w-0 flex-row items-center gap-1.5 rounded-[7px] px-2 hover:bg-fill-weak active:bg-fill focus-visible:ring-2 focus-visible:ring-ring"
                        classList={{ "bg-fill": page() === "machines" && machine()?.id === entry().machine.id }}>
                        <Dot color="bg-fill-strong" />
                        <Text class="min-w-0 flex-1 truncate text-[12.5px] text-description" classList={{ "font-medium text-title": page() === "machines" && machine()?.id === entry().machine.id }}>{entry().machine.name}</Text>
                        <Text class="shrink-0 text-[10.5px] text-helper">{entry().reason === "superseded" ? "已合并" : entry().machine.presenceUnknown ? "状态未知 · 已停用" : "已停用"}</Text>
                      </View>
                    }</Each>
                  </View>
                </If>
                <If when={thisMacEntry() && (!search().trim() || matches("这台 Mac") || matches("机器"))}>
                  <View testID="settings-machine:this-mac" role="button" accessibilityLabel="这台 Mac"
                    accessibilityState={{ selected: page() === "machines" && thisMacSelected() }}
                    onPress={() => { selectedMachine.set(THIS_MAC); select("machines"); }}
                    class="h-7 flex-row items-center gap-2 rounded-[7px] px-2 hover:bg-fill-weak active:bg-fill focus-visible:ring-2 focus-visible:ring-ring"
                    classList={{ "bg-fill": page() === "machines" && thisMacSelected() }}>
                    <Text class="text-[13px] text-subtitle" classList={{ "font-semibold text-title": page() === "machines" && thisMacSelected() }}>这台 Mac</Text>
                  </View>
                </If>
                </View>
              </If>
            </>}</Each>
          </View>}</Each>
        </Scroll>
      </View>
    </If>
    <View class="min-w-0 flex-1 bg-surface">
      <ChromeBar store={props.store} onBack={props.close} actions={<>
        <If when={page() === "machines" && props.addMachine}>
          <View class="shrink-0">
            <Button testID="machines-add" label="添加其他设备" variant="tertiary" compact disabled={!props.addMachine} onPress={props.addMachine} />
          </View>
        </If>
        <If when={page() === "chat" && props.store.preferences.actions}>
          <View class="shrink-0">
            <Button testID="settings-reset" label="恢复默认" variant="tertiary" compact
              disabled={!props.store.preferences.state().ready.device || props.store.preferences.state().busy.device || props.store.preferences.state().busy.account}
              onPress={() => void reset()} />
          </View>
        </If>
        <View class="shrink-0">
          <If when={servicePage()} else={<IconButton testID="chat-settings-close" icon="x" label="关闭设置" onPress={props.close} />}>
            <Button testID="chat-settings-close" label="关闭" variant="tertiary" compact onPress={() => serviceClose.request("button")} />
          </If>
        </View>
      </>}>
        <If when={page() === "account" && loginMethods()}>
          <Text class="shrink-0 text-sm text-description">设置</Text>
          <Text class="shrink-0 text-sm text-helper">/</Text>
          <View testID="settings-crumb-account" role="button" accessibilityLabel="账号与设备" onPress={() => loginMethods.set(false)} class="shrink-0">
            <Text class="text-sm text-description">账号与设备</Text>
          </View>
          <Text class="shrink-0 text-sm text-helper">/</Text>
          <Text class="min-w-0 shrink truncate text-sm font-medium text-title">登录方式</Text>
        </If>
        <If when={page() === "machines" && (machine() || thisMacSelected())}>
          <Text class="shrink-0 text-sm text-description">机器</Text>
          <Text class="shrink-0 text-sm text-helper">/</Text>
          <Text class="min-w-0 shrink truncate text-sm font-medium text-title">{machine()?.name ?? "这台 Mac"}</Text>
        </If>
      </ChromeBar>
      <If when={compact()}><View class="gap-2 px-3 pb-3">
        <Choice id="settings-section" label="设置页面" value={currentPage()} options={navigation.map(item => ({ value: item.id, label: item.label }))} onChange={select} />
        <If when={page() === "machines" && (props.store.allMachines().length > 0 || thisMacEntry())}>
          <Choice id="settings-machine-select" label="机器" value={thisMacSelected() ? THIS_MAC : machine()?.id ?? ""}
            options={[
              ...props.store.machines().map(item => ({ value: item.id, label: item.name })),
              ...props.store.inactiveMachines().map(entry => ({
                value: entry.machine.id,
                label: `${entry.machine.name}（${entry.reason === "superseded" ? "已合并" : "已停用"}）`,
              })),
              ...(thisMacEntry() ? [{ value: THIS_MAC, label: "这台 Mac" }] : []),
            ]}
            onChange={selectedMachine.set} />
        </If>
      </View></If>
      <View testID="settings-panel" class="min-h-0 flex-1">
      <Scroll testID="chat-settings-scroll" ref={ref => { scroll = ref; }} class="min-h-0 flex-1">
        <View class="w-full self-center gap-8 pb-12 pt-3" classList={{ "max-w-[748px] px-6": !compact(), "max-w-[732px] px-4": compact() }}>
          <If when={!loginMethods()}><View class="gap-3">
            <View class="flex-row flex-wrap items-center justify-between gap-2">
              <Text role="header" class="text-[24px] font-medium leading-8 text-title">{title()}</Text>
              <If when={page() === "usage-sources"}>
                <Button testID="settings-open-usage" label="查看用量页 →" variant="tertiary" compact
                  onPress={() => { props.close(); props.store.view.set("usage"); }} />
              </If>
            </View>
            <If when={visibleTabs().length}>
              <Segments tabs id="settings-tab" label={title()} options={visibleTabs()} value={page()} onChange={select} />
            </If>
          </View></If>
          <If when={resetError()}><Text class="mb-4 text-sm text-danger">窗口标题偏好未能保存，请重试。</Text></If>
          <If when={page() === "chat"}><ChatPage store={props.store} /></If>
          <If when={page() === "machines" && machine()}>{() => <MachinePage machine={machine()!} store={props.store}
            localService={thisMacListed() && machine()!.id === props.localService?.device() ? props.localService : undefined}
            onRemove={target => removal.set({ target, last: props.store.allMachines().length === 1 })} />}</If>
          <If when={page() === "machines" && thisMacSelected()}>{() => <ThisMacPage service={props.localService!} />}</If>
          <If when={page() === "machines" && !machine() && !thisMacSelected()}><Text class="text-sm text-description">还没有连接机器</Text></If>
          <If when={page() === "account" && !loginMethods()}>
            <If when={!props.account && props.onSignIn} else={
              <AccountPage account={props.account && withLiveState(props.account, props.store.allMachines(), props.store.connection(), props.store.source.commandActions?.renameMachine)} addDevice={props.addDevice}
                removalNote={(id) => props.store.paused.removalNote(id)}
                openLoginMethods={props.account?.loginMethodsPort ? () => loginMethods.set(true) : undefined} />
            }>
              <View testID="settings-account-local-mode" class="gap-4 rounded-2xl border border-hairline bg-fill-weak p-6">
                <View class="gap-1">
                  <Text class="text-base font-semibold text-title">当前正在本机使用 Bosun</Text>
                  <Text class="text-sm leading-5 text-description">无需登录即可在这台 Mac 上直接运行任务。登录账号后，可将这台 Mac 自动加入账号并同步到另一台 Mac 或 iPhone；登录前的线程会保留在「本机线程」中，默认不会上传。</Text>
                </View>
                <View class="flex-row">
                  <Button testID="settings-account-sign-in" label="登录以同步到其他设备" variant="primary" onPress={props.onSignIn} />
                </View>
              </View>
            </If>
          </If>
          <If when={page() === "account" && loginMethods()}>
            <If when={props.account?.loginMethodsPort}>{port => <LoginMethodsPage port={port()} />}</If>
          </If>
          <If when={page() === "notifications"}>
            <If when={props.notifier} else={<Unavailable>请在支持系统通知的设备上配置通知与锁屏。</Unavailable>}>{notifier => <NotificationSettings store={props.store} notifier={notifier()} />}</If>
          </If>
          <If when={page() === "import"}><ImportPage store={props.store} /></If>
          <If when={currentPage() === "general"}>
            <AppearancePage appearance={appearance} />
            <GeneralPage store={props.store} windowTitle={props.windowTitle} />
          </If>
          <If when={page() === "projects"}>
            <ProjectsPage store={props.store} addProject={props.addProject} openThread={(id) => { props.close(); void props.store.select(id); }} />
            <If when={props.store.source.commandActions?.scratch && target("projects")}>{m => <View class="gap-3">
              <MachineTabs id="scratch-machine" machines={machinesFor("projects")} value={m().id} onChange={selectedMachine.set} />
              <If when={m().scratchDirectoryManagement}>
                <ScratchSection machine={m()} store={props.store} source={props.store.source.commandActions!.scratch!} />
              </If>
            </View>}</If>
          </If>
          <If when={page() === "runtimes"}>
            <RuntimesPage store={props.store} leave={props.close} machine={selectedId()} selectMachine={selectedMachine.set} />
          </If>
          <If when={page() === "usage-sources"}>
            <UsageSourcesPage store={props.store} machine={selectedId()} selectMachine={selectedMachine.set} />
          </If>
          <If when={page() === "mcp"}>
            <If when={target("mcp")} else={<Unavailable>连接上报 MCP 服务器的机器后，可在这里管理工具权限。</Unavailable>}>{m => <>
              <MachineTabs id="mcp-machine" machines={machinesFor("mcp")} value={m().id} onChange={selectedMachine.set} />
              <If when={m().mcpServers} else={<Unavailable>连接上报 MCP 服务器的机器后，可在这里管理工具权限。</Unavailable>}>
                <McpSections machine={m()} store={props.store} />
              </If>
            </>}</If>
          </If>
          <If when={page() === "permissions" && !permissionsAvailable() && !props.pages?.permissions}>
            <Unavailable>连接支持审批规则的机器后，可在这里管理规则。</Unavailable>
          </If>
          <If when={page() === "permissions" && permissionsAvailable() && !props.pages?.permissions}>
            <PermissionsPage store={props.store} source={props.store.source.permissions!} machines={props.store.machines()} devices={props.account?.devices} projects={props.store.source.projectSource} />
          </If>
          <If when={page() === "privacy"}><PrivacyPage store={props.store} relay={props.account?.relay} /></If>
          <If when={page() === "storage"}><StoragePage store={props.store} /></If>
          <If when={page() === "publish"}><PublishPage store={props.store} /></If>
          <If when={page() === "about"}><AboutPage /></If>
          <If when={props.pages?.[page()]}>{render => render()()}</If>
        </View>
      </Scroll>
      </View>
    </View>
    <SignInDialog store={props.store} leave={props.close} />
    <If when={removal()}>{current =>
      <RemoveDialog target={current().target} last={current().last} note={() => props.store.paused.removalNote(current().target.id)}
        enabled={() => props.store.connection() === "connected" && !!props.store.source.commandActions?.removeMachine}
        remove={() => props.store.source.commandActions!.removeMachine!(current().target.id)} close={() => removal.set(null)} />}</If>
  </View>;
}
