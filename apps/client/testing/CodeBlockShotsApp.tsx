// Screenshot app for CodeBlockShots.test.tsx (#578): the reply column of the thread with each code
// block state, drawn by the new `CodeBlock` or, as the "before" capture, by the `PlainCodeBlock` that
// was on origin/main (kept here verbatim, plain monospace in a bordered box). Fixtures only.
import { mount, signal, Text, View } from "nsh";
import { TextView, type TextViewCodeBlock } from "nsh/base";
import { SafeMarkdown } from "../src/ui/SafeMarkdown";
import { replyMarkdown } from "../src/ui/markdown";
import { LONG_LINE, TS } from "./codeBlockFixtures";

/** The code block of origin/main (src/ui/Code.tsx before #578). */
function OldPlainCodeBlock(block: TextViewCodeBlock) {
  return (
    <View class="rounded-lg border border-hairline bg-fill-weak px-3 py-1.5">
      <Text class="font-mono text-[13px] leading-[22px] text-code-fg">{block.code}</Text>
    </View>
  );
}

export const STATES: Record<string, { md: string; streaming?: boolean }> = {
  short: { md: "签名校验在 `verify()` 里：\n\n```ts\nconst sig = hmac(secret, raw);\n```\n\n改成原始请求体就好。" },
  long: { md: "整段如下，最后一行很长，要横向滚动：\n\n```ts\n" + TS + "\n```\n\n```ts\n" + LONG_LINE + "\n```" },
  unlabelled: { md: "跑一下测试：\n\n```\nbun test verify\n```\n\n通过后再提交。" },
  table: {
    md: "三个运行时的差异：\n\n- 流式与审批：\n\n  | 运行时 | 流式 | 审批 | 恢复 |\n  |---|---|---|---|\n  | Claude Code | 逐字 | canUseTool | resume |\n  | Codex | 逐字 | requestApproval | thread/resume |\n  | DSH | 按块 | ACP permission | session/resume |\n\n表格在列表里，所以是文本视图自己的表格。",
  },
  streaming: {
    md: "先看签名：\n\n```ts\n" + TS.split("\n").slice(0, 5).join("\n") + "\n  return timingSafe",
    streaming: true,
  },
};

const state = signal("short");
const before = signal(false);

mount(() => (
  <View class="w-[700px] gap-2 bg-background p-4">
    <View class="flex-row gap-2">
      <Each of={[...Object.keys(STATES), "before", "after"]}>
        {(name) => (
          <View
            testID={`show:${name()}`}
            role="button"
            onPress={() => (name() === "before" ? before.set(true) : name() === "after" ? before.set(false) : state.set(name()))}
          >
            <Text class="text-xs text-description">{name()}</Text>
          </View>
        )}
      </Each>
    </View>
    <View testID="column" class="gap-1.5 bg-background">
      <If when={before()} else={<SafeMarkdown scope="shot" markdown={STATES[state()]!.md} streaming={STATES[state()]!.streaming} selectable classes={replyMarkdown} />}>
        <TextView
          markdown={STATES[state()]!.md}
          options={{ html: false, streaming: STATES[state()]!.streaming }}
          selectable
          classes={replyMarkdown}
          renderCodeBlock={OldPlainCodeBlock}
        />
      </If>
    </View>
  </View>
));
