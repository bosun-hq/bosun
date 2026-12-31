import type { BosunDataSource } from "@bosun/client-core";

/** Saves a file to the downloads of this device. Returns whether the app itself did it: a browser shows its own downloads. */
export async function saveBlob(source: Pick<BosunDataSource, "saveFile">, name: string, blob: Blob): Promise<boolean> {
  if (source.saveFile) {
    await source.saveFile(name, new Uint8Array(await blob.arrayBuffer()));
    return true;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // The browser reads the address after the click.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return false;
}
