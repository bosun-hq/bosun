import { sha256 } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";
import type { PublishVault } from "../data/artifact-publish";
import type { PublishRequest } from "../data/here-now";

interface NativePublishHttp {
  beginPublish(url: string, method: string, headers: [string, string][], body: string): {
    response(): Promise<unknown>;
    cancel(): void;
  };
}
function publishRequest(accountHttp: NativePublishHttp): PublishRequest {
  return async (url, init) => {
    const { signal, body } = init;
    signal?.throwIfAborted();
    const encoded = typeof body === "string" ? body : body instanceof Uint8Array
      ? b64u(body).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(body.length / 3) * 4, "=")
      : "";
    const task = accountHttp.beginPublish(url, init.method!, [...new Headers(init.headers)], encoded);
    const cancel = () => task.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const reply = await task.response() as { status: number; body: string };
      signal?.throwIfAborted();
      if (reply.status >= 300 && reply.status < 400) throw new Error("Publish redirect refused");
      const bytes = reply.body ? Uint8Array.from(atob(reply.body), char => char.charCodeAt(0)) : null;
      return new Response(bytes, { status: reply.status });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };
}

export function nativePublishPlatform(http: NativePublishHttp, vault: PublishVault, account: string, device: string) {
  const scope = b64u(sha256(new TextEncoder().encode(JSON.stringify([account, device]))));
  return { vault, scope, request: publishRequest(http) };
}
