// Test app for CodeBlock.test.tsx: a streamed reply in chunks on `SafeMarkdown` (the message
// component of the thread), with buttons that feed the next chunk, end the stream, and unmount and
// mount the reply again (what the virtual list does to a row that leaves the screen). Fixtures only.
import { batch, mount, signal, Text, View } from "nsh";
import { SafeMarkdown } from "../src/ui/SafeMarkdown";
import { CodeBlock } from "../src/ui/CodeBlock";
import { CodeText } from "../src/ui/Code";
import { CHUNKS } from "./codeBlockFixtures";

const step = signal(0);
const streaming = signal(true);
const shown = signal(true);
const custom = signal(false);
/** A finished code block, then a fence of an extension (a chart) the reply is still writing. */
const CUSTOM_OPEN = "```ts\nconst a = 1;\nreturn a\n```\n\n```bosun-chart\n{\"type\":";
const longLines = signal(0);
const longClosed = signal(false);
/** A long block streamed 8 lines at a time (`const v1 = 1;` ...), closed by its fence at the end. */
const longMd = () => `\`\`\`ts\n${Array.from({ length: longLines() }, (_, i) => `const v${i + 1} = ${i + 1};`).join("\n")}${longClosed() ? "\n```\n" : "\n"}`;
const mounts = signal<Record<string, number>>({});
const mentions = signal({ mounts: 0 });

mount(() => {
  const md = () => longLines() > 0 ? longMd() : custom() ? CUSTOM_OPEN : CHUNKS.slice(0, step()).join("");
  return (
    <View class="gap-2 bg-background p-4">
      <View testID="light-only-code-token"><CodeText spans={[{ text: "light-only token", color: "#161616" }]} /></View>
      <View class="flex-row gap-3">
        <View testID="chunk" role="button" onPress={() => step.update((n) => Math.min(CHUNKS.length, n + 1))}><Text>chunk</Text></View>
        <View testID="finish" role="button" onPress={() => { step.set(CHUNKS.length); streaming.set(false); }}><Text>finish</Text></View>
        <View testID="custom" role="button" onPress={() => custom.set(true)}><Text>custom</Text></View>
        <View testID="long-more" role="button" onPress={() => longLines.update((n) => n + 8)}><Text>more</Text></View>
        <View testID="long-static" role="button" onPress={() => batch(() => { streaming.set(false); longClosed.set(true); longLines.set(40); })}><Text>static</Text></View>
        <View testID="long-close" role="button" onPress={() => { longClosed.set(true); streaming.set(false); }}><Text>close</Text></View>
        <View testID="toggle" role="button" onPress={() => shown.update((v) => !v)}><Text>toggle</Text></View>
      </View>
      <Text testID="stats">{JSON.stringify({ mounts: mounts(), mentions: mentions() })}</Text>
      <If when={shown()}>
        <SafeMarkdown
          scope="reply-1"
          testID="reply"
          markdown={md()}
          streaming={streaming()}
          selectable
          classes={{ root: "text-sm text-body", paragraph: "leading-[22px]" }}
          extensions={[{ name: "mention", pattern: "@(\\w+)" }, { name: "chart", language: "bosun-chart" }]}
          renderCustom={(node) => {
            mentions.set({ mounts: mentions().mounts + 1 });
            return <Text>{node.text}</Text>;
          }}
          renderCodeBlock={(block) => {
            const id = block.id ?? "?";
            mounts.update((m) => ({ ...m, [id]: (m[id] ?? 0) + 1 }));
            return CodeBlock(block);
          }}
        />
      </If>
    </View>
  );
});
