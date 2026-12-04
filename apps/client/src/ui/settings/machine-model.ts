// Pure helpers for the machine and runtime pages. No UI imports, so they run under `bun test`.
import type { WorkspaceCleanupAfter } from "@bosun/protocol";
import type { Machine } from "../../data/types";

/** "3 小时 52 分钟后重置". Hours and minutes; whole days only once a window is longer than a day. */
export function resetText(resetAt: number, now: number): string {
  const minutes = Math.max(1, Math.ceil((resetAt - now) / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const parts = [days > 0 && `${days} 天`, hours > 0 && `${hours} 小时`, days === 0 && rest > 0 && `${rest} 分钟`].filter(Boolean);
  return `${parts.join(" ")}后重置`;
}

/** "在线 · 最后通信刚刚 · macOS", from facts the client really has; each part only when known. */
export function machineStatus(machine: Pick<Machine, "online" | "presenceUnknown" | "lastSeen" | "os">): string {
  return [machine.presenceUnknown ? undefined : machine.online ? "在线" : "离线",
    machine.lastSeen ? `最后通信${machine.lastSeen}` : undefined, machine.os].filter(Boolean).join(" · ");
}

export const cleanupOptions: { value: WorkspaceCleanupAfter; label: string }[] = [
  { value: "off", label: "不自动清理" },
  { value: "1h", label: "1 小时后" },
  { value: "2h", label: "2 小时后" },
  { value: "6h", label: "6 小时后" },
  { value: "24h", label: "24 小时后" },
];
