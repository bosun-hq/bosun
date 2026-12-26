import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { defaultStagingRelayUrl } from "../packages/identity/src/staging-relay-default";
import { parseIosBuild, xcodeSettings } from "./build-ios-app";

const origin = "https://api.example.test";
const device = ["device", "--out", "out", "--version", "1.2.3", "--build", "4"];

test("a simulator build is a development app with the default or the given service", () => {
  expect(parseIosBuild(["simulator", "--out", "out"], {})).toMatchObject({ sdk: "iphonesimulator", channel: "development", out: resolve("out") });
  expect(parseIosBuild(["simulator", "--out", "out"], {}).apiOrigin).toBeUndefined();
  expect(parseIosBuild(["simulator", "--out", "out"], { VITE_BOSUN_API_ORIGIN: `${origin}/` }).apiOrigin).toBe(origin);
  expect(parseIosBuild(["simulator", "--out", "out", "--api-origin", origin], { VITE_BOSUN_API_ORIGIN: "https://other.test" }).apiOrigin).toBe(origin);
});

test("a device build names its channel, version and service", () => {
  const args = [...device, "--channel", "production", "--api-origin", origin];
  expect(parseIosBuild(args, {})).toEqual({
    sdk: "iphoneos", channel: "production", out: resolve("out"), version: "1.2.3", build: "4", apiOrigin: origin,
  });
  expect(() => parseIosBuild([...device, "--api-origin", origin], {})).toThrow("--channel");
  expect(() => parseIosBuild([...device, "--channel", "staging"], {})).toThrow("--api-origin");
  expect(() => parseIosBuild([...device, "--channel", "staging", "--api-origin", "http://127.0.0.1:1"], {})).toThrow("https://");
  expect(() => parseIosBuild([...args, "--version", "1.2"], {})).toThrow("--version");
  expect(() => parseIosBuild([...args, "--build", "0"], {})).toThrow("--build");
  expect(() => parseIosBuild([...args, "--test", "UDID"], {})).toThrow("--test");
  const staging = new URL(defaultStagingRelayUrl).host;
  expect(() => parseIosBuild([...device, "--channel", "production", "--api-origin", `https://${staging}`], {})).toThrow("staging");
});

test("a page that is already built keeps its own address", () => {
  expect(parseIosBuild(["simulator", "--out", "out", "--web", "page"], {}).web).toBe(resolve("page"));
  expect(() => parseIosBuild(["simulator", "--out", "out", "--web", "page", "--api-origin", origin], {})).toThrow("--web");
  expect(() => parseIosBuild([...device, "--channel", "production", "--api-origin", origin, "--web", "page"], {})).toThrow("--web");
});

test("only the production app has the production identity and Keychain entries", () => {
  const settings = (...args: string[]) => xcodeSettings(parseIosBuild(args, {}));
  const production = settings(...device, "--channel", "production", "--api-origin", origin);
  expect(production).toContain("BOSUN_APP_ID=dev.bosun.client");
  expect(production).toContain("BOSUN_KEYCHAIN_PREFIX=dev.bosun");
  expect(production).toContain("MARKETING_VERSION=1.2.3");
  const staging = settings(...device, "--channel", "staging", "--api-origin", origin);
  expect(staging).toContain("BOSUN_DISPLAY_NAME=Bosun Staging");
  expect(settings("simulator", "--out", "out")).toContain("BOSUN_APP_ID=dev.bosun.client.dev");
  for (const other of [staging, settings("simulator", "--out", "out")]) {
    expect(other.some(setting => setting.startsWith("BOSUN_KEYCHAIN_PREFIX"))).toBe(false);
  }
});

test("the page's address, rules and message channel are the same on both sides", async () => {
  const read = (path: string) => Bun.file(join(import.meta.dir, "..", path)).text();
  const [assets, bridge, shell, desktop] = await Promise.all([
    read("apps/ios/Sources/PageAssets.swift"), read("apps/ios/Sources/ShellBridge.swift"),
    read("packages/client-core/src/mobile/shell.ts"), read("apps/desktop/crates/bosun-desktop/src/web_host.rs"),
  ]);
  for (const rule of assets.matchAll(/"([a-z]+-(?:src|uri|ancestors) [^"]+)"/g)) expect(desktop).toContain(rule[1]!.split(" ")[0]!);
  expect(bridge).toContain('static let channel = "bosunShell"');
  expect(shell).toContain("messageHandlers?.bosunShell");
  // Every request the page can send has an answer in the app.
  const mobile = (await Promise.all(["shell", "stores", "push"].map(name => read(`packages/client-core/src/mobile/${name}.ts`)))).join("\n");
  const methods = [...new Set([...mobile.matchAll(/\.call(?:<[^>]*>)?\("([a-z.]+)"/g)].map(match => match[1]!)), "app.theme"];
  expect(methods.length).toBeGreaterThan(14);
  for (const method of methods) expect(bridge).toContain(`case "${method}":`);
});
