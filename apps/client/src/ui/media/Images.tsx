// Images in messages (Desktop-Media): the user's (one at its ratio, two side by side, a grid with
// "+N") and the agent's, which stay on its machine: loaded, loading (blurred), machine offline,
// missing. Rows are recycled: everything reads the item through accessors.
import { Canvas, colorScheme, Image, signal, Text, token, View } from "nsh";
import { localUrl } from "../../data/attachments";
import type { ImageRef } from "../../data/types";
import type { Store } from "../../store";
import { Glyph } from "../glyphs";
import { Icon, ink } from "../kit";
import { measured } from "../measure";
import { fitSize, GRID, imageLayout, PAIR } from "./model";

// Bar color of each mock screenshot background (the board's three).
const MOCK_BARS: Record<string, string> = { "#f3efe9": "#e7dfd4", "#eef3f9": "#dbe6f3", "#f4eef0": "#e9dde2" };

/** The fake source's stand-in for a screenshot: a page with a sidebar, two lines and a button,
 * drawn as the board draws it; sizes follow the box. */
export function MockShot(props: { tint?: string; accent?: string; height: number; blur?: boolean }) {
  const h = () => props.height;
  const bar = () => MOCK_BARS[props.tint ?? ""] ?? "#e7dfd4";
  return (
    <View
      class="h-full w-full"
      style={{
        backgroundColor: props.tint ?? "#f3efe9",
        padding: Math.round(h() * 0.07),
        gap: Math.max(4, Math.round(h() * 0.035)),
        filter: props.blur ? "blur(8px)" : undefined,
        transform: props.blur ? [{ scale: 1.06 }] : undefined,
      }}
    >
      <View style={{ height: Math.max(9, Math.round(h() * 0.08)), width: "46%", borderRadius: 4, backgroundColor: bar() }} />
      <View class="flex-1 flex-row rounded-md bg-surface p-1.5" style={{ gap: 6, boxShadow: "0 0 0 1px rgba(0,0,0,.04)" }}>
        <View style={{ width: "28%", borderRadius: 4, backgroundColor: bar() }} />
        <View class="flex-1" style={{ gap: 5 }}>
          <View style={{ height: 6, width: "70%", borderRadius: 3, backgroundColor: bar() }} />
          <View style={{ height: 6, width: "50%", borderRadius: 3, backgroundColor: bar() }} />
          <View style={{ height: 14, width: "30%", borderRadius: 4, backgroundColor: props.accent ?? "#d9a441", opacity: 0.8 }} />
        </View>
      </View>
    </View>
  );
}

/** The image itself, filling its box: only the client's own verified bytes (`localUrl`), never a
 * URL from the message; without them the fake's mock, or an empty box. */
export function ImageFill(props: { image: () => ImageRef; height: number; blur?: boolean; testID?: string }) {
  return (
    <If
      when={localUrl(props.image().local)}
      else={
        <If when={props.image().tint} else={<View testID={props.testID ? `${props.testID}:empty` : undefined} class="h-full w-full bg-fill" />}>
          <MockShot tint={props.image().tint} accent={props.image().accent} height={props.height} blur={props.blur} />
        </If>
      }
    >
      {(url) => <Image testID={props.testID ? `${props.testID}:local` : undefined} src={url()} blurRadius={props.blur ? 8 : undefined} class="h-full w-full" style={{ objectFit: "cover" }} />}
    </If>
  );
}

/** `.img`: a 12pt-rounded box on `--fill`, its content clipped. */
function Figure(props: { width: number; height: number; label: string; testID?: string; onPress?: () => void; children: import("nsh").JSX.Element }) {
  return (
    <View
      testID={props.testID}
      role={props.onPress ? "button" : "image"}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class="overflow-hidden rounded-xl bg-fill"
      style={{ width: props.width, height: props.height, flexShrink: 0 }}
    >
      {props.children}
    </View>
  );
}

/** The user's images: one at its aspect ratio (≤ 320), two at 180 × 130, else a 3-column grid of
 * five tiles at most, the fifth saying "+N". A press opens the lightbox there. */
