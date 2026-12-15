// Unified cross-machine / cross-device image components (P2.6-C):
// 1. ProjectInlineImage: renders local/project Markdown images (`![](rel)`, in-project abs, `file://`,
//    standalone image links) via §5.6 `fs.readBlob` with fixed aspect-ratio box (0 layout jump),
//    12-per-message auto-load cap, viewport-unmount abort cancellation, max-2 per-machine queueing,
//    offline cache fallback + auto-retry on reconnect, and clean denial chips (never broken images).
// 2. TimelineAttachmentThumbnails: renders fixed-version attachment thumbnails for user messages,
//    assistant messages, and Claude/Codex tool-result images across all devices.
import { cleanup, computed, effect, Image, signal, Text, token, untracked, View } from "nsh";
import { localUrl } from "../../data/attachments";
import { resolveProjectImagePath } from "../../data/media-safety";
import type { ResourceLoadState } from "../../data/resource-preview";
import type { Attachment, ImageRef } from "../../data/types";
import type { Store } from "../../store";
import { Glyph } from "../glyphs";
import { Button, Icon, ink, Spinner } from "../kit";
import { fitSize, formatBytes } from "./model";

export const INLINE_IMAGE_HEIGHT = 200;
const THUMB_MAX = 260;
/** A generated image is shown large: it is the answer, not a thumbnail. */
export const LARGE_IMAGE_MAX = 480;

/**
 * Render state stored in component signals: strips the raw `bytes` Uint8Array from `ready` states
 * so mounted image tiles never retain a 3rd in-RAM copy alongside the encrypted preview cache and live ObjectURL.
 */
export type ReadyImageViewState = Omit<Extract<ResourceLoadState, { phase: "ready" }>, "bytes"> & { byteLength: number };
export type ImageViewState = Exclude<ResourceLoadState, { phase: "ready" }> | ReadyImageViewState;

export function toImageViewState(next: ResourceLoadState): ImageViewState {
  if (next.phase !== "ready") return next;
  const { bytes, ...rest } = next;
  return { ...rest, byteLength: bytes.length };
}

export function isRasterAttachment(a: Attachment): boolean {
  if (a.unsupportedStorage) return true;
  if (!a.attachmentId) return false;
  if (a.mime) return /^image\/(?:png|jpeg|gif|webp)$/.test(a.mime);
  return /\.(?:png|jpe?g|gif|webp)$/i.test(a.name);
}

