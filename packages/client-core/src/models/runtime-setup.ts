import { AGY_UPDATE_MINIMUM_VERSION, CLAUDE_MINIMUM_VERSION, canonicalRuntimeVersion, compareCanonical, runtimeUpdateView, type RuntimeSummary, type RuntimeUpdate } from "@bosun/identity";
import type { RuntimeId } from "../types.ts";
import { runsUnderProfile, runtimeMeta } from "./runtime-visibility.ts";

/** Which subscription or key the agents run on, shown wherever they are listed. */
export const RUNTIME_CREDENTIAL_STATEMENT =
  "智能体使用你自己的订阅或 API 密钥，凭据只保存在它所在的机器上；Bosun 不代理、也不转售模型访问。";

/** One way a CLI is updated, named by install kind and channel as a machine reports them. */
type UpdateRoute =
  | { kind: "native"; channel: null; command: string; directory: string }
  | { kind: "npm_global"; channel: "latest"; package: string }
  | { kind: "homebrew"; channel: "latest" | "stable"; cask: string };

/** The commands are the vendor's own, shown as text to copy: Bosun runs none of them. */
export interface RuntimeSetup {
  /** The command a person types to run the CLI. */
  cli?: string;
  signIn: readonly { command: string; note?: string }[];
  /** Signing in from the settings (§5.19), for the CLIs that can. */
  settingsSignIn?: {
    /** Where a key comes from when the person set one on the machine. */
    variable: string;
    /** What signing in with a key changes, one fact per line. */
    key: readonly string[];
    /** The key takes the place of the sign-in that the CLI has, so a person confirms it. */
    replaces?: true;
    /** What an address of the person's own looks like. */
    address: string;
    /** What the server has to speak. */
    needs: string;
    /** What using one changes. */
    custom: readonly string[];
    /** The way back to the subscription from a key. */
    back: { method: "chatgpt" | "own"; label: string };
  };
  install?: string;
  routes: readonly UpdateRoute[];
  /** The vendor's install and update page. */
  docs?: string;
  /** What a row says for a copy inside an application, which updates it. */
  updatedBy?: string;
  /** What running it means, one fact per line, when the runtime decides itself what needs an approval. */
  profile?: (machine: string, relaysQuestions?: boolean) => string[];
}

/** For the agents that Bosun drives like Antigravity. `own` says what is particular to one. */
const profileFacts = (name: string, service: string, ...own: string[]) => (machine: string) => [
  `${name} 自己决定哪些操作需要你批准，Bosun 不检查它不经询问就运行的操作。`,
  "它询问时，每个操作都需要你在自己的设备上签名批准，一次只对一个操作有效。Bosun 会显示你要批准的内容。",
  `如果 ${name} 报告某个操作与你批准的不一致，或者某个它询问过的操作没有得到批准就完成了，Bosun 会停用这个版本。Bosun 只能依据 ${name} 的报告判断，发现时操作可能已经发生。`,
  `Bosun 不为它设置沙箱或其他限制。它在 ${machine} 上以你账号的全部权限运行。`,
  `你的提示词和项目内容会发送到 ${service}。它的对话记录由 CLI 保存在 Bosun 之外，Bosun 无法删除。`,
  ...own,
  `${name} 是实验性的。`,
];

const NONE: RuntimeSetup = { signIn: [], routes: [] };

