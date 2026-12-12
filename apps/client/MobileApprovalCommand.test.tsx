// Use native line metrics and the device width for iOS soft wraps:
// nsh test MobileApprovalCommand.test.tsx --target ios --device <udid>
import { expect, open, test } from "nsh/test";

const start = (fault: string) => open("./testing/ApprovalP0App.tsx", {
  platform: "ios",
  host: { params: { phone: "1", scene: "mobile-compact", fault } },
});

const commands = [
  { id: "m-sa-ap1", approve: "id:subagent-approve:m-sa-ap1" },
  { id: "m-st-long", approve: "id:approve:m-st-long" },
];

for (const fault of ["", "single-blank"]) {
  test(`iOS wrapped commands unlock only after showing the full ${fault ? "fallback" : "single"} text`, async () => {
    const app = await start(fault);
    await app.waitUntil(() => app.enabled("id:decline:m-st-long"));
    for (const { id, approve } of commands) {
      const full = `id:full-command:${id}`;
      expect(app.enabled(approve)).toBe(false);
      await app.press(`id:fold:${id}`);
      await app.waitFor(`${full} >> text:/review-target-end-marker-0123456789abcdefghijklmnopqrstuvwxyz-ok/`);
      await app.waitUntil(() => app.enabled(approve));
      expect(app.shows(`${full}:fallback`)).toBe(!!fault);
      expect(app.shows(`${full}:unverified`)).toBe(false);
      await app.press(`id:fold:${id}`);
      await app.waitFor(full, { state: "gone" });
      expect(app.enabled(approve)).toBe(false);
    }
  });
}

for (const fault of ["zero-text-height", "clipped-height"]) {
  test(`iOS wrapped commands keep approval locked on ${fault}`, async () => {
    const app = await start(fault);
    await app.waitUntil(() => app.enabled("id:decline:m-st-long"));
    for (const { id, approve } of commands) {
      await app.press(`id:fold:${id}`);
      await app.waitFor(`id:full-command:${id}:unverified`);
      await expect(app.press(approve)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
      await app.press(`id:fold:${id}`);
      await app.waitFor(`id:full-command:${id}`, { state: "gone" });
    }
    expect(app.enabled("id:decline:m-st-long")).toBe(true);
  });
}
