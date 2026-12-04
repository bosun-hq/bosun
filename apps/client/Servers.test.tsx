import { expect, open, test } from "nsh/test";
import { serverDiscovery, type VerifiedServerSnapshot } from "./src/data/server-discovery";

const target = { threadId: "one", machineId: "writer", online: true };
const first = { listener: "first-listener", port: 3001, expiresAt: 100 };
const second = { listener: "second-listener", port: 3002, expiresAt: 200 };
const snapshot: VerifiedServerSnapshot = { ...target, expiresAt: 200, listeners: [first, second] };

test("discovery only presents fresh listeners for the current thread and writer", () => {
  expect(serverDiscovery(snapshot, target, "connected", 100)).toEqual({ state: "discovered", listeners: [second] });
  expect(serverDiscovery(snapshot, { ...target, threadId: "other" }, "connected", 10)).toEqual({ state: "unavailable" });
  expect(serverDiscovery(snapshot, { ...target, machineId: "other" }, "connected", 10)).toEqual({ state: "unavailable" });
  expect(serverDiscovery(snapshot, { ...target, online: false }, "connected", 10)).toEqual({ state: "offline" });
  expect(serverDiscovery(snapshot, target, "reconnecting", 10)).toEqual({ state: "offline" });
  expect(serverDiscovery(snapshot, target, "connected", 200)).toEqual({ state: "stale" });
});

const start = async () => {
  const app = await open("./testing/ServerDiscoveryTestApp.tsx", { platform: "macos", width: 500, height: 600, clock: {} });
  await app.waitFor("id:server-test-thread-ready");
  return app;
};

test("shows verified discovery without legacy details and disables both server actions", async () => {
  const app = await start();
  await app.press("id:discover");
  await app.waitFor("id:server:8080");
  expect(app.shows("id:server:8080 >> text:localhost:8080")).toBe(true);
  expect(app.shows("id:server:8080 >> text:经加密隧道")).toBe(true);
  await expect(app.press("id:open-server:8080")).rejects.toThrow("disabled");
  // 停止 is not in the row at all where it cannot run (no ports source here), not even as a disabled button.
  await app.hover("id:server:8080");
  expect(app.count("id:stop-server:8080")).toBe(0);
  expect(app.count("id:stop-slot:8080")).toBe(0);
  expect(app.shows("id:server:localhost:5173")).toBe(false);
  await app.press("id:switch");
  await app.waitFor("id:server:8080", { state: "gone" });
  expect(app.shows("id:details-servers")).toBe(false);
});

test("distinguishes empty, expired, and offline discoveries and removes outdated rows", async () => {
  const app = await start();
  await app.press("id:discover-empty");
  // Nothing to list: no section, no placeholder text.
  expect(app.shows("id:details-servers")).toBe(false);
  await app.press("id:discover");
  await app.waitFor("id:server:8080");
  await app.wait(4_000);
  await app.waitFor("id:server:8080", { state: "gone" });
  expect(app.shows("id:details-servers")).toBe(false);
  await app.press("id:discover");
  await app.waitFor("id:server:8080");
  await app.press("id:disconnect");
  await app.waitFor("id:server:8080", { state: "gone" });
  expect(app.shows("id:details-servers")).toBe(false);
});

test("the iPhone inspector omits the server section", async () => {
  const app = await open("./testing/ServerDiscoveryTestApp.tsx", { platform: "ios", width: 390, height: 844, clock: {} });
  await app.waitFor("id:server-test-thread-ready");
  await app.press("id:discover");
  expect(app.shows("id:details-servers")).toBe(false);
});
