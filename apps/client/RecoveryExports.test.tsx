// Headless native-boundary tests. The AppKit print panel itself is exercised separately.
import { expect, open, test } from "nsh/test";

for (const action of ["save", "print"] as const) {
  test(`recovery ${action}: cancellation and failure leave controls usable`, async () => {
    let calls = 0;
    const args: unknown[][] = [];
    const app = await open("./testing/EnrollmentTestApp.tsx", {
      platform: "macos", width: 1200, height: 800, clock: {}, host: { params: { mode: "first-replace" } },
      modules: { "bosun/attachment-export": {
        [action === "save" ? "attachmentExport.save" : "attachmentExport.printRecoveryCode"]: (...values: unknown[]) => {
          calls++;
          args.push(values);
          if (calls === 2) throw new Error("synthetic private diagnostic");
          return calls === 3;
        },
      } },
    });
    await app.press("id:enrollment-sign-in");
    await app.waitFor("id:recovery-code");
    const button = action === "save" ? "id:recovery-save-file" : "id:recovery-print";
    await app.press(button);
    expect(calls).toBe(1);
    expect(app.enabled(button)).toBe(true);
    // A cancelled save is silent. A print that returns false may have shown no panel at all (no default
    // printer), so it says so and points at the file export.
    if (action === "print") expect(app.shows("text:没有打印。没有出现打印面板时，请改用保存为文件。")).toBe(true);
    else expect(app.shows("id:recovery-export-status")).toBe(false);
    expect(app.enabled("id:enrollment-saved")).toBe(false);
    await app.press(button);
    await app.waitFor(action === "save" ? "text:无法保存文件，请换个位置或改用复制。" : "text:无法打印，请改用复制或保存为文件。");
    expect(app.texts().join(" ")).not.toContain("synthetic private diagnostic");
    expect(app.enabled(button)).toBe(true);
    await app.press(button);
    // Success shows no status line (the board has none): the failure line goes and the button is usable again.
    await app.waitFor("id:recovery-export-status", { state: "gone" });
    expect(app.enabled(button)).toBe(true);
    expect(calls).toBe(3);
    expect(app.enabled("id:enrollment-saved")).toBe(false);
    if (action === "print") expect(args[0]![0]).toBe("7QK4-M2XD-9PRA-H3VN-B8ZE-T6WC-J1YF-5GLS");
    else {
      expect(args[0]![0]).toBe("Bosun-Recovery-Code.txt");
    }
  });
}
