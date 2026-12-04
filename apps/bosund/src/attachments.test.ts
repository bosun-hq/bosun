import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBlob, sealBlob } from "@bosun/crypto";
import { prepareAttachments } from "./attachments.ts";

test("writer attachment files have private permissions and are cleaned when any blob fails verification", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-attachments-test-"));
  const good = sealBlob(new Uint8Array([1, 2, 3]));
  const bad = sealBlob(new Uint8Array([4, 5, 6]));
  const directory = join(home, "runtime-attachments");
  const input = { item: "item", text: "", origin: "user" as const, from: "device",
    attachments: [{ id: "png", name: "../escape.png", mime: "image/png", ...good.reference }],
  };
  const download = async (ref: typeof good.reference) => {
    const ciphertext = ref.blob === good.reference.blob ? good.ciphertext : bad.ciphertext.slice(0, -1);
    return openBlob(ref, ciphertext);
  };
  try {
    const prepared = await prepareAttachments(directory, input, download);
    const image = prepared?.message.images?.[0];
    expect(image?.path.startsWith(directory + "/")).toBe(true);
    expect((await stat(image!.path)).mode & 0o777).toBe(0o600);
    expect(await Bun.file(image!.path).bytes()).toEqual(new Uint8Array([1, 2, 3]));
    await prepared!.release();
    expect(await readdir(directory)).toEqual([]);

    const attachments = [...input.attachments, { id: "bad", name: "bad.txt", mime: "text/plain", ...bad.reference }];
    await expect(prepareAttachments(directory, { ...input, attachments }, download)).rejects.toMatchObject({ code: "attachment_unavailable" });
    expect(await readdir(directory)).toEqual([]);
    await expect(prepareAttachments(directory, input, undefined)).rejects.toMatchObject({ code: "attachment_unavailable" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
