import { MAX_SCRATCH_BYTES, type ScratchDirectory } from "@bosun/protocol";
import { commandFailure } from "./command-failure.ts";
import type { RemovalFailure } from "./project-removal.ts";

export type { ScratchDirectory };

/**
 * The path in the scratch folder of a thread that a message names. Undefined for any other path. Machines of 0.1.14 and
 * before leave the scheme of a link in front of the folder's name; `file://` with any other host is a link to elsewhere.
 */
export const inScratchFolder = (path: string): string | undefined => /^(?:file:\/\/)?\[scratch\]\/(.*)$/s.exec(path)?.[1];

/** At the limit the machine stops counting, so the size is at least this much. */
export const scratchAtLimit = (bytes: number | null): boolean => bytes !== null && bytes >= MAX_SCRATCH_BYTES;

export function scratchSizeText(bytes: number | null): string {
  if (bytes === null) return "—";
  if (scratchAtLimit(bytes)) return "≥ 1 GB";
  if (bytes === 0) return "0 KB";
  if (bytes < 1024) return "< 1 KB";
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / 1024 ** 2;
  return `${Math.min(1023, mb < 10 ? Math.round(mb * 10) / 10 : Math.round(mb))} MB`;
}

export const SCRATCH_STATE_TEXT: Readonly<Record<ScratchDirectory["state"], string>> = { idle: "", busy: "忙碌", removing: "移除中" };

/** What the menu of a row says. A removal that was cut off has to be asked for again. */
export function scratchAction(state: ScratchDirectory["state"], sending: boolean): { label: string; enabled: boolean } {
  if (sending) return { label: "正在移除…", enabled: false };
  if (state === "busy") return { label: "有任务在使用，暂不能移除", enabled: false };
  return { label: state === "removing" ? "继续移除…" : "移除…", enabled: true };
}

const REFUSED: Readonly<Record<string, RemovalFailure>> = {
  busy: { text: "这个目录正被任务使用，命令没有执行。", retry: true },
  unavailable: { text: "这台机器现在无法确认这个目录，命令没有执行。", retry: true },
  unknown_thread: { text: "这台机器没有找到这个临时目录。", retry: false },
  not_target: { text: "这个线程不归这台机器管理，命令没有执行。", retry: false },
  expired: { text: "确认已过期，命令没有执行。", retry: true },
  unsupported_op: { text: "这台机器不支持移除临时目录。", retry: false },
  invalid: { text: "机器拒绝了这个命令，命令没有执行。两台设备的时钟相差超过一分钟时也会这样。", retry: true },
};

export function scratchRemovalFailure(error: unknown): RemovalFailure {
  const failure = commandFailure(error);
  if (failure.kind === "unknown") return { text: "不确定文件是否已经移除。重试会用一条新的签名命令。", retry: true };
  if (failure.kind === "not_sent") return { text: "命令没有发出。", retry: true };
  return REFUSED[failure.code] ?? { text: "命令没有完成。", retry: true };
}
