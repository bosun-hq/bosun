// The whole window (AppShell) with the fake login-methods port, to test what the window's own shortcuts do while a dialog holds an unsaved
// recovery code. Synthetic data only.
import { mount } from "nsh";
import { FakeProjectSource } from "./fixtures/projects";
import { AppShell } from "../src/AppShell";
import { fakeLoginMethods } from "../src/data/fakeLoginMethods";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import type { SettingsAccount } from "../src/ui/settings/AccountPage";

mount(() => {
  const store = createStore(new FakeDataSource());
  void store.load();
  const account: SettingsAccount = { name: "demo", email: "us***@example.test", loginMethods: "邮箱", loginMethodsPort: fakeLoginMethods(), signOut: async () => {} };
  return <AppShell store={store} projectSource={new FakeProjectSource()} settingsAccount={account} />;
});
