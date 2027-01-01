// What the client knows about each agent runtime, in one place: names, icon and colour, list order, which controls and
// settings apply, how its records read, and the words for its profile and notices. Everything else in the client asks
// this module; none of it names a runtime id or tests a runtime's label (tests/client-runtime-registry/guard.test.ts).
// Pure TypeScript: its imports are types only, so `bun test` reads it.
//
// Adding a runtime is adding one entry to ENTRIES, once the wire lists in the identity and protocol packages name its
// id and profile: the types below do not compile until every id and profile has its entry.
//
// An id or label with no entry is an unknown runtime. It is shown as it was written, and gets no control of its own.
import type { RuntimeSummary } from "@bosun/identity";
import type { ProfileId } from "@bosun/protocol";
import type { FishToken } from "../ui/charts/fish/palette";

export type RuntimeId = RuntimeSummary["id"];

/** The glyphs a runtime is drawn with: names of the kit's icons (named here, so this module imports no UI). */
export type MarkGlyph = "asterisk" | "hexagonDot" | "prompt" | "diff" | "arrowUp" | "play" | "terminal" | "x" | "branch" | "cpu" | "bulb" | "sliders";
/** A theme colour a runtime is drawn in; "description" is the neutral grey. */
export type MarkColor = "series-claude" | "series-codex" | "series-dsh" | FishToken | "description";

/** A runtime with a colour of its own. Any label that contains `match` takes it. */
export type RuntimeSeries = {
  match: string;
  /** Where a label contains two runtimes' names, the lower number wins a dot, an ink or a tile. */
  precedence: number;
  /** The dot or bar class. */
  dot: string;
  /** The class of the tile behind its glyph. */
  tile: string;
  ink: MarkColor;
  /** The slot in the chart palette. */
  chart: FishToken;
  /** Its glyph on a branded tile; the prompt glyph without one. */
  tileGlyph?: MarkGlyph;
};

/** How the records of one provider differ from the common reading. */
export type RecordTraits = {
  /** A declined command or MCP approval can carry feedback into the next turn. */
  declineFeedbackNextTurn?: true;
  /** An added file's diff is the file's content, not a patch. */
  addDiffIsContent?: true;
  /** Collaboration calls name the children they act on: a missing child reads as unknown, and a call that names none draws nothing. */
  namesNativeChildren?: true;
  /** The tool that returns a generated image. */
  imageTool?: string;
  /** What approving for the session adds, when the request offers it for the files it changes. */
  sessionPatchText?: (files: readonly string[], root?: string) => string;
};

/** A runtime whose own permission requests Bosun mediates under a signed execution profile (§10.5): each card shows its bound
 * call exactly (data/exact-display.ts) and is decided on its own. */
export type MediatedApprovals = {
  /** Allowed once or not at all: nothing wider is offered, whatever the record lists. */
  onceOnly?: true;
  /** The signed action carries its own directory, which the card shows in place of the record's. */
  boundCwd?: true;
  /** A tool call is a card titled with the runtime, never an MCP tool line. */
  ownCallCard?: true;
  /** What an edit approval covers, one sentence per kind of change, in the order shown. */
  editNotes?: Readonly<Record<string, string>>;
};

/** The execution profile a runtime runs under (§5.3), and what the person reads before signing for it. */
export type RuntimeProfile = {
  id: ProfileId;
  name: string;
  /**
   * What the profile means, one fact per line. `machine` is the name of the machine that would run the runtime.
   * `relaysQuestions` is that machine saying it relays the runtime's questions (§11.5).
   */
  statement: (machine: string, relaysQuestions?: boolean) => string[];
  /** The statement in one line, for places that link to the full text. */
  summary?: string;
  /** The runtime also runs subtasks, under this profile. */
  subtasks?: true;
  /** For a thread that records no profile: what applies to one begun before profiles were recorded. */
  legacyThreads?: string;
};

/** A runtime that reports why its CLI cannot run (`buildState`): the version it needs and one line per reason. */
export type RuntimeCli = {
  minVersion: string;
  reasons: Readonly<Record<"notInstalled" | "signedOut" | "outdated" | "quarantined" | "unavailable", (machine: string) => string>>;
};

/** A command a person runs to sign a runtime in, shown as text to copy, with where it is typed or when it is the one to use. */
export type SignInCommand = { readonly command: string; readonly note?: string };

export type RuntimeNotice = { code: string } & ({ line: string } | { tone: "warning" | "danger"; title: string; body: string });

/** One route a CLI is updated by (§5.16), named by install kind and channel as a machine reports them. The commands are the
 * vendor's own, shown as text to copy: Bosun runs none of them. */
export type UpdateRoute =
  /** A vendor standalone install. `directory`: where its command sits, under the home directory. */
  | { kind: "native"; channel: null; command: string; directory: string }
  /** A global npm install; the command names the offered version. */
  | { kind: "npm_global"; channel: "latest"; package: string }
  | { kind: "homebrew"; channel: "latest" | "stable"; cask: string };

