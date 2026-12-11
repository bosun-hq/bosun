// Runtime CLI update hints (protocol §5.16): the command table, what a row says, expiry on this device's clock, the
// one-time suggestion and where a terminal may open. Pure logic, no `nsh` imports. A command comes only from the table
// here: nothing a machine sends is ever shown as text or run.
import { canonicalRuntimeVersion, compareCanonical, runtimeUpdateView, type RuntimeSummary, type RuntimeUpdate } from "@bosun/identity";
import { runtimeById, RUNTIMES, type ClientRuntime, type RuntimeId, type UpdateRoute } from "./runtime-registry";
import { terminalCandidates, type TerminalCandidate, type TerminalContext } from "./terminal";
import type { Machine } from "./types";

export interface UpdateCommand {
  runtime: RuntimeId;
  kind: UpdateRoute["kind"];
  channel: UpdateRoute["channel"];
  /** The vendor's own command. Only a canonical version is ever put into it, and only into an npm one. */
  command: (offer: string) => string;
  /** What to run first, in the person's own shell, which can differ from the machine's. */
  check: string;
  checkNote?: string;
}

function updateCommand(runtime: ClientRuntime, route: UpdateRoute): UpdateCommand {
  const key = { runtime: runtime.id, kind: route.kind, channel: route.channel };
  const cli = runtime.updates?.cliName;
  switch (route.kind) {
    case "native": return {
      ...key, command: () => route.command, check: `先运行 command -v ${cli}，应指向主目录下的 ${route.directory}。`,
    };
    case "npm_global": return {
      ...key, command: offer => `npm install --global ${route.package}@${offer}`,
      check: `先运行 command -v npm ${cli}，两个路径应在同一个文件夹里。`,
    };
    case "homebrew": return {
      ...key, command: () => `brew upgrade --cask ${route.cask}`,
      check: `先运行 brew list --cask ${route.cask}，应能列出这个 CLI。`,
      checkNote: "Homebrew 可能同时更新它自己和其他软件包。",
    };
  }
}

export const UPDATE_COMMANDS: readonly UpdateCommand[] =
  RUNTIMES.flatMap(runtime => (runtime.updates?.routes ?? []).map(route => updateCommand(runtime, route)));

export const UPDATE_DOCS: Partial<Record<RuntimeId, string>> = Object.fromEntries(
  RUNTIMES.flatMap(runtime => runtime.updates?.docs ? [[runtime.id, runtime.updates.docs]] : []));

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

export interface RuntimeUpdateRow {
  status: string;
  reason?: string;
  note?: string;
  command?: { text: string; check: string; checkNote?: string };
  /** The vendor's documentation, from the client's own table. */
  docs?: string;
  /** When the row stops reading this way, whether or not a new inventory arrives. */
  expiresAt?: number;
}

