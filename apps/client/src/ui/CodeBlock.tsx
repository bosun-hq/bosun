// A fenced code block in a message (#578, after Orca's NativeChatCodeBlock): a bordered box with
// a 30pt header (the language as people write it on the left, 自动换行 and 复制 on the right),
// syntax colours from the theme's `syntax-*` tokens, and a horizontal scroll while lines are not
// wrapped. A fence without a language has no header: its copy floats over the top right corner
// while the pointer is on it (always on touch screens). `TextView` calls its `renderCodeBlock`
// again for a block that changed and not for the others, so what a person set on a block (wrapped
// or not) lives here, keyed by the id `SafeMarkdown` gives the block (the message and the block's
// place in it): it survives every streamed chunk and a row unmounting out of the virtual list.
import { Clipboard, computed, effect, Image, type JSX, platform, Scroll, signal, Text, token, View } from "nsh";
import type { TextViewCodeBlock } from "nsh/base";
import wrap from "../../assets/icons/wrap.svg";
import { codeLanguageLabel, countLines, highlightCode, SYNTAX_CLASS, takeLines } from "./code-highlight";
import { Glyph } from "./glyphs";
import { Icon } from "./kit";
import { countMake } from "./makes";
import { codeStateKey, wasStreamed } from "./streamed";

const MAX_REMEMBERED = 500;
const wrapped = signal<ReadonlyMap<string, boolean>>(new Map());
const live = signal<ReadonlyMap<string, string>>(new Map());

/** Whether the block named `id` is shown wrapped (not by default). */
export function codeBlockWrapped(id: string | undefined): boolean {
  return id ? wrapped().get(id) ?? false : false;
}

function remember(map: typeof wrapped, id: string, value: boolean) {
  const next = new Map(map());
  next.delete(id);
  next.set(id, value);
  // Only the most recent choices are kept; a thread's worth of blocks is far below the bound.
  for (const [oldest] of next) {
    if (next.size <= MAX_REMEMBERED) break;
    next.delete(oldest);
  }
  map.set(next);
}

export function setCodeBlockWrapped(id: string, value: boolean) {
  remember(wrapped, id, value);
}

// A block of more than COLLAPSE_AFTER lines shows its first COLLAPSED_LINES and a control to open it (the choice is
// kept like the wrap choice) when it arrives complete (history, a reload). A block that streamed in front of the reader
// is never collapsed for it: it stays open for the rest of its life (./streamed.ts), and the control then offers 收起.
export const COLLAPSE_AFTER = 30;
export const COLLAPSED_LINES = 20;
const expanded = signal<ReadonlyMap<string, boolean>>(new Map());

/** Whether the block named `id` was opened past its collapsed height. */
export function codeBlockExpanded(id: string | undefined): boolean {
  return id ? expanded().get(id) ?? false : false;
}

/** Marks the block a streaming message is still writing (`id()`: its code block id, or none), for as long as the caller lives. */
export function trackLiveCodeBlock(owner: string, id: () => string | undefined) {
  effect(() => {
    const open = id();
    if (!open) return;
    live.update((map) => new Map(map).set(owner, open));
    return () => live.update((map) => {
      const next = new Map(map);
      next.delete(owner);
      return next;
    });
  });
}

function WrapIcon(props: { color: string }) {
  return <Image src={wrap} style={{ width: 14, height: 14, flexShrink: 0, tintColor: props.color }} />;
}

// What the changed block of a streaming reply would lose when `TextView` makes it again for the next
// chunk lives here too, keyed by the block (its id, or one made for a view without ids): the result
// of the last copy (shown for 1.5 s), whether the pointer is on it, and how far it is scrolled sideways.
const flash = signal<{ key: string; state: "copied" | "failed" } | undefined>();
const hovered = signal<string | undefined>();
const scrolled = new Map<string, number>();
let flashTimer: ReturnType<typeof setTimeout> | undefined;
let anonymous = 0;

function showFlash(key: string, state: "copied" | "failed") {
  flash.set({ key, state });
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => flash.set(undefined), 1500);
}

function rememberScroll(key: string, x: number) {
  scrolled.delete(key);
  scrolled.set(key, x);
  for (const [oldest] of scrolled) {
    if (scrolled.size <= MAX_REMEMBERED) break;
    scrolled.delete(oldest);
  }
}

/** A 24pt button with a pointer; on a touch screen 44pt (the header grows with it), so presses never overlap. */
function Action(props: { label: string; testID: string; onPress: () => void; pressed?: boolean; children: JSX.Element }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.label}
      accessibilityState={props.pressed === undefined ? undefined : { selected: props.pressed }}
      onPress={props.onPress}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") }}
      class="shrink-0 items-center justify-center rounded-md hover:bg-fill active:bg-fill-strong"
      classList={{ "h-6 w-6": platform.desktop, "h-11 w-11": !platform.desktop, "bg-fill": !!props.pressed }}
    >
      {props.children}
    </View>
  );
}

