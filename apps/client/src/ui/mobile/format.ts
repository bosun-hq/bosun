// Small pure helpers of the iPhone screens (Mobile-Home and its siblings).
import type { IconName } from "../kit";
import type { Machine } from "../../data/types";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** "11 小时", "3 分钟", "2 天": the age a thread row shows (Mobile-Home). Under a minute is 刚刚. */
export function ageLabel(at: number, now: number): string {
  const ms = Math.max(0, now - at);
  if (ms < MIN) return "刚刚";
  if (ms < HOUR) return `${Math.floor(ms / MIN)} 分钟`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} 小时`;
  return `${Math.floor(ms / DAY)} 天`;
}

/** "1 小时 13 分": how long a run has been going (the running section of Mobile-Home). */
export function runLabel(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / MIN));
  if (minutes < 60) return `${minutes} 分`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** The two letters of a project mark: "pay-gateway" → "PG", "acme/app" → "AP", "无项目" → "·". */
export function projectInitials(name: string): string {
  const base = name.split("/").pop() ?? name;
  const words = base.split(/[-_\s.]+/).filter(Boolean);
  if (!/[a-z0-9]/i.test(base)) return "·";
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : base.slice(0, 2);
  return letters.toUpperCase();
}

/** The glyph of a machine row: a Linux box is a server, a MacBook a laptop, any other Mac a desktop. */
export function machineIcon(machine: Pick<Machine, "name" | "os"> | null | undefined): IconName {
  if (machine?.os === "Linux") return "server";
  if (machine && /book/i.test(machine.name)) return "laptop";
  return "monitor";
}
