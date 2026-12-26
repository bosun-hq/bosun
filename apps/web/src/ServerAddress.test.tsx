import { fireEvent, render, screen } from "@testing-library/react";
import { DemoDataSource } from "@bosun/client-core";
import { afterEach, expect, it, vi } from "vitest";
import { DesktopSettingsPage } from "./components/DesktopSettingsPage.tsx";
import { PreferencesProvider } from "./state/preferences.tsx";

afterEach(() => {
  delete window.__BOSUN_DESKTOP_BRIDGE__;
});

const show = (onSwitchToSignIn = () => {}) => {
  const source = new DemoDataSource();
  Object.assign(source, { mode: "live", relayUrl: "wss://own.example/ws" });
  const none = () => {};
  render(
    <PreferencesProvider>
      <DesktopSettingsPage source={source} accountKey="a" initialSection="account" onClose={none} onOpenUsage={none} onSwitchToSignIn={onSwitchToSignIn} />
    </PreferencesProvider>,
  );
};

it("shows the server that the desktop app is really connected to", () => {
  window.__BOSUN_DESKTOP_BRIDGE__ = { client: "bosun-desktop", baseUrl: "http://127.0.0.1:1", token: "t" };
  show();
  expect(screen.getByTestId("settings-server-address")).toHaveTextContent("wss://own.example/ws");
  // The address saved here would only be for the web page.
  expect(screen.queryByTestId("settings-relay-change")).toBeNull();
});

it("still lets the web client change its address", () => {
  const signOut = vi.fn();
  show(signOut);
  fireEvent.click(screen.getByTestId("settings-relay-change"));
  const input = screen.getByTestId("settings-relay-input");
  fireEvent.change(input, { target: { value: "http://not a server" } });
  fireEvent.click(screen.getByTestId("settings-relay-confirm"));
  expect(screen.getByTestId("settings-relay-error")).toBeInTheDocument();
  expect(signOut).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "https://other.example" } });
  fireEvent.click(screen.getByTestId("settings-relay-confirm"));
  expect(signOut).toHaveBeenCalledOnce();
});
