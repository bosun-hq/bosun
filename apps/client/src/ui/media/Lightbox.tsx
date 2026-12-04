// The full-screen viewer (Desktop-Media 全屏查看 & Mobile): the images of one message, previous / next,
// zoom (double click, pinch, + / − / 0, Fit / 1:1 toggle), pan/drag when zoomed, swipe-down to close,
// copy image, save (explicit click only, sanitized), iOS Share sheet, and 引用到回复 where supported.
import { cleanup, effect, Image, keymap, platform, safeArea, signal, Text, untracked, View, windowSize } from "nsh";
import { Dialog } from "nsh/base";
import { titleBar } from "nsh/desktop";
import { localUrl } from "../../data/attachments";
import type { Store } from "../../store";
import { Glyph } from "../glyphs";
import { Icon } from "../kit";
import { ImageFill } from "./Images";
import { formatBytes, lightboxFooter, toggleZoom } from "./model";

const FG = "#f2efea";

function DarkButton(props: { label: string; testID: string; onPress: () => void; disabled?: boolean; children: import("nsh").JSX.Element; filled?: boolean }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={() => !props.disabled && props.onPress()}
      class="shrink-0 items-center justify-center rounded-full"
      classList={{
        "h-8 w-8": platform.desktop,
        "h-11 w-11": !platform.desktop,
        "opacity-30": !!props.disabled,
      }}
      style={{ backgroundColor: props.filled ? "rgba(255,255,255,.12)" : undefined }}
    >
      {props.children}
    </View>
  );
}

function DarkPill(props: { label: string; text: string; testID: string; onPress: () => void; disabled?: boolean }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={() => !props.disabled && props.onPress()}
      class="shrink-0 flex-row items-center justify-center rounded-full px-2.5"
      classList={{ "h-7": platform.desktop, "h-9": !platform.desktop, "opacity-40": !!props.disabled }}
      style={{ backgroundColor: "rgba(255,255,255,.12)" }}
    >
      <Text class="text-xs font-medium" style={{ color: FG }}>{props.text}</Text>
    </View>
  );
}