/** What the client knows about updating a runtime's CLI. */
export type RuntimeUpdates = {
  /** The command a person types to run the CLI, which a check line names. */
  cliName?: string;
  /** The routes a command is shown for. A route without one here gets the documentation page or nothing. */
  routes?: readonly UpdateRoute[];
  /** The vendor's install and update page. */
  docs?: string;
  /** What a row says for a copy that sits inside an application, which updates it. */
  updatedBy?: string;
};

type RuntimeSpec = {
  /** The name it is shown and keyed by. */
  label: string;
  /** The product's own name, where the boards use it ("Claude"). */
  shortLabel: string;
  /** Hidden in V1 UI/discovery (locked to Claude Code, Codex, and Antigravity). */
  hidden?: true;
  /** Offered as experimental: marked wherever the runtime is named for a choice. */
  experimental?: true;
  /** Signed API-key authentication can enable dispatch without a subscription account. */
  apiKeyAuth?: true;
  /** Shared brand asset. Runtimes without a verified logo use a neutral terminal mark. */
  statusLogo?: "antigravityLogo" | "claudeLogo" | "codexLogo" | "cursorLogo" | "deepSeekLogo" |
    "grokLogo" | "kiroLogo" | "museLogo" | "openCodeLogo" | "piLogo";
  /** The mark in the model pickers. */
  mark: { icon: MarkGlyph; color: MarkColor; tile: string };
  series?: RuntimeSeries;
  settings: {
    /** Position in the settings lists. */
    rank: number;
    /** No row on a machine that does not report it, instead of one that says it is not installed. */
    onlyWhenReported?: true;
    /** Its dot on the phone's machine page, when not its series colour. */
    dot?: string;
    /** It reports what it does with session logs and telemetry. */
    privacy?: true;
  };
  usage: {
    /** The heading of its block in the status bar's quota popover. */
    title: string;
    /** It has a place in the usage charts, the status bar and the quota popover. */
    series?: true;
    /** The usage page has no daily history to show when filtered to it. */
    noHistory?: true;
    /** Its quota windows are expected on a signed-in machine. */
    liveQuota?: true;
    /** The account named in the limit picker, in place of the account's label. */
    accountName?: string;
    /** Left out of a narrow status bar. */
    hiddenWhenNarrow?: true;
  };
  /** Another machine may be asked to run a subtask on it. */
  subtaskTarget: boolean;
  /** Its permission mode changes during a turn. */
  midTurnModeSwitch?: true;
  /** A secret can be delivered to its login. */
  secretLogin?: true;
  /** The runtime's own sign-in commands, in the order shown. Without any, none is offered and nothing is guessed. */
  signIn?: readonly SignInCommand[];
  updates?: RuntimeUpdates;
  /** Its built-in tools are recorded under its id as the server. */
  builtinTools?: true;
  /** The title of its own consent card for a subtask dispatch. */
  spawnConsentLabel?: string;
  records?: RecordTraits;
  approvals?: MediatedApprovals;
  /** The notice codes only this runtime's writer emits (§3.3), in table order. */
  notices?: readonly RuntimeNotice[];
  cli?: RuntimeCli;
  profile?: RuntimeProfile;
};

/** "mac-mini 上", or "这台机器上" where the line sits under the machine's own name (`machine` empty). */
const on = (machine: string) => machine ? `${machine} 上` : "这台机器上";

const AGY_MIN_VERSION = "1.5.25";

/** Standard notices emitted by a managed-ACP runtime dialect (§10.5). */
function managedAcpNotices(id: string, name: string): readonly RuntimeNotice[] {
  return [
    { code: `${id}_permission_unavailable`, tone: "warning", title: `${name} 的权限请求无法显示`, body: "已取消这次请求，没有授予任何权限。" },
    { code: `${id}_mode_changed`, tone: "warning", title: `${name} 自行切换了模式`, body: "Bosun 没有要求这次切换，这一轮已停止。" },
    { code: `${id}_rules_changed`, tone: "warning", title: "一条适用于此线程的权限规则在这一轮中生效", body: "这一轮已取消；已经执行的操作无法撤销。" },
    { code: `${id}_unmediated_action`, tone: "danger", title: `${name} 报告了未经批准的操作`, body: `它报告的操作与批准的不同，或者询问过的操作未经批准就完成。这台机器上的 Bosun 已停用这个版本的 ${name} CLI。` },
    { code: `${id}_quarantined`, tone: "danger", title: `这个版本的 ${name} CLI 已停用`, body: `${name} 在另一个线程中报告了未经批准的操作。这台机器上的 Bosun 已停用这个版本的 ${name} CLI。` },
    { code: `${id}_config_changed`, line: `${name} 自行改了模型或思考强度，下一条消息前会改回线程的设置` },
  ];
}

