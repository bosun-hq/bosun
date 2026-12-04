/** These requests use only the cookie supplied by the account workflow. */
export function requestNativeAccount(
  send: (url: string, options?: RequestInit) => Promise<Response>, url: string, options: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(options.headers);
  // Account callers select a cookie-free transport on Apple. Keep the
  // explicit empty Cookie on the generic fetch path for older NSH clients.
  if (!headers.has("Cookie")) headers.set("Cookie", "");
  return send(url, { ...options, headers, credentials: "omit", redirect: "error" });
}

export function readNativeAccountCookie(response: Response, name: string): string | undefined {
  // NSURLSession can combine Set-Cookie fields. Expires contains a comma, but
  // its date does not start with a cookie name followed by "=".
  return response.headers.getSetCookie()
    .flatMap(field => field.split(/,\s*(?=[^=;,\s]+=)/))
    .map(field => field.split(";", 1)[0]!.trim())
    .find(pair => {
      const equals = pair.indexOf("=");
      if (equals < 0) return false;
      const key = pair.slice(0, equals);
      return (key === name || key === "__Secure-" + name) && /^[^;,\s\x00-\x1f\x7f]+$/.test(pair.slice(equals + 1));
    });
}

interface AppleAccountHttp {
  begin(url: string, method: string, headers: [string, string][], body?: string): {
    response(): Promise<unknown>;
    cancel(): void;
  };
}

/** Adapts the Apple cookie-free session to the account clients' fetch port. */
export function appleAccountFetch(port: AppleAccountHttp) {
  return async (url: string, options: RequestInit = {}): Promise<Response> => {
    const { signal, body } = options;
    signal?.throwIfAborted();
    if (body != null && typeof body !== "string") throw new TypeError("Invalid account request body");

    const request = port.begin(url, options.method ?? "GET", [...new Headers(options.headers)], body ?? undefined);
    const cancel = () => request.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const reply = await request.response() as { status: number; headers: [string, string][]; body: string };
      signal?.throwIfAborted();
      const headers = new Headers(reply.headers);
      if ([301, 302, 303, 307, 308].includes(reply.status) && headers.has("Location")) {
        throw new TypeError("Account request redirect was refused");
      }
      const bytes = reply.body ? Uint8Array.from(atob(reply.body), char => char.charCodeAt(0)) : null;
      return new Response(bytes, { status: reply.status, headers });
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };
}
