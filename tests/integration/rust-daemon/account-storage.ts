// The file storage of the fixture's account: an S3 bucket in this process.
import type { RelayOptions } from "../../../apps/api/src/server.ts";
import { BLOB_UPLOAD_PATH, s3BlobObjects } from "../../../apps/api/src/blobs.ts";

export async function accountStorage() {
  const bucket = "fixture";
  const objects = new Map<string, Uint8Array>();
  const state = { down: false, writes: 0 };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (state.down) return new Response(null, { status: 503 });
    const key = decodeURIComponent(new URL(request.url).pathname.slice(bucket.length + 2));
    if (request.method === "PUT") {
      const source = request.headers.get("x-amz-copy-source");
      const bytes = source ? objects.get(decodeURIComponent(source.replace(/^\//, "").slice(bucket.length + 1))) : await request.bytes();
      if (!bytes) return new Response(null, { status: 404 });
      objects.set(key, bytes);
      if (!source) state.writes++;
      return new Response(source ? '<CopyObjectResult><ETag>"copy"</ETag></CopyObjectResult>' : null, { headers: { "Content-Type": "application/xml" } });
    }
    if (request.method === "DELETE") { objects.delete(key); return new Response(null, { status: 204 }); }
    const bytes = objects.get(key);
    if (!bytes) return new Response(null, { status: 404 });
    return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), { headers: { "Content-Length": String(bytes.length) } });
  } });
  // The relay's address is part of its own settings.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop();
  const blobs: NonNullable<RelayOptions["blobs"]> = {
    uploadUrl: `http://127.0.0.1:${port}${BLOB_UPLOAD_PATH}`, allowInsecureUploadUrl: true,
    objects: s3BlobObjects({ bucket, endpoint: server.url.origin, accessKeyId: "fixture-id", secretAccessKey: "fixture-key",
      forcePathStyle: true, allowInsecureUrl: true }),
  };
  return { objects, state, port, blobs, stop: () => server.stop(true) };
}