/** Standard profile statement for a native-mediated experimental runtime. */
function experimentalStatement(name: string, machine: string): string[] {
  return [
    `${name} 自己决定哪些操作需要你批准，Bosun 不检查它不经询问就运行的操作。`,
    "它询问时，每个操作都需要你在自己的设备上签名批准，一次只对一个操作有效。Bosun 会显示你要批准的内容。",
    `Bosun 不为它设置沙箱或其他限制。它在 ${machine} 上以你账号的权限运行。`,
    `${name} 是实验性的。`,
  ];
}

const ENTRIES = {
  claude: {
    label: "Claude Code",
    statusLogo: "claudeLogo",
    shortLabel: "Claude",
    mark: { icon: "asterisk", color: "series-claude", tile: "bg-series-claude/15" },
    series: { match: "Claude", precedence: 1, dot: "bg-series-claude", tile: "bg-series-claude/15", ink: "series-claude", chart: "fish-6",
      tileGlyph: "asterisk" },
    settings: { rank: 0 },
    usage: { title: "Claude", series: true, liveQuota: true },
    subtaskTarget: true,
    midTurnModeSwitch: true,
    secretLogin: true,
    signIn: [
      // Claude Code's `claude --help` (2.1.332).
      { command: "claude" },
      // Claude Code's own messages ask for this one: "Please run /login to sign in again." (2.1.332).
      { command: "/login", note: "启动后在 Claude Code 里输入" },
    ],
    builtinTools: true,
    spawnConsentLabel: "Claude Code 请求派发子任务",
    updates: {
      cliName: "claude",
      routes: [
        { kind: "native", channel: null, command: "claude update", directory: ".local/bin" },
        { kind: "npm_global", channel: "latest", package: "@anthropic-ai/claude-code" },
        { kind: "homebrew", channel: "stable", cask: "claude-code" },
        { kind: "homebrew", channel: "latest", cask: "claude-code@latest" },
      ],
      docs: "https://code.claude.com/docs/en/setup",
    },
  },
  codex: {
    label: "Codex",
    statusLogo: "codexLogo",
    shortLabel: "Codex",
    apiKeyAuth: true,
    mark: { icon: "hexagonDot", color: "series-codex", tile: "bg-series-codex/15" },
    series: { match: "Codex", precedence: 0, dot: "bg-series-codex", tile: "bg-series-codex/15", ink: "series-codex", chart: "fish-1",
      tileGlyph: "hexagonDot" },
    settings: { rank: 1 },
    usage: { title: "Codex", series: true, liveQuota: true },
    subtaskTarget: true,
    midTurnModeSwitch: true,
    secretLogin: true,
    signIn: [
      // `codex login --help`: "Manage login" (codex-cli 0.174.0).
      { command: "codex login" },
      // Listed by `codex login --help`; codex-cli 0.174.0 itself says "On a remote or headless machine? Use
      // `codex login --device-auth` instead."
      { command: "codex login --device-auth", note: "没有浏览器的机器上用这一条" },
    ],
    spawnConsentLabel: "Codex 请求派发子任务",
    updates: {
      cliName: "codex",
      routes: [
        { kind: "npm_global", channel: "latest", package: "@openai/codex" },
        { kind: "homebrew", channel: "latest", cask: "codex" },
      ],
      updatedBy: "由 Codex 桌面应用更新",
    },
    records: {
      declineFeedbackNextTurn: true,
      addDiffIsContent: true,
      namesNativeChildren: true,
      imageTool: "imageGeneration",
      sessionPatchText: (files, root) => root
        ? `Codex 请求在本会话内写入目录 ${root}。除本次修改的 ${files.join("、")} 外，还可能写入该目录中的其他文件。恢复会话后可能再次询问。`
        : `本会话内，Codex 可多次对 ${files.join("、")} 应用不同的补丁。恢复会话后可能再次询问。`,
    },
    notices: [{ code: "thread_writer_conflict", tone: "warning", title: "此线程在另一个 Codex 客户端中打开", body: "先在那里关闭，再重试。" }],
  },
  dsh: {
    label: "DSH",
    statusLogo: "deepSeekLogo",
    shortLabel: "DSH",
    hidden: true,
    mark: { icon: "diff", color: "series-dsh", tile: "bg-series-dsh/15" },
    series: { match: "DSH", precedence: 2, dot: "bg-series-dsh", tile: "bg-series-dsh/15", ink: "series-dsh", chart: "fish-3" },
    settings: { rank: 1, dot: "bg-helper", privacy: true },
    updates: { updatedBy: "由 DeepSeek Harness 应用更新" },
    usage: { title: "DSH 用量", series: true, noHistory: true, accountName: "DeepSeek", hiddenWhenNarrow: true },
    subtaskTarget: true,
    approvals: {},
    notices: [{ code: "dsh_permission_unavailable", tone: "warning", title: "DSH 没有给出可审阅的权限请求", body: "已取消这次请求。" }],
    profile: {
      id: "dsh_native_default",
      name: "DSH 执行配置",
      statement: machine => [
        "DSH 自行决定哪些操作要先问你。它发来的每个请求，Bosun 都显示为一张一次性的审批卡片，只对那一次操作有效；Bosun 从不替你作答。",
        "DSH 不经询问就执行的操作，Bosun 不做核实；DSH 会不经询问执行哪些操作，也还没有测量过。",
        `你批准的命令以 ${machine} 上运行 Bosun 的系统用户的权限执行。`,
        `只要 ${machine} 上有适用的 Bosun 权限规则，DSH 就不会运行：这些规则无法用在 DSH 上。`,
      ],
      summary: "DSH 自行决定哪些操作要先问你；Bosun 只能审批它发来的请求，不核实它不经询问执行的操作。",
      subtasks: true,
      legacyThreads: "这个线程是在 Bosun 记录执行配置之前开始的。机器把它登记为升级前已有的 DSH 线程时，它可以照旧运行；没有登记时，在记录执行配置或换成其他运行时之前，它不会再运行，发出的消息会留在队列里。",
    },
  },
  agy: {
    label: "Antigravity",
    statusLogo: "antigravityLogo",
    shortLabel: "Antigravity",
    mark: { icon: "arrowUp", color: "fish-1", tile: "bg-fish-1/15" },
    settings: { rank: 2 },
    usage: { title: "Antigravity", series: true, liveQuota: true },
    series: { match: "Antigravity", precedence: 3, dot: "bg-fish-2", tile: "bg-fish-2/15", ink: "fish-2", chart: "fish-2", tileGlyph: "arrowUp" },
    subtaskTarget: true,
    // Gated and unpinnable: no command is ever shown for it.
    updates: { docs: "https://antigravity.google/docs/cli/install" },
    approvals: {
      onceOnly: true,
      boundCwd: true,
      ownCallCard: true,
      editNotes: {
        update: "批准后会把文件里的一处旧文本换成新文本；换的是哪一处、文件其余内容是什么，不在这次批准之内。",
        edit: "批准后会写入整个文件；文件原来的内容不在这次批准之内。",
      },
    },
    // A request Bosun could not show, a stop because Antigravity or a rule changed under the turn, and a version the Bosun on
    // this machine stopped after Antigravity reported an action that did not match what was approved, or reported an action it
    // had asked about as completed without an approval (§10.5).
    notices: [
      { code: "agy_permission_unavailable", tone: "warning", title: "Antigravity 的权限请求无法显示", body: "已取消这次请求，没有授予任何权限。" },
      { code: "agy_mode_changed", tone: "warning", title: "Antigravity 自行切换了模式", body: "Bosun 没有要求这次切换，这一轮已停止。" },
      { code: "agy_rules_changed", tone: "warning", title: "一条适用于此线程的权限规则在这一轮中生效", body: "这一轮已取消；已经执行的操作无法撤销。" },
      { code: "agy_unmediated_action", tone: "danger", title: "Antigravity 报告了未经批准的操作", body: "它报告的操作与批准的不同，或者询问过的操作未经批准就完成、被拒绝后到回合结束时仍被报告为运行中。这台机器上的 Bosun 已停用这个版本的 Antigravity CLI，直到 CLI 换成其他版本，或 Bosun 的新版本解除这次停用。" },
      { code: "agy_quarantined", tone: "danger", title: "这个版本的 Antigravity CLI 已停用", body: "Antigravity 在另一个线程中报告的操作与批准的不同，或者询问过的操作未经批准就完成、被拒绝后到回合结束时仍被报告为运行中。这台机器上的 Bosun 已停用这个版本，直到 CLI 换成其他版本，或 Bosun 的新版本解除这次停用。" },
      { code: "agy_action_not_asked", tone: "warning", title: "Antigravity 未经询问就修改了文件或运行了命令", body: "哪些操作需要批准由 Antigravity 按自己的规则决定。这个操作已经完成，Bosun 只能显示它，无法事先拦下。" },
      { code: "agy_silent", tone: "warning", title: "Antigravity 很久没有任何进展", body: "它可能仍在工作。如果这一轮卡住了，你可以停止它。" },
      { code: "agy_config_changed", line: "Antigravity 自行改了模型或思考强度，下一条消息前会改回线程的设置" },
      // Questions (§10.5): neither carries any of the question.
      { code: "agy_question_unavailable", tone: "warning", title: "Antigravity 的提问无法在 Bosun 中显示", body: "已取消这次提问，没有替你回答任何内容。" },
      { code: "agy_secret_unsupported", tone: "warning", title: "Antigravity 的提问可能涉及密钥，未转发",
        body: "这条提问的文字看起来与密码、令牌或密钥有关（按关键词判断，可能误判），Bosun 没有把它显示成提问卡，也没有替你回答。如需提供凭据，请在 Antigravity 自己的设置里配置，不要在消息里发送。" },
    ],
    cli: {
      minVersion: AGY_MIN_VERSION,
      reasons: {
        notInstalled: machine => `${on(machine)}没有安装 Antigravity CLI。`,
        signedOut: machine => `${on(machine)}的 Antigravity CLI 未登录，登录后再用。`,
        outdated: machine => `${on(machine)}的 Antigravity CLI 版本过旧（需要 ${AGY_MIN_VERSION} 或更新），在终端运行 agy update 后再用。`,
        quarantined: machine => `Antigravity 报告的操作与批准的不同，或者询问过的操作未经批准就完成、被拒绝后到回合结束时仍被报告为运行中。${machine ? `${machine} 上的` : "这台机器上的"} Bosun 已停用这个版本的 Antigravity CLI，直到 CLI 换成其他版本，或 Bosun 的新版本解除这次停用。`,
        unavailable: machine => `${on(machine)}的 Antigravity CLI 现在不能使用。`,
      },
    },
    profile: {
      id: "agy_native_default",
      name: "Antigravity 执行配置",
      subtasks: true,
      statement: (machine, relaysQuestions) => [
        "Antigravity 自己决定哪些操作需要你批准，Bosun 不检查它不经询问就运行的操作。例如修改文件（包括项目以外的文件）、它认为安全的命令、读取项目里的文件、网页搜索、它的规划步骤和它自己的子智能体，都可能不经询问就运行。",
        "它询问时，每个操作都需要你在自己的设备上签名批准，一次只对一个操作有效。Bosun 会显示你要批准的内容。",
        "如果 Antigravity 报告某个操作与你批准的不一致，或者某个它询问过的操作没有得到批准就完成了、被拒绝后到回合结束时仍被报告为运行中，Bosun 会停用这个版本。Bosun 只能依据 Antigravity 的报告判断，发现时操作可能已经发生。",
        `Bosun 不为它设置沙箱或其他限制。它在 ${machine} 上以你账号的全部权限运行。`,
        "你的提示词和项目内容会发送到 Antigravity 的模型和搜索服务，包括它提供的非 Google 模型。它的对话记录由 CLI 保存在 Bosun 之外，Bosun 无法删除。",
        ...(relaysQuestions ? ["Antigravity 的提问会以提问卡发给你；看起来涉及密码或密钥的提问不会转发。"] : []),
        "Antigravity 是实验性的。",
      ],
    },
  },
  cursor: {
    label: "Cursor",
    statusLogo: "cursorLogo",
    shortLabel: "Cursor",
    hidden: true,
    experimental: true,
    mark: { icon: "play", color: "fish-2", tile: "bg-fish-2/15" },
    settings: { rank: 4, onlyWhenReported: true },
    usage: { title: "Cursor 用量" },
    subtaskTarget: false,
    signIn: [{ command: "agent login" }],
    updates: { cliName: "agent", docs: "https://cursor.com/docs/cli/overview" },
    approvals: { onceOnly: true, boundCwd: true, ownCallCard: true },
    notices: managedAcpNotices("cursor", "Cursor"),
    profile: {
      id: "cursor_native_default",
      name: "Cursor 执行配置",
      statement: machine => experimentalStatement("Cursor", machine),
    },
  },
  opencode: {
    label: "OpenCode",
    statusLogo: "openCodeLogo",
    shortLabel: "OpenCode",
    hidden: true,
    experimental: true,
    mark: { icon: "terminal", color: "fish-3", tile: "bg-fish-3/15" },
    settings: { rank: 5, onlyWhenReported: true },
    usage: { title: "OpenCode 用量", series: true },
    series: { match: "OpenCode", precedence: 4, dot: "bg-fish-5", tile: "bg-fish-5/15", ink: "fish-5", chart: "fish-5", tileGlyph: "terminal" },
    subtaskTarget: false,
    signIn: [{ command: "opencode auth login" }],
    updates: {
      cliName: "opencode",
      routes: [
        { kind: "npm_global", channel: "latest", package: "opencode-ai" },
        { kind: "homebrew", channel: "latest", cask: "opencode" },
      ],
      docs: "https://opencode.ai/docs",
    },
    approvals: { onceOnly: true, boundCwd: true, ownCallCard: true },
    // Not a managed-ACP dialect: its adapter emits only the rules notice.
    notices: managedAcpNotices("opencode", "OpenCode").filter(notice => notice.code === "opencode_rules_changed"),
    profile: {
      id: "opencode_native_default",
      name: "OpenCode 执行配置",
      statement: machine => experimentalStatement("OpenCode", machine),
    },
  },
  grok: {
    label: "Grok",
    statusLogo: "grokLogo",
    shortLabel: "Grok",
    hidden: true,
    experimental: true,
    mark: { icon: "x", color: "fish-4", tile: "bg-fish-4/15" },
    settings: { rank: 6, onlyWhenReported: true },
    usage: { title: "Grok 用量", series: true },
    series: { match: "Grok", precedence: 5, dot: "bg-fish-4", tile: "bg-fish-4/15", ink: "fish-4", chart: "fish-4", tileGlyph: "x" },
    subtaskTarget: false,
    signIn: [
      { command: "grok login" },
      { command: "grok login --device-auth", note: "没有浏览器的机器上用这一条" },
    ],
    updates: {
      cliName: "grok",
      routes: [{ kind: "npm_global", channel: "latest", package: "@xai-official/grok" }],
      docs: "https://docs.x.ai",
    },
    approvals: { onceOnly: true, boundCwd: true, ownCallCard: true },
    notices: managedAcpNotices("grok", "Grok"),
    profile: {
      id: "grok_native_default",
      name: "Grok 执行配置",
      statement: machine => experimentalStatement("Grok", machine),
    },
  },
  kiro: {
    label: "Kiro",
    statusLogo: "kiroLogo",
    shortLabel: "Kiro",
    hidden: true,
    experimental: true,
    mark: { icon: "branch", color: "fish-5", tile: "bg-fish-5/15" },
    settings: { rank: 7, onlyWhenReported: true },
    usage: { title: "Kiro 用量" },
    subtaskTarget: false,
    signIn: [{ command: "kiro-cli login" }],
    updates: {
      cliName: "kiro-cli",
      docs: "https://kiro.dev/docs/cli/installation",
      updatedBy: "由 Kiro CLI 应用更新",
    },
    approvals: { onceOnly: true, boundCwd: true, ownCallCard: true },
    notices: managedAcpNotices("kiro", "Kiro"),
    profile: {
      id: "kiro_native_default",
      name: "Kiro 执行配置",
      statement: machine => experimentalStatement("Kiro", machine),
    },
  },
  pi: {
    label: "Pi",
    statusLogo: "piLogo",
    shortLabel: "Pi",
    hidden: true,
    experimental: true,
    mark: { icon: "cpu", color: "fish-6", tile: "bg-fish-6/15" },
    settings: { rank: 8, onlyWhenReported: true },
    usage: { title: "Pi 用量" },
    subtaskTarget: false,
    signIn: [
      { command: "pi" },
      { command: "/login", note: "启动后在 Pi 里输入" },
    ],
    updates: {
      cliName: "pi",
      routes: [{ kind: "npm_global", channel: "latest", package: "@mariozechner/pi-coding-agent" }],
      docs: "https://github.com/badlogic/pi-mono",
    },
    approvals: { onceOnly: true, boundCwd: true, ownCallCard: true },
    notices: [
      { code: "pi_permission_unavailable", tone: "warning", title: "Pi 的交互请求无法显示", body: "已取消这次请求，没有授予任何权限。" },
      { code: "pi_rules_changed", tone: "warning", title: "一条适用于此线程的权限规则在这一轮中生效", body: "这一轮已取消；已经执行的操作无法撤销。" },
    ],
    profile: {
      id: "pi_native_default",
      name: "Pi 执行配置",
      statement: machine => [
        "Pi 通过 Bosun 的工具审批扩展在执行命令或写文件前请求你的批准；只读文件读取可能不经询问运行。",
        "每次请求都需要你在自己的设备上签名批准，一次只对一个操作有效。Bosun 会显示你要批准的内容。",
        `Bosun 不为它设置沙箱或其他限制。它在 ${machine} 上以你账号的权限运行。`,
        "Pi 是实验性的。",
      ],
    },
  },
  muse: {
    label: "Muse Code",
    statusLogo: "museLogo",
    shortLabel: "Muse",
    hidden: true,
    experimental: true,
    mark: { icon: "bulb", color: "fish-7", tile: "bg-fish-7/15" },
    settings: { rank: 9, onlyWhenReported: true },
    usage: { title: "Muse Code 用量" },
    subtaskTarget: false,
    signIn: [{ command: "muse login" }],
    updates: { cliName: "muse", docs: "https://dev.meta.ai/docs/muse-code" },
    approvals: { onceOnly: true, boundCwd: true, ownCallCard: true },
    notices: managedAcpNotices("muse", "Muse Code"),
    profile: {
      id: "muse_native_default",
      name: "Muse Code 执行配置",
      statement: machine => experimentalStatement("Muse Code", machine),
    },
  },
  fx: {
    label: "fx",
    shortLabel: "fx",
    hidden: true,
    experimental: true,
    mark: { icon: "sliders", color: "fish-8", tile: "bg-fish-8/15" },
    settings: { rank: 10, onlyWhenReported: true },
    usage: { title: "fx 用量" },
    subtaskTarget: false,
    signIn: [{ command: "fx login" }],
    updates: { cliName: "fx", docs: "https://fx.sh/docs" },
    approvals: { onceOnly: true, boundCwd: true, ownCallCard: true },
    notices: managedAcpNotices("fx", "fx"),
    profile: {
      id: "fx_native_default",
      name: "fx 执行配置",
      statement: machine => experimentalStatement("fx", machine),
    },
  },
  devin: {
    label: "Devin",
    shortLabel: "Devin",
    hidden: true,
    experimental: true,
    mark: { icon: "prompt", color: "description", tile: "bg-fill-weak" },
    settings: { rank: 11, onlyWhenReported: true },
    usage: { title: "Devin 用量", series: true },
    subtaskTarget: false,
    signIn: [{ command: "devin auth login" }],
    updates: { cliName: "devin", docs: "https://docs.devin.ai/cli" },
    approvals: { onceOnly: true, boundCwd: true, ownCallCard: true },
    profile: {
      id: "devin_native_default",
      name: "Devin 执行配置",
      statement: machine => experimentalStatement("Devin", machine),
    },
  },
} as const satisfies Record<RuntimeId, RuntimeSpec>;