export function updateAgo(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`;
}

/** What one runtime row says about updates at `now`. Absent when the machine published nothing for it. */
export function runtimeUpdateRow(runtime: Pick<RuntimeSummary, "id" | "update"> | undefined, now: number): RuntimeUpdateRow | undefined {
  if (!runtime?.update) return;
  const { id } = runtime;
  const { update, expiresAt } = runtimeUpdateView(runtime.update, id, now);
  const { status, hint, latest, offer, reason, checkedAt } = update;
  const docs = hint === "docs" ? UPDATE_DOCS[id] : undefined;
  const checked = checkedAt === undefined ? "" : `（${updateAgo(checkedAt, now)}检查）`;
  const extra = { ...(docs && { docs }), ...(expiresAt !== undefined && { expiresAt }) };
  if (status === "current") return { status: `已是最新${checked}`, ...extra };
  if (status === "unchecked") {
    if (hint === "app") return { status: runtimeById(id)?.updates?.updatedBy ?? "由所在应用更新", ...extra };
    return { status: REASONS[reason!], ...extra };
  }
  if (status === "held") return { status: `${latest} 已发布，但这台机器上不支持${checked}`, reason: REASONS[reason!], ...extra };
  const newer = `有新版本 ${offer}${checked}`;
  const note = compareCanonical(latest!, offer!) > 0 ? { note: "更新的版本 Bosun 还不支持。" } : {};
  if (hint === "none") return { status: newer, reason: REASONS.updates_disabled, ...note, ...extra };
  if (hint === "docs") return { status: newer, reason: REASONS[reason!], ...note, ...extra };
  const entry = UPDATE_COMMANDS.find(entry => entry.runtime === id && entry.kind === update.kind && entry.channel === update.channel);
  const version = canonicalRuntimeVersion(offer);
  if (!entry || !version) {
    const page = UPDATE_DOCS[id];
    return { status: newer, ...note, ...(page && { docs: page }), ...(expiresAt !== undefined && { expiresAt }) };
  }
  return {
    status: newer, ...note, ...(expiresAt !== undefined && { expiresAt }),
    command: { text: entry.command(version), check: entry.check, ...(entry.checkNote && { checkNote: entry.checkNote }) },
  };
}

/** Hands `render` the row now and again when it expires. Returns the cancel. */
export function followRuntimeUpdate(
  runtime: Pick<RuntimeSummary, "id" | "update"> | undefined,
  now: () => number,
  schedule: (run: () => void, ms: number) => () => void,
  render: (row: RuntimeUpdateRow | undefined) => void,
): () => void {
  let cancel: (() => void) | undefined;
  const read = () => {
    const row = runtimeUpdateRow(runtime, now());
    render(row);
    cancel = row?.expiresAt === undefined ? undefined : schedule(read, Math.max(0, row.expiresAt - now()));
  };
  read();
  return () => cancel?.();
}

/** What a lookup reveals (§3.3), for the privacy pages. */
export const UPDATE_PRIVACY_TEXT =
  "只有在你为某台机器开启后，它才会向 registry.npmjs.org 和 formulae.brew.sh 查询已安装 CLI 的最新版本，每个大约最多每 6 小时一次。" +
  "对方能看到这台机器的出口 IP 地址、请求时间、TLS 服务器名称和所查的软件包名称。" +
  "请求不带任何机器、设备、账号、项目或线程标识，也不带路径、已装版本、凭据或配置值。";

// ---- The setting and its one-time suggestion ---------------------------------------------------------------------

export type UpdateChecksState = "unsupported" | "operator_off" | "off" | "on";

export function updateChecksState(machine: Pick<Machine, "runtimeUpdateChecks">): UpdateChecksState {
  const checks = machine.runtimeUpdateChecks;
  if (!checks) return "unsupported";
  if (checks.localOff) return "operator_off";
  return checks.enabled ? "on" : "off";
}

export const suggestionText = (machine: string) =>
  `在 ${machine} 上检查 CLI 的新版本吗？这台机器会向公共 npm 源（registry.npmjs.org）和 Homebrew（formulae.brew.sh）查询它装的 CLI，` +
  "每个大约最多每 6 小时一次。对方能看到它的 IP 地址、时间和软件包名称。不会发送其他内容。";

export const suggestionKey = (machine: string) => `bosun.runtime-update-suggestion:${machine}`;
export const SUGGESTION_DISMISSED = "dismissed";

/** Shown once per device and machine: only for a machine that offers the switch and has it off. */
export const showsSuggestion = (machine: Pick<Machine, "runtimeUpdateChecks">, stored: string | null | undefined) =>
  updateChecksState(machine) === "off" && stored !== SUGGESTION_DISMISSED;

// ---- Where a terminal may open (§7.3) -----------------------------------------------------------------------------

/**
 * The destination as of now, or undefined when anything it was offered on has changed: the machine, its terminal support or
 * policy, the thread's writer, or the project's registration. The destinations themselves are §5.12's (data/terminal.ts).
 */
export function confirmDestination(
  chosen: TerminalCandidate, machine: Machine | null | undefined, context: TerminalContext,
): TerminalCandidate | undefined {
  const thread = context.threads.find(thread => thread.id === chosen.thread);
  if (!machine || !thread) return;
  return terminalCandidates(machine, { ...context, threads: [thread] }).find(next => next.projectId === chosen.projectId);
}
