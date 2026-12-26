# Bosun for iOS

The app is the shared web UI (`apps/web`) inside a small native shell. The UI is built into the app. It is never loaded from a server.

| Path | What |
|---|---|
| `Sources/App.swift` | App and scene start, `bosun://` links, APNs callbacks |
| `Sources/PageAssets.swift` | Serves the built page at `bosun-app://bosun.localhost` with the desktop app's content rules |
| `Sources/PageViewController.swift` | The web view: navigation rules, file picker, keyboard, artifact previews |
| `Sources/ShellBridge.swift` | The one message channel between the page and the shell |
| `Sources/ShellNetwork.swift` | HTTPS requests and WebSockets for the page |
| `Sources/Keychain.swift` | Device keys and session, readable on this device only |
| `Sources/PushRegistration.swift` | Notification permission and the APNs token |
| `Tests/` | Tests that run inside the app on a simulator, and the server they talk to |

The page's side of the bridge is `packages/client-core/src/mobile`.

## Boundaries

- The bridge answers only the main frame of the app's own page. Artifact previews and other frames get no answer.
- The page has no network access of its own. The shell sends its requests, over HTTPS and WSS only, and keeps the session cookie out of the page's reach.
- GitHub and Google sign-in run in the system's authentication sheet (`ASWebAuthenticationSession`), which returns the service's `bosun:` link to the page. Other links open in the system browser.
- Messages stay encrypted end to end. The shell passes them through and holds no message keys except as Keychain entries of the page.
- Live Activities of the earlier native app are not part of this app.

## Build for the simulator

On a Mac with Xcode 26, an iOS simulator, Bun and XcodeGen (`brew install xcodegen`), run from the repository root:

```sh
bun install
bun scripts/build-ios-app.ts simulator --out dist/ios --api-origin https://api.example.test
xcrun simctl install booted dist/ios/Bosun.app
xcrun simctl launch booted dev.bosun.client.dev
```

`--api-origin` is the HTTPS origin of the `bosun-api` that the app signs in to, without a path. `VITE_BOSUN_API_ORIGIN` works too. Without either, the app uses the default address of the web UI. A development build has no push entitlement, so its settings page reports that notifications are unavailable.

`bash .github/scripts/test-ios-app.sh DIR` builds the app, runs its tests on the newest iPhone simulator, and leaves screenshots in `DIR/screenshots`. CI runs the same script with a page that a Linux job has built, on pull requests only when they change something that goes into the app (the list is in `scripts/ci-scope.ts`).

The app icon is drawn from `apps/client/assets/brand/app-icon-macos.png` during the build. The version and build number come from `apps/client/nsh.json`.

For signing and TestFlight, see [packaging](../../docs/packaging.md#ios-testflight).