type Entry = (typeof ENTRIES)[RuntimeId];

/** A runtime's label: what the client shows, and what its view models carry. */
export type Runtime = Entry["label"];
/** The runtimes a subtask can be sent to. */
export type SubtaskRuntimeId = { [Id in RuntimeId]: (typeof ENTRIES)[Id]["subtaskTarget"] extends true ? Id : never }[RuntimeId];

// Every profile the protocol names has its entry.
true satisfies Exclude<ProfileId, Extract<Entry, { profile: object }>["profile"]["id"]> extends never ? true : never;

export type ClientRuntime = Readonly<RuntimeSpec> & { readonly id: RuntimeId; readonly label: Runtime };

/** Every runtime, in the order lists name them where no other order is said. */
export const RUNTIMES: readonly ClientRuntime[] = (Object.keys(ENTRIES) as RuntimeId[]).map(id => ({ id, ...ENTRIES[id] }));
/** V1 active runtimes exposed in UI (Claude Code, Codex, Antigravity). Other runtimes remain decoded for legacy threads only. */
export const VISIBLE_RUNTIMES: readonly ClientRuntime[] = RUNTIMES.filter(runtime => !runtime.hidden);

const byId: ReadonlyMap<unknown, ClientRuntime> = new Map(RUNTIMES.map(runtime => [runtime.id, runtime]));
const byLabel: ReadonlyMap<unknown, ClientRuntime> = new Map(RUNTIMES.map(runtime => [runtime.label, runtime]));

