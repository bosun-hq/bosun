# bosun-push

Bosun's account service authenticates to this Bun gateway to send silent wakes,
fixed notices, and sealed activity state. The gateway sends to Apple over HTTP/2
and to Firebase Cloud Messaging (FCM) over HTTPS. It uses a provider-scoped digest
of each destination token for its in-memory rate limit and emits no request logs
or telemetry.

## Local verification

Run from the repository root with the workspace's Bun version.

```sh
bun test apps/push
bun run --filter @bosun/push typecheck
```

The tests inject transports or exercise provider requests with temporary signing
keys. The APNs transport tests use an ephemeral loopback HTTP/2 server.

## Service configuration

Mount private, read-only files readable by the service account (for example, mode 0400 or 0600). Environment variables for
credentials contain file paths only.

- `BOSUN_PUSH_RELAY_CREDENTIALS_FILE` points to a JSON array with one
  `{id, credentials}` object per relay. IDs are unique and use up to 64 ASCII
  letters, digits, hyphens, or underscores. Each value in the nonempty
  `credentials` array encodes 32 random bytes as canonical unpadded base64url
  and is unique across the file. Provision one of the values to its relay
  through a separate private mount. To rotate a credential, add the new value
  to the same relay ID and send the gateway `SIGHUP`. Switch the relay to the new
  value, then remove the old value and send `SIGHUP` again. Successful reloads retain both rate limits.
- `BOSUN_PUSH_APNS_KEY_FILE` points to the Apple APNs `.p8` signing key.
- `BOSUN_PUSH_APNS_KEY_ID_FILE` and `BOSUN_PUSH_APNS_TEAM_ID_FILE` point to
  text files containing the corresponding Apple identifiers.
- `BOSUN_PUSH_APNS_ENVIRONMENT` selects the Apple production or sandbox host
  and defaults to production. Use the environment matching the app entitlement
  and signing key. The APNs topics are fixed to `dev.bosun.client` and
  `dev.bosun.client.push-type.liveactivity`.
- `BOSUN_PUSH_FCM_CREDENTIALS_FILE` optionally points to a Firebase service-account
  JSON key for the project that issues Bosun's Android tokens. Enable the FCM HTTP
  v1 API and grant the account permission to send FCM messages. The gateway
  exchanges a signed assertion for a short-lived OAuth access token and caches it
  in memory. Mount the key from the deployment's secret store.
- `BOSUN_PUSH_HOST` and `BOSUN_PUSH_PORT` control the HTTP listen address.
  The default is loopback on port 3001. Use TLS between a remote relay and the
  gateway's ingress and keep request headers and bodies out of ingress logs.

Configure APNs, FCM, or both. Start the configured gateway with
`bun run --filter @bosun/push start`.

## Relay endpoint

Send `POST /v1/push` with `Authorization: Bearer <relay-credential>` and
`Content-Type: application/json`. The JSON body accepts exactly one of the
following shapes.

- `{token, kind}` with kind `wake`, `approval`, `task`, `usage_limited`,
  `usage_resumed`, or `usage_stopped`. The wake is silent and the other kinds
  choose fixed banner text. Resume banners contain no thread count.
- `{token, kind:"activity", event, sealed}` with event `start`, `update`, or
  `end`. Supply the push-to-start token for `start` and the activity-specific
  token for `update` and `end`. The sealed value is canonical, unpadded
  base64url and encodes exactly 768, 1,536, or 2,688 bytes. The gateway copies
  it unchanged to `aps.content-state.sealed`.
  A start sets `BosunActivityAttributes`, empty attributes, and a generic
  alert. The gateway supplies Unix-second timestamps, a four-minute stale
  date for start and update, and a three-minute dismissal delay for end.
- `{provider:"fcm", token, kind}` uses the same six generic kinds. For
  `kind:"activity"`, add `sealed` with the same padded encoding. FCM receives
  only `data:{v:"0",kind}` or `data:{v:"0",kind:"activity",sealed}`. Approval
  and task notices have a 60-second TTL. Other kinds use immediate delivery
  with a zero TTL. The Android client controls presentation.

APNs tokens are lowercase hexadecimal and encode 1–256 whole bytes. FCM
tokens are opaque printable non-space ASCII strings of 1–2,048 bytes. The
gateway caps the HTTP body at 8 KiB and the APNs body and FCM data at 4,096 bytes.
Each configured relay's in-memory limit allows 60 requests in a burst and
refills one request per second, shared by all credentials for that relay ID.
Each destination token has a separate rolling limit of 10 delivery attempts
per minute across all relay IDs and push kinds. Both limits apply per gateway
process.

- `204` means the provider accepted the request. Device delivery is asynchronous.
- `410 invalid_token` means the exact destination token is permanently invalid
  for the active provider configuration. Clear the registration only if its
  provider and token still match the rejected delivery.
- `429 rate_limited` means the gateway or FCM throttled the delivery.
  The `Retry-After` header gives a delay in seconds.
- `503 delivery_unavailable` covers upstream throttling, rejection of provider
  configuration, and transport failures. Keep the device registration and use
  bounded backoff for transient failures. A timeout can occur after APNs accepted
  a request.
- `400 invalid_request`, `401 unauthorized`, `413 payload_too_large`, and
  `415 unsupported_media_type` require correcting the request or credentials.
  A request with a body that exceeds the HTTP limit can be rejected by Bun before
  the gateway handler runs.

Gateway errors use a fixed JSON error code. See the [iOS push protocol](../../docs/protocol.md#1111-ios-wake-notifications-and-live-activities-bos-406407),
the [Android push protocol](../../docs/protocol.md#1114-android-push-and-live-progress-610),
the [APNs request format](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns),
and the [ActivityKit payload format](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications).

## Relay configuration

Set `BOSUN_RELAY_PUSH_URL` to the gateway's HTTPS `/v1/push` endpoint.
Mount that relay's credential in a private file and point
`BOSUN_RELAY_PUSH_CREDENTIAL_FILE` at it. Restart the relay to load it.
