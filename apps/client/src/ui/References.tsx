import { Image, List, Scroll, signal, Text, View } from "nsh";
import type { LineRange, PreviewSource, ReferenceContent, ReferenceImage, ReferenceLink } from "../data/types";
import { referenceImageUri } from "../data/referenceImage";
import type { Store } from "../store";
import { Button, Chip, IconButton } from "./kit";

export function ReferenceChips(props: { refs: ReferenceLink[]; store: Store; right?: boolean; displayOnly?: boolean }) {
  return (
    <View class="flex-row flex-wrap gap-1.5" classList={{ "justify-end": !!props.right }}>
      <Each of={props.refs} key={(link) => link.ref}>
        {(link) => (
          <View class="max-w-full">
            <Chip testID={`reference:${link().ref}`} onPress={props.displayOnly ? undefined : () => void props.store.openReference(link())}>
              <Text class="min-w-0 shrink truncate font-mono text-xs text-title">{link().label}</Text>
              <Text class="shrink-0 text-xs text-subtitle">快照</Text>
            </Chip>
          </View>
        )}
      </Each>
    </View>
  );
}

export function QuoteSelection(props: { itemId: string; store: Store }) {
  const selected = () => props.store.messageSelection();
  const rawNeeded = () => selected()?.source && !selected()?.selection;
  return (
    <If when={props.store.canQuoteMessage(props.itemId) && selected()?.itemId === props.itemId &&
        props.store.referencePreview()?.source?.type !== "message_text"}>
      <View class="self-start">
        <Button
          testID={`quote-text:${props.itemId}`}
          label={rawNeeded() ? "选择消息原文" : "引用选中文字"}
          disabled={props.store.referencePending()}
          compact
          onPress={() => void props.store.quoteMessage(props.itemId)}
        />
      </View>
    </If>
  );
}

