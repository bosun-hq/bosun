// A source-level check of the audited dialogs (#302). A press on the scrim cannot be tested in an nsh test (the popup covers the
// backdrop's middle, which is where `app.press` presses), so it is proven here instead: every modal `Dialog` and `Sheet` of the
// enrollment, account and settings flows spreads `guardedDialog` / `guardedSheet` (whose values `close-policy.test.ts` pins), no
// file sets a scrim or Escape close of its own, and each dialog that holds input wires its dirtiness and busy state from its own
// state. apps/client is ignored by `bun test` (bunfig.toml), so this file lives here, where CI collects it.
import { describe, expect, test } from "bun:test";

const client = new URL("../../apps/client/", import.meta.url).pathname;
const read = (path: string): Promise<string> => Bun.file(client + path).text();
const count = (text: string, needle: string): number => text.split(needle).length - 1;
/** How many times the JSX element `name` is opened (`<Dialog ` but not `<DialogTitle`, `<Sheet ` but not `<SheetFrame`). */
const opened = (text: string, name: string): number => (text.match(new RegExp(`<${name}[\\s/>]`, "g")) ?? []).length;

/** file -> how many `<Dialog` / `<Sheet` it draws, each of which must be guarded. */
const modals: Record<string, { dialogs: number; sheets: number }> = {
  "src/ui/enrollment/Onboarding.tsx": { dialogs: 1, sheets: 0 },
  "src/ui/enrollment/parts.tsx": { dialogs: 1, sheets: 0 },
  "src/ui/enrollment/MachineDialogs.tsx": { dialogs: 1, sheets: 0 },
  "src/ui/settings/AccountPage.tsx": { dialogs: 1, sheets: 0 },
  "src/ui/mobile/account/SignIn.tsx": { dialogs: 0, sheets: 1 },
  "src/ui/mobile/account/Approve.tsx": { dialogs: 0, sheets: 1 },
  "src/ui/mobile/settings/parts.tsx": { dialogs: 0, sheets: 1 },
};

describe("every modal of the audited flows is guarded", () => {
  for (const [path, expected] of Object.entries(modals)) {
    test(path, async () => {
      const source = await read(path);
      expect(opened(source, "Dialog")).toBe(expected.dialogs);
      expect(opened(source, "Sheet")).toBe(expected.sheets);
      expect(count(source, "{...guardedDialog}")).toBe(expected.dialogs);
      // The sheet frame spreads `guardedSheet` only for a sheet that holds input; the others stay a list of actions.
      expect(count(source, "guardedSheet")).toBeGreaterThanOrEqual(expected.sheets);
      // Nothing re-enables a scrim or Escape close next to the spread.
      expect(source).not.toContain("closeOnBackdropPress");
      expect(source).not.toContain("closeOnEscape");
    });
  }

  test("the iPhone settings sheet frame guards a sheet only when it holds input", async () => {
    const source = await read("src/ui/mobile/settings/parts.tsx");
    expect(source).toContain("guarded ? guardedSheet : { closeOnSwipe: true }");
    expect(source).toContain("const guarded = props.dirty !== undefined");
  });
});