export function Lightbox(props: { store: Store }) {
  const s = props.store;
  const lb = () => s.lightbox()!;
  const image = () => lb().images[lb().index]!;
  const count = () => lb().images.length;

  // Local pan offset (kept outside `s.lightbox()` to preserve store contract and existing tests).
  const pan = signal({ x: 0, y: 0 });
  const feedback = signal("");
  const measured = signal<Readonly<Record<string, { width: number; height: number }>>>({});
  let feedbackTimer: ReturnType<typeof setTimeout> | undefined;

  const flash = (msg: string) => {
    feedback.set(msg);
    clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => feedback.set(""), 1800);
  };

  cleanup(() => clearTimeout(feedbackTimer));

  // Fallback dimension probe if an image ever arrives without decoded width/height (e.g. missing or placeholder 1x1).
  effect(() => {
    const img = image();
    const url = localUrl(img.local);
    if (!url || img.width > 1 || img.height > 1) return;
    if (untracked(measured)[img.id]) return;
    let cancelled = false;
    void Image.getSize(url).then((size) => {
      if (cancelled || !size || size.width <= 0 || size.height <= 0) return;
      measured.update((cur) => ({ ...cur, [img.id]: size }));
    }).catch(() => {});
    return () => { cancelled = true; };
  });

  const dims = () => {
    const img = image();
    if (img.width > 1 || img.height > 1) return { width: img.width, height: img.height };
    return measured()[img.id] ?? { width: Math.max(1, img.width || 1), height: Math.max(1, img.height || 1) };
  };

  // Reset pan whenever active image changes or zoom returns to <= 1.
  effect(() => {
    const _idx = lb().index;
    const z = lb().zoom;
    if (z <= 1) pan.set({ x: 0, y: 0 });
    void _idx;
  });

  const step = (delta: number) => {
    pan.set({ x: 0, y: 0 });
    s.stepLightbox(delta);
  };

  const topInset = () => (platform.desktop ? 0 : safeArea().top);
  const bottomInset = () => (platform.desktop ? 0 : safeArea().bottom);

  // Room for the image: the window less the header, the footer/toolbar, safe areas, and the side buttons.
  const room = () => ({
    width: Math.max(200, windowSize().width - (platform.desktop ? 2 * (16 + 32 + 16) : 32)),
    height: Math.max(150, windowSize().height - topInset() - bottomInset() - (platform.desktop ? 108 : 164)),
  });
  /** The image fitted into the room (never above its own size). */
  const fit = () => {
    const r = room();
    const { width: iw, height: ih } = dims();
    const k = Math.min(r.width / iw, r.height / ih, 1);
    return { width: Math.max(1, Math.round(iw * k)), height: Math.max(1, Math.round(ih * k)) };
  };
  /** 100 %: one image pixel per point, as Preview's actual size. */
  const natural = () => Math.max(1, dims().width) / Math.max(1, fit().width);

  const clampPan = (x: number, y: number) => {
    const z = lb().zoom;
    if (z <= 1) return { x: 0, y: 0 };
    const maxX = Math.max(80, Math.round((fit().width * z) / 2));
    const maxY = Math.max(80, Math.round((fit().height * z) / 2));
    return {
      x: Math.max(-maxX, Math.min(maxX, Math.round(x))),
      y: Math.max(-maxY, Math.min(maxY, Math.round(y))),
    };
  };

  const toggleFitActual = () => {
    const next = toggleZoom(lb().zoom, natural());
    if (next <= 1) pan.set({ x: 0, y: 0 });
    s.zoomLightbox(next);
  };

  let exporting = false;

  const copy = async () => {
    const ok = await s.copyImage(image(), lb().itemId);
    flash(ok ? "已复制图片" : "复制失败");
  };

  const share = async () => {
    if (exporting) return;
    exporting = true;
    try {
      const outcome = await s.shareImage(image(), lb().itemId);
      if (outcome === "shared") flash("已分享");
      else if (outcome === "share_failed" || outcome === "unavailable") flash("分享失败");
    } finally {
      exporting = false;
    }
  };

  const save = async () => {
    if (exporting) return;
    exporting = true;
    try {
      const outcome = await s.download(lb().itemId, image().id);
      if (outcome === "saved") flash("已保存");
      else if (outcome === "save_failed") flash("保存失败");
    } finally {
      exporting = false;
    }
  };

  keymap.bind({
    left: () => step(-1),
    right: () => step(1),
    plus: () => s.zoomLightbox(lb().zoom * 1.25),
    minus: () => s.zoomLightbox(lb().zoom / 1.25),
    "0": () => { pan.set({ x: 0, y: 0 }); s.zoomLightbox(1); },
  });

  const metaLine = () => {
    const d = dims();
    return [
      image().machine,
      d.width > 0 && d.height > 0 ? `${d.width}×${d.height}` : "",
      formatBytes(image().bytes),
    ].filter(Boolean).join(" · ");
  };

  const iconSize = platform.desktop ? 14 : 16;
  const actions = () => (
    <>
      <If when={!s.readOnly() && s.canCreateImageReference}>
        <View
          role="button"
          testID="lightbox-quote"
          accessibilityLabel="引用到回复"
          onPress={() => s.quoteImage(image())}
          class={`${platform.desktop ? "h-[30px] px-3.5" : "h-11 px-4"} shrink-0 flex-row items-center gap-1.5 rounded-full`}
          style={{ backgroundColor: "rgba(255,255,255,.12)" }}
        >
          <Glyph name="quote" size={14} color={FG} />
          <Text class="text-[13px] font-medium" style={{ color: FG }}>
            引用到回复
          </Text>
        </View>
      </If>
      <If when={platform.desktop}>
        <DarkButton label="缩小" testID="lightbox-zoom-out" onPress={() => s.zoomLightbox(lb().zoom / 1.25)}>
          <Text class="text-sm font-semibold" style={{ color: FG }}>−</Text>
        </DarkButton>
        <DarkPill
          testID="lightbox-fit-toggle"
          label={lb().zoom > 1.05 ? "适应窗口" : "原始大小 1:1"}
          text={lb().zoom > 1.05 ? "适应" : "1:1"}
          onPress={toggleFitActual}
        />
        <DarkButton label="放大" testID="lightbox-zoom-in" onPress={() => s.zoomLightbox(lb().zoom * 1.25)}>
          <Text class="text-sm font-semibold" style={{ color: FG }}>+</Text>
        </DarkButton>
      </If>
      <DarkButton label="复制图片" testID="lightbox-copy" filled={!platform.desktop} onPress={() => void copy()}>
        <Glyph name="copy" size={iconSize} color={FG} />
      </DarkButton>
      <If when={s.canShareImage}>
        <DarkButton label="分享" testID="lightbox-share" filled={!platform.desktop} onPress={() => void share()}>
          <Icon name="external" size={iconSize} color={FG} />
        </DarkButton>
      </If>
      <If when={s.canSaveBytes}>
        <DarkButton label="保存" testID="lightbox-download" filled={!platform.desktop} onPress={() => void save()}>
          <Icon name="download" size={iconSize} color={FG} />
        </DarkButton>
      </If>
    </>
  );

  return (
    <Dialog
      open
      testID="lightbox"
      animation="fade"
      accessibilityLabel={`查看图片 ${image().name}`}
      onOpenChange={(e) => !e.open && s.closeLightbox()}
      style={{ width: windowSize().width, height: windowSize().height, backgroundColor: "rgba(22,22,22,.94)" }}
    >
      {/* The window's traffic lights sit over the dialog's top left corner: start after them. */}
      <View
        class="min-h-12 flex-row items-center gap-1.5 pr-3"
        style={{ paddingLeft: titleBar().left > 0 ? titleBar().left + 12 : 16, paddingTop: topInset() }}
      >
        <View class={platform.desktop ? "min-w-0 flex-1 flex-row items-center gap-1.5" : "min-w-0 flex-1 py-1.5"}>
          <View class={platform.desktop ? "min-w-0 shrink flex-row items-center gap-1.5" : "flex-row items-center gap-1.5"}>
            <Text testID="lightbox-name" class="min-w-0 shrink truncate text-[13px] font-semibold" style={{ color: FG }}>
              {image().name}
            </Text>
            <If when={image().badge}>
              {(badge) => (
                <View testID="lightbox-badge" class="shrink-0 rounded-full px-2 py-0.5" style={{ backgroundColor: "rgba(255,255,255,.14)" }}>
                  <Text class="text-[11px] font-medium" style={{ color: FG }}>{badge()}</Text>
                </View>
              )}
            </If>
          </View>
          <Text testID="lightbox-meta" class={`min-w-0 truncate ${platform.desktop ? "shrink text-[13px]" : "text-xs"}`} style={{ color: FG, opacity: 0.65 }}>
            {metaLine()}
          </Text>
        </View>
        <If when={feedback()}>
          {(msg) => <Text testID="lightbox-feedback" class="shrink-0 text-xs" style={{ color: FG, opacity: 0.85 }}>{msg()}</Text>}
        </If>
        <If when={platform.desktop}>{actions()}</If>
        <DarkButton label="关闭" testID="lightbox-close" onPress={() => s.closeLightbox()}>
          <Icon name="x" size={12} color={FG} />
        </DarkButton>
      </View>
      <View
        class="flex-1 flex-row items-center justify-center gap-4 px-4 pb-3"
        onPanEnd={(e) => {
          if (e.cancelled) return;
          if (lb().zoom <= 1.01) {
            // Swipe down to close (mobile & trackpad); horizontal swipe to step prev/next.
            if (e.translation.y > 70 && Math.abs(e.translation.y) > Math.abs(e.translation.x)) {
              s.closeLightbox();
            } else if (Math.abs(e.translation.x) > 60 && Math.abs(e.translation.x) > Math.abs(e.translation.y)) {
              step(e.translation.x < 0 ? 1 : -1);
            }
          } else {
            pan.set(clampPan(pan().x + e.translation.x, pan().y + e.translation.y));
          }
        }}
      >
        <If when={platform.desktop || count() > 1}>
          <DarkButton label="上一张" testID="lightbox-prev" filled disabled={lb().index === 0} onPress={() => step(-1)}>
            <Icon name="chevronLeft" size={16} color={FG} />
          </DarkButton>
        </If>
        <View
          class="flex-1 items-center justify-center self-stretch overflow-hidden"
          onPinch={(e) => s.zoomLightbox(lb().zoom * (1 + e.delta))}
        >
          <View
            accessible
            testID="lightbox-image"
            accessibilityLabel={image().name}
            onPress={(e) => e.clickCount === 2 && toggleFitActual()}
            class="overflow-hidden rounded-lg"
            style={{
              width: fit().width,
              height: fit().height,
              transform: [{ translateX: pan().x }, { translateY: pan().y }, { scale: lb().zoom }],
            }}
          >
            <ImageFill image={image} height={fit().height} />
          </View>
        </View>
        <If when={platform.desktop || count() > 1}>
          <DarkButton label="下一张" testID="lightbox-next" filled disabled={lb().index >= count() - 1} onPress={() => step(1)}>
            <Icon name="chevronRight" size={16} color={FG} />
          </DarkButton>
        </If>
      </View>
      <View class="gap-1.5 px-4 pb-2" style={{ paddingBottom: Math.max(bottomInset(), 8) }}>
        <View class="min-h-9 flex-row items-center justify-center gap-3">
          <Text testID="lightbox-footer" class="text-xs" style={{ color: "rgba(242,239,234,.72)" }}>
            {lightboxFooter(lb().index, count(), lb().zoom)}
          </Text>
          <If when={!platform.desktop}>
            <DarkPill
              testID="lightbox-fit-toggle"
              label={lb().zoom > 1.05 ? "适应窗口" : "原始大小 1:1"}
              text={lb().zoom > 1.05 ? "适应" : "1:1"}
              onPress={toggleFitActual}
            />
          </If>
        </View>
        <If when={!platform.desktop}>
          <View class="flex-row items-center justify-center gap-3">{actions()}</View>
        </If>
      </View>
    </Dialog>
  );
}
