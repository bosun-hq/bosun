import { expect, open, test } from "nsh/test";

for (const platform of ["macos", "ios"] as const) {
  test(`thread event rows keep log order, copy and tone on ${platform}`, async () => {
    const app = await open("./testing/ThreadEventsApp.tsx", { platform, width: platform === "ios" ? 390 : 840, height: 980, colorScheme: "light" });
    const order = ["模型", "推理强度", "设置已更新", "停止前的输出", "你停止了这一轮", "运行中断", "换到 Claude Code", "权限"];
    const text = app.texts();
    for (const [i, label] of order.entries()) {
      expect(text.filter(value => value === label).length).toBe(1);
      if (i > 0) expect(text.indexOf(label)).toBeGreaterThan(text.indexOf(order[i-1]!));
    }
    for (const value of ["model-a", "model-b", "低", "中", "model-c", "推理 高", "已运行 5 秒", "与运行时的连接中断", "只读", "自动编辑"]) expect(text).toContain(value);
    expect(text.filter(t => t === "从下一条消息开始").length).toBe(3);
    expect(text.join(" ")).not.toContain("不会再续跑");
    expect(text.join(" ")).not.toContain("开启新的原生会话");
    for (const dark of [false, true]) {
      await app.setColorScheme(dark ? "dark" : "light");
      expect(app.viewStyle("id:event:interrupted:failure")?.backgroundColor).toBe(dark ? "#432507ff" : "#fff6e5ff");
      expect(app.viewStyle("id:event:runtime:runtime:1:12")?.backgroundColor).toBe(dark ? "#242321ff" : "#ffffffff");
      expect(app.viewStyle("id:event:stopped:turn")?.backgroundColor).toBeUndefined();
    }
  });
}
