// Renderer-only fixture: the same item and Markdown pass from live text to a durable record.
// No relay, credentials or provider calls. Controls are outside the measured reply column.
import { batch, mount, signal, Storage, Text, View } from "nsh";
import { FakeDataSource } from "../testing/fixtures/fake";
import type { AssistantItem, TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { Button } from "../src/ui/kit";
import { TimelineRow } from "../src/ui/Timeline";

const intro = "截图里是 `POST /v2/callback` 返回 500。日志第 1,204 行有 **SignatureMismatch**，只出现在带中文商品名的请求上。";
const details = "\n\n修复分两步：\n\n1. 读取**原始请求体**计算 HMAC。\n2. 补中文商品名的回归测试。\n   - 保留原有日志级别。\n   - 在 dev-vm 跑签名测试。\n\n```python\nraw = request.get_data()\nsig = hmac_sha256(secret, raw)\n```\n\n测试 **12 passed**。";
const full = intro + details;

mount(() => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const store = createStore(source);
  const thread = "t-sync";
  const item = signal<AssistantItem>({ kind: "assistant", id: "presentation-reply", md: intro, streaming: true });
  // Use the real item subscription so the per-message live slot drives the row.
  void store.load().then(() => store.select(thread)).then(() => source.deliver(thread, item()));
  const stage = signal("streaming");
  const recordHeight = (height: number) => void Storage.setItem("presentation:height", String(height));
  const append = () => {
    stage.set("appended");
    source.deliver(thread, { ...item(), md: full });
  };
  const finish = () => batch(() => {
    stage.set("complete");
    item.set({ ...item(), md: full, streaming: false });
    source.deliver(thread, item());
  });
  const tools: TimelineItem = {
    kind: "tools", id: "presentation-tools", calls: [
      { id: "read", status: "ok", summary: "读取 3 个文件 · sign.py、callback.py、test_sign.py", duration: "0.4s", output: "已读取签名校验与回调测试。" },
      { id: "failed", status: "failed", summary: "运行 ", code: "curl -sf https://pay.example/health", after: " · 退出码 7", duration: "2.1s", output: "curl: (7) Failed to connect to pay.example port 443" },
      { id: "running", status: "running", summary: "运行 ", code: "pytest tests/test_sign.py", duration: "12s" },
    ],
  };
  return (
    <View class="flex-1 bg-background p-6">
      <View class="flex-row gap-2 pb-4">
        <Button testID="append-reply" label="追加文本" onPress={append} />
        <Button testID="finish-reply" label="完成回复" onPress={finish} />
        <Text testID="presentation-stage">{stage()}</Text>
      </View>
      <View class="w-[760px] self-center" onLayout={(e) => recordHeight(e.bounds.size.height)}>
        <TimelineRow item={item} store={store} />
      </View>
      <TimelineRow item={() => tools} store={store} />
    </View>
  );
});