/** The runtime of a wire id; undefined for anything this build does not know. */
export const runtimeById = (id: unknown): ClientRuntime | undefined => byId.get(id);
/** The runtime of a label; undefined for anything else. */
export const runtimeByLabel = (label: unknown): ClientRuntime | undefined => byLabel.get(label);
/** Whether a wire runtime id is active in V1 UI. */
export const isVisibleRuntime = (id: unknown): boolean => {
  const runtime = byId.get(id);
  return !!runtime && !runtime.hidden;
};
/** Whether a display runtime label is active in V1 UI. */
export const isVisibleRuntimeLabel = (label: unknown): boolean => {
  const runtime = byLabel.get(label);
  return !!runtime && !runtime.hidden;
};

export const runtimeNames = Object.fromEntries(RUNTIMES.map(runtime => [runtime.id, runtime.label])) as Record<RuntimeId, Runtime>;

/** What a header written before runtimes were named runs, and what a new thread falls back to. */
export const DEFAULT_RUNTIME: Runtime = ENTRIES.claude.label;
/** Only this provider currently advertises recoverable login probe failures in signed inventory. */
export const LOGIN_PROBE_RUNTIME = { id: "codex", label: ENTRIES.codex.label } as const;
const defaultMark = ENTRIES.claude.mark;

