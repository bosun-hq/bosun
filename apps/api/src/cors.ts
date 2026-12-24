import { isRelayLoopback } from "@bosun/protocol";

export const CORS_ALLOW_METHODS = "GET, HEAD, POST, PUT, DELETE, OPTIONS";
export const CORS_ALLOW_HEADERS =
  "Content-Type, Authorization, X-Bosun-Device, X-Bosun-Account, X-Bosun-Timestamp, X-Bosun-Nonce, X-Bosun-Signature";

export function validateWebOrigin(raw: string, allowLoopbackHttp: boolean): string {
  const url = URL.parse(raw);
  if (
    !url ||
    url.origin !== raw ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("Web origins must be canonical https:// origins (or loopback http:// in dev)");
  }
  const allowed =
    url.protocol === "https:" ||
    (allowLoopbackHttp && url.protocol === "http:" && isRelayLoopback(url.hostname));
  if (!allowed) {
    throw new Error("Web origins must be canonical https:// origins (or loopback http:// in dev)");
  }
  return url.origin;
}

export function normalizeWebOrigins(
  origins: readonly string[] | undefined,
  options: { allowLoopbackHttp: boolean },
): string[] {
  if (!origins || origins.length === 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of origins) {
    const validated = validateWebOrigin(entry, options.allowLoopbackHttp);
    if (!seen.has(validated)) {
      seen.add(validated);
      result.push(validated);
    }
  }
  return result;
}

export function parseWebOriginsEnv(
  raw: string | undefined,
  options: { allowLoopbackHttp: boolean },
): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  return normalizeWebOrigins(raw.split(",").map(part => part.trim()), options);
}

function appendVaryOrigin(headers: Headers): void {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", "Origin");
    return;
  }
  const tokens = existing.split(",").map(part => part.trim().toLowerCase());
  if (!tokens.includes("origin")) headers.set("Vary", `${existing}, Origin`);
}

export function corsPreflightResponse(
  origin: string | null,
  allowedOrigins: ReadonlySet<string>,
): Response {
  if (origin !== null && allowedOrigins.has(origin)) {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
        "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
        "Access-Control-Max-Age": "600",
        Vary: "Origin",
        "Cache-Control": "no-store",
      },
    });
  }
  return Response.json(
    { error: "forbidden" },
    { status: 403, headers: { Vary: "Origin", "Cache-Control": "no-store" } },
  );
}

export function applyCorsHeaders(
  response: Response,
  origin: string | null,
  allowedOrigins: ReadonlySet<string>,
): Response {
  const headers = new Headers(response.headers);
  appendVaryOrigin(headers);
  if (origin !== null && allowedOrigins.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Access-Control-Expose-Headers", "Retry-After");
  }
  return new Response(response.status === 204 || response.status === 304 ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
