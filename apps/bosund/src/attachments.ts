// Bun does not provide an owner-only temporary directory or exclusive file creation.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BlobReference } from "@bosun/crypto";
import type { AttachmentMeta, ImageInput, ImageMime, UserInput } from "./adapters/types.ts";
import { CommandError } from "./commands.ts";

const IMAGE_EXTENSIONS: Readonly<Record<ImageMime, string>> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
};

export interface PreparedAttachments {
  message: UserInput;
  /** Set once the runtime owns the files for an accepted or uncertain run. */
  retained?: boolean;
  release(): Promise<void>;
}

export function attachmentSpool(home: string): string {
  return join(home, "runtime-attachments");
}

export function threadAttachmentSpool(root: string, thread: string): string {
  // Thread ids are opaque; an arbitrary legacy identifier cannot become a path.
  return join(root, Buffer.from(thread).toString("base64url"));
}

export async function resetAttachmentSpool(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

function reference(attachment: AttachmentMeta): BlobReference {
  const { size, blob, fileKey, storageId } = attachment;
  if (typeof blob !== "string" || typeof fileKey !== "string") throw new CommandError("attachment_unavailable");
  return { size, blob, fileKey, ...(storageId !== undefined ? { storageId } : {}) };
}

export async function prepareAttachments(
  root: string, input: UserInput,
  download: ((reference: BlobReference) => Promise<Uint8Array>) | undefined,
): Promise<PreparedAttachments | undefined> {
  if (!input.attachments?.length) return;
  if (!download) throw new CommandError("attachment_unavailable");
  let dir: string | undefined;
  const release = async () => {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  try {
    await mkdir(root, { mode: 0o700, recursive: true });
    dir = await mkdtemp(join(root, "delivery-"));
    const images: ImageInput[] = [];
    const files: string[] = [];
    for (const [index, attachment] of input.attachments.entries()) {
      const mime = attachment.mime as ImageMime;
      const extension = Object.hasOwn(IMAGE_EXTENSIONS, mime) ? IMAGE_EXTENSIONS[mime] : undefined;
      const path = join(dir, `attachment-${index + 1}${extension ? `.${extension}` : ""}`);
      const bytes = await download(reference(attachment));
      await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
      if (extension) images.push({ path, mime });
      else files.push(path);
    }
    return { message: { ...input, images, files }, release };
  } catch {
    await release();
    throw new CommandError("attachment_unavailable");
  }
}