/** The id under which a runtime's built-in tools are recorded. */
export const BUILTIN_SERVER: string = RUNTIMES.find(runtime => runtime.builtinTools)!.id;

// ---- names -----------------------------------------------------------------------------------------------------------

/** "Claude Code" → "Claude": the boards name a runtime by its product, not by its binary. */
/** This runtime's permission modes select a workspace sandbox and a separate approval policy. */
export const usesWorkspaceSandbox = (label: unknown): boolean => runtimeByLabel(label)?.id === "codex";

export const runtimeShort = (runtime: string): string => runtimeByLabel(runtime)?.shortLabel ?? runtime;
/** The same name as the usage-limit surfaces spell it: the text with " Code" cut out. */
export const withoutCodeSuffix = (runtime: string): string => runtime.replace(" Code", "");

export const EXPERIMENTAL_RUNTIMES: ReadonlySet<string> = new Set(RUNTIMES.filter(runtime => runtime.experimental).map(runtime => runtime.label));
export const EXPERIMENTAL_TAG = "实验性";

// ---- colour and glyph ------------------------------------------------------------------------------------------------

type Coloured = ClientRuntime & { series: RuntimeSeries };
const coloured = RUNTIMES.filter((runtime): runtime is Coloured => !!runtime.series);
const byPrecedence = [...coloured].sort((a, b) => a.series.precedence - b.series.precedence);

