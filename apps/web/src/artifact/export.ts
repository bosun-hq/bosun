import type { ArtifactItem, BosunDataSource } from "@bosun/client-core";
import { saveBlob } from "../files/save.ts";
import { mobileShell } from "../mobile/shell.ts";

/** A site is saved as the one page it was put together into. */
const EXTENSION: Record<ArtifactItem["artifactKind"], string> = { html: ".html", site: ".html", markdown: ".md", text: ".txt", image: ".png" };

export function artifactFileName({ id, title, artifactKind }: Pick<ArtifactItem, "id" | "title" | "artifactKind">): string {
  const extension = EXTENSION[artifactKind];
  const stem = [...title.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").replace(/^\.+/, "").trim()].slice(0, 64).join("").trim() || id;
  return stem.toLowerCase().endsWith(extension) ? stem : `${stem}${extension}`;
}

/** Returns whether the app itself saved it: a browser and a phone show that themselves. */
export async function exportArtifact(source: BosunDataSource, item: ArtifactItem): Promise<boolean> {
  const name = artifactFileName(item);
  const blob = new Blob([item.previewHtml ?? item.previewText ?? ""], { type: item.previewHtml === undefined ? "text/plain;charset=utf-8" : "text/html;charset=utf-8" });
  const shell = mobileShell();
  if (!shell) return saveBlob(source, name, blob);
  await shell.shareFile(name, blob.type, new Uint8Array(await blob.arrayBuffer()));
  return false;
}
