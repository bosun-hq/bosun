// Pure visibility verification helpers for plan review content (no nsh runtime imports,
// so unit tests can exercise blank/collapsed/clipped SafeMarkdown failure modes directly).
import { VISIBLE_RECT_TOLERANCE, type LayoutRect } from "./commandRender";

const finite = (...values: number[]) => values.every(Number.isFinite);

/** Minimum positive rendered height for unpadded markdown content (rejects blank/collapsed TextView nodes). */
export const MIN_PLAN_CONTENT_HEIGHT = 8;

/**
 * Confirms that an unpadded rendered plan content node has positive visible area inside its
 * enclosing container (if supplied). Measuring a padded wrapper alone NEVER satisfies this check.
 */
export function verifyPlanContentRect(
  content: LayoutRect | null | undefined,
  container?: LayoutRect | null | undefined,
  tolerance = VISIBLE_RECT_TOLERANCE,
): boolean {
  if (!content) return false;
  const x = content.pagePosition.x;
  const y = content.pagePosition.y;
  const w = content.bounds.size.width;
  const h = content.bounds.size.height;
  if (!finite(x, y, w, h)) return false;
  if (w <= 0 || h < MIN_PLAN_CONTENT_HEIGHT) return false;

  if (container !== undefined) {
    if (!container) return false;
    const cx = container.pagePosition.x;
    const cy = container.pagePosition.y;
    const cw = container.bounds.size.width;
    const ch = container.bounds.size.height;
    if (!finite(cx, cy, cw, ch) || cw <= 0 || ch <= 0) return false;
    const overlapW = Math.min(cx + cw, x + w) - Math.max(cx, x);
    const overlapH = Math.min(cy + ch, y + h) - Math.max(cy, y);
    if (overlapW <= 0 || overlapH <= 0) return false;
    if (x < cx - tolerance || x + w > cx + cw + tolerance) return false;
    if (y < cy - tolerance || y + h > cy + ch + tolerance) return false;
  }

  return true;
}

/** Test-only fault-injection hook for simulating blank or clipped SafeMarkdown rendering. */
export const planRenderTest: {
  measure?: (info: { testID?: string; role: "markdown" | "container"; view: unknown }) => Promise<LayoutRect | null>;
  watchdogMs?: number;
} = {};
