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
    let stream: ReturnType<ClientHttp2Session["request"]>;
    try {
      stream = connection.request({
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
    } catch {
      reject(new Error("APNs request failed"));
      return;
    }
    let status: number | undefined;
    let length = 0;
    const chunks: Buffer[] = [];
    let settled = false;
    const finishResolve = (result: ApnsResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new Error("APNs request failed"));
    };
    const timeout = setTimeout(() => {
      fail();
      if (!stream.destroyed) stream.destroy();
    }, APNS_TIMEOUT_MS);
    stream.on("error", fail);
    stream.once("close", fail);
    stream.once("response", (headers) => {
      status = headers[":status"];
    });
    stream.on("data", (chunk: Buffer) => {
      length += chunk.byteLength;
      if (length > MAX_APNS_RESPONSE_BYTES) {
        fail();
        if (!stream.destroyed) stream.destroy();
        return;
      }
      chunks.push(chunk);
    });
    stream.once("end", () => {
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
            finishResolve({ status, reason: result.reason });
            return;
          }
        } catch {
          // Treat malformed upstream responses as delivery failures.
        }
      }
      finishResolve({ status });
    });
    try {
      stream.end(body);
    } catch {
      fail();
      if (!stream.destroyed) stream.destroy();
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

  type SessionState = {
    connection: ClientHttp2Session;
    inFlight: number;
    maxStreams: number;
    active: boolean;
  };
  let current: SessionState | undefined;

  type QueuedRequest = {
    notification: ApnsNotification;
    bearer: string;
    deadline: number;
    resolve: (result: ApnsResult) => void;
    reject: (error: Error) => void;
  };
  const queue: QueuedRequest[] = [];
  let pendingCount = 0;

  function ensureSession(): SessionState {
    if (!current || !current.active || current.connection.closed || current.connection.destroyed) {
      const connection = openSession(host);
      // Start at 1 concurrent stream until remote HTTP/2 SETTINGS advertises higher concurrency
      // (APNs may advertise maxConcurrentStreams=1 until token authentication completes).
      const state: SessionState = { connection, inFlight: 0, maxStreams: 1, active: true };
      current = state;
      const deactivate = () => {
        state.active = false;
        if (current === state) current = undefined;
      };
      connection.on("remoteSettings", (settings) => {
        if (!state.active) return;
        const limit = settings.maxConcurrentStreams;
        if (typeof limit === "number" && Number.isFinite(limit) && limit >= 1) {
          state.maxStreams = Math.min(MAX_PENDING_APNS_REQUESTS, Math.floor(limit));
          pump();
        }
      });
      connection.on("error", () => {
        deactivate();
        connection.destroy();
        pump();
      });
      connection.once("close", () => {
        deactivate();
        pump();
      });
      connection.once("goaway", () => {
        deactivate();
        connection.close();
        pump();
      });
    }
    return current;
  }

  function pump() {
    while (queue.length > 0) {
      if (performance.now() >= queue[0]!.deadline) {
        const expired = queue.shift()!;
        pendingCount--;
        expired.reject(new Error("APNs queue deadline exceeded"));
        continue;
      }
      const state = ensureSession();
      if (state.inFlight >= state.maxStreams) break;
      const next = queue.shift()!;
      state.inFlight++;
      void sendNotification(state.connection, next.notification, next.bearer)
        .then(next.resolve, (error) => {
          if (state.connection.closed || state.connection.destroyed) {
            state.active = false;
            if (current === state) current = undefined;
          }
          next.reject(error);
        })
        .finally(() => {
          state.inFlight--;
          pendingCount--;
          pump();
        });
    }
  }

  return async (notification) => {
    if (pendingCount >= MAX_PENDING_APNS_REQUESTS) {
      throw new Error("APNs queue full");
    }
    pendingCount++;
    const deadline = performance.now() + APNS_TIMEOUT_MS;
    let bearer: string;
    try {
      bearer = await authorization();
    } catch (error) {
      pendingCount--;
      throw error;
    }
    if (performance.now() >= deadline) {
      pendingCount--;
      throw new Error("APNs queue deadline exceeded");
    }
    return await new Promise<ApnsResult>((resolve, reject) => {
      queue.push({ notification, bearer, deadline, resolve, reject });
      pump();
    });
  };
}
