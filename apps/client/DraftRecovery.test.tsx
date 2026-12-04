import { expect, open, test } from "nsh/test";

const notice = "id:composer-draft-recovery";
const copy = "id:copy-unresolved-draft:res_fixture";
const retry = "id:retry-unresolved-draft:res_fixture";
const dismiss = "id:dismiss-unresolved-draft:res_fixture";
const entry = "./testing/DraftRecoveryApp.tsx";

test("recovery copy uses the clipboard and leaves the editable composer alone", async () => {
  const app = await open(entry, { platform: "macos", width: 1200, height: 800 });
  await app.waitFor(notice);
  expect(app.texts()).toContain("发送结果未知。再次发送前，请先核对对话。");
  expect(app.texts()).not.toContain("  Recover this exact text\n");
  await app.press(copy);
  await app.waitFor("text:已复制");
  expect(app.clipboard()).toBe("  Recover this exact text\n");
  expect(app.value("id:composer")).toBe("New editable draft");
});

test("a revoked writer leaves recovery available in the read-only thread", async () => {
  const app = await open(entry, { platform: "macos", width: 1200, height: 800, host: { params: { revoked: "1" } } });
  await app.waitFor("id:thread-writer-revoked");
  await app.waitFor(copy);
  expect(app.shows("id:composer")).toBe(false);
  expect(app.shows(retry)).toBe(false);
  expect(app.texts()).toContain("接收机器的访问权限已撤销，发送结果未知。请核对历史记录，原文仍可复制。");
  expect(app.texts().join("\n")).not.toContain("dev_");
  expect(app.texts().join("\n")).not.toContain("Recover this exact text");
  await app.press(copy);
  await app.waitFor("text:已复制");
  expect(app.clipboard()).toBe("  Recover this exact text\n");
});

for (const platform of ["macos", "ios"] as const) {
  const start = (intent: string) => open(entry, { platform, width: platform === "ios" ? 390 : 1024,
    height: 800, host: { params: { intent, ...(platform === "ios" && { mobile: "1" }) } } });

  test(`send recovery ${platform} displays chips without moving them into the editable draft`, async () => {
    const app = await open(entry, { platform, width: platform === "ios" ? 390 : 1024, height: 800,
      host: { params: { chips: "1", intent: "unknown", ...(platform === "ios" && { mobile: "1" }) } } });
    await app.waitFor("text:附件 · fixture.pdf");
    expect(app.texts()).toContain("引用 · fixture.ts L1–2 · 不可恢复");
    expect(app.shows(retry)).toBe(true);
    await app.press(copy);
    await app.waitFor("text:已复制");
    expect(app.clipboard()).toBe("  Recover this exact text\n");
  });

  test(`send recovery ${platform} settles an accepted retry without an expiry notice`, async () => {
    const app = await start("accepted");
    await app.waitFor("text:发送结果未知。重试会沿用原消息。");
    await app.press(retry);
    await app.waitFor(notice, { state: "gone" });
    expect(app.texts()).not.toContain("安全重试期限已过，请在对话中核对发送结果。");
  });

  test(`send recovery ${platform} shows the refusal, then dismisses the copy`, async () => {
    const app = await start("refused");
    await app.waitFor(retry);
    await app.press(retry);
    await app.waitFor("text:未发送的消息");
    expect(app.texts()).toContain("机器正忙，请稍后重试。");
    expect(app.shows(retry)).toBe(false);
    await app.press(dismiss);
    await app.waitFor(notice, { state: "gone" });
  });

  test(`send recovery ${platform} keeps expired text available to copy or dismiss`, async () => {
    const app = await start("expired");
    await app.waitFor("text:安全重试期限已过，原文仍可复制。");
    expect(app.shows(retry)).toBe(false);
    expect(app.shows(copy)).toBe(true);
    await app.press(dismiss);
    await app.waitFor(notice, { state: "gone" });
  });

  test(`send recovery ${platform} clarifies retired sending device without showing ids or plaintext`, async () => {
    const app = await start("retired");
    await app.waitFor("text:原发送设备已停用，发送结果未知。当前设备无法重试，请核对对话或复制原文。");
    expect(app.shows(retry)).toBe(false);
    expect(app.shows(copy)).toBe(true);
    expect(app.texts().join("\n")).not.toContain("dev_");
    expect(app.texts().join("\n")).not.toContain("Recover this exact text");
    await app.press(copy);
    await app.waitFor("text:已复制");
    expect(app.clipboard()).toBe("  Recover this exact text\n");
    await app.press(dismiss);
    await app.waitFor(notice, { state: "gone" });
  });

  test(`send recovery ${platform} preserves unknown state for unsigned relay revocation notice and current retired device`, async () => {
    const relayApp = await start("relay-revoked");
    await relayApp.waitFor(retry);
    await relayApp.press(retry);
    await relayApp.waitFor("id:send-held-notice");
    expect(relayApp.texts()).toContain("中继报告权限已撤销（未验证），发送结果未知。请核对对话，原文仍可复制。");
    expect(relayApp.shows(retry)).toBe(true);
    expect(relayApp.shows(copy)).toBe(true);
    expect(relayApp.texts().join("\n")).not.toContain("dev_");
    expect(relayApp.texts().join("\n")).not.toContain("Recover this exact text");

    const senderApp = await start("sender-revoked");
    await senderApp.waitFor(retry);
    await senderApp.press(retry);
    await senderApp.waitFor("id:send-held-notice");
    expect(senderApp.texts()).toContain("当前设备已停用，原发送结果未知。无法重试，原文仍可复制，请重新登录核对。");
    expect(senderApp.shows(copy)).toBe(true);
    expect(senderApp.texts().join("\n")).not.toContain("dev_");
    expect(senderApp.texts().join("\n")).not.toContain("Recover this exact text");
  });
}

for (const width of [390, 1440]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`recovery notice layout ${width} ${colorScheme}`, async () => {
      const app = await open(entry, { platform: "macos", width, height: width === 390 ? 700 : 900, colorScheme });
      await app.waitFor(copy);
      const png = await app.screenshot().catch(() => new Uint8Array());
      if (png.length) await app.screenshot(`/private/tmp/bosun-486-recovery-${width}-${colorScheme}.png`);
    });
  }
}
