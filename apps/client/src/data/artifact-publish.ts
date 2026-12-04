import { sha256 } from "@bosun/crypto";
import {
  b64u, isArtifactEntryPath, MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_SITE_ARCHIVE_BYTES,
  MAX_ARTIFACT_SITE_CONTENT_BYTES, MAX_ARTIFACT_SITE_FILES, ProtocolError,
} from "@bosun/protocol";
import type { ArtifactItem, ThreadId } from "./types";

export interface PublishTarget {
  id: string;
  destination: string;
  access: "public_link";
}
export interface PublishFile { path: string; size: number; contentType: string }
export interface PublishPreview extends PublishTarget { files: PublishFile[]; digest: string }
export interface PublishProgress { phase: "creating" | "uploading" | "finalizing"; uploaded: number; total: number }
export type PublishFailureCode = "no_credentials" | "credentials_rejected" | "invalid_credential_format" | "interrupted" |
  "finalize_retry" | "manifest_changed" | "unsupported_file" | "too_large" | "unavailable" |
  "busy" | "create_unknown" | "local_storage";
export const publishFailureMessages: Record<PublishFailureCode, string> = {
  no_credentials: "请在本机发布设置中配置 here.now API 密钥。",
  invalid_credential_format: "密钥格式不对：应为 16–256 位字母、数字、- 或 _。",
  credentials_rejected: "请检查 here.now API 密钥和站点权限，然后重试。",
  interrupted: "上传中断。请检查网络，再重试续传。",
  finalize_retry: "站点确认未完成。请重试确认当前版本。",
  manifest_changed: "产物或发布配置已变化，请重新预览并确认。",
  unsupported_file: "请选择 HTML 或包含可发布入口页的静态站点。",
  too_large: "站点超出体积或文件数限制，请缩小后重新生成产物。",
  unavailable: "暂时无法发布，请检查产物是否可打开并稍后重试。",
  busy: "发布操作正在进行，请等待完成。",
  create_unknown: "创建结果未知。请先到 here.now 控制台检查是否已创建站点。",
  local_storage: "请解锁本机安全凭据存储，再重试。",
};
export class PublishFailure extends Error {
  constructor(readonly code: PublishFailureCode) { super(publishFailureMessages[code]); }
}
export type PublishResult = { ok: true; url: string } | { ok: false; code: PublishFailureCode; message: string };
export interface ArtifactPublishPort {
  targets(): Promise<PublishTarget[]>;
  preview(thread: ThreadId, artifact: ArtifactItem): Promise<PublishPreview>;
  publish(thread: ThreadId, artifact: ArtifactItem, digest: string, progress?: (value: PublishProgress) => void): Promise<PublishResult>;
  /** The preview digest binds the thread, Artifact version, and key. */
  clearUnknownCreate(digest: string): Promise<void>;
  saveCredential(value: string): Promise<void>;
  deleteCredential(): Promise<void>;
}

export interface PublishVault {
  get(slot: string): Promise<string | null>;
  set(slot: string, value: string): Promise<void>;
  delete(slot: string): Promise<void>;
}

type Member = { path: string; bytes: Uint8Array };
export interface StaticPublishFile extends PublishFile { bytes: Uint8Array }
export interface WebsitePublisher {
  clearUnknownCreate(digest: string): Promise<void>;
  target: PublishTarget;
  publish(key: string, digest: string, files: readonly StaticPublishFile[], progress: (value: PublishProgress) => void): Promise<string>;
}