/** Inline project image inside assistant/user Markdown (loaded strictly via §5.6 `fs.readBlob`). */
export function ProjectInlineImage(props: {
  store: Store;
  src: string;
  alt: string;
  scope: () => string;
  streaming: () => boolean;
  baseDir?: () => string | undefined;
}) {
  const s = props.store;
  const resolved = computed(() => resolveProjectImagePath(
    props.src,
    s.summary()?.location.path ?? "",
    { scratch: !!s.summary()?.location.scratch, ...(props.baseDir?.() && { baseDir: props.baseDir() }) },
  ));
  // Primitive key so summary() updates and machine presence heartbeats NEVER trigger re-fetch loops.
  const loadKey = computed(() => {
    const r = resolved();
    const tid = s.loadedId() ?? s.summary()?.id ?? "";
    const streamingNow = props.streaming();
    if (r.kind !== "project" || !tid || streamingNow) return "";
    return `${tid}\n${props.scope()}\n${r.relativePath}`;
  });

  // Denied path: never trigger any read, never show a broken image icon — show exact reason chip.
  const denied = () => {
    const r = resolved();
    return r.kind === "denied" ? r : null;
  };

  const state = signal<ImageViewState>({ phase: "idle" });
  const deferred = signal(false);
  const saveStatus = signal("");
  let activeAbort: AbortController | undefined;
  let unregisterOffline: (() => void) | undefined;
  let autoRetried = false;
  let lastLoadKey = "";

  const stop = () => {
    activeAbort?.abort();
    activeAbort = undefined;
    unregisterOffline?.();
    unregisterOffline = undefined;
  };

  const load = (forceRefresh = false, isAutoRetry = false) => {
    const r = resolved();
    const sum = s.summary();
    const tid = s.loadedId() ?? sum?.id ?? null;
    if (r.kind !== "project" || !tid || !sum) return;
    if (!isAutoRetry) autoRetried = false;
    stop();
    deferred.set(false);
    const controller = activeAbort = new AbortController();
    const machineId = sum.location.machineId;
    const machineName = s.machineLabel(machineId);
    const retryKey = `inline:${tid}:${props.scope()}:${r.relativePath}`;
    void s.resources.loadRasterImage(
      {
        kind: "project",
        threadId: tid,
        machineId,
        machineName,
        path: r.relativePath,
        name: r.name,
      },
      {
        signal: controller.signal,
        forceRefresh,
        onState: (next) => {
          if (!controller.signal.aborted) state.set(toImageViewState(next));
        },
      },
    ).then((finalState) => {
      if (controller.signal.aborted) return;
      state.set(toImageViewState(finalState));
      if (finalState.phase === "ready") {
        autoRetried = false;
      } else if (finalState.phase === "error" && finalState.autoRetryOnOnline && !autoRetried) {
        unregisterOffline = s.resources.registerOfflineRetry(
          machineId,
          retryKey,
          () => {
            autoRetried = true;
            load(false, true);
          },
        );
      }
    });
  };

  effect(() => {
    const key = loadKey();
    if (!key || key === lastLoadKey) return;
    lastLoadKey = key;
    autoRetried = false;
    untracked(() => {
      const r = resolved();
      if (r.kind !== "project") return;
      const allowed = s.resources.claimAutoLoad(props.scope(), `project:${r.relativePath}`);
      if (!allowed) {
        deferred.set(true);
        return;
      }
      load(false);
    });
  });

  cleanup(() => {
    stop();
    state.set({ phase: "idle" });
  });

  const openLightbox = () => {
    const cur = state();
    const r = resolved();
    if (cur.phase !== "ready" || !cur.local || r.kind !== "project") return;
    const img: ImageRef = {
      id: `project:${r.relativePath}`,
      name: cur.name,
      width: cur.width ?? 1,
      height: cur.height ?? 1,
      bytes: cur.byteLength,
      local: cur.local,
      machine: cur.machine,
      badge: cur.badge,
      projectPath: r.relativePath,
    };
    s.openLightbox(props.scope(), [img], 0);
  };

  let saving = false;
  const saveRaw = async () => {
    const cur = state();
    if (cur.phase !== "error" || !cur.rawBytes || !cur.name || saving) return;
    saving = true;
    saveStatus.set("正在保存…");
    try {
      const outcome = await s.saveBytes(cur.name, cur.rawBytes);
      saveStatus.set(outcome === "saved" ? "已保存" : outcome === "cancelled" ? "" : "保存失败");
    } finally {
      saving = false;
    }
  };

  return (
    <If
      when={!denied()}
      else={
        <View
          testID="project-image-denied"
          accessible
          accessibilityLabel={`${props.alt || "图片"}：${denied()!.message}`}
          class="min-h-[26px] max-w-full flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5 self-start rounded-2xl bg-fill-weak px-2.5 py-1"
        >
          <View class="shrink-0"><Glyph name="image" size={13} color={ink.description} /></View>
          <Text class="min-w-0 shrink text-xs text-subtitle line-clamp-1">{props.alt || "图片"}</Text>
          <Text class="min-w-0 shrink text-xs text-description">{`· ${denied()!.message}`}</Text>
        </View>
      }
    >
      <If
        when={!deferred()}
        else={
          <View
            role="button"
            accessible
            testID="project-image-deferred"
            accessibilityLabel={`点击加载图片 ${props.alt || (resolved().kind === "project" ? (resolved() as { name: string }).name : "")}`}
            onPress={() => load(false)}
            focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
            class="min-h-[34px] max-w-full flex-row items-center gap-2 self-start rounded-xl border border-hairline bg-fill-weak px-3 py-1.5 active:bg-fill"
          >
            <Glyph name="image" size={14} color={ink.description} />
            <Text class="min-w-0 shrink truncate text-xs text-subtitle">
              {props.alt || (resolved().kind === "project" ? (resolved() as { name: string }).name : "图片")}
            </Text>
            <Text class="shrink-0 text-xs text-description">· 点击加载</Text>
          </View>
        }
      >
        <View
          testID={`project-image:${resolved().kind === "project" ? (resolved() as { relativePath: string }).relativePath : "unknown"}`}
          class="relative w-full max-w-[440px] items-center justify-center self-start overflow-hidden rounded-xl border border-hairline bg-fill-weak"
          style={{ height: INLINE_IMAGE_HEIGHT }}
        >
          <If when={state().phase === "ready" ? (state() as ReadyImageViewState) : null}>
            {(ready) => (
              <View
                role="button"
                accessible
                testID="project-image-ready"
                accessibilityLabel={`${ready().name}${ready().badge ? `，${ready().badge}` : ""}`}
                onPress={openLightbox}
                class="h-full w-full items-center justify-center"
              >
                <If when={localUrl(ready().local)}>
                  {(url) => (
                    <Image
                      src={url()}
                      accessibilityLabel={ready().name}
                      class="h-full w-full"
                      style={{ objectFit: "contain" }}
                    />
                  )}
                </If>
                <If when={ready().badge}>
                  {(badge) => (
                    <View
                      testID="project-image-badge"
                      class="absolute bottom-2 left-2 flex-row items-center gap-1 rounded-full px-2 py-0.5"
                      style={{ backgroundColor: "rgba(0,0,0,.62)" }}
                    >
                      <Text class="text-[11px] text-white">{badge()}</Text>
                      <If when={ready().width && ready().height}>
                        <Text class="text-[11px] text-white" style={{ opacity: 0.75 }}>
                          {`· ${ready().width}×${ready().height}`}
                        </Text>
                      </If>
                    </View>
                  )}
                </If>
              </View>
            )}
          </If>
          <If when={state().phase === "queued" || state().phase === "loading" || state().phase === "idle"}>
            <View testID="project-image-loading" class="items-center justify-center gap-2 px-3">
              <Spinner size={18} />
              <Text class="text-xs text-description">
                {state().phase === "queued"
                  ? (state() as Extract<ResourceLoadState, { phase: "queued" }>).text
                  : state().phase === "loading"
                    ? (state() as Extract<ResourceLoadState, { phase: "loading" }>).text
                    : "准备读取…"}
              </Text>
            </View>
          </If>
          <If when={state().phase === "error" ? (state() as Extract<ResourceLoadState, { phase: "error" }>) : null}>
            {(err) => (
              <View testID="project-image-error" class="items-center justify-center gap-2 px-4">
                <Glyph name={err().code === "offline" ? "wifiOff" : "imageOff"} size={18} color={ink.description} />
                <Text class="text-center text-xs text-subtitle">{err().message}</Text>
                <View class="flex-row items-center gap-2">
                  <If when={err().retryable}>
                    <Button testID="project-image-retry" compact variant="secondary" label="重试" onPress={() => load(true)} />
                  </If>
                  <If when={err().saveable && err().rawBytes && s.canSaveBytes}>
                    <Button testID="project-image-save" compact variant="secondary" label={saveStatus() || "保存"} onPress={() => void saveRaw()} />
                  </If>
                </View>
              </View>
            )}
          </If>
        </View>
      </If>
    </If>
  );
}