/** `renderCodeBlock` of message Markdown. */
export function CodeBlock(block: TextViewCodeBlock) {
  const id = block.id;
  const key = id ?? `code${++anonymous}`;
  countMake(`code:${key}`);
  const here = signal(!!block.wrap);
  const isWrapped = () => (id ? wrapped().get(id) ?? !!block.wrap : here());
  const toggle = () => (id ? setCodeBlockWrapped(id, !isWrapped()) : here.set(!here()));
  const open = computed(() => !!id && [...live().values()].includes(id));
  const runs = computed(() => highlightCode(block.code, block.language, { live: open(), key: id }));
  // Long blocks show their first lines until opened. The count is the real one; copy always takes the whole code.
  const lines = countLines(block.code);
  const long = lines > COLLAPSE_AFTER;
  // A block that streamed in front of the reader stays open (./streamed.ts); one that arrives complete is collapsed until opened.
  const streamedIn = !!id && wasStreamed(codeStateKey(id));
  const openedHere = signal(false);
  const isOpen = () => (id ? expanded().get(id) ?? streamedIn : openedHere());
  const collapsed = () => long && !isOpen();
  const toggleOpen = () => (id ? remember(expanded, id, !isOpen()) : openedHere.set(!openedHere()));
  const shown = computed(() => (collapsed() ? takeLines(runs(), COLLAPSED_LINES) : runs()));
  const result = () => (flash()?.key === key ? flash()!.state : undefined);
  const copy = () => {
    void Clipboard.writeText(block.code).then(() => showFlash(key, "copied"), () => showFlash(key, "failed"));
  };
  const labelled = !!block.language?.trim();
  const tid = id ? `code-block:${id}` : "code-block";
  const copyLabel = () => (result() === "copied" ? "已复制" : result() === "failed" ? "无法复制" : "复制代码");
  const actions = () => (
    <View class="shrink-0 flex-row items-center gap-0.5">
      <Action testID={`${tid}:wrap`} label={isWrapped() ? "取消自动换行" : "自动换行"} pressed={isWrapped()} onPress={toggle}>
        <WrapIcon color={token("subtitle")} />
      </Action>
      <Action testID={`${tid}:copy`} label={copyLabel()} onPress={copy}>
        <If when={result()} else={<Glyph name="copy" size={14} />}>
          <Icon name={result() === "failed" ? "alert" : "check"} size={14} color={token(result() === "failed" ? "danger" : "success-fg")} />
        </If>
      </Action>
    </View>
  );
  const code = () => (
    <View class="px-3 pb-2.5" classList={{ "pt-0.5": labelled, "pt-2.5": !labelled }}>
      <Text testID={`${tid}:code`} class="font-mono text-[13px] leading-[22px] text-code-fg">
        <Each of={shown()} key="index">
          {(run) => <Text class={run().kind ? SYNTAX_CLASS[run().kind!] : ""}>{run().text}</Text>}
        </Each>
      </Text>
    </View>
  );
  return (
    <View
      testID={tid}
      selectable
      onMouseEnter={() => hovered.set(key)}
      onMouseMove={() => hovered() !== key && hovered.set(key)}
      onMouseLeave={() => hovered() === key && hovered.set(undefined)}
      class="relative min-w-0 overflow-hidden rounded-lg border border-hairline bg-fill-weak"
    >
      <If when={labelled}>
        <View class="flex-row items-center justify-between gap-2 pl-3 pr-1.5" classList={{ "h-[30px]": platform.desktop, "h-11": !platform.desktop }}>
          <Text testID={`${tid}:language`} class="min-w-0 shrink text-xs text-subtitle line-clamp-1">{codeLanguageLabel(block.language!)}</Text>
          {actions()}
        </View>
      </If>
      <If
        when={isWrapped()}
        else={
          <Scroll
            horizontal
            testID={`${tid}:scroll`}
            contentOffset={{ x: scrolled.get(key) ?? 0 }}
            scrollEventThrottle={100}
            onScroll={(event) => rememberScroll(key, event.offset.x)}
          >
            {code()}
          </Scroll>
        }
      >
        {code()}
      </If>
      <If when={long}>
        <View
          role="button"
          testID={`${tid}:expand`}
          accessibilityLabel={collapsed() ? `展开（${lines} 行）` : "收起"}
          accessibilityState={{ expanded: !collapsed() }}
          onPress={toggleOpen}
          focusVisibleStyle={{ outlineWidth: 2, outlineOffset: -2, outlineColor: token("ring") }}
          class="flex-row items-center border-t border-hairline px-3 hover:bg-fill active:bg-fill-strong"
          classList={{ "h-8": platform.desktop, "h-11": !platform.desktop }}
        >
          <Text class="text-xs text-subtitle">{collapsed() ? `展开（${lines} 行）` : "收起"}</Text>
        </View>
      </If>
      {/* No header without a language: the buttons float over the corner, shown while the pointer is on the block or a
          button has the keyboard focus (they stay in the tree, so the keyboard and screen readers reach them), always on touch. */}
      <If when={!labelled && block.code}>
        <View
          testID={`${tid}:floating`}
          class="absolute right-1.5 top-1.5 rounded-md bg-fill-weak"
          style={{ opacity: hovered() === key || !platform.desktop ? 1 : 0 }}
          focusWithinStyle={{ opacity: 1 }}
        >
          {actions()}
        </View>
      </If>
    </View>
  );
}