const mime = new Map(Object.entries({
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  svg: "image/svg+xml", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2",
}));
const encoder = new TextEncoder();
function tarMembers(tar: Uint8Array): Member[] {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const read = (bytes: Uint8Array) => {
    const nul = bytes.indexOf(0);
    return decoder.decode(nul < 0 ? bytes : bytes.subarray(0, nul));
  };
  const octal = (bytes: Uint8Array) => {
    const value = read(bytes).trim();
    if (!/^[0-7]+$/.test(value)) throw new PublishFailure("unsupported_file");
    return parseInt(value, 8);
  };
  if (!tar.length || tar.length % 512) throw new PublishFailure("unsupported_file");
  const members: Member[] = [];
  let paxPath: string | undefined;
  let contentBytes = 0;
  for (let offset = 0; offset < tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) {
      if (paxPath !== undefined || tar.subarray(offset).some(byte => byte !== 0)) throw new PublishFailure("unsupported_file");
      break;
    }
    const checksum = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
    if (checksum !== octal(header.subarray(148, 156))) throw new PublishFailure("unsupported_file");
    const size = octal(header.subarray(124, 136));
    const start = offset + 512;
    offset = start + Math.ceil(size / 512) * 512;
    if (offset > tar.length) throw new PublishFailure("unsupported_file");
    const bytes = tar.subarray(start, start + size);
    const type = header[156];
    if (type === 120) {
      if (paxPath !== undefined || size > 16384) throw new PublishFailure("unsupported_file");
      for (let pos = 0; pos < size;) {
        const space = bytes.indexOf(32, pos);
        const length = space < 0 ? "" : decoder.decode(bytes.subarray(pos, space));
        const end = pos + Number(length);
        if (!/^\d+$/.test(length) || end <= space + 1 || end > size || bytes[end - 1] !== 10)
          throw new PublishFailure("unsupported_file");
        const field = decoder.decode(bytes.subarray(space + 1, end - 1));
        if (field.startsWith("path=")) paxPath = field.slice(5);
        pos = end;
      }
      continue;
    }
    const prefix = read(header.subarray(257, 263)) === "ustar" ? read(header.subarray(345, 500)) : "";
    const name = read(header.subarray(0, 100));
    const path = (paxPath ?? (prefix ? prefix + "/" + name : name)).replace(/^\.\//, "");
    paxPath = undefined;
    if (type !== 0 && type !== 48) continue;
    contentBytes += size;
    members.push({ path, bytes });
    if (members.length > MAX_ARTIFACT_SITE_FILES || contentBytes > MAX_ARTIFACT_SITE_CONTENT_BYTES)
      throw new PublishFailure("too_large");
  }
  if (paxPath !== undefined) throw new PublishFailure("unsupported_file");
  return members;
}

