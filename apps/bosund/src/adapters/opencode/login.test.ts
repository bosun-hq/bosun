import { expect, test } from "bun:test";
import { readRuntimeModels } from "@bosun/identity";
import { resolveSettings } from "../../thread-settings.ts";
import { parseOpencodeModels } from "./login.ts";

const models = (provider: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${provider}/model-${index}`);

test("a late OpenCode free model can be selected through the published catalog", () => {
  const free = "opencode/deepseek-v4.1-flash-free";
  const ids = [...models("other", 61), ...models("opencode", 18), free, free, "opencode/another-free"];
  const catalog = readRuntimeModels(parseOpencodeModels(ids.join("\n")))!;
  expect(catalog).toHaveLength(32);
  expect(catalog.filter(m => m.default).map(m => m.id)).toEqual(["opencode/model-0"]);
  expect(catalog.filter(m => m.id.startsWith("other/")).map(m => m.id)).toEqual(models("other", 16));
  expect(catalog.filter(m => m.id === free)).toHaveLength(1);
  expect(resolveSettings(catalog, { model: free }).model).toBe(free);
  expect(() => resolveSettings(catalog, { model: "opencode/unknown-free" })).toThrow();
});

test("an already visible free choice leaves the native order and default intact", () => {
  const visible = ["opencode/first", "opencode/first-free", ...models("opencode", 30)];
  const ids = [...visible, "opencode/second-free"];
  expect(parseOpencodeModels(ids.join("\n"))?.map(m => m.id)).toEqual(visible);
  expect(parseOpencodeModels("opencode/first\nopencode/second\nopencode/last-free")?.map(m => m.id))
    .toEqual(["opencode/first", "opencode/second", "opencode/last-free"]);
});

test("a single OpenCode slot stays reserved for its default", () => {
  const others = Array.from({ length: 31 }, (_, i) => `p${i}/first`);
  const ids = ["opencode/default", ...others, "opencode/last-free"];
  const catalog = parseOpencodeModels(ids.join("\n"))!;
  expect(catalog).toHaveLength(32);
  expect(catalog[0]).toMatchObject({ id: "opencode/default", default: true });
  expect(catalog.slice(1).map(m => m.id).sort()).toEqual(others.sort());
});
