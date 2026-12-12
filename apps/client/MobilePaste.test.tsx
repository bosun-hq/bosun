import { expect, open, test } from "nsh/test";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;

for (const isNew of [true, false]) {
  test(`paste in ${isNew ? "a new thread" : "a reply"} preserves the draft and routes oversized text, files and images to that tray`, async () => {
    const app = await open(isNew ? "./testing/MobileNewThreadApp.tsx" : "./testing/ThreadComposerApp.tsx", phone);
    const input = isNew ? "id:new-thread-input" : "id:composer";
    const tray = isNew ? "id:new-thread-attachments" : "id:composer-attachments";
    const trigger = isNew ? "id:new-thread" : "id:thread:t-sync";
    await app.waitFor(trigger);
    await app.press(trigger);
    await app.waitFor(input);
    await app.paste(input, { text: "检查这段日志" });
    expect(app.value(input)).toBe("检查这段日志");

    await app.paste(input, { text: "字".repeat(136534) });
    await app.waitFor(`${tray} >> id:pasted-text-notice`);
    expect(app.texts().some(line => /^pasted-text-\d{8}-\d{6}\.txt$/.test(line))).toBe(true);
    expect(app.value(input)).toBe("检查这段日志");
    await app.paste(input, { files: ["./testing/fixtures/callback-checklist.png", "./testing/fixtures/projectModels.ts"] });
    await app.waitFor(`${tray} >> text:callback-checklist.png`);
    await app.waitFor(`${tray} >> text:projectModels.ts`);
    expect(app.value(input)).toBe("检查这段日志");
  });
}
