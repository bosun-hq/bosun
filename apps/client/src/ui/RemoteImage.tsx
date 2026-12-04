// A Markdown image in a message (#578). Nothing is requested until a person presses it, and only an image the app may reach has a
// button at all: the app's `capabilities.network.hosts` (nsh.json) takes exact hosts and no wildcards, so for every other host the chip
// is not pressable and says so (此主机未获准访问). For a granted host the chip names the host the request goes to (as `URL` reads it,
// punycode included; a login in the address or an address that can be read two ways is not loaded at all), and a press loads THAT image
// only (http and https; a `data:` URL, a relative path or any other scheme stays an inert chip with its reason). While the reply is
// streaming it cannot be pressed. What was loaded, is loading or failed is kept per (message scope, source), so a row that leaves the
// virtual list and comes back shows the image again without a second press; a failure can be retried. The loaded image sits in a box
// of fixed height (the box is there while it loads too), so the moment it arrives moves nothing. Images a message really carries are
// attachments the client decrypted and checked (src/data/attachments.ts), not these. Real remote images therefore need a grant per host
// in nsh.json or a machine-side proxy (docs/packaging.md).
import { Image, signal, Text, token, View } from "nsh";
import type { TextViewImage } from "nsh/base";
import type { Store } from "../store";
import { Glyph } from "./glyphs";
import { ink, Spinner } from "./kit";
import { countMake } from "./makes";
import { ProjectInlineImage } from "./media/ResourceImages";
import { parseWebUrl } from "./web-url";

/** Where an image link points, for the chip: the host as `URL` reads it, or the kind of reference. */
export function imageHost(src: string): string {
  const text = src.trim();
  if (/^data:/i.test(text)) return "内嵌数据";
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) return "相对路径";
  if (/[\u0000- \u007f\\]/.test(text)) return "无法确认的地址";
  try {
    return new URL(text).host || "无法确认的地址";
  } catch {
    return "无法确认的地址";
  }
}

type State = "loading" | "loaded" | "failed" | "denied";
const MAX_REMEMBERED = 300;
const states = signal<ReadonlyMap<string, State>>(new Map());
const keyOf = (scope: string, src: string) => `${scope}\n${src}`;

function remember(key: string, state: State) {
  const next = new Map(states());
  next.delete(key);
  next.set(key, state);
  for (const [oldest] of next) {
    if (next.size <= MAX_REMEMBERED) break;
    next.delete(oldest);
  }
  states.set(next);
}

/** The box a loaded or loading image sits in: the height is fixed. */
export const IMAGE_BOX_HEIGHT = 200;

function Chip(props: { alt: string; label: string; detail: string; testID: string; onPress?: () => void; disabled?: boolean }) {
  const pressable = () => !!props.onPress;
  return (
    <View
      role={pressable() ? "button" : undefined}
      accessible
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={pressable() ? { disabled: !!props.disabled } : undefined}
      onPress={props.onPress}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
      class="min-h-[26px] max-w-full flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5 self-start rounded-2xl bg-fill-weak px-2.5 py-1"
      classList={{ "hover:bg-fill active:bg-fill-medium": pressable() }}
    >
      <View class="shrink-0"><Glyph name="image" size={13} color={ink.description} /></View>
      <Text class="min-w-0 shrink text-xs text-subtitle line-clamp-1">{props.alt}</Text>
      <Text class="min-w-0 shrink text-xs text-description">{props.detail}</Text>
    </View>
  );
}

/** A Markdown image that is never loaded: what it shows and why. */
export function InertImage(props: { image: TextViewImage; why?: string }) {
  const alt = props.image.alt || "图片";
  const detail = props.why ?? `${imageHost(props.image.src)} · 未加载`;
  return <Chip testID="inert-image" alt={alt} detail={`· ${detail}`} label={`图片未加载：${props.image.alt || "无说明"}，${detail}`} />;
}

/** `renderImage` of message Markdown: project images load via §5.6 `fs.readBlob` when a live store is attached;
 * `http(s)` images keep the click-to-load rule (granted host only); everything else stays an inert chip. */
export function MessageImage(props: { image: TextViewImage; scope: () => string; streaming: () => boolean; store?: Store; baseDir?: () => string | undefined }) {
  const web = parseWebUrl(props.image.src);
  if (!web.ok) {
    if (web.reason === "login") return <InertImage image={props.image} why="含登录信息的地址不加载" />;
    if (web.reason === "invalid") return <InertImage image={props.image} why="无法确认的地址，不加载" />;
    if (props.store?.source.readProjectBlob && !/^data:/i.test(props.image.src.trim())) {
      return (
        <ProjectInlineImage
          store={props.store}
          src={props.image.src}
          alt={props.image.alt ?? ""}
          scope={props.scope}
          streaming={props.streaming}
          baseDir={props.baseDir}
        />
      );
    }
    return <InertImage image={props.image} />;
  }
  const { href, host } = web;
  const alt = props.image.alt || "图片";
  const note = web.secure ? "" : " · 未加密";
  if (!web.granted) {
    return <InertImage image={props.image} why={`此主机未获准访问（${host}）${note}`} />;
  }
  countMake(`image:${props.scope()}:${href}`);
  const key = () => keyOf(props.scope(), href);
  const state = () => states().get(key());
  const press = () => {
    if (props.streaming() || state() === "loading" || state() === "loaded" || state() === "denied") return;
    remember(key(), "loading");
  };
  const showing = () => state() === "loading" || state() === "loaded";
  return (
    <If
      when={showing()}
      else={
        <Chip
          testID={state() ? "remote-image-failed" : "inert-image"}
          alt={alt}
          onPress={state() === "denied" ? undefined : press}
          disabled={props.streaming()}
          label={state() === "failed" ? `${alt}，加载失败，点击重试`
            : state() === "denied" ? `${alt}，此主机未获准访问（${host}）`
            : `${alt}，点击加载，将向 ${host} 发起请求${web.secure ? "" : "，未加密"}`}
          detail={state() === "failed" ? "· 加载失败，点击重试"
            : state() === "denied" ? `· 此主机未获准访问（${host}）`
            : `· 点击加载，将向 ${host} 发起请求${note}`}
        />
      }
    >
      <View
        testID="remote-image"
        accessibilityLabel={`图片：${alt}，来自 ${host}`}
        class="w-full max-w-[480px] items-center justify-center self-start overflow-hidden rounded-lg border border-hairline bg-fill-weak"
        style={{ height: IMAGE_BOX_HEIGHT }}
      >
        <Image
          src={href}
          accessibilityLabel={alt}
          class="absolute left-0 top-0 h-full w-full"
          style={{ objectFit: "contain" }}
          onLoad={() => remember(key(), "loaded")}
          onError={(event) => remember(key(), event.code === "ERR_ACCESS_DENIED" ? "denied" : "failed")}
        />
        <If when={state() === "loading"}>
          <Spinner size={18} />
        </If>
      </View>
    </If>
  );
}