const SETUP: Partial<Record<RuntimeId, RuntimeSetup>> = {
  claude: {
    cli: "claude",
    signIn: [{ command: "claude" }, { command: "/login", note: "启动后在 Claude Code 里输入" }],
    settingsSignIn: {
      variable: "ANTHROPIC_API_KEY",
      address: "https://gateway.example.com",
      key: [
        "只有 Bosun 启动的 Claude Code 使用这把密钥。它保存在那台机器上，只有运行 Bosun 的系统用户能读取。",
        "保存之前会先向 Anthropic 确认密钥可用。",
        "订阅账号的登录会保留，可以随时改回。改回时会删除保存的密钥。",
        "在用量页按账号查看时，密钥的用量可能算在订阅账号下。对账时请看 Claude Console 的账单。",
      ],
      needs: "需要支持 Anthropic Messages 接口",
      custom: [
        "Bosun 启动的 Claude Code 会忽略它自己设置文件里的地址和密钥。",
        "自动模式不使用 Claude Code 自带的审查，由 Bosun 的审批规则决定。",
        "订阅账号的登录会保留，可以随时改回。改回时会删除保存的地址和密钥。",
      ],
      back: { method: "own", label: "改回订阅账号" },
    },
    install: "npm install -g @anthropic-ai/claude-code",
    routes: [
      { kind: "native", channel: null, command: "claude update", directory: ".local/bin" },
      { kind: "npm_global", channel: "latest", package: "@anthropic-ai/claude-code" },
      { kind: "homebrew", channel: "stable", cask: "claude-code" },
      { kind: "homebrew", channel: "latest", cask: "claude-code@latest" },
    ],
    docs: "https://code.claude.com/docs/en/setup",
  },
  codex: {
    cli: "codex",
    signIn: [{ command: "codex login" }, { command: "codex login --device-auth", note: "没有浏览器的机器上用这一条" }],
    settingsSignIn: {
      variable: "OPENAI_API_KEY",
      address: "https://gateway.example.com/v1",
      key: [
        "密钥由 Codex 保存，会替换它现在的登录。那台机器终端里的 Codex 也会改用它。",
        "替换之前会先向 OpenAI 确认密钥可用。密钥不被接受，或者连不上 OpenAI 时，现在的登录不变。",
        "改回订阅时，需要重新登录 ChatGPT 账号。",
      ],
      replaces: true,
      needs: "需要支持 OpenAI Responses 接口，只支持 Chat Completions 的不能用",
      custom: [
        "自动模式不使用 Codex 自带的审查，由 Bosun 的审批规则决定。",
        "只有 Bosun 启动的 Codex 使用这个地址，它自己的登录会保留。改回时会删除保存的地址和密钥。",
      ],
      back: { method: "chatgpt", label: "用 ChatGPT 账号登录" },
    },
    install: "npm install -g @openai/codex",
    routes: [
      { kind: "npm_global", channel: "latest", package: "@openai/codex" },
      { kind: "homebrew", channel: "latest", cask: "codex" },
    ],
    updatedBy: "由 Codex 桌面应用更新",
  },
  agy: {
    signIn: [],
    routes: [],
    docs: "https://antigravity.google/docs/cli/install",
    profile: (machine, relaysQuestions) => [
      "Antigravity 自己决定哪些操作需要你批准，Bosun 不检查它不经询问就运行的操作。例如修改文件（包括项目以外的文件）、它认为安全的命令、读取项目里的文件、网页搜索、它的规划步骤和它自己的子智能体，都可能不经询问就运行。",
      "它询问时，每个操作都需要你在自己的设备上签名批准，一次只对一个操作有效。Bosun 会显示你要批准的内容。",
      "如果 Antigravity 报告某个操作与你批准的不一致，或者某个它询问过的操作没有得到批准就完成了、被拒绝后到回合结束时仍被报告为运行中，Bosun 会停用这个版本。Bosun 只能依据 Antigravity 的报告判断，发现时操作可能已经发生。",
      `Bosun 不为它设置沙箱或其他限制。它在 ${machine} 上以你账号的全部权限运行。`,
      "你的提示词和项目内容会发送到 Antigravity 的模型和搜索服务，包括它提供的非 Google 模型。它的对话记录由 CLI 保存在 Bosun 之外，Bosun 无法删除。",
      ...(relaysQuestions ? ["Antigravity 的提问会以提问卡发给你；看起来涉及密码或密钥的提问不会转发。"] : []),
      "Antigravity 是实验性的。",
    ],
  },
  grok: {
    cli: "grok",
    signIn: [{ command: "grok login" }, { command: "grok login --device-auth", note: "没有浏览器的机器上用这一条" }],
    install: "npm install -g @xai-official/grok",
    routes: [{ kind: "npm_global", channel: "latest", package: "@xai-official/grok" }],
    docs: "https://docs.x.ai",
    profile: profileFacts("Grok", "xAI 的模型服务"),
  },
  dsh: {
    cli: "dsh",
    signIn: [{ command: "dsh web", note: "在打开的网页的“设置 → 模型”里保存 DeepSeek API 密钥" }],
    install: "npm install -g @deepseek-ai/dsh",
    routes: [{ kind: "npm_global", channel: "latest", package: "@deepseek-ai/dsh" }],
    updatedBy: "由 DeepSeek Harness 应用更新",
    profile: profileFacts("DSH", "DeepSeek 的模型服务"),
  },
  devin: {
    cli: "devin",
    signIn: [{ command: "devin auth login" }],
    install: "npm install -g devin",
    routes: [{ kind: "npm_global", channel: "latest", package: "devin" }],
    docs: "https://docs.devin.ai/cli",
    profile: profileFacts("Devin", "Devin 的服务"),
  },
};

export const runtimeSetup = (id: RuntimeId): RuntimeSetup => SETUP[id] ?? NONE;

/** What to do about an agent that is signed out on `machine`. */
export function signInHint(id: RuntimeId, machine: string): string {
  const [first, then] = runtimeSetup(id).signIn;
  const how = first
    ? `在这台机器的终端运行 ${first.command}${then?.command.startsWith("/") ? `，再输入 ${then.command}` : ""}，登录后就能用。`
    : "在这台机器上重新登录后就能用。";
  return `${runtimeMeta(id).label} 在 ${machine} 上的登录已失效。${how}`;
}

