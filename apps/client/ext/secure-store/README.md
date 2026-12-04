# Bosun native secure storage

The Cargo workspace is `apps/client/ext`. The NSH 0.6.1 bridge lives in
`secure-store`. In the app's `apps/client/nsh.json`, list it as
`"rust": ["ext/secure-store"]`.

```tsx
import { secureStore } from "bosun/native";

await secureStore.set("device-signing-key", encodedPrivateKey);
const encoded = await secureStore.get("device-signing-key"); // string | null
await secureStore.delete("device-signing-key");
```

TSX can use `device-signing-key`, `device-encryption-key`, and
`first-device-enrollment-v0`. The temporary enrollment credential uses one
atomic update for the staged identity and signed envelopes. It contains no
recovery code and is removed after activation and identity promotion. Unknown
identifiers are rejected before contacting a credential store.

Rust code such as the SQLite module uses `bosun-credentials` directly. Its
`Credential::Host("sqlcipher-key")` uses the separate service
`dev.bosun.host-only`, with byte inputs and outputs wrapped in `Zeroizing`.
`Credential::Notification` uses `dev.bosun.notifications`. Those names are
used in installed release builds. Development builds use the corresponding
`dev.bosun.dev.*` services. Neither credential is exposed by the bridge.
An absent key returns `None`, set replaces a value, and deleting an absent key
succeeds. The crate reports unavailable, locked,
cancelled unlock and other provider failures distinctly. Store failures are
reported to the caller. See [Linux credential storage](../../../../docs/linux-client.md#credential-storage)
for the optional encrypted-file backend and its unlock requirements.

## Verification

From the repository root:

```sh
cargo test --locked --manifest-path apps/client/ext/Cargo.toml --workspace
bun test packages/crypto
```

The Rust tests read `packages/crypto/vectors.json`, exercise the NSH
declarations and check the TSX allowlist. A separate test requires an
unlocked system store. On macOS it uses a unique fixture in the logged-in
user's Keychain and removes the synthetic entry on exit:

```sh
cargo test --locked --manifest-path apps/client/ext/Cargo.toml \
  -p bosun-credentials --test store native_store_lifecycle -- --ignored --exact
```

### iOS app and extension

Grant the app and lock-screen extension the notification access group
`$(AppIdentifierPrefix)dev.bosun.notifications`. Grant only the app its
private group, for example `$(AppIdentifierPrefix)dev.bosun.client`.
When compiling, set `BOSUN_KEYCHAIN_ACCESS_GROUP` and
`BOSUN_KEYCHAIN_PRIVATE_ACCESS_GROUP` to the fully expanded group IDs.
The credential store requires the configured group for each purpose and
rejects a configuration that uses the same group for both scopes.

Only the notification credential uses the shared group. The host/SQLCipher
and device identity keys use the private group. The notification and host
keys are available after first unlock and are device-only. Device identity
keys are available only while unlocked. Set enforces the protection class on
creation and on overwrite. Keychain interaction denied before unlock is
reported as a locked store. The extension needs only the Rust credentials
crate and notification entitlement.

With the Rust `aarch64-apple-ios-sim` target and an iOS 26 or newer simulator
runtime on an Apple Silicon host, run:

```sh
python3 apps/client/ext/secure-store/tests/ios_simulator.py
```

The script creates a temporary simulator with three signed fixture apps. The
main app writes both scopes. The extension stand-in can read and delete
a notification but cannot read or write host or device identity keys. The
third app has neither entitlement. Actual app and extension signing is part
of BOS-013. [Apple Keychain sharing](https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps)

### Headless Linux

Use the [Linux native smoke test](../../../../docs/linux-client.md#native-smoke-test)
for an isolated Ubuntu session with a disposable GNOME keyring and Xvfb.
