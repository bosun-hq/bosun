import { attachmentExport } from "bosun/attachment-export";
import type { Store } from "../store";
import { localUrl } from "./attachments";
import { MAX_ATTACHMENTS, pastedFileEntries, pendingFromPickedFiles, type PickedFileEntry } from "./attachment-storage";

export const PASTE_TEXT_LIMIT = 400 * 1024;

type Payload = { text: string; files: readonly File[]; uris: readonly string[] };
type PasteStore = Pick<Store, "checkAttachmentStorage" | "selectedId" | "addAttachments" | "addNewThreadAttachments" |
  "attachments" | "newThreadAttachments" | "storageWarning">;

function textFile(text: string, date: Date): PickedFileEntry {
  const two = (n: number) => String(n).padStart(2, "0");
  const day = [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join("");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(two).join("");
  const name = `pasted-text-${day}-${time}.txt`;
  const file = new File([text], name, { type: "text/plain" });
  return { name, type: file.type, size: file.size, file };
}

function clipboardName(uri: string) {
  const component = uri.replace(/\/+$/, "").split("/").at(-1) ?? "";
  try { return decodeURIComponent(component); }
  catch { return component; }
}

/** Some platforms report the same selection in both formats. Consume one
 * matching URL per File, preserving distinct paths that share a basename. */
function unmatchedUris(files: readonly File[], uris: readonly string[]) {
  const counts = new Map<string, number>();
  for (const file of files) counts.set(file.name, (counts.get(file.name) ?? 0) + 1);
  return [...new Set(uris)].filter(uri => {
    const name = clipboardName(uri);
    const remaining = counts.get(name);
    if (!remaining) return true;
    counts.set(name, remaining - 1);
    return false;
  });
}

/** File-manager pastes carry file URLs, never read a path out of the pasted text.
 * The native side verifies that the URL is still on the clipboard before opening it. */
async function localEntry(uri: string): Promise<PickedFileEntry> {
  const name = clipboardName(uri) || "文件";
  try {
    const { bytes, mime, size } = await attachmentExport.readPastedFile(uri);
    return { name, type: mime, size, file: new File([new Uint8Array(bytes)], name, { type: mime }) };
  } catch {
    return { name, type: "", size: 0, file: null };
  }
}

let lastStamp = 0;

/** Pair with pasteBehavior="report". insertText preserves the native selection,
 * input history and IME. File URLs can also carry the Finder filename as text. */
export async function handleComposerPaste(
  event: Payload, input: { insertText(text: string): void } | undefined, store: PasteStore,
  newThreadMachine?: () => string | undefined,
) {
  const { files, text } = event;
  const uris = unmatchedUris(files, event.uris);
  const plain = !files.length && !uris.length;
  if (plain && new TextEncoder().encode(text).byteLength <= PASTE_TEXT_LIMIT) {
    if (text) input?.insertText(text);
    return;
  }

  const target = newThreadMachine ?? store.selectedId;
  const id = target();
  const items = newThreadMachine ? store.newThreadAttachments : store.attachments;
  const count = plain ? 1 : files.length + uris.length;
  const full = () => items().length + count > MAX_ATTACHMENTS;
  const warn = (message: string) => store.storageWarning.set({ message });
  const limit = () => warn(`单条消息最多添加 ${MAX_ATTACHMENTS} 个附件`);
  if (full()) return limit();
  try {
    if (!(await store.checkAttachmentStorage()).available || id !== target()) return;
    const entries = plain ? [textFile(text, new Date())] : pastedFileEntries(files);
    for (const uri of uris) {
      if (id !== target()) return;
      entries.push(await localEntry(uri));
    }
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    const pending = await pendingFromPickedFiles(entries, lastStamp);
    if (target() !== id || full()) {
      for (const item of pending) {
        const url = localUrl(item.local);
        if (url) URL.revokeObjectURL(url);
      }
      if (target() === id) limit();
      return;
    }
    if (plain && pending[0]?.picked) pending[0].pastedText = true;
    if (newThreadMachine) await store.addNewThreadAttachments(pending, id ?? undefined);
    else await store.addAttachments(pending);
  } catch {
    if (target() === id) warn("无法添加粘贴的附件，请重试");
  }
}
