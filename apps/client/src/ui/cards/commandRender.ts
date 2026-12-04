// Pure verification helpers for fail-closed approval command rendering (no nsh runtime imports,
// so unit tests can exercise every blank/truncated/clipped/offscreen failure mode directly).

export type LayoutRect = {
  bounds: { origin: { x: number; y: number }; size: { width: number; height: number } };
  pagePosition: { x: number; y: number };
};

export type TextLine = {
  text: string;
  bounds: { origin: { x: number; y: number }; size: { width: number; height: number } };
};

export type TextLayoutMetrics = {
  lineCount: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
};

export type FallbackChunk = {
  text: string;
  blank: boolean;
};

/** Default tolerances and timing for visible-render verification. */
export const VISIBLE_RECT_TOLERANCE = 2;
export const FALLBACK_WATCHDOG_MS = 300;
export const MEASURE_TIMEOUT_MS = 400;

const finite = (...values: number[]) => values.every(Number.isFinite);

/**
 * Confirms that native text layout actually produced non-empty, positive-size lines covering the
 * full expected text (no blank text, no ellipsis truncation, no collapsed lines).
 * Returns layout metrics on success, or `null` if complete layout cannot be confirmed.
 */
export function verifyTextLayout(lines: readonly TextLine[], expected: string): TextLayoutMetrics | null {
  if (!expected || lines.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let positiveHeightLines = 0;

  for (const line of lines) {
    const { x, y } = line.bounds.origin;
    const { width, height } = line.bounds.size;
    if (!finite(x, y, width, height) || width < 0 || height < 0) return null;
    if (line.text.trim().length > 0 && (width <= 0 || height <= 0)) return null;
    if (height > 0) {
      positiveHeightLines++;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + width > maxX) maxX = x + width;
      if (y + height > maxY) maxY = y + height;
    }
  }

  if (positiveHeightLines === 0 || !finite(minX, minY, maxX, maxY) || maxY <= minY) return null;

  const expectedNonWs = expected.replace(/\s+/g, "");
  const drawnNonWs = lines.map((line) => line.text).join("").replace(/\s+/g, "");
  if (expectedNonWs.length > 0) {
    if (drawnNonWs !== expectedNonWs) return null;
    if (maxX <= minX) return null;
  } else {
    const drawnChars = lines.reduce((sum, line) => sum + line.text.length, 0);
    const breaks = expected.split("\n").length - 1;
    if (drawnChars + breaks < expected.length) return null;
  }

  return { lineCount: lines.length, minX, minY, maxX, maxY };
}

export type ViewportClip = {
  rect: LayoutRect | null | undefined;
  /** `"both"` checks horizontal and vertical bounds; `"horizontal"` checks horizontal clipping only (e.g. vertical Scroll). */
  axes?: "both" | "horizontal";
};

/**
 * Confirms that the measured `<Text>` element has positive size, lies visibly inside its container
 * (and optional enclosing viewport/clip container) without vertical/horizontal clipping, and is
 * large enough to show every laid-out line. Container size alone NEVER passes this check.
 */
export function verifyVisibleRect(
  container: LayoutRect | null | undefined,
  textBox: LayoutRect | null | undefined,
  metrics: TextLayoutMetrics,
  tolerance = VISIBLE_RECT_TOLERANCE,
  viewport?: ViewportClip,
): boolean {
  if (!container || !textBox) return false;
  if (!finite(metrics.minX, metrics.minY, metrics.maxX, metrics.maxY)) return false;
  const cx = container.pagePosition.x;
  const cy = container.pagePosition.y;
  const cw = container.bounds.size.width;
  const ch = container.bounds.size.height;
  const tx = textBox.pagePosition.x;
  const ty = textBox.pagePosition.y;
  const tw = textBox.bounds.size.width;
  const th = textBox.bounds.size.height;
  if (!finite(cx, cy, cw, ch, tx, ty, tw, th)) return false;
  if (cw <= 0 || ch <= 0 || tw <= 0 || th <= 0) return false;

  const overlapW = Math.min(cx + cw, tx + tw) - Math.max(cx, tx);
  const overlapH = Math.min(cy + ch, ty + th) - Math.max(cy, ty);
  if (overlapW <= 0 || overlapH <= 0) return false;

  if (tx < cx - tolerance || tx + tw > cx + cw + tolerance) return false;
  if (ty < cy - tolerance || ty + th > cy + ch + tolerance) return false;

  // Reject lines starting outside the left/top edge or overflowing horizontally/vertically.
  if (metrics.minX < -tolerance || metrics.minY < -tolerance) return false;
  if (tw + tolerance < metrics.maxX || cw + tolerance < metrics.maxX) return false;
  if (th + tolerance < metrics.maxY || ch + tolerance < metrics.maxY) return false;

  if (viewport !== undefined) {
    const vp = viewport.rect;
    if (!vp) return false;
    const vx = vp.pagePosition.x;
    const vy = vp.pagePosition.y;
    const vw = vp.bounds.size.width;
    const vh = vp.bounds.size.height;
    if (!finite(vx, vy, vw, vh) || vw <= 0 || vh <= 0) return false;
    const vOverlapW = Math.min(vx + vw, tx + tw) - Math.max(vx, tx);
    if (vOverlapW <= 0) return false;
    if (tx < vx - tolerance || tx + tw > vx + vw + tolerance) return false;
    if (vw + tolerance < metrics.maxX) return false;
    if ((viewport.axes ?? "both") === "both") {
      const vOverlapH = Math.min(vy + vh, ty + th) - Math.max(vy, ty);
      if (vOverlapH <= 0) return false;
      if (ty < vy - tolerance || ty + th > vy + vh + tolerance) return false;
      if (vh + tolerance < metrics.maxY) return false;
    }
  }

  return true;
}

/**
 * Splits a command into small plain-text chunks (no Scroll) for fallback rendering when a single
 * `<Text>` fails layout or visibility verification. Preserves every character and empty line.
 */
export function splitFallbackChunks(text: string, maxChars = 160): FallbackChunk[] {
  const safeMax = Math.max(16, maxChars);
  const chunks: FallbackChunk[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0) {
      chunks.push({ text: "", blank: true });
      continue;
    }
    if (line.length <= safeMax) {
      chunks.push({ text: line, blank: false });
      continue;
    }
    let offset = 0;
    while (offset < line.length) {
      let end = Math.min(offset + safeMax, line.length);
      if (end < line.length) {
        const minBreak = Math.max(offset + 1, end - 32);
        const space = line.lastIndexOf(" ", end - 1);
        if (space >= minBreak) end = space + 1;
        // Never bisect a UTF-16 surrogate pair.
        const lastCode = line.charCodeAt(end - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff && end < line.length) end++;
      }
      chunks.push({ text: line.slice(offset, end), blank: false });
      offset = end;
    }
  }
  return chunks;
}

/** Test-only fault-injection hook for simulating blank, truncated, clipped, or unmeasurable native text layouts. */
export const commandRenderTest: {
  transformLines?: (info: { testID?: string; mode: "single" | "lines"; text: string; lines: readonly TextLine[] }) => readonly TextLine[];
  measure?: (info: { testID?: string; mode: "single" | "lines"; role: "container" | "text" | "viewport"; view: unknown }) => Promise<LayoutRect | null>;
  watchdogMs?: number;
} = {};
