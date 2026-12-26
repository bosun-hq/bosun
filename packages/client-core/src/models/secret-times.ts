import type { SecretItem } from "../types.ts";
import { formatClock } from "./format.ts";

const moment = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15 ? value : undefined;

/** The times of a request, and why it ended, as the machine recorded them. */
export function secretTimes({ ttl, expiresAt, deleteAt, cancelReason }: Record<"ttl" | "expiresAt" | "deleteAt" | "cancelReason", unknown>, delivery: unknown):
  Pick<SecretItem, "ttlHours" | "ttlSeconds" | "expiresAt" | "deleteAt" | "cancelReason"> {
  const [until, gone] = [moment(expiresAt), moment(deleteAt)];
  const seconds = typeof ttl === "number" && ttl > 0 ? ttl : undefined;
  return {
    // Whole hours where possible, two decimals otherwise; never shown as zero.
    ttlHours: seconds ? Math.max(0.01, Math.round(seconds / 36) / 100) : 2,
    ...(seconds && { ttlSeconds: seconds }),
    ...(until && { expiresAt: until }),
    ...(gone && delivery !== "runtime_login" && { deleteAt: gone }),
    ...(typeof cancelReason === "string" && { cancelReason }),
  };
}

/** How long the machine keeps the value, such as "2 小时后删除" or "10 分钟后删除". */
export function secretLifetime({ ttlHours, ttlSeconds }: Pick<SecretItem, "ttlHours" | "ttlSeconds">): string {
  const raw = ttlSeconds ?? ttlHours * 3600;
  if (!Number.isFinite(raw) || raw <= 0) return "到期后删除";
  const total = Math.max(1, Math.round(raw));
  const [hours, minutes, seconds] = [Math.floor(total / 3600), Math.floor((total % 3600) / 60), total % 60];
  return `${[
    hours > 0 && `${hours} 小时`,
    minutes > 0 && `${minutes} ${seconds > 0 ? "分" : "分钟"}`,
    seconds > 0 && `${seconds} 秒`,
  ].filter(Boolean).join(" ")}后删除`;
}

export const secretDeleteTime = ({ deleteAt }: SecretItem): string | undefined => (deleteAt ? `于 ${formatClock(deleteAt)} 删除` : undefined);

/** When the card stops being what it is: the request runs out, or the provided value is deleted. */
export const secretEndsAt = ({ state, expiresAt, deleteAt }: SecretItem): number | undefined =>
  state === "waiting" ? expiresAt : state === "saved" ? deleteAt : undefined;

/** Why a card that ended has nothing to fill in. */
export function secretEndText(item: SecretItem, state: SecretItem["state"]): string {
  if (state === "expired") return item.deliveredMode ? "已交付的密钥已到期。" : "请求已过期。请让智能体重新请求。";
  switch (item.cancelReason) {
    case "runtime_restarted": return "运行时已重启。请让智能体重新请求。";
    case "runtime_switched": return "运行时已切换。请让智能体重新请求。";
    default: return "请求已取消。";
  }
}
