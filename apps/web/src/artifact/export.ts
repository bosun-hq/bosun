import type { ArtifactItem, ArtifactSite, BosunDataSource } from "@bosun/client-core";
import { saveBlob } from "../files/save.ts";
import { mobileShell } from "../mobile/shell.ts";

/** A site without its archive is saved as the one page it was put together into. */
const EXTENSION: Record<ArtifactItem["artifactKind"], string> = { html: ".html", site: ".html", markdown: ".md", text: ".txt", image: ".png" };

export function artifactFileName({ id, title, artifactKind }: Pick<ArtifactItem, "id" | "title" | "artifactKind">, extension = EXTENSION[artifactKind]): string {
  const stem = [...title.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").replace(/^\.+/, "").trim()].slice(0, 64).join("").trim() || id;
  return stem.toLowerCase().endsWith(extension) ? stem : `${stem}${extension}`;
}

/** Returns whether the app itself saved it: a browser and a phone show that themselves. */
export async function exportArtifact(source: BosunDataSource, item: ArtifactItem, site?: ArtifactSite): Promise<boolean> {
  const zipped = site?.archive[0] === 0x50 && site.archive[1] === 0x4b;
  const name = site ? artifactFileName(item, zipped ? ".zip" : ".tar") : artifactFileName(item);
  const blob = site ? new Blob([site.archive as BlobPart], { type: zipped ? "application/zip" : "application/x-tar" }) : new Blob([item.previewHtml ?? item.previewText ?? ""], { type: item.previewHtml === undefined ? "text/plain;charset=utf-8" : "text/html;charset=utf-8" });
  const shell = mobileShell();
  if (!shell) return saveBlob(source, name, blob);
  await shell.shareFile(name, blob.type, new Uint8Array(await blob.arrayBuffer()));
  return false;
}