/** Why an agent cannot run on `machine`. */
export function runtimeBlock(row: Pick<RuntimeSummary, "id" | "login" | "healthy" | "buildState" | "version">, machine: string): string | undefined {
  const old = (name: string, minimum: string, update: string) =>
    `${machine} 上的 ${name} ${row.version ? `是 ${row.version}，` : ""}版本过旧（需要 ${minimum} 或更新），在终端运行 ${update} 后再用。`;
  if (row.id === "claude" && row.buildState === "outdated") return old("Claude Code", CLAUDE_MINIMUM_VERSION, "claude update");
  if (!runsUnderProfile(row.id)) return;
  const { label } = runtimeMeta(row.id);
  const cli = `${machine} 上的 ${label} CLI`;
  switch (row.buildState) {
    case undefined: break;
    case "outdated": return row.id === "agy" ? old("Antigravity CLI", AGY_UPDATE_MINIMUM_VERSION, "agy update") : `${cli} 版本过旧，更新后再用。`;
    case "quarantined":
    case "quarantine_unsaved":
      return `${label} 报告的操作与批准的不同，或者询问过的操作未经批准就完成、被拒绝后到回合结束时仍被报告为运行中。${machine} 上的 Bosun 已停用这个版本的 ${label} CLI，直到 CLI 换成其他版本，或 Bosun 的新版本解除这次停用。`;
    default: return `${cli} 现在不能使用。`;
  }
  if (row.login === "logged_out") return `${cli} 未登录，登录后再用。`;
  return row.healthy === false ? `${cli} 现在不能使用。` : undefined;
}

const REASONS: Record<NonNullable<RuntimeUpdate["reason"]>, string> = {
  manager_unverified: "Bosun 无法确认是哪个 npm 或 Homebrew 在更新这一份。",
  unpinnable_gated: "请按厂商说明更新。Bosun 会在下次启动这个 CLI 时检查版本。",
  ambiguous_copy: "这台机器上装了这个 CLI 的多份。",
  needs_elevation: "更新需要管理员权限。",
  system_managed: "更新需要管理员权限。",
  unknown_source: "未检查：这份安装可能使用自定义软件源或第三方 tap。",
  no_source: "Bosun 无法检查这份安装。",
  version_managed: "这份安装由版本管理器管理，Bosun 无法检查。",
  check_failed: "上次检查失败，或结果已超过 7 天。",
  unparsable: "无法识别当前版本号。",
  updates_disabled: "这台机器已关闭更新。",
  app_managed: "由所在应用更新。",
  quarantined: "Bosun 已停用这个版本。",
  below_minimum: "低于 Bosun 支持的最低版本。",
  untested: "Bosun 还不支持更新的版本。",
};

/** What a person runs, and what to run first in their own shell, which can differ from the machine's. */
function updateCommand(setup: RuntimeSetup, route: UpdateRoute, offer: string): { text: string; check: string; checkNote?: string } {
  switch (route.kind) {
    case "native": return { text: route.command, check: `先运行 command -v ${setup.cli}，应指向主目录下的 ${route.directory}。` };
    case "npm_global": return {
      text: `npm install --global ${route.package}@${offer}`,
      check: `先运行 command -v npm ${setup.cli}，两个路径应在同一个文件夹里。`,
    };
    case "homebrew": return {
      text: `brew upgrade --cask ${route.cask}`,
      check: `先运行 brew list --cask ${route.cask}，应能列出这个 CLI。`,
      checkNote: "Homebrew 可能同时更新它自己和其他软件包。",
    };
  }
}

export interface RuntimeUpdateRow {
  newer: boolean;
  status: string;
  reason?: string;
  note?: string;
  command?: { text: string; check: string; checkNote?: string };
  docs?: string;
}

export function updateAgo(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`;
}

/** What a runtime's row says about updates at `now`. Absent when the machine published nothing for it. */
export function runtimeUpdateRow(runtime: Pick<RuntimeSummary, "id" | "update">, now: number): RuntimeUpdateRow | undefined {
  if (!runtime.update) return;
  const setup = runtimeSetup(runtime.id);
  const { update } = runtimeUpdateView(runtime.update, runtime.id, now);
  const { status, hint, latest, offer, reason, checkedAt } = update;
  const checked = checkedAt === undefined ? "" : `（${updateAgo(checkedAt, now)}检查）`;
  const because = reason && { reason: REASONS[reason] };
  const docs = hint === "docs" && setup.docs ? { docs: setup.docs } : {};
  if (status === "current") return { newer: false, status: `已是最新${checked}`, ...docs };
  if (status === "unchecked") {
    return { newer: false, status: hint === "app" ? setup.updatedBy ?? "由所在应用更新" : because?.reason ?? "未检查", ...docs };
  }
  if (status === "held") return { newer: false, status: `${latest} 已发布，但这台机器上不支持${checked}`, ...because, ...docs };
  const row = {
    newer: true,
    status: `有新版本 ${offer}${checked}`,
    ...(latest && offer && compareCanonical(latest, offer) > 0 && { note: "更新的版本 Bosun 还不支持。" }),
  };
  if (hint === "none") return { ...row, reason: REASONS.updates_disabled };
  if (hint === "docs") return { ...row, ...because, ...docs };
  // Only a canonical version ever goes into a command.
  const version = canonicalRuntimeVersion(offer);
  const route = setup.routes.find(entry => entry.kind === update.kind && entry.channel === update.channel);
  if (!route || !version) return { ...row, ...(setup.docs && { docs: setup.docs }) };
  return { ...row, command: updateCommand(setup, route, version) };
}