function staticFiles(artifact: ArtifactItem, bytes: Uint8Array): StaticPublishFile[] {
  const site = artifact.artifactKind === "site";
  if (!site && artifact.artifactKind !== "html") throw new PublishFailure("unsupported_file");
  if (bytes.length > (site ? MAX_ARTIFACT_SITE_ARCHIVE_BYTES : MAX_ARTIFACT_FILE_BYTES))
    throw new PublishFailure("too_large");
  const entry = site ? artifact.entry : "index.html";
  const members = site ? tarMembers(bytes) : [{ path: "index.html", bytes }];
  const files = new Map<string, StaticPublishFile>();
  for (const { path, bytes } of members) {
    if (encoder.encode(path).length > 512 || /[%?#\\:\x00-\x1f\x7f]/.test(path) ||
        path.split("/").some(part => !part || part.startsWith(".") ||
          /^(?:credentials?|secrets?|id_rsa|id_ed25519)(?:\.|$)/i.test(part))) continue;
    const contentType = mime.get(path.slice(path.lastIndexOf(".") + 1).toLowerCase());
    if (!path.includes(".") || !contentType) continue;
    const destination = path === entry ? "index.html" : path;
    if (files.has(destination)) throw new PublishFailure("unsupported_file");
    files.set(destination, { path: destination, size: bytes.length, contentType, bytes });
  }
  if (!entry || !isArtifactEntryPath(entry) || entry.includes("/") || !files.has("index.html"))
    throw new PublishFailure("unsupported_file");
  // Keep the original URL for sites that link back to their named entry page.
  if (entry !== "index.html") {
    const file = files.get("index.html")!;
    files.set(entry, { ...file, path: entry });
  }
  const result = [...files.values()];
  if (result.length > MAX_ARTIFACT_SITE_FILES ||
      result.reduce((sum, file) => sum + file.size, 0) > MAX_ARTIFACT_SITE_CONTENT_BYTES)
    throw new PublishFailure("too_large");
  return result;
}

export function createArtifactPublishPort(options: {
  vault: PublishVault; scope: string; publisher: WebsitePublisher;
  load: (thread: ThreadId, artifact: ArtifactItem) => Promise<Uint8Array>;
  check: (thread: ThreadId, artifact: ArtifactItem) => Promise<void>;
  signal?: AbortSignal;
}): ArtifactPublishPort {
  const { vault, publisher } = options;
  const slot = `website-publish:${publisher.target.id}:${options.scope}:credential`;
  let busy = false;
  async function local<T>(operation: () => Promise<T>): Promise<T> {
    try {
      options.signal?.throwIfAborted();
      return await operation();
    } catch { throw new PublishFailure("local_storage"); }
  }
  const credential = () => local(() => vault.get(slot));
  async function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (busy) throw new PublishFailure("busy");
    busy = true;
    try { return await operation(); } finally { busy = false; }
  }
  async function manifest(thread: ThreadId, artifact: ArtifactItem, key: string) {
    if (artifact.state !== "active") throw new PublishFailure("manifest_changed");
    if (artifact.artifactKind !== "site" && artifact.artifactKind !== "html") throw new PublishFailure("unsupported_file");
    const bytes = await options.load(thread, artifact);
    const content = b64u(sha256(bytes));
    if (content !== artifact.sha256) throw new PublishFailure("manifest_changed");
    const uploads = staticFiles(artifact, bytes);
    const files = uploads.map(({ path, size, contentType }) => ({ path, size, contentType }));
    const digest = b64u(sha256(encoder.encode(JSON.stringify([
      options.scope, publisher.target, thread, artifact.artifact, artifact.version, content,
      b64u(sha256(encoder.encode(key))), files,
    ]))));
    await options.check(thread, artifact);
    return { preview: { ...publisher.target, files, digest }, uploads };
  }
  function failure(error: unknown): PublishFailure {
    if (error instanceof PublishFailure) return error;
    if (error instanceof ProtocolError && ["stale", "not_found", "artifact_deleted"].includes(error.code))
      return new PublishFailure("manifest_changed");
    return new PublishFailure("unavailable");
  }
  return {
    async targets() { return await credential() ? [{ ...publisher.target }] : []; },
    clearUnknownCreate: digest => exclusive(() => local(() => publisher.clearUnknownCreate(digest))),
    saveCredential: value => exclusive(async () => {
      const key = value.trim();
      if (!/^[A-Za-z0-9_-]{16,256}$/.test(key)) throw new PublishFailure("invalid_credential_format");
      await local(() => vault.set(slot, key));
    }),
    deleteCredential: () => exclusive(() => local(() => vault.delete(slot))),
    async preview(thread, artifact) {
      try {
        const key = await credential();
        if (!key) throw new PublishFailure("no_credentials");
        return (await manifest(thread, artifact, key)).preview;
      } catch (error) { throw failure(error); }
    },
    async publish(thread, artifact, digest, progress) {
      try {
        return await exclusive(async () => {
          const key = await credential();
          if (!key) throw new PublishFailure("no_credentials");
          const current = await manifest(thread, artifact, key);
          if (current.preview.digest !== digest) throw new PublishFailure("manifest_changed");
          options.signal?.throwIfAborted();
          const url = await publisher.publish(key, digest, current.uploads, value => {
            try { progress?.(value); } catch { /* Observers cannot interrupt the transfer. */ }
          });
          return { ok: true, url };
        });
      } catch (error) {
        const { code, message } = failure(error);
        return { ok: false, code, message };
      }
    },
  };
}