export function MessageImages(props: { itemId: () => string; images: () => ImageRef[]; store: Store }) {
  const layout = () => imageLayout(props.images().length, props.images()[0]);
  const open = (i: number) => props.store.openLightbox(props.itemId(), props.images(), i);
  const avail = signal(0);
  const pairBox = () => {
    const full = PAIR.width * 2 + PAIR.gap;
    const w = avail() > 0 && avail() < full ? Math.max(80, Math.floor((avail() - PAIR.gap) / 2)) : PAIR.width;
    return { width: w, height: Math.max(60, Math.round(PAIR.height * (w / PAIR.width))) };
  };
  const gridTile = () => {
    const full = GRID.size * GRID.columns + GRID.gap * (GRID.columns - 1);
    return avail() > 0 && avail() < full
      ? Math.max(64, Math.floor((avail() - GRID.gap * (GRID.columns - 1)) / GRID.columns))
      : GRID.size;
  };
  return (
    <View testID={`images:${props.itemId()}`} class="w-full max-w-full" onLayout={({ bounds }) => avail.set(bounds.size.width)}>
      <If when={layout().kind === "single" ? (layout() as { width: number; height: number }) : null}>
        {(box) => {
          const w = () => (avail() > 0 ? Math.min(box().width, avail()) : box().width);
          const h = () => Math.max(48, Math.round(box().height * (w() / Math.max(1, box().width))));
          return (
            <Figure testID={`image:${props.images()[0]!.id}`} label={props.images()[0]!.name} width={w()} height={h()} onPress={() => open(0)}>
              <ImageFill image={() => props.images()[0]!} height={h()} />
            </Figure>
          );
        }}
      </If>
      <If when={layout().kind === "pair"}>
        <View ref={measured(`desk:media-pair:${props.itemId()}`)} class="max-w-full flex-row flex-wrap" style={{ gap: PAIR.gap }}>
          <Each of={props.images()} key={(im) => im.id}>
            {(im, i) => (
              <Figure testID={`image:${im().id}`} label={im().name} width={pairBox().width} height={pairBox().height} onPress={() => open(i())}>
                <ImageFill image={im} height={pairBox().height} />
              </Figure>
            )}
          </Each>
        </View>
      </If>
      <If when={layout().kind === "grid" ? (layout() as { tiles: number; more: number }) : null}>
        {(grid) => (
          <View ref={measured(`desk:media-grid:${props.itemId()}`)} class="max-w-full flex-row flex-wrap" style={{ gap: GRID.gap, width: gridTile() * GRID.columns + GRID.gap * (GRID.columns - 1) }}>
            <Each of={props.images().slice(0, grid().tiles)} key={(im) => im.id}>
              {(im, i) => (
                <Figure
                  testID={`image:${im().id}`}
                  label={i() === grid().tiles - 1 && grid().more > 0 ? `还有 ${grid().more} 张` : im().name}
                  width={gridTile()}
                  height={gridTile()}
                  onPress={() => open(i())}
                >
                  <ImageFill image={im} height={gridTile()} />
                  <If when={i() === grid().tiles - 1 && grid().more > 0}>
                    <View
                      testID={`images-more-overlay:${props.itemId()}`}
                      class="absolute inset-0 items-center justify-center"
                      style={{ backgroundColor: colorScheme() === "dark" ? "rgba(26,25,24,.78)" : "rgba(251,250,249,.78)" }}
                    >
                      <Text testID={`images-more:${props.itemId()}`} class="text-[18px] font-semibold text-title">{`+${grid().more}`}</Text>
                    </View>
                  </If>
                </Figure>
              )}
            </Each>
          </View>
        )}
      </If>
    </View>
  );
}

/** A 34pt ring, its arc a share of the way round (loading). */
function Ring(props: { share: number }) {
  return (
    <Canvas
      style={{ width: 34, height: 34 }}
      draw={(cx) => {
        cx.lineWidth = 3;
        cx.strokeStyle = token("border");
        cx.beginPath();
        cx.arc(17, 17, 15, 0, Math.PI * 2);
        cx.stroke();
        cx.strokeStyle = token("title");
        cx.lineCap = "round";
        cx.beginPath();
        cx.arc(17, 17, 15, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * props.share);
        cx.stroke();
      }}
    />
  );
}

