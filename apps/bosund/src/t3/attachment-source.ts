import { MAX_BLOB_PLAINTEXT_BYTES } from "@bosun/crypto";
// Bun has no descriptor API for opening only regular files without following symlinks.
import { constants } from "node:fs";
import { open } from "node:fs/promises";

export async function readT3Attachment(path: string): Promise<Uint8Array | null> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_BLOB_PLAINTEXT_BYTES) return null;
      const bytes = new Uint8Array(stat.size);
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      const end = await file.stat();
      return end.size === stat.size && end.mtimeMs === stat.mtimeMs && end.ctimeMs === stat.ctimeMs ? bytes : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