/** One fixed-version image attachment thumbnail (survives source file edits/deletes on the writer machine). */
function AttachmentImageTile(props: {
  itemId: () => string;
  attachment: () => Attachment;
  store: Store;
  onReady: (id: string, img: ImageRef) => void;
  onOpen: (id: string) => void;
  large?: boolean;
}) {
  const s = props.store;
  const state = signal<ImageViewState>({ phase: "idle" });
  const deferred = signal(false);
  let activeAbort: AbortController | undefined;

  const box = () => {
    const cur = state();
    const w = cur.phase === "ready" && cur.width ? cur.width : (props.attachment().width ?? 240);
    const h = cur.phase === "ready" && cur.height ? cur.height : (props.attachment().height ?? 160);
    const fitted = fitSize(w, h, props.large ? LARGE_IMAGE_MAX : THUMB_MAX);
    return { width: Math.max(72, fitted.width), height: Math.max(54, fitted.height) };
  };

  const load = (forceRefresh = false) => {
    const a = props.attachment();
    const tid = s.loadedId() ?? s.summary()?.id;
    if (!tid) return;
    if (a.unsupportedStorage) {
      state.set({ phase: "error", code: "unsupported_storage", message: "需要更新 Bosun", retryable: false });
      return;
    }
    if (!a.attachmentId) return;
    activeAbort?.abort();
    deferred.set(false);
    const controller = activeAbort = new AbortController();
    const sum = s.summary();
    const machine = sum ? s.machine(sum.location.machineId)?.name : undefined;
    void s.resources.loadRasterImage(
      {
        kind: "attachment",
        threadId: tid,
        itemId: props.itemId(),
        attachmentId: a.attachmentId,
        name: a.name,
        mime: a.mime,
        bytes: a.bytes,
        width: a.width,
        height: a.height,
        machine,
        storageId: a.storageId,
        unsupportedStorage: a.unsupportedStorage,
      },
      {
        signal: controller.signal,
        forceRefresh,
        ...(props.large && { previewDeadlineMs: forceRefresh ? 30_000 : 12_000 }),
        onState: (next) => {
          if (!controller.signal.aborted) state.set(toImageViewState(next));
        },
      },
    ).then((finalState) => {
      if (controller.signal.aborted) return;
      state.set(toImageViewState(finalState));
      if (finalState.phase === "ready" && finalState.local && a.attachmentId) {
        props.onReady(a.attachmentId, {
          id: a.attachmentId,
          attachmentId: a.attachmentId,
          name: finalState.name,
          width: finalState.width ?? 1,
          height: finalState.height ?? 1,
          bytes: finalState.bytes.length,
          local: finalState.local,
          machine: finalState.machine,
        });
      }
    });
  };

  const loadKey = computed(() => {
    const a = props.attachment();
    const tid = s.loadedId() ?? s.summary()?.id ?? "";
    if (!tid) return "";
    return `${tid}\n${props.itemId()}\n${a.attachmentId ?? ""}\n${a.unsupportedStorage ? 1 : 0}`;
  });
  let lastLoadKey = "";

  effect(() => {
    const key = loadKey();
    if (!key || key === lastLoadKey) return;
    lastLoadKey = key;
    untracked(() => {
      const a = props.attachment();
      if (a.unsupportedStorage) {
        state.set({ phase: "error", code: "unsupported_storage", message: "需要更新 Bosun", retryable: false });
        return;
      }
      if (!a.attachmentId) return;
      if (!s.resources.claimAutoLoad(props.itemId(), `att:${a.attachmentId}`)) {
        deferred.set(true);
        return;
      }
      load(false);
    });
  });

  cleanup(() => {
    activeAbort?.abort();
    state.set({ phase: "idle" });
  });

  return (
    <If
      when={!deferred()}
      else={
        <View
          role="button"
          accessible
          testID={`att-thumb-deferred:${props.attachment().attachmentId ?? props.attachment().name}`}
          onPress={() => load(false)}
          class="min-h-[34px] flex-row items-center gap-2 rounded-xl border border-hairline bg-fill-weak px-3 py-1.5 active:bg-fill"
        >
          <Glyph name="image" size={14} color={ink.description} />
          <Text class="text-xs text-subtitle">{props.attachment().name}</Text>
          <Text class="text-xs text-description">· 点击加载</Text>
        </View>
      }
    >
      <View
        testID={`att-thumb:${props.attachment().attachmentId ?? props.attachment().name}`}
        class="relative overflow-hidden border border-hairline bg-fill-weak"
        classList={{ "rounded-xl": !props.large, "rounded-2xl": !!props.large }}
        style={{ width: box().width, height: box().height, maxWidth: "100%" }}
      >
        <If when={state().phase === "ready" ? (state() as ReadyImageViewState) : null}>
          {(ready) => (
            <View
              role="button"
              accessible
              testID={`att-thumb-ready:${props.attachment().attachmentId ?? props.attachment().name}`}
              accessibilityLabel={`${ready().name}，${formatBytes(ready().byteLength)}`}
              onPress={() => props.attachment().attachmentId && props.onOpen(props.attachment().attachmentId!)}
              class="h-full w-full"
            >
              <If when={localUrl(ready().local)}>
                {(url) => (
                  <Image src={url()} accessibilityLabel={ready().name} class="h-full w-full" style={{ objectFit: props.large ? "contain" : "cover" }} />
                )}
              </If>
            </View>
          )}
        </If>
        <If when={state().phase === "loading" || state().phase === "queued" || state().phase === "idle"}>
          <View class="h-full w-full items-center justify-center gap-1.5 p-2">
            <Spinner size={16} />
            <Text class="text-[11px] text-description">
              {state().phase === "loading"
                ? (state() as Extract<ResourceLoadState, { phase: "loading" }>).text
                : "读取中…"}
            </Text>
          </View>
        </If>
        <If when={state().phase === "error" ? (state() as Extract<ResourceLoadState, { phase: "error" }>) : null}>
          {(err) => (
            <View testID={`att-thumb-error:${props.attachment().attachmentId ?? props.attachment().name}`} class="h-full w-full items-center justify-center gap-1.5 p-2.5">
              <Icon name="alert" size={14} color={ink.description} />
              <Text class="text-center text-[11px] text-subtitle">{err().message}</Text>
              <If when={err().retryable}>
                <Button testID={`att-thumb-retry:${props.attachment().attachmentId ?? props.attachment().name}`} compact variant="secondary" label="重试" onPress={() => load(true)} />
              </If>
            </View>
          )}
        </If>
      </View>
    </If>
  );
}

