# Bosun for Android

The Android app uses NSH 0.6.1. Play builds use `dev.bosun.client` and debug APKs use `dev.bosun.client.dev`, with a separate Android data and Keystore sandbox. Its launcher loads the same mobile TSX screens and enrolled-device identity as the other clients. The app's compiled bundle and the custom NSH library are embedded in the APK. Android Keystore and storage stay inside the app, and relay and private-machine sockets require TLS.

## Build and run locally

The build needs JDK 17, Gradle 8.13, Android SDK platform 36 and build-tools 35.0.0, an installed NDK, Rust with the `aarch64-linux-android` standard library, Bun 1.4.3 and NSH 0.6.1. The script defaults to NDK 27.1.12297006 and accepts `ANDROID_NDK_HOME` for another installed NDK. Point `BOSUN_ANDROID_NSH_SOURCE` at a checkout of [`longbridge/nsh` v0.6.1](https://github.com/longbridge/nsh/tree/v0.6.1). The script reads its Java sources from the pinned commit and builds `libnsh.so` with the Bosun Rust extensions.

Set `ANDROID_HOME` and `BOSUN_ANDROID_NSH_SOURCE`, then run these commands from the repository root.

```sh
bun install --frozen-lockfile
bash scripts/package-android.sh debug dist/android/Bosun.apk
adb install -r dist/android/Bosun.apk
adb shell am start -n dev.bosun.client.dev/com.longbridge.nsh.BosunActivity
```

The APK targets Arm64, including the Arm64 Google Play emulator. The custom launcher owns Android lifecycle and URI delivery. Use it for device testing that exercises native storage, notification intents, and widgets.

## Native surfaces

`ActivityWidgetData.current(context)` provides the current `ActivitySnapshot`
to a Glance widget. It includes running, waiting and approval counts,
`expiresAt`, `partial` and up to eight verified rows. A row supplies its
state, a navigable thread link and a title when the content preference allows.
A locked device returns no widget snapshot. Use a generic Bosun widget for
that state and for missing or expired data.

`ActivityLinks.open(context, link)` opens the app at a verified row or usage
page. `ActivityLinks.reviewLink(snapshot)` picks the first verified approval
thread. The actual approval still goes through the existing signed in-app
flow. `Notifier.setLiveProgress` is the user preference for requesting Android
16 promotion. The progress channel can also post a standard ongoing notice.

## Firebase Cloud Messaging

Register the package `dev.bosun.client` as an Android app in the Firebase project. Use a separate Firebase app registration for `dev.bosun.client.dev` when testing FCM with the debug APK.
Set `BOSUN_ANDROID_FIREBASE_CONFIG` to a JSON object with `applicationId`
(the Firebase Android app ID, `mobilesdk_app_id`), `apiKey`, `projectId`, and
`gcmSenderId` (the Firebase project number). The local build reads this
configuration from the environment and embeds the client identifiers in the
bundle. Keep the Firebase service-account key in `bosun-api`'s private
mounted secret (`BOSUN_PUSH_FCM_CREDENTIALS_FILE`).

The app explicitly requests a registration token once notifications are enabled
and allowed by Android and the account service advertises FCM. Builds without
Firebase app configuration retain normal account sync and local notifications.
Analytics, delivery metrics export, and automatic token registration are disabled.
The Gradle build also disables heartbeat collection and export in the pinned
Firebase Common class. Firebase still handles the installation and registration
requests needed to issue the provider token.
After mounting `BOSUN_PUSH_FCM_CREDENTIALS_FILE` on `bosun-api` (see
[API service operations](../../api/README.md#push-notifications-in-process)),
`bosun-api` automatically advertises FCM capability. Test foreground, background,
locked and post-restart delivery with the app enrolled as a signed client.

## Google Play internal testing

Create `dev.bosun.client` in Play Console and register an upload certificate. Play App Signing manages the key for APKs delivered to users. The upload keystore signs the AAB before it reaches Play. A Play API service account needs permission to release to testing tracks for this package.

For GitHub Actions, push a version tag to build the AAB and dispatch the publisher
with that run's ID. See the [release instructions](../../../docs/packaging.md#android-internal-testing).

For a local build, load the following values from the local secret store and SDK
configuration.

- `BOSUN_ANDROID_KEYSTORE_FILE` points to the registered upload keystore.
- `BOSUN_ANDROID_KEY_ALIAS`, `BOSUN_ANDROID_KEYSTORE_PASSWORD` and
  `BOSUN_ANDROID_KEY_PASSWORD` supply the upload signing settings to Gradle.
- `BOSUN_ANDROID_VERSION_CODE` is higher than every previous Play upload.
- `BOSUN_ANDROID_FIREBASE_CONFIG` supplies the Android client identifiers.
- `NSH_PLAY_CREDENTIALS` points to the separate Play API service-account JSON
  in a private file, such as one with mode `0600`.

From a clean checkout of the release commit with the local tools described above,
build the signed bundle and upload it manually.

```sh
bun install --frozen-lockfile
bash scripts/package-android.sh release dist/android/Bosun.aab
bash scripts/publish-android.sh dist/android/Bosun.aab
```

The upload command verifies the bundle signature and calls `nsh publish android`
for the internal track. It defaults to a draft. Complete the first release in
Play Console. Use `--active` to make a subsequent upload available to the internal
testers. Keep the upload signing passwords and both service-account keys out
of the checkout and command history.
