import { cleanup, effect, signal, Text, untracked, View, type ViewRef } from "nsh";
import { asGroup } from "../a11y";
import { layoutClamps } from "./approvalView";
import {
  commandRenderTest, FALLBACK_WATCHDOG_MS, type LayoutRect, MEASURE_TIMEOUT_MS,
  splitFallbackChunks, type TextLayoutMetrics, type TextLine, verifyTextLayout, verifyVisibleRect,
  type ViewportClip, VISIBLE_RECT_TOLERANCE,
} from "./commandRender";

export const UNVERIFIED_COMMAND_NOTICE = "未能确认完整内容已显示，已锁定批准（仍可拒绝）";

const measureView = (
  view: ViewRef | undefined,
  info: { testID?: string; mode: "single" | "lines"; role: "container" | "text" | "viewport" },
): Promise<LayoutRect | null> => {
  if (!view) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), MEASURE_TIMEOUT_MS);
    let promise: Promise<LayoutRect | null>;
    try {
      promise = commandRenderTest.measure ? commandRenderTest.measure({ ...info, view }) : view.measure();
    } catch {
      clearTimeout(timer);
      resolve(null);
      return;
    }
    void promise.then(
      (rect) => { clearTimeout(timer); resolve(rect); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
};

const readLines = (
  raw: readonly TextLine[],
  info: { testID?: string; mode: "single" | "lines"; text: string },
): readonly TextLine[] => commandRenderTest.transformLines ? commandRenderTest.transformLines({ ...info, lines: raw }) : raw;

/**
 * Renders an approval command (or exact bound action preview) with fail-closed visibility verification:
 * - Starts unverified (`onRendered(null)`).
 * - Requires BOTH full native text layout (`onTextLayout`) AND post-layout `measure()` confirming the
 *   `<Text>` lies inside visible bounds without clipping. Container box size alone never unlocks.
 * - If single-`<Text>` rendering fails layout/visibility verification (or stalls), automatically switches
 *   to a plain non-Scroll chunked line rendering and verifies every chunk.
 * - If even fallback rendering cannot confirm visibility, stays locked and displays an explicit notice.
 */
export function ApprovalCommand(props: {
  text: string;
  testID?: string;
  /** Called with `text` ONLY once complete visible rendering is verified; called with `null` whenever unverified/clamped/failed/reset. */
  onRendered?: (text: string | null, reason?: "failed" | "clamped" | "verifying") => void;
  /** Optional line clamp for collapsed preview of a short command; never unlocks when layout clamps past this count. */
  clampLines?: number;
  onClamp?: (clamped: boolean) => void;
  textClass?: string;
  class?: string;
  label?: string;
  /** Optional enclosing clip/viewport container to verify text is not clipped by an ancestor box or scroll viewport. */
  viewportRef?: () => ViewRef | undefined;
  /** Axes to enforce against `viewportRef` (default `"both"`; use `"horizontal"` inside vertically scrollable lists). */
  viewportAxes?: "both" | "horizontal";
}) {
  const mode = signal<"single" | "lines">("single");
  const status = signal<"verifying" | "verified" | "clamped" | "failed">("verifying");

  let generation = 0;
  let containerRef: ViewRef | undefined;
  let singleTextRef: ViewRef | undefined;
  let lastWidth: number | null = null;
  let lastSingle: { text: string; metrics: TextLayoutMetrics; textHeight: number } | null = null;
  let pendingSingle: { text: string; metrics: TextLayoutMetrics } | null = null;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const chunkRefs = new Map<number, ViewRef>();
  const chunkLast = new Map<number, { text: string; metrics: TextLayoutMetrics; textHeight: number }>();
  const chunkPending = new Map<number, { text: string; metrics: TextLayoutMetrics }>();
  const chunkVerified = new Set<number>();

  const clearWatchdog = () => {
    clearTimeout(watchdog);
    watchdog = undefined;
  };

  const lock = (reason: "failed" | "clamped" | "verifying" = "verifying") => {
    props.onRendered?.(null, reason);
  };

  const startWatchdog = (gen: number, expectedText: string, currentMode: "single" | "lines") => {
    clearWatchdog();
    const delay = commandRenderTest.watchdogMs ?? FALLBACK_WATCHDOG_MS;
    watchdog = setTimeout(() => {
      if (gen !== generation) return;
      const state = untracked(() => status());
      if (state === "verified" || state === "clamped") return;
      if (currentMode === "single") {
        enterFallback(expectedText);
      } else {
        status.set("failed");
        lock("failed");
      }
    }, delay);
  };

  const enterFallback = (expectedText: string) => {
    if (untracked(() => mode()) === "lines") {
      status.set("failed");
      lock("failed");
      return;
    }
    generation++;
    const gen = generation;
    pendingSingle = null;
    chunkRefs.clear();
    chunkLast.clear();
    chunkPending.clear();
    chunkVerified.clear();
    status.set("verifying");
    lock();
    mode.set("lines");
    startWatchdog(gen, expectedText, "lines");
  };

  let initialized = false;
  let prevText = "";
  let prevClamp: number | undefined;

  // Reset verification immediately whenever text or clampLines changes after initial mount.
  effect(() => {
    const text = props.text;
    const clamp = props.clampLines;
    if (!initialized) {
      initialized = true;
      prevText = text;
      prevClamp = clamp;
      untracked(() => {
        if (status() === "verifying") {
          lock();
          if (text) startWatchdog(generation, text, mode());
          else clearWatchdog();
        }
      });
      return;
    }
    if (text === prevText && clamp === prevClamp) return;
    prevText = text;
    prevClamp = clamp;
    generation++;
    const gen = generation;
    lastSingle = null;
    pendingSingle = null;
    lastWidth = null;
    chunkRefs.clear();
    chunkLast.clear();
    chunkPending.clear();
    chunkVerified.clear();
    untracked(() => {
      mode.set("single");
      status.set("verifying");
      lock();
      if (text) startWatchdog(gen, text, "single");
      else clearWatchdog();
    });
  });

  cleanup(() => {
    generation++;
    clearWatchdog();
    lock();
  });

  const measureViewport = async (currentMode: "single" | "lines"): Promise<ViewportClip | undefined> => {
    if (!props.viewportRef) return undefined;
    const rect = await measureView(props.viewportRef(), { testID: props.testID, mode: currentMode, role: "viewport" });
    return { rect, axes: props.viewportAxes ?? "both" };
  };

  const verifySingleMeasure = async (gen: number, expectedText: string, metrics: TextLayoutMetrics, requireSameHeight?: number) => {
    if (!containerRef || !singleTextRef || (props.viewportRef && !props.viewportRef())) {
      await Promise.resolve();
      if (gen !== generation) return;
    }
    const [containerRect, textRect, viewportClip] = await Promise.all([
      measureView(containerRef, { testID: props.testID, mode: "single", role: "container" }),
      measureView(singleTextRef, { testID: props.testID, mode: "single", role: "text" }),
      measureViewport("single"),
    ]);
    if (gen !== generation) return;
    if (requireSameHeight !== undefined) {
      if (!textRect || Math.abs(textRect.bounds.size.height - requireSameHeight) > VISIBLE_RECT_TOLERANCE) {
        // Width resize changed the wrapped line count; wait for fresh onTextLayout (or watchdog fallback).
        return;
      }
      if (!verifyVisibleRect(containerRect, textRect, metrics, undefined, viewportClip)) {
        // Cached pre-resize metrics do not fit the resized box yet; wait for fresh onTextLayout (or watchdog fallback).
        return;
      }
    } else if (!verifyVisibleRect(containerRect, textRect, metrics, undefined, viewportClip)) {
      pendingSingle = null;
      enterFallback(expectedText);
      return;
    }
    pendingSingle = null;
    lastSingle = { text: expectedText, metrics, textHeight: textRect!.bounds.size.height };
    clearWatchdog();
    status.set("verified");
    props.onRendered?.(expectedText);
  };

  const handleSingleTextLayout = (rawLines: readonly TextLine[]) => {
    const expectedText = props.text;
    const clamp = props.clampLines;
    if (!expectedText) {
      status.set("failed");
      lock("failed");
      return;
    }
    const lines = readLines(rawLines, { testID: props.testID, mode: "single", text: expectedText });
    const hasPositiveLine = lines.some((line) => line.bounds.size.width > 0 && line.bounds.size.height > 0);
    if (clamp !== undefined && hasPositiveLine && layoutClamps(lines, expectedText, clamp)) {
      clearWatchdog();
      lastSingle = null;
      pendingSingle = null;
      status.set("clamped");
      props.onClamp?.(true);
      lock("clamped");
      return;
    }
    if (clamp !== undefined) props.onClamp?.(false);

    const metrics = verifyTextLayout(lines, expectedText);
    if (!metrics) {
      pendingSingle = null;
      enterFallback(expectedText);
      return;
    }
    pendingSingle = { text: expectedText, metrics };
    generation++;
    const gen = generation;
    status.set("verifying");
    lock();
    startWatchdog(gen, expectedText, "single");
    void verifySingleMeasure(gen, expectedText, metrics);
  };

  const chunks = () => splitFallbackChunks(props.text);

  const verifyFallbackChunkMeasure = async (
    gen: number,
    expectedText: string,
    index: number,
    chunk: { text: string; blank: boolean },
    metrics: TextLayoutMetrics | null,
    requireSameHeight?: number,
  ) => {
    if (gen !== generation) return;
    if (!containerRef || !chunkRefs.get(index) || (props.viewportRef && !props.viewportRef())) {
      await Promise.resolve();
      if (gen !== generation) return;
    }
    const [containerRect, textRect, viewportClip] = await Promise.all([
      measureView(containerRef, { testID: props.testID, mode: "lines", role: "container" }),
      measureView(chunkRefs.get(index), { testID: props.testID, mode: "lines", role: "text" }),
      measureViewport("lines"),
    ]);
    if (gen !== generation) return;
    if (requireSameHeight !== undefined) {
      if (!textRect || Math.abs(textRect.bounds.size.height - requireSameHeight) > VISIBLE_RECT_TOLERANCE) {
        // Width resize changed this chunk's wrapped line count; wait for fresh onTextLayout (or watchdog failure).
        return;
      }
    }
    const effectiveMetrics = metrics ?? { lineCount: 1, minX: 0, minY: 0, maxX: 1, maxY: textRect?.bounds.size.height ?? 1 };
    if (!verifyVisibleRect(containerRect, textRect, effectiveMetrics, undefined, viewportClip)) {
      if (requireSameHeight !== undefined) {
        // Speculative cached re-check did not fit the resized box; wait for fresh onTextLayout (or watchdog failure).
        return;
      }
      chunkPending.delete(index);
      clearWatchdog();
      status.set("failed");
      lock("failed");
      return;
    }
    chunkPending.delete(index);
    if (!chunk.blank && metrics) {
      chunkLast.set(index, { text: chunk.text, metrics, textHeight: textRect!.bounds.size.height });
    }
    chunkVerified.add(index);
    const total = splitFallbackChunks(expectedText).length;
    if (chunkVerified.size >= total) {
      clearWatchdog();
      status.set("verified");
      props.onRendered?.(expectedText);
    }
  };

  const verifyFallbackChunk = async (gen: number, expectedText: string, index: number, chunk: { text: string; blank: boolean }, rawLines: readonly TextLine[]) => {
    if (gen !== generation) return;
    let metrics: TextLayoutMetrics | null = null;
    if (!chunk.blank) {
      const lines = readLines(rawLines, { testID: props.testID, mode: "lines", text: chunk.text });
      metrics = verifyTextLayout(lines, chunk.text);
      if (!metrics) {
        chunkPending.delete(index);
        chunkLast.delete(index);
        clearWatchdog();
        status.set("failed");
        lock("failed");
        return;
      }
      chunkPending.set(index, { text: chunk.text, metrics });
    }
    await verifyFallbackChunkMeasure(gen, expectedText, index, chunk, metrics);
  };

  const handleContainerLayout = (bounds: { size: { width: number; height: number } }) => {
    const width = bounds.size.width;
    if (lastWidth === null) {
      lastWidth = width;
      return;
    }
    if (Math.abs(width - lastWidth) <= 1) return;
    lastWidth = width;

    const expectedText = props.text;
    if (!expectedText) return;
    if (mode() === "single") {
      const prev = lastSingle;
      const pending = pendingSingle;
      generation++;
      const gen = generation;
      // Never reuse stale pre-resize metrics when line-clamping is active: narrowing can clamp past
      // clampLines at the exact same rendered height, so we must wait for fresh onTextLayout.
      if (props.clampLines !== undefined) {
        lastSingle = null;
        pendingSingle = null;
      }
      status.set("verifying");
      lock();
      startWatchdog(gen, expectedText, "single");
      if (props.clampLines === undefined) {
        if (pending && pending.text === expectedText) {
          const offset = prev && prev.text === expectedText ? Math.max(0, prev.textHeight - prev.metrics.maxY) : 0;
          void verifySingleMeasure(gen, expectedText, pending.metrics, pending.metrics.maxY + offset);
        } else if (prev && prev.text === expectedText) {
          // Re-verify immediately if line breaks did not change (short unclamped command on resize).
          void verifySingleMeasure(gen, expectedText, prev.metrics, prev.textHeight);
        }
      }
      return;
    }
    // Fallback mode width changed: re-verify every chunk against the new container/viewport bounds.
    // Unchanged chunks (which do not re-fire onTextLayout when their line wrapping stays identical)
    // can re-verify immediately via fresh measure() only if their height is unchanged and their
    // metrics fit inside the resized container/viewport; any chunk whose wrapping changed waits for
    // fresh onTextLayout (or fails closed via watchdog).
    generation++;
    const gen = generation;
    chunkVerified.clear();
    status.set("verifying");
    lock();
    startWatchdog(gen, expectedText, "lines");
    const list = splitFallbackChunks(expectedText);
    list.forEach((chunk, index) => {
      if (chunk.blank) {
        void verifyFallbackChunkMeasure(gen, expectedText, index, chunk, null);
        return;
      }
      const pending = chunkPending.get(index);
      const prev = chunkLast.get(index);
      if (pending && pending.text === chunk.text) {
        const offset = prev && prev.text === chunk.text ? Math.max(0, prev.textHeight - prev.metrics.maxY) : 0;
        void verifyFallbackChunkMeasure(gen, expectedText, index, chunk, pending.metrics, pending.metrics.maxY + offset);
      } else if (prev && prev.text === chunk.text) {
        void verifyFallbackChunkMeasure(gen, expectedText, index, chunk, prev.metrics, prev.textHeight);
      }
    });
  };

  const baseTextClass = () => props.textClass ?? "select-text font-mono text-[13px] leading-[18px] text-title";
  const singleTextClass = () => props.clampLines === 6 ? `line-clamp-6 ${baseTextClass()}` : props.clampLines === 3 ? `line-clamp-3 ${baseTextClass()}` : baseTextClass();

  return (
    <View
      {...asGroup}
      ref={(ref) => { containerRef = ref ?? undefined; }}
      testID={props.testID}
      accessibilityLabel={props.label ?? "完整命令"}
      class={props.class ?? "min-w-0"}
      onLayout={({ bounds }) => handleContainerLayout(bounds)}
    >
      <If when={mode() === "single"} else={
        <View testID={props.testID ? `${props.testID}:fallback` : undefined} class="min-w-0">
          <Each of={chunks()} key="index">
            {(chunk, index) => (
              <Text
                ref={(ref) => { if (ref) chunkRefs.set(index(), ref); else chunkRefs.delete(index()); }}
                accessible
                accessibilityLabel={chunk().blank ? " " : chunk().text}
                class={baseTextClass()}
                onLayout={chunk().blank ? () => void verifyFallbackChunk(generation, props.text, index(), chunk(), []) : undefined}
                onTextLayout={chunk().blank ? undefined : (e) => void verifyFallbackChunk(generation, props.text, index(), chunk(), e.lines)}
              >
                {chunk().blank ? " " : chunk().text}
              </Text>
            )}
          </Each>
        </View>
      }>
        <Text
          ref={(ref) => { singleTextRef = ref ?? undefined; }}
          accessible
          accessibilityLabel={props.text}
          class={singleTextClass()}
          onTextLayout={(e) => handleSingleTextLayout(e.lines)}
        >
          {props.text}
        </Text>
      </If>
      <If when={status() === "failed"}>
        <Text testID={props.testID ? `${props.testID}:unverified` : undefined} class="pt-1 text-xs text-warning-fg">
          {UNVERIFIED_COMMAND_NOTICE}
        </Text>
      </If>
    </View>
  );
}
