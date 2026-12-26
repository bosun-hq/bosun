/**
 * Bosun numeric & temporal formatting helpers.
 * All rendered numbers are compact and designed for `tabular-nums` alignment.
 * NEVER concatenate raw token integers like `72513tokens`.
 */

function groupThousands(intStr: string): string {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Compact numeric formatting matching Bosun's usage & status bar convention:
 * 512 -> "512", 72513 -> "72.5k", 1240000 -> "1.2M", 2980000000 -> "2.98B".
 */
export function compactNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs < 999.5) return `${sign}${Math.round(abs)}`;

  const units: readonly { threshold: number; suffix: string }[] = [
    { threshold: 1e12, suffix: "T" },
    { threshold: 1e9, suffix: "B" },
    { threshold: 1e6, suffix: "M" },
    { threshold: 1e3, suffix: "k" },
  ];

  for (const { threshold, suffix } of units) {
    if (abs >= threshold * 0.9995) {
      const scaled = abs / threshold;
      let formatted: string;
      if (scaled >= 100) {
        formatted = String(Math.round(scaled));
      } else if (scaled >= 10) {
        formatted = scaled.toFixed(1).replace(/\.0$/, "");
      } else {
        formatted = scaled.toFixed(2).replace(/0$/, "").replace(/\.0$/, "");
      }
      return `${sign}${formatted}${suffix}`;
    }
  }
  return `${sign}${Math.round(abs)}`;
}

/** "US$946.42", "US$0.42", "<US$0.01" */
export function formatMoney(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "US$0.00";
  if (usd < 0.01) return "<US$0.01";
  const fixed = usd.toFixed(2);
  const [intPart = "0", fracPart = "00"] = fixed.split(".");
  return `US$${groupThousands(intPart)}.${fracPart}`;
}

/** Rounds parts to cents so that they add up to the rounded total. The parts nearest to the next cent go up. */
export function roundToTotal(parts: readonly number[], total: number): number[] {
  const cents = parts.map(part => Math.floor(part * 100 + 1e-6));
  let left = Math.round(total * 100) - cents.reduce((sum, part) => sum + part, 0);
  const byRest = parts.map((part, i) => i).sort((a, b) => (parts[b]! * 100 - cents[b]!) - (parts[a]! * 100 - cents[a]!));
  for (const i of byRest) {
    if (left <= 0) break;
    cents[i]! += 1;
    left -= 1;
  }
  return cents.map(part => part / 100);
}

/** Custom relay / source balance format: "$42.80" */
export function formatBalance(usd: number): string {
  if (!Number.isFinite(usd)) return "$0.00";
  const fixed = Math.max(0, usd).toFixed(2);
  const [intPart = "0", fracPart = "00"] = fixed.split(".");
  return `$${groupThousands(intPart)}.${fracPart}`;
}

/** "412 KB", "1.4 MB", "920 B" */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1).replace(/\.0$/, "")} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1).replace(/\.0$/, "")} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(1).replace(/\.0$/, "")} GB`;
}

/** "37.5%", "62.0%", "<0.1%": one decimal, so columns line up. */
export function formatPercent(share: number): string {
  if (!Number.isFinite(share) || share <= 0) return "0.0%";
  if (share < 0.0005) return "<0.1%";
  return `${(share * 100).toFixed(1)}%`;
}

/** "2h 18m 后重置", "3d 14h 后重置", "即将重置" */
export function formatResetCountdown(resetAtMs: number | undefined, nowMs = Date.now()): string {
  if (resetAtMs === undefined || !Number.isFinite(resetAtMs)) return "滚动窗口";
  const diff = resetAtMs - nowMs;
  if (diff <= 60_000) return "即将重置";
  const totalMinutes = Math.floor(diff / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h 后重置`;
  if (hours > 0) return `${hours}h ${minutes}m 后重置`;
  return `${minutes}m 后重置`;
}

/** "刚刚", "3 分钟前", "2 小时前", "昨天" */
export function formatRelativeTime(ts: number, nowMs = Date.now()): string {
  const diff = Math.max(0, nowMs - ts);
  if (diff < 60_000) return "刚刚";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "昨天";
  if (days < 7) return `${days} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** "14:22" */
export function formatClock(ts: number): string {
  const d = new Date(ts);
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}
