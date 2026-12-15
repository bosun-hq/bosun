// A generated image (Codex `imageGeneration`) as an image in the thread, like T3 Code and the Codex app: a large preview with a
// quiet caption under it. A compact status keeps the visible timeline usable while generation runs or no attachment is available.
// Attachment previews own their retry and lightbox. Details can be toggled without remounting or fetching the preview again.
import { cleanup, Picker, platform, signal, Text, View } from "nsh";
import { ATTACHMENT_MAX_IMAGE_BYTES } from "../../data/attachment-storage";
import { localFile } from "../../data/attachments";
import { validateRasterBytes } from "../../data/media-safety";
import { registerPreviewWipeHandler } from "../../data/preview-cache";
import { redact } from "../../data/tool-steps";
import type { ImageRef, ToolCall } from "../../data/types";
import type { Store } from "../../store";
import { Glyph } from "../glyphs";
import { Button, Icon, ink } from "../kit";
import { isRasterAttachment, TimelineAttachmentThumbnails } from "../media/ResourceImages";

const DETAILS = "details";
const statusWords: Record<ToolCall["status"], string> = { running: "进行中", ok: "已完成", failed: "失败", interrupted: "已中断" };

// Old completions have no authenticated attachment reference. Only a deliberate
// system pick can supply a local preview. Never interpret model output as a path,
// attach it to a message, persist a match or claim we verified its provenance.
function LocalOriginal(props: { item: string; store: Store }) {
  const s = props.store;
  const busy = signal(false);
  const error = signal("");
  const preview = signal<ImageRef | null>(null);
  const thread = s.loadedId();
  const account = s.source.accountId;
  let disposed = false;
  const valid = () => !disposed && !!thread && thread === s.loadedId() && thread === s.selectedId() && account === s.source.accountId;
  const release = () => {
    const local = preview()?.local;
    if (local) {
      if (s.lightbox()?.images.some(i => i.local === local)) s.closeLightbox();
      URL.revokeObjectURL(local.url);
    }
    preview.set(null);
  };
  const unregister = registerPreviewWipeHandler(id => {
    if (id && account && id !== account) return;
    disposed = true;
    release();
  });
  cleanup(() => { disposed = true; unregister(); release(); });
  const open = (image: ImageRef) => {
    if (valid()) s.openLightbox(props.item, [image], 0);
  };
  const pick = async () => {
    if (busy() || !valid()) return;
    busy.set(true);
    error.set("");
    try {
      const [file] = await Picker.pickFiles({
        multiple: false, maxSize: ATTACHMENT_MAX_IMAGE_BYTES,
        filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
      });
      if (!valid() || !file) return;
      if (file.status !== "read" || !file.file || file.size > ATTACHMENT_MAX_IMAGE_BYTES) {
        error.set("请选择不超过 10 MB 的图片");
        return;
      }
      const bytes = new Uint8Array(await file.file.arrayBuffer());
      if (!valid()) return;
      if (bytes.length !== file.size || !/\.(png|jpe?g|gif|webp)$/i.test(file.name)) {
        error.set("请选择完整的 PNG、JPEG、GIF 或 WebP 图片");
        return;
      }
      const verified = validateRasterBytes(bytes, file.name, file.type);
      if (!verified.ok) { error.set(verified.message); return; }
      const local = await localFile(bytes, verified.mime);
      if (!valid()) { URL.revokeObjectURL(local.url); return; }
      release();
      const image = { id: "picked-" + props.item, name: file.name, local, badge: "本机所选",
        bytes: bytes.length, width: verified.width, height: verified.height };
      preview.set(image);
      open(image);
    } catch {
      if (valid()) error.set("无法打开所选文件，请重新选择图片");
    } finally {
      if (valid()) busy.set(false);
    }
  };
  return (
    <View class="max-w-full gap-1">
      <Text class="text-xs text-description">旧记录没有图片引用。可在本机选择原图查看，不会上传。</Text>
      <View class="flex-row flex-wrap items-center gap-1.5">
        <If when={preview()}>{(img) => (
          <Button testID={`generated-image-local-open:${props.item}`} compact variant="secondary"
            label="查看所选图片" onPress={() => open(img())} />
        )}</If>
        <Button testID={`generated-image-local-pick:${props.item}`} compact variant="secondary"
          label={busy() ? "正在读取…" : preview() ? "重新选择" : "选择本机原图"} disabled={busy()} onPress={() => void pick()} />
      </View>
      <If when={error()}>{(message) => <Text class="text-xs text-description">{message()}</Text>}</If>
    </View>
  );
}

export function GeneratedImage(props: { id: string; call: () => ToolCall; store: Store }) {
  const s = props.store;
  const open = () => s.card<boolean>(props.id, DETAILS, false);
  const attachments = () => (props.call().attachments ?? []).filter(isRasterAttachment);
  const status = () => props.call().status;
  const generating = () => status() === "running";
  const missing = () => status() === "failed" ? "图片生成失败"
    : status() === "interrupted" ? "图片生成已中断" : "图片已生成，附件未同步";
  const prompt = () => props.call().generatedImage?.prompt;
  const failure = () => {
    const call = props.call();
    return call.status === "failed" && call.output && call.output !== "[image]" ? redact(call.output, 1_000) : undefined;
  };
  return (
    <View testID={`generated-image:${props.id}`} class="gap-1.5 self-start" style={{ maxWidth: "100%" }}>
      <If when={attachments().length > 0 && s.source.readAttachment} else={
        <View
          testID={`generated-image-${generating() ? "pending" : "unavailable"}:${props.id}`}
          class="min-h-[48px] max-w-full flex-row items-center gap-2 rounded-xl border border-hairline bg-fill-weak px-3 py-2"
        >
          <View class="shrink-0"><Glyph name="image" size={16} color={ink.description} /></View>
          <Text class="min-w-0 shrink text-xs text-description">{generating() ? "正在生成图片…" : missing()}</Text>
        </View>
      }>
        <View testID={`generated-image-view:${props.id}`}>
          <TimelineAttachmentThumbnails itemId={() => props.call().id} attachments={attachments} store={s} large />
        </View>
      </If>
      <If when={platform.desktop && status() === "ok" && !props.call().attachments?.length}>
        <LocalOriginal item={props.id} store={s} />
      </If>
      <View
        role="button"
        accessible
        testID={`generated-image-caption:${props.id}`}
        accessibilityLabel={`图片生成，${open() ? "收起详情" : "查看详情"}`}
        accessibilityState={{ expanded: open() }}
        tooltip={prompt()}
        onPress={() => s.setCard(props.id, { [DETAILS]: !open() })}
        class="min-h-6 flex-row items-center gap-1 self-start"
      >
        <Text class="text-xs text-description">{attachments().length && s.source.readAttachment ? "生成的图片" : "生成详情"}</Text>
        <Icon name={open() ? "chevronDown" : "chevronRight"} size={12} color={ink.description} />
      </View>
      <If when={open()}>
        <View testID={`generated-image-details:${props.id}`} class="max-w-[480px] gap-1 rounded-lg bg-fill-weak px-2.5 py-2">
          <If when={prompt()}>{(text) => <View selectable><Text class="text-xs text-subtitle">{`提示词：${text()}`}</Text></View>}</If>
          <Text class="text-xs text-description">{`状态：${statusWords[props.call().status]}`}</Text>
          <If when={failure()}>{(text) => <View selectable><Text class="text-xs text-subtitle">{text()}</Text></View>}</If>
        </View>
      </If>
    </View>
  );
}
