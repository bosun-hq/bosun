import { expect, test } from "bun:test";
import { AttachmentUploads } from "./attachment-uploads.ts";

test("a file goes to a thread once, to another thread again, and anew after it failed", async () => {
  const uploads = new AttachmentUploads<string>();
  const file = new Blob(["x"]);
  let sent = 0;
  const upload = async () => `ref_${++sent}`;
  expect(await Promise.all([uploads.start("a", file, upload), uploads.start("a", file, upload)])).toEqual(["ref_1", "ref_1"]);
  expect(await uploads.find("a", file)).toBe("ref_1");
  expect(uploads.find("b", file)).toBeUndefined();
  expect(await uploads.start("b", file, upload)).toBe("ref_2");
  uploads.forget("a", file);
  await expect(uploads.start("a", file, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
  expect(await uploads.start("a", file, upload)).toBe("ref_3");
});
