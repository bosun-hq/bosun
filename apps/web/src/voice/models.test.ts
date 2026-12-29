import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DETECTOR, downloadModels, filesFor, missingFiles, openModelStore, readModel, removeModel, SPEECH, VAD, type ModelFile, type ModelStore,
} from "./models.ts";

function memoryStore(kept: Record<string, Uint8Array> = {}): ModelStore & { files: Map<string, Uint8Array> } {
  const files = new Map(Object.entries(kept));
  return {
    files,
    list: async () => [...files.keys()],
    read: async name => files.get(name),
    write: async (name, bytes) => void files.set(name, bytes),
    remove: async name => void files.delete(name),
  };
}
const some = new Uint8Array(1);
const model = (name: string, content: string): ModelFile & { packed: Uint8Array } => {
  const packed = new Uint8Array(gzipSync(content));
  return { name, packed, bytes: packed.length, sha256: createHash("sha256").update(packed).digest("hex") };
};
const serve = (bodies: Record<string, Uint8Array>) => vi.fn(async (url: string | URL | Request) =>
  new Response((bodies[String(url).split("/").at(-1)!] ?? new Uint8Array()) as BodyInit));

afterEach(() => vi.unstubAllGlobals());

describe("speech models", () => {
  it("asks only for what a language needs and this device lacks", async () => {
    expect(filesFor("zh")).toEqual([VAD, SPEECH.zh]);
    expect(filesFor("en")).toEqual([VAD, SPEECH.en]);
    const store = memoryStore({ [VAD.sha256]: some, [SPEECH.zh.sha256]: some });
    expect(await missingFiles(store, "zh")).toEqual([]);
    expect(await missingFiles(store, "auto")).toEqual([DETECTOR, SPEECH.en]);
  });

  it("downloads, checks and keeps the files, and drops those of an earlier version", async () => {
    const [one, two] = [model("one.gz", "one"), model("two.gz", "two, longer")];
    vi.stubGlobal("fetch", serve({ "one.gz": one.packed, "two.gz": two.packed }));
    const store = memoryStore({ old: some, [VAD.sha256]: some });
    const progress: number[] = [];
    await downloadModels(store, [one, two], bytes => progress.push(bytes), new AbortController().signal);
    expect([...store.files.keys()]).toEqual([VAD.sha256, one.sha256, two.sha256]);
    expect(progress.at(-1)).toBe(one.bytes + two.bytes);
    expect(new TextDecoder().decode(await readModel(store, two))).toBe("two, longer");
  });

  it("keeps the whole files of a download that breaks off, and no wrong one", async () => {
    const [one, two] = [model("one.gz", "one"), model("two.gz", "two")];
    const wrong = two.packed.slice();
    wrong[wrong.length - 1]! ^= 1;
    vi.stubGlobal("fetch", serve({ "one.gz": one.packed, "two.gz": wrong }));
    const store = memoryStore();
    await expect(downloadModels(store, [one, two], () => {}, new AbortController().signal)).rejects.toThrow("wrong content");
    expect([...store.files.keys()]).toEqual([one.sha256]);
  });

  it("removes what both languages share with the last one", async () => {
    const store = memoryStore(Object.fromEntries(filesFor("auto").map(file => [file.sha256, some])));
    await removeModel(store, "en");
    expect([...store.files.keys()]).toEqual([VAD.sha256, DETECTOR.sha256, SPEECH.zh.sha256]);
    await removeModel(store, "zh");
    expect(store.files.size).toBe(0);
  });

  it("keeps the files with the app on a Mac", async () => {
    const fetched = vi.fn(async (_url: string, init: RequestInit) =>
      init.method ? new Response("{}") : new Response(JSON.stringify({ files: ["a"] })));
    vi.stubGlobal("fetch", fetched);
    const store = openModelStore({ baseUrl: "http://127.0.0.1:5000", token: "secret" });
    expect(await store.list()).toEqual(["a"]);
    await store.write("b", some);
    expect(fetched).toHaveBeenLastCalledWith("http://127.0.0.1:5000/api/desktop/voice-models/b",
      expect.objectContaining({ method: "PUT", body: some, headers: { "X-Bosun-Desktop-Token": "secret" } }));
    fetched.mockResolvedValueOnce(new Response("", { status: 500 }));
    await expect(store.write("b", some)).rejects.toThrow("500");
  });
});
