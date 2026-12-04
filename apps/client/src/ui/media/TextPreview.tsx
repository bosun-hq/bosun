// A text file in the app (Desktop-Media 全屏查看, right): numbered lines; a click selects a line,
// Shift-click extends the selection, and 引用选中行 adds a quote chip to the composer.
import { Scroll, Text, View, windowSize } from "nsh";
import { Dialog } from "nsh/base";
import type { Store } from "../../store";
import { Glyph } from "../glyphs";
import { Icon, ink } from "../kit";
import { linesCaption } from "./model";

export function TextPreview(props: { store: Store }) {
  const s = props.store;
  const p = () => s.preview()!;
  const first = () => p().file.firstLine ?? 1;
  const lines = () => p().file.lines ?? [];
  const width = () => String(first() + lines().length - 1).length;
  const selected = (n: number) => {
    const sel = p().selection;
    return !!sel && n >= sel.from && n <= sel.to;
  };
  const dialogW = () => Math.min(720, Math.max(280, windowSize().width - 32));
  const scrollMaxH = () => Math.min(420, Math.max(160, windowSize().height - 140));
  return (
    <Dialog
      open
      testID="text-preview"
      animation="fade"
      accessibilityLabel={`预览 ${p().file.name}`}
      onOpenChange={(e) => !e.open && s.closePreview()}
      backdropClass="bg-overlay"
      // The popup is laid out from the window's top left: center it.
      style={{ width: dialogW(), marginLeft: Math.max(16, (windowSize().width - dialogW()) / 2), marginTop: Math.max(24, (windowSize().height - (scrollMaxH() + 56)) / 2) }}
      class="overflow-hidden rounded-2xl border border-hairline bg-surface shadow-xs"
    >
      <View class="h-10 flex-row items-center gap-2 border-b border-hairline pl-3.5 pr-2">
        <Text class="min-w-0 shrink truncate font-mono text-xs text-title">{p().file.name}</Text>
        <Text testID="preview-caption" class="min-w-0 shrink truncate text-xs leading-4 text-description">
          {linesCaption(first(), lines().length, p().selection)}
        </Text>
        <View class="flex-1" />
        <If when={!s.readOnly()}>
          <View
            role="button"
            testID="quote-lines"
            accessibilityLabel="引用选中行"
            disabled={!p().selection}
            onPress={() => s.quoteLines()}
            class="h-7 shrink-0 flex-row items-center gap-1.5 rounded-full px-3.5 active:bg-fill-weak"
            classList={{ "opacity-40": !p().selection }}
          >
            <Glyph name="quote" size={14} />
            <Text class="text-[13px] font-medium text-subtitle">引用选中行</Text>
          </View>
        </If>
        <View role="button" testID="preview-close" accessibilityLabel="关闭" onPress={() => s.closePreview()} class="h-7 w-7 shrink-0 items-center justify-center rounded-full active:bg-fill-weak">
          <Icon name="x" size={12} color={ink.subtitle} />
        </View>
      </View>
      <Scroll style={{ maxHeight: scrollMaxH() }} contentStyle={{ paddingTop: 8, paddingBottom: 8 }}>
        <Each of={lines()} key="index">
          {(line, i) => (
            <View
              role="button"
              testID={`line:${first() + i()}`}
              accessibilityState={{ selected: selected(first() + i()) }}
              onPress={(e) => s.selectLines(first() + i(), !!e.modifiers?.shift)}
              class="px-3.5"
              classList={{ "bg-warning-bg": selected(first() + i()) }}
            >
              <Text class="font-mono text-xs leading-5" classList={{ "text-description": !selected(first() + i()), "text-body": selected(first() + i()) }}>
                {`${String(first() + i()).padStart(width())}  ${line()}`}
              </Text>
            </View>
          )}
        </Each>
      </Scroll>
    </Dialog>
  );
}
