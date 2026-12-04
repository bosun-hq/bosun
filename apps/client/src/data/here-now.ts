import { PublishFailure, type PublishVault, type StaticPublishFile, type WebsitePublisher } from "./artifact-publish";

type Upload = { path: string; url: string; method: string; headers?: Record<string, string> };
type UploadPlan = { versionId: string; uploads: Upload[]; finalizeUrl: string; expiresInSeconds: number };
type State = { slug: string; version: string; done: string[]; url?: string };
export type PublishRequest = (url: string, init: RequestInit) => Promise<Response>;

export function hereNowPublisher(options: {
  vault: PublishVault; scope: string; request: PublishRequest; signal?: AbortSignal;
  /** Injected only by loopback tests. */
  testOrigin?: string;
}): WebsitePublisher {
  const origin = options.testOrigin ?? "https://here.now";
  const { vault, request, signal } = options;
  const plans = new Map<string, { plan: UploadPlan; expires: number }>();

  function safeUrl(value: string, use: "upload" | "site"): string {
    const url = new URL(value);
    if (url.username || url.password || url.hash) throw new Error();
    if (options.testOrigin) {
      if (url.origin !== options.testOrigin) throw new Error();
    } else if (url.protocol !== "https:" || url.port ||
        !(use === "site" ? /^[a-z0-9-]+\.here\.now$/ : /^[a-z0-9.-]+\.r2\.cloudflarestorage\.com$/).test(url.hostname)) {
      throw new Error();
    }
    if (use === "site" && (url.search || url.pathname !== "/")) throw new Error();
    return url.href;
  }

  async function send(url: string, init: RequestInit) {
    signal?.throwIfAborted();
    return request(url, { ...init, ...(signal && { signal }), credentials: "omit", redirect: "error" });
  }
  async function api(path: string, key: string, body: unknown, failure: "create_unknown" | "interrupted" | "finalize_retry") {
    try {
      const response = await send(origin + path, {
        method: "POST",
        headers: { authorization: "Bearer " + key, "content-type": "application/json", "x-herenow-client": "bosun/artifact-publish" },
        body: JSON.stringify(body),
      });
      if (response.status === 401 || response.status === 403) throw new PublishFailure("credentials_rejected");
      if (response.status === 413) throw new PublishFailure("too_large");
      if (!response.ok) throw new PublishFailure(failure);
      return await response.json();
    } catch (error) {
      if (error instanceof PublishFailure) throw error;
      throw new PublishFailure(failure);
    }
  }
  function validatePlan(plan: UploadPlan, state: State, files: readonly StaticPublishFile[]) {
    const path = "/api/v1/publish/" + state.slug + "/finalize";
    if (plan.versionId !== state.version || new URL(plan.finalizeUrl).href !== origin + path ||
        !Number.isFinite(plan.expiresInSeconds) || plan.expiresInSeconds <= 0 ||
        !Array.isArray(plan.uploads)) throw new Error();
    const byPath = new Map(plan.uploads.map(upload => [upload.path, upload]));
    if (byPath.size !== plan.uploads.length || [...byPath.keys()].some(path => !files.some(file => file.path === path)))
      throw new Error();
    for (const file of files) {
      if (state.done.includes(file.path)) continue;
      const upload = byPath.get(file.path);
      if (!upload || upload.method !== "PUT") throw new Error();
      safeUrl(upload.url, "upload");
      const headers = new Headers(upload.headers);
      if ([...headers.keys()].some(name => name !== "content-type") ||
          (headers.has("content-type") && headers.get("content-type") !== file.contentType)) throw new Error();
    }
    return byPath;
  }

  const stateSlot = (digest: string) => `website-publish:here.now:${options.scope}:${digest}`;

  return {
    async clearUnknownCreate(digest) {
      const slot = stateSlot(digest);
      if (await vault.get(slot) === JSON.stringify("creating")) await vault.delete(slot);
    },
    target: { id: "here.now", destination: "here.now · 个人站点", access: "public_link" },
    async publish(key, digest, files, progress) {
      const slot = stateSlot(digest);
      const total = files.length;
      const save = async (state: State | "creating") => {
        try { signal?.throwIfAborted(); await vault.set(slot, JSON.stringify(state)); }
        catch { throw new PublishFailure("local_storage"); }
      };
      let state: State | "creating" | null;
      try { state = JSON.parse(await vault.get(slot) ?? "null"); }
      catch { throw new PublishFailure("local_storage"); }
      if (state === "creating") throw new PublishFailure("create_unknown");
      if (state?.url) return safeUrl(state.url, "site");
      if (!state) {
        progress({ phase: "creating", uploaded: 0, total });
        await save("creating");
        try {
          const created = await api("/api/v1/publish", key, {
            files: files.map(({ path, size, contentType }) => ({ path, size, contentType })),
          }, "create_unknown") as { slug: string; upload: UploadPlan };
          const { slug, upload } = created;
          if (!/^[a-z0-9-]{1,100}$/.test(slug) || !upload.versionId) throw new Error();
          state = { slug, version: upload.versionId, done: [] };
          await save(state);
          validatePlan(upload, state, files);
          plans.set(digest, { plan: upload, expires: Date.now() + upload.expiresInSeconds * 1000 });
        } catch (error) {
          if (error instanceof PublishFailure && ["credentials_rejected", "too_large"].includes(error.code)) {
            try { await vault.delete(slot); } catch { throw new PublishFailure("local_storage"); }
            throw error;
          }
          throw new PublishFailure(state ? "interrupted" : "create_unknown");
        }
      }

      if (state.done.length < total) {
        try {
          let cached = plans.get(digest);
          if (!cached || cached.expires <= Date.now()) {
            const reply = await api("/api/v1/publish/" + state.slug + "/uploads/refresh", key, {}, "interrupted") as UploadPlan | { upload: UploadPlan };
            const plan = "upload" in reply ? reply.upload : reply;
            cached = { plan, expires: Date.now() + plan.expiresInSeconds * 1000 };
            plans.set(digest, cached);
          }
          const uploads = validatePlan(cached.plan, state, files);
          for (const file of files) {
            if (state.done.includes(file.path)) continue;
            progress({ phase: "uploading", uploaded: state.done.length, total });
            const upload = uploads.get(file.path)!;
            const response = await send(safeUrl(upload.url, "upload"), {
              method: "PUT", headers: { "content-type": file.contentType },
              body: file.bytes as BodyInit,
            });
            if (!response.ok) throw new PublishFailure(response.status === 413 ? "too_large" : "interrupted");
            state.done.push(file.path);
            await save(state);
          }
        } catch (error) {
          plans.delete(digest);
          if (error instanceof PublishFailure) throw error;
          throw new PublishFailure("interrupted");
        }
      }

      plans.delete(digest);
      progress({ phase: "finalizing", uploaded: total, total });
      try {
        const reply = await api("/api/v1/publish/" + state.slug + "/finalize", key,
          { versionId: state.version }, "finalize_retry") as {
            success: boolean; siteUrl: string; currentVersionId: string;
            publishStatus?: { state: string };
          };
        if (!reply.success || reply.currentVersionId !== state.version || reply.publishStatus?.state !== "live") throw new Error();
        const url = safeUrl(reply.siteUrl, "site");
        await save({ ...state, url });
        return url;
      } catch (error) {
        if (error instanceof PublishFailure) throw error;
        throw new PublishFailure("finalize_retry");
      }
    },
  };
}
