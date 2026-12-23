import { createApnsTransport } from "./apns.ts";
import { createFcmTransport } from "./fcm.ts";
import { createPushGateway, MAX_REQUEST_BYTES } from "./gateway.ts";
import { createWebPushTransport } from "./webpush.ts";

async function readMount(name: string): Promise<string> {
  const path = Bun.env[name];
  if (!path) throw new Error("Missing credential file");
  const file = Bun.file(path);
  const stat = await file.stat();
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error("Credential must be a private file");
  return file.text();
}

async function start() {
  const environment = Bun.env.BOSUN_PUSH_APNS_ENVIRONMENT ?? "production";
  if (environment !== "production" && environment !== "sandbox") throw new Error("Invalid APNs environment");
  const port = Number(Bun.env.BOSUN_PUSH_PORT ?? 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");

  const relays: unknown = JSON.parse(await readMount("BOSUN_PUSH_RELAY_CREDENTIALS_FILE"));
  const apnsConfigured = Bun.env.BOSUN_PUSH_APNS_KEY_FILE || Bun.env.BOSUN_PUSH_APNS_KEY_ID_FILE ||
    Bun.env.BOSUN_PUSH_APNS_TEAM_ID_FILE;
  const send = !apnsConfigured ? undefined : await createApnsTransport({
    environment,
    pem: await readMount("BOSUN_PUSH_APNS_KEY_FILE"),
    keyId: (await readMount("BOSUN_PUSH_APNS_KEY_ID_FILE")).trim(),
    teamId: (await readMount("BOSUN_PUSH_APNS_TEAM_ID_FILE")).trim(),
  });
  const sendFcm = Bun.env.BOSUN_PUSH_FCM_CREDENTIALS_FILE
    ? await createFcmTransport(JSON.parse(await readMount("BOSUN_PUSH_FCM_CREDENTIALS_FILE")), {
      onAuthorizationFailure: () => console.error("bosun-push FCM authorization failed. Check the mounted identity and project permissions."),
    })
    : undefined;
  const vapidKeyFile = Bun.env.BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE;
  const vapidSubject = Bun.env.BOSUN_PUSH_VAPID_SUBJECT?.trim();
  if (!!vapidKeyFile !== !!vapidSubject) throw new Error("Both VAPID private key file and subject are required");
  const sendWeb = vapidKeyFile && vapidSubject
    ? createWebPushTransport({
      privateKey: (await readMount("BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE")).trim(),
      subject: vapidSubject,
    }, {
      onAuthorizationFailure: () => console.error("bosun-push Web Push VAPID authorization failed. Check the mounted VAPID key and subject."),
    })
    : undefined;
  if (!send && !sendFcm && !sendWeb) throw new Error("No push transport configured");
  const gateway = createPushGateway({
    relays,
    ...(send && { send }),
    ...(sendFcm && { sendFcm }),
    ...(sendWeb && { sendWeb }),
  });
  process.on("SIGHUP", () => {
    void readMount("BOSUN_PUSH_RELAY_CREDENTIALS_FILE")
      .then(text => { gateway.reloadRelays(JSON.parse(text)); })
      .catch(() => console.error("bosun-push could not reload relay credentials"));
  });
  Bun.serve({
    hostname: Bun.env.BOSUN_PUSH_HOST ?? "127.0.0.1",
    port,
    maxRequestBodySize: MAX_REQUEST_BYTES,
    fetch: gateway,
    error() {
      return Response.json({ error: "delivery_unavailable" }, { status: 503 });
    },
  });
}

if (import.meta.main) {
  try {
    await start();
    console.log("bosun-push listening");
  } catch {
    console.error("bosun-push startup failed. Check mounted files and service configuration.");
    process.exitCode = 1;
  }
}
