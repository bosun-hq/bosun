// File cards (Desktop-Media 文件): a type tile, the name, size and where it comes from, and what
// can be done with it. Text files preview in the app (lines can be quoted), PDFs and videos open in
// the system's preview, files over 100 MB stay on their machine until pulled (拉取).
import { Text, View } from "nsh";
import type { FileRef } from "../../data/types";
import type { Store } from "../../store";
import { Glyph, type GlyphName } from "../glyphs";
import { Button, Icon } from "../kit";
import { fileCaption, fileKind, type FileTone, needsPull } from "./model";

/** `.ft` colors by tone: background and text. */
export const toneClass: Record<FileTone, [string, string]> = {
  neutral: ["bg-fill", "text-subtitle"],
  danger: ["bg-danger-bg", "text-danger"],
  warning: ["bg-warning-bg", "text-warning-fg"],
  info: ["bg-info-bg", "text-info-fg"],
  success: ["bg-success-bg", "text-success-fg"],
  muted: ["bg-fill", "text-description"],
};

function Action(props: { label: string; glyph?: GlyphName; testID: string; onPress: () => void; size?: number }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class="h-7 w-7 shrink-0 items-center justify-center rounded-full active:bg-fill-weak"
    >
      <If when={props.glyph} else={<Icon name="download" size={14} />}>
        {(g) => <Glyph name={g()} size={props.size ?? 14} />}
      </If>
    </View>
  );
}

/** `.att`: one file of a message, 52pt tall. */
export function FileCard(props: { file: () => FileRef; itemId: () => string; store: Store }) {
  const s = props.store;
  const f = () => props.file();
  const kind = () => fileKind(f().name);
  const pull = () => needsPull(f());
  const open = () => {
    if (kind().preview === "text") s.openPreview(props.itemId(), f());
    else s.openExternal(props.itemId(), f().id);
  };
  return (
    <View
      testID={`file:${f().id}`}
      class="h-[52px] w-full flex-row items-center gap-2.5 rounded-xl border border-hairline bg-surface pl-2.5 pr-3 shadow-xs"
      classList={{ "opacity-70": pull() && f().state !== "pulling" }}
    >
      <View class={`h-8 w-8 shrink-0 items-center justify-center rounded-lg ${toneClass[pull() ? "muted" : kind().tone][0]}`}>
        <Text class={`text-[10px] font-bold ${toneClass[pull() ? "muted" : kind().tone][1]}`}>{pull() ? "BIN" : kind().label}</Text>
      </View>
      <View class="min-w-0 flex-1">
        <Text class="truncate text-[13px] font-medium text-title">{f().name}</Text>
        <Text testID={`file-caption:${f().id}`} class="truncate text-xs leading-4 text-description">
          {fileCaption(f())}
        </Text>
      </View>
      <If
        when={!pull()}
        else={
          <If when={f().state !== "pulling"}>
            <If when={s.canFetchFile} else={<Text testID={`pull-unavailable:${f().id}`} class="shrink-0 text-xs text-description">无法从这里拉取</Text>}>
              <View class="shrink-0"><Button testID={`pull:${f().id}`} label="拉取" compact onPress={() => void s.fetchFile(props.itemId(), f().id)} /></View>
            </If>
          </If>
        }
      >
        <View class="shrink-0 flex-row gap-0.5">
          <If when={kind().preview !== "none"}>
            <Action
              testID={`preview:${f().id}`}
              label={kind().video ? "播放" : "预览"}
              glyph={kind().video ? "play" : "eye"}
              size={kind().video ? 18 : 14}
              onPress={open}
            />
          </If>
          <Action testID={`download:${f().id}`} label="下载" onPress={() => s.download(props.itemId(), f().id)} />
        </View>
      </If>
    </View>
  );
}

/** The files of a message. An agent's reply spans its column (Desktop-Media 文件); the rows of the user's own right-aligned message keep a fixed width. */
export function FileList(props: { files: () => FileRef[]; itemId: () => string; store: Store; right?: boolean }) {
  return (
    <View class="w-full max-w-full gap-2" style={props.right ? { maxWidth: 440 } : undefined}>
      <Each of={props.files()} key={(f) => f.id}>
        {(f) => <FileCard file={f} itemId={props.itemId} store={props.store} />}
      </Each>
    </View>
  );
}