/** Renders thumbnails for all raster image attachments on a user message, assistant message, or tool call. */
export function TimelineAttachmentThumbnails(props: {
  itemId: () => string;
  attachments: () => Attachment[];
  store: Store;
  right?: boolean;
  large?: boolean;
}) {
  const readyById = new Map<string, ImageRef>();
  cleanup(() => readyById.clear());
  const raster = () => props.attachments().filter(isRasterAttachment);
  const open = (id: string) => {
    const gallery = raster()
      .map((a) => (a.attachmentId ? readyById.get(a.attachmentId) : undefined))
      .filter((img): img is ImageRef => !!img);
    if (!gallery.length) return;
    const idx = Math.max(0, gallery.findIndex((img) => img.id === id));
    props.store.openLightbox(props.itemId(), gallery, idx);
  };
  return (
    <If when={props.store.source.readAttachment && raster().length > 0}>
      <View class={`flex-row flex-wrap gap-2 ${props.right ? "justify-end" : ""}`}>
        <Each of={raster()} key={(a) => a.attachmentId ?? a.name}>
          {(a) => (
            <AttachmentImageTile
              itemId={props.itemId}
              attachment={a}
              store={props.store}
              onReady={(id, img) => readyById.set(id, img)}
              onOpen={open}
              large={props.large}
            />
          )}
        </Each>
      </View>
    </If>
  );
}
