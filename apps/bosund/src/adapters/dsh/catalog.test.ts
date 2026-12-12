import { test, expect } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ManagedAcpCatalog } from "../managed-acp/catalog.ts";
import { probeCatalog } from "../managed-acp/catalog-probe.ts";

test("DSH reads grouped selects and ACP model state once per version and disposes the probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "bosun-test-catalog-"));
  const received = join(root, "received");
  const binary = join(root, "dsh");
  const open = () => new ManagedAcpCatalog({ file: join(root, "catalog.json"), ids: { model: "model", effort: "effort", mode: "mode" },
    now: Date.now, logPrefix: "dsh" });
  const install = (fixture: object) => {
    writeFileSync(binary, `#!${process.execPath}\nObject.assign(globalThis, {receivedLines:${JSON.stringify(received)},catalogFixture:${JSON.stringify(fixture)}});\nawait import(${JSON.stringify(join(import.meta.dir,"fixture.ts"))});`);
    chmodSync(binary, 0o700);
  };
  const probe = (version: string, timeout = 3000) => probeCatalog(open(), version, binary, { HOME: root }, timeout);
  try {
    const pair = JSON.stringify(["provider", "a"]);
    install({ result: { configOptions: [{ category: "model", id: "variant", type: "select", currentValue: pair,
      options: [{ group: "all", options: [{ value: pair, name: "A" }] }] }] } });
    expect(await probe("1")).toEqual([{ id: pair, label: "A", default: true }]);
    install({ result: { models: { currentModelId: "b", availableModels: [{ modelId: "b", name: "B" }] } } });
    expect(await probe("1")).toEqual([{ id: pair, label: "A", default: true }]);
    expect(await probe("2")).toEqual([{ id: "b", label: "B", default: true }]);
    install({ hang: true });
    expect(await probe("3", 500)).toBeUndefined();
    const messages = readFileSync(received, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(messages.map(m => m.method)).toEqual(["initialize","session/new","session/delete","initialize","session/new","session/delete","initialize","session/new"]);
    for (const message of messages.filter(m => m.method === "session/new")) expect(existsSync(message.params.cwd)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