/** The series of the runtime a label names, anywhere in it. */
export const seriesOf = (label: string): RuntimeSeries | undefined => byPrecedence.find(runtime => label.includes(runtime.series.match))?.series;
/** The classes of a tile: every runtime's, each on where the label names it, and the neutral fill where it names none. */
export const tileClasses = (label: string): Record<string, boolean> => Object.fromEntries([
  ...byPrecedence.map(runtime => [runtime.series.tile, label.includes(runtime.series.match)]), ["bg-fill-weak", !seriesOf(label)]]);
/** The glyph of a branded tile: of the first runtime in list order that has one and is named in the label. */
export const tileGlyph = (label: string): MarkGlyph =>
  runtimeByLabel(label)?.mark.icon ?? coloured.find(runtime => runtime.series.tileGlyph && label.includes(runtime.series.match))?.series.tileGlyph ?? "prompt";
/** The chart slot of the runtime a label names, null for one with no colour of its own. */
export const chartToken = (label: string): FishToken | null => coloured.find(runtime => label.includes(runtime.series.match))?.series.chart ?? null;
export const CHART_TOKENS: ReadonlySet<FishToken> = new Set(coloured.map(runtime => runtime.series.chart));

/** The mark of a model picker; a label no runtime has takes the default runtime's. */
export const runtimeMark = (label: string): ClientRuntime["mark"] => runtimeByLabel(label)?.mark ?? defaultMark;
/** The mark of a runtime that has no colour of its own, if the label names one. */
export const plainMark = (label: string): ClientRuntime["mark"] | undefined => {
  const runtime = runtimeByLabel(label);
  return runtime && !runtime.series ? runtime.mark : undefined;
};
/** The mark among the coloured runtimes: the label's own, else the default runtime's. */
export const colouredMark = (label: string): ClientRuntime["mark"] => plainMark(label) ? defaultMark : runtimeMark(label);

