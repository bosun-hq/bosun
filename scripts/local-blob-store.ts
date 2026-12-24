import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BLOB_UPLOAD_PATH, s3BlobObjects, type BlobOptions } from "../apps/api/src/blobs.ts";

const BUCKET = "bosun-local";

/**
 * Stores a local relay's encrypted attachments as files in a folder, behind the part of the S3 protocol that the relay,
 * the web app and the daemon use. For development and tests: it listens on this computer only and checks no signature.
 */
export function startLocalBlobStore(options: { folder: string; relayOrigin: string; webOrigin: string }) {
  mkdirSync(options.folder, { recursive: true, mode: 0o700 });
  // The names are hashes, so no key can leave the folder.
  const path = (key: string) => join(options.folder, new Bun.CryptoHasher("sha256").update(key).digest("hex"));
  const cors = {
    "Access-Control-Allow-Origin": options.webOrigin,
    "Access-Control-Allow-Methods": "GET, PUT",
    "Access-Control-Allow-Headers": "*",
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const respond = (status: number, body: string | Bun.BunFile | null = null, headers = {}) => new Response(body, { status, headers: { ...cors, ...headers } });
      const prefix = `/${BUCKET}/`;
      const { pathname } = new URL(request.url);
      if (!pathname.startsWith(prefix)) return respond(404);
      const target = path(decodeURIComponent(pathname.slice(prefix.length)));
      switch (request.method) {
        case "OPTIONS":
          return respond(204);
        case "PUT": {
          const source = request.headers.get("x-amz-copy-source");
          if (!source) {
            await Bun.write(target, await request.arrayBuffer());
            return respond(200);
          }
          const original = Bun.file(path(source.slice(prefix.length)));
          if (!await original.exists()) return respond(404);
          await Bun.write(target, original);
          return respond(200, "<CopyObjectResult></CopyObjectResult>");
        }
        case "GET":
        case "HEAD": {
          const file = Bun.file(target);
          if (!await file.exists()) return respond(404);
          return request.method === "GET" ? respond(200, file) : respond(200, null, { "Content-Length": String(file.size) });
        }
        case "DELETE":
          rmSync(target, { force: true });
          return respond(204);
        default:
          return respond(405);
      }
    },
  });
  const blobs: Omit<BlobOptions, "now" | "active" | "managed"> = {
    uploadUrl: options.relayOrigin + BLOB_UPLOAD_PATH,
    allowInsecureUploadUrl: true,
    objects: s3BlobObjects({
      bucket: BUCKET, endpoint: server.url.origin, region: "us-east-1", accessKeyId: "local", secretAccessKey: "local",
      forcePathStyle: true, allowInsecureUrl: true,
    }),
  };
  return { blobs, stop: () => server.stop(true) };
}
