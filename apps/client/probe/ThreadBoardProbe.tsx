// Desktop-Thread's exact conversation state on the production thread components.
import { mount, View } from "nsh";
import { FakeDataSource } from "../testing/fixtures/fake";
import { SIGN_DIFF } from "../src/data/fixtures";
import type { TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { ThreadView, TopBar } from "../src/ui/ThreadView";

mount(() => {
  const source = new FakeDataSource({ timelineFixture: (thread, items): TimelineItem[] => {
    if (thread !== "t-pay") return items;
    const approval = items.find(item => item.kind === "subtask")!;
    return [
      items[0]!,
      { kind: "assistant", id: "pay-a1", streaming: false, md: "截图里是 `POST /v2/callback` 返回 500。日志第 1,204 行有 `SignatureMismatch`，只出现在带中文商品名的请求上。签名校验在 pay-core，这台机器上没有，我让 dev-vm 上的 Codex 去查。" },
      items[2]!,
      approval,
      { kind: "subtask", id: "board-done", target: "dev-vm · Codex", machineId: "dev-vm", title: "定位 SignatureMismatch", state: "done", elapsed: "6:41", body: "根因：`verify_signature()` 用 `json.dumps(body)` 重新序列化后计算 HMAC，中文被转义，和对方签名时的原始字节不一致。", diff: SIGN_DIFF, tests: "12 passed" },
      { kind: "assistant", id: "board-summary", streaming: false, md: "根因和日志吻合，只有中文商品名会触发。Codex 在 L94 顺手改了日志级别，这处要保留吗？", meta: "Mac mini · Claude Code · 10:12" },
    ];
  }});
  const store = createStore(source);
  void store.load().then(() => {
    store.draft.set("就改这里，L94 的日志级别保持原样。");
  });
  return <View class="flex-1 bg-background"><TopBar store={store} /><ThreadView store={store} /></View>;
});