const AGENT_MAX = 300;
const STATE_BOX = { width: 200, height: 128 } as const;

/** One image an agent made: loaded with its machine badge, or a state box. */
function AgentImage(props: { image: () => ImageRef; itemId: () => string; store: Store; onOpen: () => void }) {
  const st = () => props.image().state ?? "loaded";
  const machine = () => props.image().machine ?? "那台机器";
  const box = () => (st() === "loaded" ? fitSize(props.image().width, props.image().height, AGENT_MAX) : STATE_BOX);
  const center = "absolute inset-0 items-center justify-center gap-1.5 p-2.5";
  return (
    <View
      ref={measured(`desk:agent-img:${props.image().id}`)}
      testID={`agent-image:${props.image().id}`}
      accessibilityLabel={`${props.image().name}，${st() === "loaded" ? "已加载" : st() === "loading" ? "加载中" : st() === "offline" ? "机器离线" : "文件不存在"}`}
      role={st() === "loaded" ? "button" : "image"}
      onPress={st() === "loaded" ? props.onOpen : undefined}
      class={`overflow-hidden rounded-xl ${st() === "offline" || st() === "missing" ? "border border-hairline bg-fill-weak" : "bg-fill"}`}
      style={{ width: box().width, maxWidth: "100%", height: box().height, flexShrink: 0 }}
    >
      <If when={st() === "loaded" || st() === "loading"}>
        <ImageFill image={props.image} height={box().height} blur={st() === "loading"} />
      </If>
      <If when={st() === "loaded"}>
        <View class="absolute bottom-2 left-2 right-2 flex-row items-center">
          <View ref={measured(`desk:agent-badge:${props.image().id}`)} class="h-[22px] max-w-full flex-row items-center gap-1 rounded-full px-2" style={{ backgroundColor: "rgba(0,0,0,.62)" }}>
            <View class="shrink-0"><Icon name="lock" size={12} color="#ffffff" /></View>
            <Text class="min-w-0 shrink truncate text-[11px] text-white">{`${machine()} · ${props.image().width}×${props.image().height}`}</Text>
          </View>
        </View>
      </If>
      <If when={st() === "loading"}>
        <View class={center} style={{ backgroundColor: colorScheme() === "dark" ? "rgba(26,25,24,.58)" : "rgba(251,250,249,.58)" }}>
          <Ring share={0.35} />
          <Text class="text-center text-xs text-title">{`正在从 ${machine()} 取图…`}</Text>
        </View>
      </If>
      <If when={st() === "offline"}>
        <View class={center}>
          <Glyph name="wifiOff" size={18} color={ink.description} />
          <Text class="text-center text-xs text-subtitle">{`${machine()} 离线，上线后自动加载`}</Text>
        </View>
      </If>
      <If when={st() === "missing"}>
        <View class={center}>
          <Glyph name="imageOff" size={18} color={ink.description} />
          <Text class="text-center text-xs text-subtitle">文件已被删除或移动</Text>
          <If when={props.store.canFetchFile}>
            <View
              role="button"
              testID={`refetch:${props.image().id}`}
              accessibilityLabel="重新请求"
              onPress={() => void props.store.fetchFile(props.itemId(), props.image().id)}
              class="h-6 flex-row items-center gap-1.5 rounded-full bg-fill px-2 active:bg-fill-medium"
            >
              <Glyph name="refresh" size={14} />
              <Text class="text-[11px] font-medium text-title">重新请求</Text>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

/** The images an agent made, in a row; the loaded ones open in the lightbox. */
export function AgentImages(props: { itemId: () => string; images: () => ImageRef[]; store: Store }) {
  const loaded = () => props.images().filter((i) => (i.state ?? "loaded") === "loaded");
  return (
    <View class="flex-row flex-wrap items-end" style={{ gap: 12 }}>
      <Each of={props.images()} key={(im) => im.id}>
        {(im) => (
          <AgentImage
            image={im}
            itemId={props.itemId}
            store={props.store}
            onOpen={() => props.store.openLightbox(props.itemId(), loaded(), Math.max(0, loaded().findIndex((x) => x.id === im().id)))}
          />
        )}
      </Each>
    </View>
  );
}
