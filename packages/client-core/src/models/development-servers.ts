import { ProtocolError } from "@bosun/protocol";
import type { DevelopmentServer, Machine, ThreadSummary } from "../types.ts";

const TEXT: Readonly<Record<string, string>> = {
  stale: "这个服务已经变了，请看最新的列表。",
  denied: "这台机器拒绝了这个操作。",
  busy: "这台机器正在处理别的请求，请稍后重试。",
  unavailable: "没有成功，请重试。",
  stop_failed: "Bosun 不能确定停止它会影响哪些程序，所以没有停。请在那台机器上停止。",
  disconnected: "连不上这台机器，请稍后重试。",
  timeout: "这台机器没有回应，请重试。",
  redirect: "这个页面跳转到了别的地址，预览不了。",
  too_large: "这个页面太大，预览不了。",
  unsupported_response: "这个服务的首页不是文字或网页，预览不了。",
};

export function developmentPortError(code: string): ProtocolError {
  return new ProtocolError(code, TEXT[code] ?? TEXT.unavailable!);
}

export const developmentServerUrl = ({ port }: DevelopmentServer): string => `http://localhost:${port}`;

/** Whether the servers of this thread can be asked for. A temporary directory has none (§5.8). */
export function listsDevelopmentServers(thread: ThreadSummary, machine: Machine | null | undefined): boolean {
  return Boolean(machine?.online && machine.developmentPorts?.enabled) &&
    !thread.location.machineRemoved && thread.location.workspaceMode !== "scratch";
}

/** Only a machine with Linux can prove which processes a stop would end. */
export const canStopDevelopmentServer = (machine: Machine): boolean => machine.os === "Linux";
