// APNs requires a persistent HTTP/2 connection. Bun serves HTTP natively and
// exposes the reusable outbound HTTP/2 session through node:http2.
import { connect, sensitiveHeaders, type ClientHttp2Session } from "node:http2";

const APNS_HOSTS = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
} as const;
const PROVIDER_TOKEN_LIFETIME = 45 * 60;
const APNS_TIMEOUT_MS = 5000;
const MAX_PENDING_APNS_REQUESTS = 32;
const MAX_APNS_RESPONSE_BYTES = 1024;
const utf8 = new TextEncoder();

export type ApnsEnvironment = keyof typeof APNS_HOSTS;
export type ApnsNotification = {
  token: string;
  topic: string;
  type: "alert" | "background" | "liveactivity";
  priority: 5 | 10;
  body: string;
};
type ApnsResult = { status: number; reason?: string };
export type ApnsTransport = (notification: ApnsNotification) => Promise<ApnsResult>;

type ApnsConfig = {
  environment: ApnsEnvironment;
  teamId: string;
  keyId: string;
  pem: string;
};

function jwtJson(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function createAuthorization(teamId: string, keyId: string, key: CryptoKey, now: () => number) {
  const header = jwtJson({ alg: "ES256", kid: keyId });
  let cached: { issued: number; value: Promise<string> } | undefined;
  return () => {
    const issued = Math.floor(now() / 1000);
    if (cached && issued >= cached.issued && issued - cached.issued < PROVIDER_TOKEN_LIFETIME) {
      return cached.value;
    }
    const unsigned = `${header}.${jwtJson({ iss: teamId, iat: issued })}`;
    const value = crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8.encode(unsigned))
      .then((signature) => `bearer ${unsigned}.${Buffer.from(signature).toString("base64url")}`);
    cached = { issued, value };
    void value.catch(() => { if (cached?.value === value) cached = undefined; });
    return value;
  };
}

function sendNotification(
  connection: ClientHttp2Session, { token, topic, type, priority, body }: ApnsNotification,
  authorization: string,
): Promise<ApnsResult> {
  return new Promise((resolve, reject) => {
    const stream = connection.request({
      ":method": "POST",
      ":path": `/3/device/${token}`,
      authorization,
      "apns-topic": topic,
      "apns-push-type": type,
      "apns-priority": String(priority),
      "apns-expiration": "0",
      "content-type": "application/json",
      [sensitiveHeaders]: [":path", "authorization"],
    });
    let status: number | undefined;
    let length = 0;
    const chunks: Buffer[] = [];
    const fail = () => reject(new Error("APNs request failed"));
    const timeout = setTimeout(() => {
      fail();
      connection.destroy();
    }, APNS_TIMEOUT_MS);
    stream.on("error", fail);
    stream.once("close", () => {
      clearTimeout(timeout);
      fail();
    });
    stream.once("response", (headers) => {
      status = headers[":status"];
    });
    stream.on("data", (chunk: Buffer) => {
      length += chunk.byteLength;
      if (length > MAX_APNS_RESPONSE_BYTES) {
        stream.destroy(new Error("APNs response too large"));
        return;
      }
      chunks.push(chunk);
    });
    stream.once("end", () => {
      clearTimeout(timeout);
      if (status === undefined) {
        fail();
        return;
      }
      // Only these two APNs errors depend on the response body. Keep the
      // reason internal and forward no upstream data to the relay.
      if (status === 400) {
        try {
          const result = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
          if (result?.reason === "BadDeviceToken" || result?.reason === "DeviceTokenNotForTopic") {
            resolve({ status, reason: result.reason });
            return;
          }
        } catch {
          // Treat malformed upstream responses as delivery failures.
        }
      }
      resolve({ status });
    });
    try {
      stream.end(body);
    } catch {
      stream.destroy(new Error("APNs request failed"));
    }
  });
}

export async function createApnsTransport(
  config: ApnsConfig,
  { now = Date.now, openSession = connect }: {
    now?: () => number;
    openSession?: (authority: string) => ClientHttp2Session;
  } = {},
): Promise<ApnsTransport> {
  const { environment, keyId, teamId, pem } = config;
  if (keyId.length !== 10 || /[^A-Z0-9]/.test(keyId) ||
      teamId.length !== 10 || /[^A-Z0-9]/.test(teamId)) {
    throw new Error("Invalid APNs identity files");
  }
  const encodedKey = pem.trim().match(/^-----BEGIN PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END PRIVATE KEY-----$/)?.[1];
  if (!encodedKey) throw new Error("Invalid APNs signing key file");
  const key = await crypto.subtle.importKey(
    "pkcs8", Uint8Array.fromBase64(encodedKey, { lastChunkHandling: "strict" }),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"],
  );
  const authorization = createAuthorization(teamId, keyId, key, now);
  const host = APNS_HOSTS[environment];
  let session: ClientHttp2Session | undefined;
  async function deliver(notification: ApnsNotification) {
    const bearer = await authorization();
    if (!session || session.closed || session.destroyed) {
      const connection = openSession(host);
      session = connection;
      const clearSession = () => { if (session === connection) session = undefined; };
      connection.on("error", () => {
        clearSession();
        connection.destroy();
      });
      connection.once("close", clearSession);
      connection.once("goaway", () => {
        clearSession();
        connection.close();
      });
    }
    const connection = session;
    try {
      return await sendNotification(connection, notification, bearer);
    } catch (error) {
      if (session === connection) session = undefined;
      connection.destroy();
      throw error;
    }
  }

  // APNs may advertise one concurrent stream until token authentication completes.
  // Queue sends and enforce a deadline while waiting to use the shared connection.
  let pending = 0;
  let tail = Promise.resolve();
  return (notification) => {
    if (pending >= MAX_PENDING_APNS_REQUESTS) return Promise.reject(new Error("APNs queue full"));
    pending++;
    const deadline = performance.now() + APNS_TIMEOUT_MS;
    const task = tail.then(() => {
      if (performance.now() >= deadline) throw new Error("APNs queue deadline exceeded");
      return deliver(notification);
    }).finally(() => { pending--; });
    tail = task.then(() => {}, () => {});
    return task;
  };
}
