import { pdfPreview } from "bosun/pdf-preview";
import "../../assets/licenses/pdfium.txt?url";
import type { PdfRasterizer } from "./pdf-preview";

let inFlight: ReturnType<typeof pdfPreview.rasterize> | undefined;

export const rasterizePdf: PdfRasterizer = async (bytes, signal) => {
  // A cancelled preview can still be in its current page. Wait for that worker slot
  // without retaining bytes from another selection after its own cancellation.
  while (inFlight) {
    signal?.throwIfAborted();
    const worker = inFlight;
    await new Promise<void>((resolve, reject) => {
      const aborted = () => reject(signal?.reason);
      const done = () => {
        signal?.removeEventListener("abort", aborted);
        resolve();
      };
      signal?.addEventListener("abort", aborted, { once: true });
      void worker.then(done, done);
    });
  }
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  const cancel = () => pdfPreview.cancel(id);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const pages = pdfPreview.rasterize(bytes, id);
    inFlight = pages;
    // NSH copies the Uint8Array before it starts the native worker.
    bytes.fill(0);
    return await pages;
  } finally {
    inFlight = undefined;
    signal?.removeEventListener("abort", cancel);
  }
};
