/** The speech models: where they come from, and where this device keeps them. */
import type { VoiceLanguage, VoiceLanguageChoice } from "./engine.ts";

/** Fixed to one commit. The pages of the apps for macOS and iOS may load from this directory only (`connect-src`). */
const SOURCE = "https://raw.githubusercontent.com/dkaraush/tinyasr/8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0/models/";

export interface ModelFile {
  name: string;
  /** Of the compressed file, which is what is downloaded and kept. */
  bytes: number;
  /** Also the name under which the file is kept, so a new version never meets an old one. */
  sha256: string;
}

export const VAD: ModelFile = { name: "silero_vad.onnx.gz", bytes: 1_936_861, sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13" };
export const DETECTOR: ModelFile = { name: "tinylid.bin.gz", bytes: 3_878_012, sha256: "3c5a84e8ef21c8245f07a9fe1f3ea2c0bf1366b2a2db7ecc26668d491ecf8e79" };
export const SPEECH: Record<VoiceLanguage, ModelFile> = {
  zh: { name: "zh.tzf.gz", bytes: 37_248_441, sha256: "5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea" },
  en: { name: "en-ru-uk.tzf.gz", bytes: 33_400_935, sha256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53" },
};
const ALL: readonly ModelFile[] = [VAD, DETECTOR, SPEECH.zh, SPEECH.en];

export const filesFor = (choice: VoiceLanguageChoice): readonly ModelFile[] =>
  choice === "auto" ? ALL : [VAD, SPEECH[choice]];

export const sizeOf = (files: readonly ModelFile[]): number => files.reduce((sum, file) => sum + file.bytes, 0);
export const megabytes = (bytes: number): number => Math.round(bytes / 1_000_000);

export interface ModelStore {
  /** The hashes of what is kept. */
  list(): Promise<string[]>;
  read(sha256: string): Promise<Uint8Array | undefined>;
  write(sha256: string, bytes: Uint8Array): Promise<void>;
  remove(sha256: string): Promise<void>;
}

/** The app for macOS keeps the files itself: its page has a new origin, and so an empty database, at every launch. */
export interface DesktopHost { baseUrl: string; token: string }

function desktopStore({ baseUrl, token }: DesktopHost): ModelStore {
  const call = async (name: string, init: RequestInit = {}) => {
    const answer = await fetch(`${baseUrl}/api/desktop/voice-models${name}`, {
      ...init, cache: "no-store", headers: { "X-Bosun-Desktop-Token": token },
    });
    if (!answer.ok && answer.status !== 404) throw new ModelStoreError(`The app answered ${answer.status}`);
    return answer;
  };
  return {
    list: async () => ((await (await call("")).json()) as { files?: string[] }).files ?? [],
    read: async sha256 => {
      const answer = await call(`/${sha256}`);
      return answer.ok ? new Uint8Array(await answer.arrayBuffer()) : undefined;
    },
    write: async (sha256, bytes) => void await call(`/${sha256}`, { method: "PUT", body: bytes as BufferSource }),
    remove: async sha256 => void await call(`/${sha256}`, { method: "DELETE" }),
  };
}

function browserStore(): ModelStore {
  const run = async <T>(mode: IDBTransactionMode, use: (files: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open("bosun-voice", 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore("models");
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction("models", mode);
        const request = use(transaction.objectStore("models"));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onerror = transaction.onabort = () => reject(transaction.error ?? request.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    list: async () => (await run("readonly", files => files.getAllKeys())).map(String),
    read: sha256 => run<Uint8Array | undefined>("readonly", files => files.get(sha256)),
    write: async (sha256, bytes) => {
      try {
        await run("readwrite", files => files.put(bytes, sha256));
      } catch (error) {
        throw new ModelStoreError(String(error));
      }
    },
    remove: async sha256 => void await run("readwrite", files => files.delete(sha256)),
  };
}

export const openModelStore = (host: DesktopHost | null): ModelStore => (host ? desktopStore(host) : browserStore());

/** This device could not keep a model. */
export class ModelStoreError extends Error {}

export async function missingFiles(store: ModelStore, choice: VoiceLanguageChoice): Promise<ModelFile[]> {
  const kept = new Set(await store.list());
  return filesFor(choice).filter(file => !kept.has(file.sha256));
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");

/** Downloads the files one after the other. Each is kept as soon as it is whole, so a second try goes on from there. */
export async function downloadModels(
  store: ModelStore, files: readonly ModelFile[], onProgress: (bytes: number) => void, signal: AbortSignal,
): Promise<void> {
  const known = new Set(ALL.map(file => file.sha256));
  for (const old of await store.list()) if (!known.has(old)) await store.remove(old);
  let done = 0;
  for (const file of files) {
    const answer = await fetch(SOURCE + file.name, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
    if (!answer.ok || !answer.body) throw new Error(`${file.name}: ${answer.status}`);
    const bytes = new Uint8Array(file.bytes);
    let filled = 0;
    const reader = answer.body.getReader();
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      if (filled + value.length > bytes.length) throw new Error(`${file.name}: too long`);
      bytes.set(value, filled);
      filled += value.length;
      onProgress(done + filled);
    }
    if (hex(await crypto.subtle.digest("SHA-256", bytes)) !== file.sha256) throw new Error(`${file.name}: wrong content`);
    signal.throwIfAborted();
    await store.write(file.sha256, bytes);
    done += file.bytes;
  }
}

/** Removes a language's model, and with the last one also what both share. */
export async function removeModel(store: ModelStore, language: VoiceLanguage): Promise<void> {
  await store.remove(SPEECH[language].sha256);
  const kept = await store.list();
  if (kept.includes(SPEECH[language === "zh" ? "en" : "zh"].sha256)) return;
  for (const file of [VAD, DETECTOR]) await store.remove(file.sha256);
}

/** A kept model, unpacked. */
export async function readModel(store: ModelStore, file: ModelFile): Promise<Uint8Array> {
  const packed = await store.read(file.sha256);
  if (!packed) throw new Error(`${file.name} is missing`);
  const stream = new Blob([packed as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
