import { ProtocolError } from "@bosun/protocol";
import { localFile } from "./attachments";
import { releasePreview, type FilePreview } from "./files";

export type PdfRasterizer = (verified: Uint8Array, signal?: AbortSignal) => Promise<{
  pages: { png: Uint8Array; width: number; height: number }[];
  truncated: boolean;
}>;

export const maxPdfInput = 8 * 1024 * 1024;

export async function previewPdf(bytes: Uint8Array, rasterize: PdfRasterizer, signal?: AbortSignal): Promise<FilePreview> {
  const checkCancelled = () => {
    if (signal?.aborted) throw new ProtocolError("cancelled", "PDF preview cancelled");
  };
  checkCancelled();
  const { pages, truncated } = await rasterize(bytes, signal).catch(error => {
    checkCancelled();
    throw error;
  });
  const preview: Extract<FilePreview, { kind: "pdf-raster" }> = { kind: "pdf-raster", pages: [], truncated };
  try {
    for (const { png, width, height } of pages) {
      checkCancelled();
      preview.pages.push({ image: await localFile(png, "image/png"), width, height });
    }
    checkCancelled();
    return preview;
  } catch (error) {
    releasePreview(preview);
    throw error;
  } finally {
    for (const { png } of pages) png.fill(0);
  }
}