// ---- lists -----------------------------------------------------------------------------------------------------------

const settingsOrder = [...VISIBLE_RUNTIMES].sort((a, b) => a.settings.rank - b.settings.rank);

/** The runtimes of a settings list for a machine that reports `reported`: every one, except those only listed where reported. */
export const settingsRuntimes = (reported: readonly { id: string }[]): ClientRuntime[] =>
  settingsOrder.filter(runtime => !runtime.settings.onlyWhenReported || reported.some(row => row.id === runtime.id));
/** The reported ones alone, in the same order. */
export const reportedRuntimes = (reported: readonly { id: string }[]): ClientRuntime[] =>
  settingsOrder.filter(runtime => reported.some(row => row.id === runtime.id));

export const PRIVACY_RUNTIMES: readonly ClientRuntime[] = VISIBLE_RUNTIMES.filter(runtime => runtime.settings.privacy);
/** The labels with a place in the usage charts, in stack order. */
export const USAGE_RUNTIMES: readonly Runtime[] = VISIBLE_RUNTIMES.filter(runtime => runtime.usage.series).map(runtime => runtime.label);
export const SUBTASK_RUNTIMES: readonly ClientRuntime[] = VISIBLE_RUNTIMES.filter(runtime => runtime.subtaskTarget);
export const isSubtaskRuntime = (id: unknown): id is SubtaskRuntimeId => runtimeById(id)?.subtaskTarget === true;

// ---- records ---------------------------------------------------------------------------------------------------------

const commonRecords: RecordTraits = {};
/** How the records written by `provider` read. */
export const recordTraits = (provider: unknown): RecordTraits => runtimeById(provider)?.records ?? commonRecords;

/** What approving for the session adds where a request offers it for the files it changes: the words of the one runtime that
 * does (an approval item carries the files, not the runtime). */
export const SESSION_PATCH_TEXT = RUNTIMES.find(runtime => runtime.records?.sessionPatchText)!.records!.sessionPatchText!;

// ---- profiles --------------------------------------------------------------------------------------------------------

export type ProfileRuntime = ClientRuntime & { readonly profile: RuntimeProfile };
const profiled = RUNTIMES.filter((runtime): runtime is ProfileRuntime => !!runtime.profile);

export const profiledRuntime = (id: unknown): ProfileRuntime | undefined => profiled.find(runtime => runtime.id === id);
const profiledLabels: ReadonlyMap<string, string> = new Map(profiled.map(runtime => [runtime.id, runtime.label]));
/** A profile runtime as sentences name it; a wire id with no entry here is written as it is. */
export const profiledLabel = (wire: string): string => profiledLabels.get(wire) ?? wire;
export const runtimeOfProfile = (profile: ProfileId): ProfileRuntime | undefined => profiled.find(runtime => runtime.profile.id === profile);

/**
 * The default runtime whose profile covers subtasks, kept as the fallback for legacy profile-subtask copy in
 * `native-profiles.ts` when nothing names a specific runtime.
 */
export const SUBTASK_PROFILE_RUNTIME: ProfileRuntime = profiled.find(runtime => runtime.profile.subtasks)!;

/** The Antigravity entry, for the two functions native-profiles.ts offers under its name. */
export const ANTIGRAVITY: ProfileRuntime = profiled.find(runtime => runtime.id === "agy")!;
