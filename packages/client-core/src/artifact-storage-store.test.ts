import { expect, test } from "bun:test";
import { loadArtifactStorage, saveArtifactStorage, type AccountSettingsStore } from "./index.ts";

test("keeps what each artifact page stored, and makes room by dropping the longest unused", async () => {
  const settings = new Map<string, unknown>();
  const store: AccountSettingsStore = {
    getSetting: async (account, key) => settings.get(`${account}/${key}`) ?? null,
    setSetting: async (account, key, value) => void (value === null ? settings.delete(`${account}/${key}`) : settings.set(`${account}/${key}`, value)),
    updateSetting: async (account, key, update) => store.setSetting(account, key, update(await store.getSetting(account, key))),
  };
  const big = { big: "x".repeat(4_900_000) };
  expect(await saveArtifactStorage(store, "a", "art_1", { vote: "b" }, 1)).toEqual([]);
  expect(await loadArtifactStorage(store, "a", "art_1")).toEqual({ vote: "b" });
  expect(await loadArtifactStorage(store, "b", "art_1")).toEqual({});
  for (const n of [2, 3, 4, 5]) expect(await saveArtifactStorage(store, "a", `art_${n}`, big, n)).toEqual([]);
  expect(await saveArtifactStorage(store, "a", "art_6", big, 6)).toEqual(["art_1", "art_2"]);
  expect(await loadArtifactStorage(store, "a", "art_2")).toEqual({});
  for (const n of [3, 4, 5, 6]) await saveArtifactStorage(store, "a", `art_${n}`, {}, 7);
  expect(settings.size).toBe(0);
});