describe("each dialog that holds input wires its dirtiness and its busy state", () => {
  const wiring: Record<string, string[]> = {
    "src/ui/enrollment/Onboarding.tsx": ["dirty: flow.dirty", "busy,", "resetOn:", "close: flow.dismiss"],
    "src/enrollment/onboarding.ts": ["signInDirty({ kind: screen().kind, ...drafts() })", 'import { signInDirty } from "./dirty"'],
    "src/ui/enrollment/AccountPanels.tsx": ['sponsorPanelDirty("sas")', 'sponsorPanelDirty("confirm-client")'],
    "src/ui/enrollment/MachineDialogs.tsx": [
      "machineCodeDirty(code())", 'sponsorPanelDirty("machine-sas")', 'sponsorPanelDirty("confirm-machine")',
    ],
    "src/ui/settings/AccountPage.tsx": [
      "relayDirty(value())", "renameDirty(value(), start)", "recoveryTestDirty(value(), state())",
      "busy: () => props.dismissable === false",
    ],
    "src/ui/mobile/account/SignIn.tsx": ["relayDirty(value())", "busy, close: props.close"],
    "src/ui/mobile/account/Approve.tsx": ["approvalSheetDirty(step().kind)", "resetOn: () => step().kind"],
    "src/ui/mobile/settings/AccountPage.tsx": ["renameDirty(value(), start)"],
  };
  for (const [path, snippets] of Object.entries(wiring)) {
    test(path, async () => {
      const source = await read(path);
      for (const snippet of snippets) expect(source).toContain(snippet);
    });
  }

  test("the relay, rename, sign-out and recovery backup dialogs block Escape while their request is in flight", async () => {
    const source = await read("src/ui/settings/AccountPage.tsx");
    const protectedDialogs = ["relay", "rename", "passphrase", "passphrase-clear", "local-only", "signout"];
    expect(count(source, "dismissable={!busy()}")).toBe(protectedDialogs.length);
    for (const name of protectedDialogs) {
      const opening = source.split(`<Modal id="settings-${name}-dialog"`)[1]?.split("footer=")[0];
      expect(opening?.split("</Modal>")[0]).toContain("dismissable={!busy()}");
    }
  });

  test("the sign-in flow's dirtiness reads the flow's own drafts and step, and its Escape is bound only while the dialog shows", async () => {
    const gate = await read("src/ui/enrollment/Onboarding.tsx");
    expect(gate).toContain('active: () => flow.dialogOpen() && screen().kind !== "loading" && screen().kind !== "verified"');
    const flow = await read("src/enrollment/onboarding.ts");
    expect(flow).toContain("function dismiss(): boolean");
    expect(flow).toContain("return false;");
  });
});

describe("the discard question", () => {
  test("放弃 is disabled while a request is in flight on both platforms", async () => {
    expect(await read("src/ui/closeGuard.tsx")).toContain('disabled={props.guard.busy()} onPress={props.guard.discard}');
    expect(await read("src/ui/mobile/kit.tsx")).toContain('disabled={props.guard.busy()} onPress={props.guard.discard}');
  });

  test("the cross is drawn after the dialog's content so nothing paints over it", async () => {
    for (const path of ["src/ui/enrollment/Onboarding.tsx", "src/ui/enrollment/parts.tsx"]) {
      const source = await read(path);
      expect(source.indexOf("Last, so nothing later in the dialog is drawn over it")).toBeGreaterThan(-1);
      expect(source.indexOf("Last, so nothing later")).toBeLessThan(source.indexOf("DiscardConfirm guard"));
    }
    const forms = await read("src/ui/enrollment/Onboarding.tsx");
    expect(forms.indexOf('testID="sign-in-close"')).toBeGreaterThan(forms.indexOf('testID="enrollment-discard-local"'));
  });

  test("the inputs the question returns to are focused when drawn", async () => {
    expect(await read("src/ui/enrollment/parts.tsx")).toContain("autoFocus={props.autoFocus}");
    for (const [path, id] of [
      ["src/ui/enrollment/OnboardingForms.tsx", 'id="recovery-input" label="恢复码" autoFocus'],
      ["src/ui/enrollment/MachineDialogs.tsx", 'id="remote-machine-code" label="配对码" autoFocus'],
      ["src/ui/settings/AccountPage.tsx", 'id="settings-relay-input" label="服务器地址" autoFocus'],
      ["src/ui/settings/AccountPage.tsx", 'id="settings-rename-input" label="名称" autoFocus'],
      ["src/ui/settings/AccountPage.tsx", 'id="settings-recovery-input" label="恢复码" autoFocus'],
    ] as const) expect(await read(path)).toContain(id);
  });
});
