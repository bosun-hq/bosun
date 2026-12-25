import { render, screen } from "@testing-library/react";
import { DemoDataSource } from "@bosun/client-core";
import { afterEach, expect, it } from "vitest";
import { DesktopSettingsPage } from "./components/DesktopSettingsPage.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

afterEach(() => {
  delete window.__BOSUN_DESKTOP_BRIDGE__;
});

const show = () => {
  const source = new DemoDataSource();
  Object.assign(source, { mode: "live", relayUrl: "wss://own.example/ws" });
  const none = () => {};
  render(
    <PreferencesProvider>
      <DesktopSettingsPage source={source} accountKey="a" initialSection="account" onClose={none} onOpenUsage={none} onSwitchToSignIn={none} />
    </PreferencesProvider>,
  );
};

it("shows the server that the desktop app is really connected to", () => {
  window.__BOSUN_DESKTOP_BRIDGE__ = { client: "bosun-desktop", baseUrl: "http://127.0.0.1:1", token: "t" };
  show();
  expect(screen.getByTestId("settings-server-address")).toHaveTextContent("wss://own.example/ws");
  // The address saved here would only be for the web page.
  expect(screen.queryByLabelText("中继地址")).toBeNull();
});

it("still lets the web client change its address", () => {
  show();
  expect(screen.getByLabelText("中继地址")).toBeInTheDocument();
});
