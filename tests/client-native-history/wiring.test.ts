// The desktop wiring of the native history consent control, pinned against the Rust module it calls (no Rust build here) and the
// daemon socket protocol it answers. apps/client is ignored by `bun test`, so this lives where CI collects it.
import { expect, test } from "bun:test";

const text = (path: string) => Bun.file(new URL(`../../${path}`, import.meta.url)).text();

test("the native shell calls the module's two functions, only for the production local machine, and passes the account it is signed in to", async () => {
  const native = await text("apps/client/src/enrollment/native.ts");
  expect(native).toContain("localPair.getNativeHistoryConsent(identity.account)");
  expect(native).toContain("localPair.setNativeHistoryConsent(identity.account, device, enabled)");
  expect(native).toMatch(/const nativeHistoryConsent = useLocalMachine \?/);
  expect(native).toContain("...(nativeHistoryConsent && { nativeHistoryConsent })");
  const rust = await text("apps/client/ext/secure-store/src/local_pair.rs");
  expect(rust).toContain("pub async fn get_native_history_consent(");
  expect(rust).toContain("pub async fn set_native_history_consent(");
  expect(rust).toMatch(/pub struct NativeHistoryConsent \{\s*pub account: String,\s*pub device: String,\s*pub enabled: bool,/);
});

test("the daemon's socket takes the same status and choice shapes the port uses", async () => {
  const rust = await text("apps/client/ext/secure-store/src/local_pair.rs");
  expect(rust).toContain('"t": "native_history_get"');
  expect(rust).toContain('"t": "native_history_set", "account": account, "device": device, "enabled": enabled');
  const daemon = await text("apps/bosund/src/native-history/local-consent.ts");
  expect(daemon).toContain("native_history_error");
  expect(daemon).toContain("native_history_status");
});

test("the setting reaches the page only through the data source, and the page writes nothing else", async () => {
  const page = await text("apps/client/src/ui/settings/ImportPage.tsx");
  expect(page).toContain("s.nativeHistoryConsent");
  expect(page).not.toMatch(/commandActions|signCommand|sendCommand/);
  const session = await text("apps/client/src/data/live-session.ts");
  expect(session).toContain("...(nativeHistoryConsent && { nativeHistoryConsent })");
});
