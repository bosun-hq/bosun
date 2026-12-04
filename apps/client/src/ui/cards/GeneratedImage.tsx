// A generated image (Codex `imageGeneration`) as an image in the thread, like T3 Code and the Codex app: a large preview with a
// quiet 「生成的图片」 caption under it, not a row in a tool card. While it is generating, a placeholder of the same size says
// 正在生成图片…. The image itself is the attachment tile (ui/media/ResourceImages): it opens the lightbox, and its unsynced or
// failed state (还没同步到这台设备 + 重试) is that tile's own. The prompt and the raw status are one press away, never the headline.
import { Text, View } from "nsh";
import type { ToolCall } from "../../data/types";
import type { Store } from "../../store";
import { Glyph } from "../glyphs";
import { Icon, ink } from "../kit";
import { LARGE_IMAGE_MAX, TimelineAttachmentThumbnails } from "../media/ResourceImages";

const DETAILS = "details";
const statusWords: Record<ToolCall["status"], string> = { running: "进行中", ok: "已完成", failed: "失败", interrupted: "已中断" };

export function GeneratedImage(props: { id: string; call: () => ToolCall; store: Store }) {
  const s = props.store;
  const open = () => s.card<boolean>(props.id, DETAILS, false);
  const generating = () => props.call().status === "running" && !props.call().attachments?.length;
  const prompt = () => props.call().generatedImage?.prompt;
  return (
    <View testID={`generated-image:${props.id}`} class="gap-1.5 self-start" style={{ maxWidth: "100%" }}>
      <If when={generating()} else={
        <View testID={`generated-image-view:${props.id}`}>
          <TimelineAttachmentThumbnails itemId={() => props.call().id} attachments={() => props.call().attachments ?? []} store={s} large />
        </View>
      }>
        <View
          testID={`generated-image-pending:${props.id}`}
          accessible
          accessibilityLabel="正在生成图片"
          class="animate-pulse items-center justify-center gap-2 rounded-2xl border border-hairline bg-fill-weak motion-reduce:animate-none"
          style={{ width: LARGE_IMAGE_MAX * 0.75, height: LARGE_IMAGE_MAX * 0.75, maxWidth: "100%" }}
        >
          <Glyph name="image" size={20} color={ink.description} />
          <Text class="text-xs text-description">正在生成图片…</Text>
        </View>
      </If>
      <View
        role="button"
        accessible
        testID={`generated-image-caption:${props.id}`}
        accessibilityLabel={`生成的图片，${open() ? "收起详情" : "查看详情"}`}
        accessibilityState={{ expanded: open() }}
        tooltip={prompt()}
        onPress={() => s.setCard(props.id, { [DETAILS]: !open() })}
        class="min-h-6 flex-row items-center gap-1 self-start"
      >
        <Text class="text-xs text-description">生成的图片</Text>
        <Icon name={open() ? "chevronDown" : "chevronRight"} size={12} color={ink.description} />
      </View>
      <If when={open()}>
        <View testID={`generated-image-details:${props.id}`} class="max-w-[480px] gap-1 rounded-lg bg-fill-weak px-2.5 py-2">
          <If when={prompt()}>{(text) => <View selectable><Text class="text-xs text-subtitle">{`提示词：${text()}`}</Text></View>}</If>
          <Text class="text-xs text-description">{`状态：${statusWords[props.call().status]}`}</Text>
        </View>
      </If>
    </View>
  );
}