export function PreviewSources(props: { store: Store }) {
  const s = props.store;
  const sources = () => s.previewSources().filter(({ type }) => type === "terminal" ? s.terminalOpen() : type !== "message_text" && s.filesOpen());
  return (
    <If when={!s.readOnly() && sources().length > 0}>
      <View class="max-w-[808px] flex-row flex-wrap gap-1.5 self-center px-6 pb-2">
        <Each of={sources()} key={(source) => source.id}>
          {(source) => (
            <View class="max-w-full">
              <Chip testID={`preview-source:${source().id}`} onPress={() => s.openSource(source().id)}>
                <Text class="min-w-0 shrink truncate font-mono text-xs text-title">{source().label}</Text>
              </Chip>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

type TextContent = Exclude<ReferenceContent, { type: "image" }>;

function SelectLines(props: { content: () => TextContent; source: PreviewSource; store: Store }) {
  const selected = signal<{ source: PreviewSource; anchor: number; end?: number } | null>(null);
  const range = (): LineRange | null => {
    const current = selected();
    if (!current || current.source !== props.source) return null;
    const { anchor, end = anchor } = current;
    return [Math.min(anchor, end), Math.max(anchor, end)];
  };
  const lines = () => {
    const { text, truncated } = props.content();
    const rows = text.split(/\r\n|\r|\n/);
    if (props.source.timeline && (truncated || rows.at(-1) === "")) rows.pop();
    return rows;
  };
  const select = (line: number) => {
    const current = selected();
    selected.set(current?.source === props.source && current.end === undefined
      ? { ...current, end: line } : { source: props.source, anchor: line });
  };
  const canQuote = () => !!range() && !props.store.referencePending() &&
    (!props.source.timeline || props.store.isCurrentSource(props.source.timeline));
  const quote = async () => {
    const lines = range();
    const { type, id, timeline } = props.source;
    if (lines && canQuote() && (type === "file_range" || type === "terminal") &&
        await props.store.addReference({ type, sourceId: id, range: lines, ...(timeline && { source: timeline }) })) {
      selected.set(null);
    }
  };
  return (
    <>
      <Text class="text-xs text-description">点选起止行</Text>
      <If when={props.content().truncated}>
        <Text class="text-xs text-description">输出已截断，仅可引用完整行</Text>
      </If>
      <List class="rounded-lg bg-fill-weak" style={{ height: Math.min(180, lines().length * 24) }}
        each={lines()} keyExtractor={(_, index) => String(index)} estimatedItemSize={24}>
          {(text, index) => {
            const line = () => (props.content().range?.[0] ?? 1) + index();
            const selected = () => {
              const current = range();
              return !!current && line() >= current[0] && line() <= current[1];
            };
            return (
              <View
                testID={`preview-line:${line()}`}
                role="button"
                accessibilityState={{ selected: selected() }}
                onPress={() => select(line())}
                class="min-h-6 flex-row items-center gap-2 px-2"
                classList={{ "bg-fill-strong": selected() }}
              >
                <Text class="w-9 shrink-0 text-right font-mono text-xs text-helper">{String(line())}</Text>
                <Text class="min-w-0 flex-1 font-mono text-xs text-code-fg">{text()}</Text>
              </View>
            );
          }}
      </List>
      <View class="self-start">
        <Button testID="quote-lines" label="引用选中的行" compact disabled={!canQuote()} onPress={() => void quote()} />
      </View>
    </>
  );
}

function SelectMessage(props: { content: () => TextContent; source: () => PreviewSource; store: Store }) {
  const selected = () => props.store.messageSelection();
  return (
    <>
      <Scroll class="max-h-[180px] rounded-lg bg-fill-weak">
        <View selectable class="px-3 py-2" onSelectionChange={({ text, start }) =>
          props.store.selectMessageText(props.source().id, text, { start })}>
          <Text testID="select-message-source" class="font-mono text-xs text-code-fg">{props.content().text}</Text>
        </View>
      </Scroll>
      <View class="self-start">
        <Button testID="quote-message-source" label="引用选中文字" compact
          disabled={!selected()?.selection || selected()?.itemId !== props.source().id || props.store.referencePending()}
          onPress={() => void props.store.quoteMessage(props.source().id)} />
      </View>
    </>
  );
}

export function ReferencePreview(props: { store: Store }) {
  const s = props.store;
  return (
    <If when={s.referencePreview()}>
      {(preview) => (
        <View testID="reference-preview" class="mb-2 w-full max-w-[710px] gap-2 self-center rounded-xl border border-hairline bg-surface px-3 py-2">
          <View class="flex-row items-start justify-between gap-2">
            <Text class="min-w-0 flex-1 pt-0.5 font-mono text-xs text-title">{preview().label}</Text>
            <View class="shrink-0"><IconButton testID="close-reference-preview" icon="x" label="关闭预览" onPress={s.closeReferencePreview} /></View>
          </View>
          <If when={preview().content} else={<Text class="text-xs text-description">{preview().error ? "无法读取引用" : "正在读取…"}</Text>}>
            {(content) => (
              <>
                <If when={content().type === "image" ? content() as ReferenceImage : null}>
                  {(image) => (
                    <>
                      <If when={referenceImageUri(image())} else={<Text class="text-xs text-description">无法读取图片</Text>}>
                        {(uri) => <Image testID="preview-image" src={uri()} class="h-[144px] w-full" style={{ objectFit: "contain" }} />}
                      </If>
                      <If when={!s.readOnly() && s.canCreateImageReference ? preview().source : undefined}>
                        {(source) => (
                          <View class="self-start">
                            <Button
                              testID="quote-image"
                              label="引用图片"
                              compact
                              onPress={() => void s.addReference({ type: "image", sourceId: source().id })}
                            />
                          </View>
                        )}
                      </If>
                    </>
                  )}
                </If>
                <If when={content().type !== "image" ? content() as TextContent : null}>
                  {(text) => (
                    <>
                      <If when={text().provenance}>
                        {(origin) => {
                          const source = origin();
                          return (
                            <View class="flex-row flex-wrap items-center gap-2">
                              <Text testID="reference-origin" class="text-xs text-description">
                                {`${s.machineLabel(source.machine)} · ${source.sourceEpoch}/${source.sourceSeq}`}
                              </Text>
                              <If when={s.selectedId() === source.thread && s.isCurrentSource(source)}>
                                <Button compact label="定位原记录" onPress={() => void s.revealMatch({
                                  threadId: source.thread, itemId: source.item, snippet: "",
                                })} />
                              </If>
                            </View>
                          );
                        }}
                      </If>
                      <If when={s.readOnly() ? undefined : preview().source} else={
                        <Scroll class="max-h-[180px] rounded-lg bg-fill-weak">
                          <View selectable class="px-3 py-2">
                            <Text testID="preview-text" class="font-mono text-xs text-code-fg">{text().text}</Text>
                          </View>
                        </Scroll>
                      }>
                        {(source) => (
                          <If when={source().type === "message_text"} else={<SelectLines content={text} source={source()} store={s} />}>
                            <SelectMessage content={text} source={source} store={s} />
                          </If>
                        )}
                      </If>
                    </>
                  )}
                </If>
              </>
            )}
          </If>
        </View>
      )}
    </If>
  );
}
