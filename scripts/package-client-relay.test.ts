import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRelayLoopback } from "@bosun/protocol";
import manifest from "../apps/client/nsh.json" with { type: "json" };
import { defaultStagingRelayUrl } from "../packages/identity/src/staging-relay-default";
import { packagedNetworkHosts, withProductionClient, withStagingClient } from "./package-client-relay";

const loopback = (host: string) => isRelayLoopback(host.replace(/:\d+$/, "").toLowerCase());
let repo: string;
let client: string;

beforeEach(async () => {
  repo = mkdtempSync(join(tmpdir(), "bosun-client-relay-"));
  client = join(repo, "apps", "client");
  mkdirSync(client, { recursive: true });
  await Bun.write(join(client, "nsh.json"), JSON.stringify(manifest));
  await Bun.write(join(client, "App.tsx"), "// Local development entry\n");
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

test("the development manifest grants loopback, so a local account service needs no manifest edit", () => {
  const hosts = manifest.capabilities.network.hosts;
  // Port-less entries: NSH grants a host entry without a port on every port, as `ws://127.0.0.1:<port>/ws` needs.
  expect(hosts).toContain("127.0.0.1");
  expect(hosts).toContain("localhost");
  expect(hosts.every(host => !host.includes(":"))).toBe(true);
  // The default staging relay stays granted and stays the default.
  expect(hosts).toContain(new URL(defaultStagingRelayUrl).hostname);
});

test("packaged hosts drop every loopback form and keep the rest", () => {
  expect(packagedNetworkHosts(["relay-staging.example.test", "127.0.0.1", "localhost", "LOCALHOST:8787", "127.0.0.2:9", "[::1]"]))
    .toEqual(["relay-staging.example.test"]);
  expect(packagedNetworkHosts(manifest.capabilities.network.hosts)).toEqual([new URL(defaultStagingRelayUrl).hostname]);
});

test("a release build grants exactly its relay host, never the development loopback hosts", async () => {
  const endpoint = new URL("wss://release.example.test/ws");
  let seen: { hosts: string[]; entry: string } | undefined;
  await withProductionClient(client, endpoint, async (directory) => {
    const scoped = await Bun.file(join(directory, "nsh.json")).json();
    seen = { hosts: scoped.capabilities.network.hosts, entry: await Bun.file(join(directory, "App.tsx")).text() };
    expect(scoped.capabilities).toEqual({ ...manifest.capabilities, network: { hosts: ["release.example.test"] } });
  });
  expect(seen!.hosts).toEqual(["release.example.test"]);
  expect(seen!.hosts.some(loopback)).toBe(false);
  expect(seen!.entry).toContain(`mountClient("${endpoint.href}")`);
  expect(await Bun.file(join(client, "nsh.json")).json()).toEqual(manifest);
});

test("a staging package built from the development client keeps its entry and hosts but no loopback host", async () => {
  let directoryUsed: string | undefined;
  await withStagingClient(client, async (directory) => {
    directoryUsed = directory;
    const scoped = await Bun.file(join(directory, "nsh.json")).json();
    expect(scoped.capabilities.network).toEqual({ hosts: [new URL(defaultStagingRelayUrl).hostname] });
    expect({ ...scoped.capabilities, network: undefined }).toEqual({ ...manifest.capabilities, network: undefined });
    expect(await Bun.file(join(directory, "App.tsx")).text()).toBe("// Local development entry\n");
  });
  expect(existsSync(directoryUsed!)).toBe(false);
  // The checkout's own manifest keeps loopback for local development.
  expect(await Bun.file(join(client, "nsh.json")).json()).toEqual(manifest);
});
