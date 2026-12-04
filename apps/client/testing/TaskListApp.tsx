// Test app for TaskLists.test.tsx: Markdown task lists in a reply, drawn by the message component. Fixtures only.
import { mount, View } from "nsh";
import { SafeMarkdown } from "../src/ui/SafeMarkdown";
import { replyMarkdown } from "../src/ui/markdown";

export const MD = "- [x] 写迁移\n- [ ] 跑测试\n- [x] ~~已划掉~~ 与 `code`\n\n普通列表：\n\n- 一项\n- 另一项";

mount(() => (
  <View class="w-[560px] bg-background p-4">
    <SafeMarkdown markdown={MD} classes={replyMarkdown} />
  </View>
));
