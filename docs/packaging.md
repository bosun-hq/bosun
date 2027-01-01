# Local Bosun packaging

NSH generates a Rust host workspace for tests and packages with its own Cargo.lock. When updating Wasmi, update the four exact versions together in `apps/client/ext/pdf-preview/Cargo.toml` and refresh `apps/client/ext/Cargo.lock` so fresh host builds use matching opcode definitions and handlers.

## macOS demo and QA app

Use the staging app for signed demos and QA. It uses its own bundle ID and storage, and it requires a pinned Developer ID Application certificate.

On the signing Mac, list the valid code-signing identities in the login session:

```sh
security find-identity -v -p codesigning
```

Choose the approved Bosun **Developer ID Application** identity. Set its public 40-hex fingerprint and use the staging relay's combined WebSocket endpoint:

```sh
export BOSUN_MACOS_SIGNING_IDENTITY='<approved 40-hex certificate fingerprint>'
bun install --frozen-lockfile
bun run package:macos --staging wss://bosun-relay.douni.one/ws
```

The signed staging app bundles `Contents/Helpers/bosund`. After sign-in, it starts the local service and enrolls this Mac using the combined account WebSocket. If the staging deployment exposes a separate live relay, pass `--live-relay <origin>` to enable direct live transport. Use a distinct WSS port on the account host.

Package from a clean checkout. The helper build number defaults to `build` in `apps/client/nsh.json`. Set `BOSUN_STAGING_BUILD_NUMBER` to a higher allocated number when replacing a previously distributed helper. For notarization, run `bun scripts/package-macos-release.ts <new-output-directory> --staging wss://bosun-relay.douni.one/ws` with the signing identity and notary profile configured.

### Release storage and signing checks

For QA of the release bundle ID, signing, and storage continuity, use a disposable macOS user and account. Set the approved endpoint for the release-style test build and pin the test signing identity. An approved self-signed identity can be used for this local check. Reuse the same identity for both builds.

```sh
export BOSUN_PRODUCTION_RELAY_URL='wss://relay.example.test/ws' # replace with the approved endpoint
export BOSUN_MACOS_SIGNING_IDENTITY='<approved 40-hex certificate fingerprint>'
bun install --frozen-lockfile
bun run package:macos
```

The build stops before packaging if the pin is absent or unavailable. The wrapper signs NSH's bundle with Hardened Runtime, uses an Apple timestamp for Developer ID, and checks the full bundle, the signing certificate, and the embedded designated requirement before exposing `dist/macos-*/Bosun.app`. The requirement binds `dev.bosun.client` to the selected leaf certificate. Ad hoc signatures fail the certificate check. Changing the pin, including reissuing the certificate, changes the designated requirement and requires a Keychain continuity plan. Use the exact verified bundle when copying the app to a tester.

```sh
app="/absolute/path/to/Bosun.app"
fingerprint=$(printf '%s' "$BOSUN_MACOS_SIGNING_IDENTITY" | tr '[:upper:]' '[:lower:]')
codesign --verify --deep --strict \
  -R="identifier \"dev.bosun.client\" and certificate leaf = H\"$fingerprint\"" "$app"
codesign --display -r- "$app"
plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist"
```

After the signer is approved and available, use a disposable macOS user and test account to verify continuity. Install build A and sign in to create fresh test credentials and local data. Replace it with build B from a different revision using the same pin. Use `codesign --display --verbose=4` to confirm that the code hashes differ and `codesign --display -r-` to confirm that the designated requirements match. Verify B opens the existing sign-in and database without renewed Keychain access. Self-signed internal testing and Developer ID distribution have separate Gatekeeper requirements. Public distribution still requires notarization.

### Scripted UI fixture

`bun run package:macos --fixture` packages `DemoApp.tsx` with scripted data and an ad hoc signature. It uses `dev.bosun.client.fixture` and writes `dist/fixture-macos-*/BosunFixture.app` without registering a URL scheme. Its window title preference lives in memory, and fixture startup skips native editor discovery and SQLCipher. Use this artifact for local UI checks. Use the official signed artifact for sign-in, upgrade, and Keychain acceptance.

### Development storage

`nsh run`, `nsh test`, screenshot harnesses, and an ordinary `nsh package` use development storage by default. On macOS the native store uses `~/Library/Application Support/dev.bosun.client.dev`. NSH uses the development app ID for its own preferences. Development Keychain items use `dev.bosun.dev.*`, including the SQLCipher key. The scripted fixture bundle has its own app ID for NSH preferences.

The installed-app packaging scripts select release storage at compile time. That preserves the existing release service names and data paths. Optimizing an ordinary development build or setting a variable at launch does not change its storage.

### First upgrade from an ad hoc build

NSH 0.6.1 can embed macOS entitlements through `macos.entitlements`, as verified by inspecting a disposable bundle. macOS applies `keychain-access-groups` to the data protection Keychain with the corresponding provisioning. Bosun's macOS credential queries use the file-based login Keychain with synchronization disabled and item ACLs. An access-group entitlement would leave those ACLs and items in place. [NSH packaging](https://nsh.dev/docs/packaging/#entitlements) · [Apple TN3137](https://developer.apple.com/documentation/technotes/tn3137-on-mac-keychains)

The fixed bundle ID alone cannot carry over trust for `dev.bosun.host-only` and `dev.bosun.device-keys` items whose ACL refers to an old ad hoc code hash. Keep the exact previous app and the encrypted local state until the upgrade is verified. If the first signed build reports a locked store, check that the login Keychain is unlocked and retry. If access remains blocked, stop and verify whether the exact previous app still opens the local store. Any per-item reauthorization or migration requires separate user approval and validation with disposable items before use on real accounts. [Apple TN3127](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/) · [Apple Keychain ACLs](https://developer.apple.com/documentation/security/access-control-lists)

When Bosun reports that the Keychain is locked, unlock it and retry. For an unreadable credential, a confirmed local-device reset moves the app's data directory to a timestamped backup beside it before removing the selected build's credentials from the user Keychain. If credential cleanup is interrupted, finish the reset before signing in again.

Sign in with the account email, then recover with a recovery code or approval from another device. This enrolls a new local device and restores synced history on the existing account. Keep the previous bundle and the encrypted backup if you need to recover local settings, drafts or unconfirmed commands. Access to the old backup still depends on its original encryption key.

## Daemon artifact

After installing the pinned workspace dependencies, build the matching standalone executable:

```sh
cd apps/bosund
bun run build:darwin-arm64  # Apple Silicon Mac, dist/bosun-darwin-arm64
bun run build:linux-x64    # x86-64 Linux, dist/bosun-linux-x64
```

Set `BOSUN_MACOS_SIGNING_IDENTITY` to the pinned Developer ID Application
fingerprint for a signed Darwin build. Both that build and the embedded
Staging daemon enable `com.apple.security.cs.allow-jit` under Hardened
Runtime and verify the signed entitlement before the watchdog smoke test
and build manifest are produced.

Keep each executable at a durable absolute path under your account. On upgrade, put the new executable at a new path and keep the previous executable until the new service is running. The compiled executable doubles as the installer, so the target machine does not need Bun or the source checkout.

## Package daemon archives locally

Build both standalone executables from the same revision. The archives and formula use the version printed by `bosun version`, which comes from `apps/bosund/package.json`. Update that version before building a release candidate.

```sh
bun run --cwd apps/bosund build
mkdir -p dist
bun run package:bosund --release-url https://downloads.example.com/bosun/v0.1.0 \
  --output dist/bosund-0.1.0 --dry-run
bun run package:bosund --release-url https://downloads.example.com/bosun/v0.1.0 \
  --output dist/bosund-0.1.0
cd dist/bosund-0.1.0
shasum -a 256 -c SHA256SUMS
```

Pass `--input-dir` to use binaries and their matching `.build.json` files outside `apps/bosund/dist`. The staging directory must be new. The command reads both executables and writes two versioned archives, `SHA256SUMS` and a Homebrew formula. The release URL is used only to generate formula download links. Each archive extracts an executable named `bosun`.

When distribution is authorized, host both archives and `SHA256SUMS` at the chosen release URL and put the generated `bosun.rb` in the `bosun-hq/homebrew-tap` tap's `Formula/` directory. Check `brew install bosun-hq/tap/bosun` and `brew test bosun-hq/tap/bosun` on Apple Silicon macOS and x86-64 Linux with access to the hosted archives. Homebrew installs the CLI. Use the formula's caveats to register or refresh the service with the stable Homebrew `opt` path and to remove the service before uninstalling the formula. Use separate versioned executable paths if the previous binary must stay available for rollback.

**Rolling back and local state.** A `bosund` that knows local state names refuses to open state that it could misread. Before it opens `state.db` for writing it reads the store without writing, and when it refuses it leaves the store's data as it was. It also refuses a store it cannot read without writing, such as a `state.db-wal` copied without its `state.db-shm`. It lists each name that blocks it with the release that set it, for example `thread_branch (set by bosun 0.6.0)`. That release records where the name came from; it is not a guarantee. A build with the feature switched off, or a parallel build, may not know the name even though its version is later. Run a build that knows every listed name, with the same features enabled. A release that predates local state names only reports `state.db schema 9 is newer than this bosun`, and it may convert a store that is not in WAL mode before it refuses, so keep a backup of the data directory before trying an older release.

Names are of two kinds. Most mark work in flight, such as a queued retry, a handoff or an account switch. Run the newer build and let that work settle; the name then clears on its own and the older release can open the store. A permanent name marks data that the older release would misread for as long as the data exists. It clears only when that data is deleted, and the release that introduced it is a rollback floor for this machine.

`runtime_submission_open` marks a paused subtask's continue whose end the daemon has not yet proven. It clears on its own once the continue is proven finished or stopped. A continue whose delivery could not be confirmed, a continue on a Codex server that other threads still use, or work from before the upgrade can keep it set until the machine restarts. Rolling back to an earlier release while such a continue is unresolved lets that release acknowledge the cancel early; acknowledgements it sends cannot be withdrawn later.

What releases each name:

| Name | Blocks rollback while | Remedy |
|---|---|---|
| `runtime_submission_open` | a paused subtask's continue is not yet proven finished or stopped | Start a build that knows it and let the proof finish; restart the machine for the cases named above. |
| `retry_exact_base` | a user retry that starts from an exact commit is queued unsent, or its attempt's start has not been handed to a runtime | Start a build that knows it and let the retry start or end, or cancel it. |
| `thread_fork_prepared` | a fork is being created | Start a build that knows it, with network access, and let the fork finish or be rejected. |
| `thread_fork_seed` | a forked thread has not yet received its first-turn excerpt, or its delivery is unknown | Start a build that knows it. Then either send a first message in that thread or delete it. If the thread shows "无法确认第一轮是否已收到摘录", choose 重新发送摘录 or 不带摘录继续 (or delete it). |
| `worktree_attach` | any thread attached to an existing worktree exists. This name is permanent while one does | Delete every such thread, including those whose worktree is missing; archiving is not enough. |
| `subtask_reassign` | a reassigned subtask attempt is waiting or unanswered, the attempt it replaced has not stopped, or an attempt carrying context is not yet accepted or ended | Start a build that knows it. Let reassigned attempts be sent and acknowledged, or cancel them and let the replaced attempts stop; give up on attempts of removed machines. |

To see the names without starting a daemon, run `bosun local-state show` with a build that knows them, or `sqlite3 <data directory>/state.db 'SELECT name, release FROM required_feature'`. The data directory is `$BOSUN_HOME` when it is set. Otherwise it is `~/.bosun` for the production service, `~/.bosun-staging` for the staging service installed with `bosun service install --staging`, `~/.bosun-staging-app` for the staging app's service, and `~/Library/Application Support/Bosun Staging/Local Mode/state` for the staging app's local-only service. When the app finds another account's data in its default directory, it uses `identities/` under the same `Application Support` folder instead. Do not edit `state.db` to remove a name: the state behind it remains, and the older release would misread it.

`bosun local-state repair` repairs names recorded below version 9. Stop the service and use a build that knows every listed name. Repair removes a name only when the build can show the state behind it is gone. If any name still applies, repair raises the version to 9. If all names can be cleared, repair keeps the numbered version, raising it if the remaining numbered state requires a higher version up to 8. Both `show` and `repair` leave schema migrations and journal-mode conversion to daemon startup. A store at version 9 without names is refused even by the build that wrote it. Restore the data directory from a verified backup. For an unknown name or a malformed name table, use a build that can read and account for the names, or restore a verified backup.

If `local-state show` cannot inspect the store, a hot rollback journal or a WAL missing its shared-memory index may still be recoverable.

1. Stop the service and keep it stopped until the swap is complete.
2. Run `BOSUN_HOME="<data directory>" bosun local-state recover --into "<new directory>"`. Recovery copies `state.db` and its journal or WAL, lets SQLite recover the copy and rebuild its WAL index as needed, then checks integrity and this build's admission rules. The source database and sidecars stay intact.
3. Run `BOSUN_HOME="<new directory>" bosun local-state show` and confirm that this build opens the recovered store.
4. Move the original `state.db` and any `state.db-journal`, `state.db-wal`, and `state.db-shm` together to a safe backup location. Move the recovered `state.db` and any recovered sidecars into the service data directory, keeping the other files in place, then restart the service.


## Stage the signed Linux server installer

Build and package the daemon as above, then run the Linux installer stager with
the matching Linux x64 archive. The versioned HTTPS directory must match the
daemon build. Use the HTTPS origin of the production account service as the
default for enrollment.

```sh
bun scripts/package-linux-daemon-install.ts \
  --archive dist/bosund-0.1.0/bosun-0.1.0-linux-x64.tar.gz \
  --release-url https://downloads.example.com/bosun/v0.1.0/ \
  --account-url https://accounts.example.com \
  --signing-key-file /protected/path/release-signing.pem \
  --output dist/bosun-linux-install-0.1.0
```

Use a release-owner-provisioned OpenSSL RSA or ECDSA PEM signing key from a
protected host file outside the checkout and output directory. The stager
signs `SHA256SUMS` for the installer and daemon archive and embeds the public
key and archive checksum in `install.sh`. Host the four output files together
at the configured, publicly readable HTTPS URL. Keep the private signing key
on the signing host.

The HTTPS location is the trust source for the one-line bootstrap. To verify
before executing the installer, obtain the release signing public key through
a trusted channel and verify the downloads from the release directory first.

```sh
openssl dgst -sha256 -verify /trusted/path/release-public.pem \
  -signature SHA256SUMS.sig SHA256SUMS
sha256sum --check SHA256SUMS
sh install.sh
```

The installer runs as the target account. It tries a systemd user service with
lingering enabled and uses a system unit running as that account if its user
manager cannot be started. The system unit requires administrator access for
registration. Lingering applies to all the account's user services. Use
`bosun service status --headless` to identify the backend and
`bosun service uninstall --headless` to unregister it. System-unit logs are
available with `journalctl -u "bosund-$(id -u).service"`. The installer retains
pairing and previous releases when rerun, so upgrading needs no new approval.
See [Linux server install and pairing](./linux-client.md#headless-servers).

## Install or upgrade the per-user service

Set `bosun` to the absolute path of the executable you intend to keep, then run these commands from that user's session:

```sh
bosun="/absolute/path/to/bosun"
"$bosun" service install --dry-run
"$bosun" service install
"$bosun" service status
```

On macOS, install from a logged-in GUI session. The installer writes `~/Library/LaunchAgents/dev.bosun.bosund.plist`. On Linux, run from a session with a working systemd user manager. It writes `bosund.service` under `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user`. If the daemon should run on headless Linux before login and after logout, explicitly run `loginctl enable-linger "$USER"` under the desired account. Lingering affects all that account's user services.

A person can turn on thread-owned development port discovery in the machine's settings in the web app. To turn it on for the operator instead, run `BOSUN_DEV_PORTS=1 "$bosun" service install`. The installer writes the setting into the managed service. Supply it again on upgrades to keep discovery enabled. Start a new Bosun runtime session and bind the server to a literal loopback address such as `127.0.0.1`.

To upgrade, run the same commands with the new executable. If you installed with a custom `BOSUN_HOME`, supply that same absolute path during upgrades. A modified or unrelated unit at the destination is preserved and the command exits with an error. To adopt an unchanged unit made by the previous installer, use the **new** executable with the previous binary path and the original environment. Then install with the new path:

```sh
"$new_bosun" service install --bin "$old_bosun"
"$new_bosun" service install
"$new_bosun" service status
```

A failed service-manager command triggers rollback where the unit still matches the installer's own files. Use `service status` and `logs` to check the daemon after registration. In particular, successful launchd registration can precede the first daemon start.

For signed relay deployments, upgrade writer daemons before enabling strict genesis admission on the relay. The previous daemon refuses to open a database with an unfinished grant-first create. To roll back, let the new daemon settle its prepared creates first and restore a relay that accepts the previous daemon's creation flow. Keep the prepared database and its keys if a relay rejection needs investigation.

An abrupt process termination can leave an empty `*.bosun-lock` directory beside the unit. After verifying that no Bosun service install or uninstall is in progress, remove that empty lock with `rmdir` and rerun the desired command. The error message prints the lock's absolute path.

## Uninstall

```sh
"$bosun" service uninstall --dry-run
"$bosun" service uninstall
```

The command stops the managed service and removes its unit. Executables, logs, keys, local databases and other `BOSUN_HOME` state remain available. Remove executable copies separately when you no longer need them.

## Client capabilities that shape message content

The client's `apps/client/nsh.json` grants what the platform lets the app do; two of them decide what a message can reach.

- `capabilities.openUrl.schemes` allows `http`, `https`, and `mailto` for links,
  plus the four schemes generated by the desktop editor action: `vscode`,
  `cursor`, `zed`, and `jetbrains-gateway`. The editor action validates the
  selected project and SSH destination before generating its URL. The shared
  message link handler (`src/ui/links.ts`) accepts only an unambiguous HTTP(S)
  address with a host and no credentials, or a mailto link.
- `capabilities.network.hosts` lists exact `host[:port]` entries (NSH accepts no wildcards) and the packager sets the relay host for the selected build. A Markdown image
  from any other host is refused by the platform before a request is made (`ERR_ACCESS_DENIED`), so the client draws such an image as a chip that
  is not pressable and says `此主机未获准访问（host）`; only a granted host gets the click-to-load chip. Real remote images in replies therefore
  need either a grant per host (each one widens what a press can reach) or a machine-side fetch through the daemon (a protocol change); neither
  is in place, and `network.hosts` was deliberately not widened for this.

## Build a macOS test candidate

Push a tag named `rc/MAJOR.MINOR.PATCH-rc.N`, with the version from `apps/bosund/package.json`, to build the new desktop app on GitHub:

```sh
git tag -a rc/0.1.4-rc.9 -m 'Bosun 0.1.4-rc.9'
git push origin rc/0.1.4-rc.9
```

The **macOS release candidate** run uploads the app for Apple Silicon with the Rust daemon inside, the daemon as a separate archive, and `SHA256SUMS`. It needs no secrets. The files are ad hoc signed and not notarized, so macOS blocks a copy downloaded with a browser until you allow it. Do not replace an installed Bosun with this app: it has the same bundle ID, but its signature does not match the one that the Keychain items trust. The run does not create a GitHub release.

The same tag publishes `bosun-api` and `bosun-relay` as `vMAJOR.MINOR.PATCH-rc.N` if its commit is on `main`. See [Publish the images](../deploy/relay/README.md#publish-the-images).

Pull requests do not run it, because it takes about 45 minutes. After a change to the packaging, start **macOS release candidate** by hand on the branch from the Actions page.

## Tag release candidates

Use a protected, immutable release tag `vMAJOR.MINOR.PATCH` on the first-parent history of `main`. Before tagging, set the same version in `apps/client/nsh.json`, `apps/bosund/package.json` and `apps/desktop/Cargo.toml`, add 1000 to `build` in `apps/client/nsh.json` (release candidates use the numbers in between, so that macOS always takes the newer app), give `crates/bosund/Cargo.toml` and `apps/web/package.json` the same version, update both `Cargo.lock` files, and refresh and commit the Bun lockfile if it changes.

- Require reviewed pull requests for updates to `main`, including the release workflows, live-tag action and packaging scripts. Block force pushes and branch deletion.
- Restrict creation of matching release tags to designated release maintainers. Block tag updates and deletion in a separate ruleset that also applies to creators.
- Set the repository Actions variable `BOSUN_RELEASE_DISTRIBUTION_BASE_URL` to `https://github.com/bosun-hq/bosun/releases/download/` for GitHub Releases. Assembly checks the current repository's public tag page at `/releases/tag/<tag>` and generates Homebrew links under `/releases/download/<tag>/`. GitHub serves individual files there without a directory listing. Upload the approved assets to the same tag with the generated filenames before publishing the tap.
- For a separate download host, use the parent HTTPS directory, for example `https://downloads.example.com/bosun/`. Assembly appends the verified tag, such as `v0.1.0/`, and checks that directory. Both checks require a direct 2xx response to an unauthenticated HTTPS HEAD request. Use a public address without credentials, a query or a fragment.

Set the Actions environment variable `BOSUN_PRODUCTION_RELAY_URL` to the complete secure WebSocket endpoint, such as `wss://relay.example.test/ws`. Configure it in `bosun-release` for Linux. The job passes the URL to the packager, which uses it for the client default and the NSH network capability. The macOS release (`apps/desktop`) and the iOS release (`apps/ios`) use `BOSUN_PRODUCTION_API_ORIGIN` instead: the HTTPS origin of the production account service (`bosun-api`), such as `https://api.example.test`, with no path. Configure it in both `bosun-release-signing` and `bosun-ios-release`. A production build requires its value. Restrict all three release environments to version tags.

A push of a valid release tag starts **stage release**. It checks the live tag, versions and main history, confirms that the signing settings below are set, and builds the Linux, macOS and iOS bundles on GitHub-hosted runners. The desktop assembly job downloads both desktop clients and both daemons by their producing jobs' artifact IDs and rechecks the live tag. It uploads the desktop candidate as `bosun-release-vMAJOR.MINOR.PATCH`. The signed IPA is a separate artifact in the same run. Android has no release bundle: it uses the [hosted web app](#android). The workflow's built-in token has read-only repository access.

The same tag also starts **server images**, which publishes `bosun-api` and `bosun-relay` as `vMAJOR.MINOR.PATCH` and `latest`. It does not wait for the bundles and deploys nothing. If the environment `bosun-relay-release` is limited to certain tags, allow `v*` and `rc/*`.

The settings check lists every missing name for each platform and stops the run before the build jobs. Add the missing settings and re-run the failed jobs on the same tag. It checks only that each setting has a value. The build jobs validate the certificates and keys, and assembly checks the tag page or download directory. If an environment requires approval, expect a request for this check and another for each later stage that uses it: one for each of the Linux and macOS builds, and two for iOS (the preflight jobs, then TestFlight). `release.yml` passes environment secrets to the workflows it calls with `secrets: inherit`. Without it, GitHub gives those workflows empty values even when the secrets are set.

Download the completed candidate and run `shasum -a 256 -c SHA256SUMS`. After distribution is approved, host both daemon archives and the macOS ZIP at the exact URLs in the formula and cask. Verify that each download is accessible without credentials and matches its checksum before publishing the tap (`https://github.com/bosun-hq/homebrew-tap`). Place `bosun.rb` in `Formula/` and `bosun-desktop.rb` in `Casks/`. Install the desktop app with `brew install --cask bosun-hq/tap/bosun-desktop` on Apple Silicon and verify Gatekeeper accepts the installed app. An operator with release permission can use the generated notes and attach the approved files to the existing tag's GitHub release.

The final directory contains the signed macOS client ZIP, Linux client `.deb` and tarball, daemon tarballs for Darwin arm64 and Linux x64, `bosun.rb`, `bosun-desktop.rb`, `install.sh`, `RELEASE_NOTES.md` and `SHA256SUMS`. The checksum manifest covers every other file in the directory in filename order. Repeated staging of the same files with the same tar and gzip tools produces the same manifest. Daemon archives use a fixed timestamp and numeric owners. A new signed or notarized build can carry a different timestamp and therefore a different hash. Notes list commits on the first-parent history since the previous stable release tag, or from the start of history for the first release.

Branch and pull request CI run tests and type checks. A pull request that only raises the version and edits the release notes runs the type check, the quick tests and a check that every version file agrees; `scripts/ci-scope.ts` decides this from the diff. Its merge to `main` runs every job, so wait for that run before tagging. For a local Linux staging package, run `bun scripts/package-linux.ts dist/staging/linux --staging`.

### Release gate for exact starts

A daemon that publishes `worktreeBaseExact` (protocol §11.5) promises the final check of §8.4.1 on every runtime that runs subtasks. Before tagging a release that first publishes it, or that changes a runtime adapter's preparation, run the gate on a machine with those runtimes installed and signed in:

```sh
BOSUN_RETRY_GATE=codex,dsh,claude \
BOSUN_RETRY_GATE_MODEL_CODEX=<model> BOSUN_RETRY_GATE_MODEL_DSH=<model> \
  bun test apps/bosund/src/subtasks/retry-worktree-gate.live.test.ts 2>&1 | tee retry-gate.log
```

Name only the installed runtimes; the others are skipped. Claude uses `claude-haiku-5-5` unless `BOSUN_RETRY_GATE_MODEL_CLAUDE` is set. Each runtime takes two provider turns. Each case prints one JSON line. Every test must pass, including the documented limit: if a switch between two observations stops passing the check, change the contract text in the same change. Put any path listed in `atFirstMessage` or `afterTurn` in the release notes: the runtime wrote it into the new worktree. `BOSUN_RETRY_GATE_FAKE=1` runs the harness against doubles without a provider; it checks the harness only.

Check a downgrade against older builds with the previous release's sources (`git archive <tag> | tar -x -C <dir>`, then `bun install --frozen-lockfile` there) and with a daemon binary from before local state names:

```sh
BOSUN_PRE_FEATURE_SOURCE=<dir> BOSUN_PRE_FENCE_BINARY=<path to bosun> \
  bun test apps/bosund/src/subtasks/retry-worktree-downgrade.test.ts apps/bosund/src/subtasks/retry-worktree-redelivery.test.ts \
  apps/bosund/src/local-fences.test.ts
```

### Release gate for the actions at a usage-limit pause

A daemon that publishes `pauseActions` reassigns paused subtasks, carries their context and reports its delivery (protocol §§8.1, 8.8). Before tagging a release that first publishes it, or that changes a runtime adapter's start, receipt, interrupt or continue path, run the gate on machines with the runtimes installed and signed in:

```sh
BOSUN_PARTB_GATE=claude,codex \
BOSUN_PARTB_MODEL_CODEX=<model> \
BOSUN_PRE_FENCE_BINARY=<path to an older bosun> \
  bun test apps/bosund/src/subtasks/paused-actions-gate.live.test.ts 2>&1 | tee partb-gate.log
```

Name the installed runtimes out of `claude`, `codex`, `dsh` and `agy`, and give each but Claude its model in `BOSUN_PARTB_MODEL_<RUNTIME>`. Each case prints one JSON line, and every test must pass. `BOSUN_PARTB_CASES` picks some of:

- `delivery` (no relay): a first turn is `accepted` with its receipt before its record; a model the runtime does not have is `refused` only on the runtime's proof, and otherwise `accepted` with a receipt or `unknown`; a runtime killed as the turn is written is `unknown`.
- `race`: a paused child's real continue against a cancel, once as it starts and once after its receipt. The cancel never settles before the native end. Antigravity is skipped: its pause is never continued.
- `reassign`: a paused attempt moves to the other daemon with its context, in both directions. The excerpt reaches the runtime, the old attempt retires and the parent card ends `done`.
- `downgrade`: an older daemon (`BOSUN_PRE_FENCE_BINARY`) takes the spawn and the parent says 上下文：待确认. It runs in a temporary `HOME`, so its runtime (`BOSUN_PARTB_DOWNGRADE_RUNTIME`, default `codex`) must sign in from its own home directory. It is skipped without the binary.

Before a case that needs a working turn, the gate runs one plain turn per runtime (the first delivery case, or one of its own when a later case is run alone). A runtime that cannot complete it (not signed in, an account its model is closed to) stops those cases at once with `unusable` and the failure class, since it says nothing about Bosun; `error:assistant:<kind>` in the first delivery line names the error the Claude CLI reported.

`delivery` takes up to two provider turns per runtime, `race` up to four, `reassign` two and `downgrade` one. `BOSUN_PARTB_FAKE=1` checks the harness against doubles without a provider (the older binary is not run).

To run `reassign` across two machines, start the relay and the parent on one, then the second daemon on the other with the same seed (`openssl rand -hex 16`), a throwaway value from which the test identities derive:

```sh
# This machine: the relay listens on <LAN address>:<port> only while the test runs.
BOSUN_PARTB_RELAY=<LAN address>:<port> BOSUN_PARTB_SEED=<seed> BOSUN_PARTB_REMOTE=1 BOSUN_PARTB_CASES=reassign \
BOSUN_PARTB_REMOTE_RUNTIMES=<the other machine's runtimes, with their BOSUN_PARTB_MODEL_*> BOSUN_PARTB_GATE=<this machine's> \
  bun test apps/bosund/src/subtasks/paused-actions-gate.live.test.ts
# The other machine.
BOSUN_PARTB_ROLE=second BOSUN_PARTB_RELAY=<LAN address>:<port> BOSUN_PARTB_SEED=<seed> BOSUN_PARTB_GATE=<its runtimes> \
  bun test apps/bosund/src/subtasks/paused-actions-gate.live.test.ts
```

The paused machine's records can reach the relay after the parent has shown the pause, and until then the preview answers `unavailable`: the gate asks again for up to a minute, and `previews` and `previewMs` in the `reassign` line say how often and how long. The host waits 15 minutes for the other machine, which exits once the relay is gone. Each side forwards a loopback port to the relay, because a daemon accepts plain `ws://` on loopback only.

### macOS Developer ID release

A public candidate requires a **Developer ID Application** identity for `dev.bosun.client`, Hardened Runtime, Apple's timestamp, notarization and a stapled ticket. Verify Keychain continuity with two builds signed by the same certificate in a disposable macOS account before upgrading a tester's install. Moving from a different certificate requires its own continuity check.

Provision an Apple Silicon signing Mac with Xcode command-line tools, Git, Bun 1.4.3, and Rust 1.100.0. The staging client also needs NSH 0.6.1 (2f51d86). Import the approved certificate and private key interactively into the signing account's Keychain. Keep the private key there. In the signing account, use `xcrun notarytool store-credentials` to save scoped credentials under a named profile. Supply the password via its interactive prompt or a protected App Store Connect API key file via the `--key` file argument. Keep credential material out of shell arguments, environment variables and logs. [Apple's Keychain profile setup](https://developer.apple.com/documentation/technotes/tn3147-migrating-to-the-latest-notarization-tool)

The tag workflow cross-compiles on a GitHub-hosted Intel runner, because Apple Silicon runners are often unavailable. That runner cannot start the arm64 binaries, so start the finished app and daemon on an Apple Silicon Mac before you hand them out. After a read-only job verifies the live tag and main history, the signing job checks the tag again and imports its signing certificate and notarization credentials in a temporary Keychain. Configure `bosun-release-signing` to require release approval and allow deployments from version tags.

Set these variables in `bosun-release-signing`:

- `BOSUN_PRODUCTION_API_ORIGIN` is the HTTPS origin of the production account service.
- `BOSUN_MACOS_SIGNING_IDENTITY` is the Developer ID Application certificate's SHA-1 fingerprint from `security find-identity -v -p codesigning`.
- `BOSUN_MACOS_NOTARY_KEY_ID` and `BOSUN_MACOS_NOTARY_ISSUER_ID` identify the App Store Connect team API key used by `notarytool`.

Set the environment secrets `BOSUN_MACOS_SIGNING_P12_B64`, `BOSUN_MACOS_SIGNING_P12_PASSWORD`, and `BOSUN_MACOS_NOTARY_KEY_B64` to the base64 PKCS#12 identity, the export password, and the base64 App Store Connect private key file, respectively.

#### Run the desktop release locally

Use a clean checkout of the reviewed release tag on an Apple Silicon Mac. Confirm the pinned Developer ID is present in the login Keychain and check authentication with `xcrun notarytool history --keychain-profile bosun-release`. Set `BOSUN_PRODUCTION_API_ORIGIN` and `BOSUN_MACOS_SIGNING_IDENTITY` for the build, then run the following from the repository root.

```sh
bun install --frozen-lockfile
mkdir -p dist/release
(
  set -eu
  export BOSUN_PRODUCTION_API_ORIGIN BOSUN_MACOS_SIGNING_IDENTITY
  export BOSUN_MACOS_NOTARY_PROFILE=bosun-release
  df -k .
  CARGO_TARGET_DIR="$(mktemp -d "$PWD/.bosun-release-cargo.XXXXXXXX")"
  export CARGO_TARGET_DIR
  trap 'rm -rf -- "$CARGO_TARGET_DIR"; df -k .' EXIT
  printf 'CARGO_TARGET_DIR=%s\n' "$CARGO_TARGET_DIR"
  bun scripts/package-macos-release.ts dist/release/macos
)
```

**Data from the old client.** The new app uses the bundle ID, data directory and Keychain items of a production build of the old `apps/client`, but it cannot read the account data that client saved. When it finds a signed-in old store, it moves `client.sqlite` into `old-client-backup` inside `~/Library/Application Support/dev.bosun.client` and asks the user to sign in again. Nothing is deleted: the backup keeps its Keychain database key, and the device keys carry over so that sign-in can reuse the approved device. Anything that was never synced, such as an unsent draft, stays only in the backup. This has been tested with synthetic data, not with a real old installation on a Mac.

The output directory must be new. Keep the ZIP in `dist/release/macos`. Extract a fresh copy and verify it with the commands below before making the ZIP available at the approved distribution URL.

The wrapper builds the desktop app with the Rust daemon in `Contents/Helpers/bosun`, checks the bundle ID, version and arm64 binaries, submits the signed app ZIP with `notarytool`, and requires an Accepted response. It staples and validates the ticket on the app, checks Gatekeeper, then creates the final downloadable ZIP. On timeout, check the submission state in the signing account before retrying. On a clean macOS profile, download and extract the final ZIP, run `codesign --verify --deep --strict Bosun.app`, `xcrun stapler validate Bosun.app` and `spctl --assess --type execute Bosun.app`, then open the app and verify onboarding. [Apple's notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow).

### Linux client

Build on Ubuntu 24.04 x86-64 with Bun 1.4.3, NSH 0.6.1 (2f51d86) and Rust 1.97 or later. The reusable Linux workflow lists the required development packages and pins the upstream NSH archive's SHA-256. Set `BOSUN_PRODUCTION_RELAY_URL` to package a production client locally. To package a client for staging, append `--staging`.

```sh
bun install --frozen-lockfile
mkdir -p dist/release
(
  export CARGO_TARGET_DIR="$(mktemp -d)"
  trap 'rm -rf -- "$CARGO_TARGET_DIR"' EXIT
  bun scripts/package-linux.ts dist/release/linux
)
```

The `.deb` uses the client package name `bosun-client` and a separate command of the same name. Dependency metadata is derived from the linked native runner. In a disposable Ubuntu desktop session, install it with `sudo apt install ./bosun-client-VERSION-linux-x64.deb`, open Bosun from the launcher, verify the `bosun:` handler, and uninstall with `sudo apt remove bosun-client`. The daemon and its per-user service use the existing separate installation flow.

The tarball extracts to `Bosun/`. Run `./Bosun/Bosun` with its adjacent `nsh/` directory. Use the `.deb` metadata to identify required shared libraries for a portable install. If using the included desktop entry, put the runner on the user's `PATH` and install the accompanying icon under the corresponding icon theme. Run both formats in a desktop session with a working Secret Service and exercise onboarding and a relay round trip. [NSH 0.6.1 Linux runtime](https://github.com/longbridge/nsh/blob/v0.6.1/website/docs/linux.md).

### Remaining platform acceptance

- **macOS** needs a Developer ID and a provisioned signing account, two-build Keychain continuity, and fresh Gatekeeper and onboarding checks on the downloaded release.
- **Ubuntu 24.04 x86-64** needs native package installation, desktop launch and relay checks in a disposable graphical session. Verify a fresh daemon installation, the service lifecycle, and Homebrew installation against the hosted artifacts.
- **AppImage and Flatpak** need their own packaging tools. NSH 0.6.1 emits a GTK directory and tarball. Before offering an AppImage, pin the bundling tool and verify both launch and the Secret Service path on the target desktop, including FUSE availability or extract-and-run. For Flatpak, pin a runtime that provides the linked GTK and WebKit versions, specify portal and Secret Service permissions, and test installation, upgrade and relay access in the sandbox before Flathub submission.
- **iOS TestFlight** needs Apple Developer and App Store Connect access, a distribution profile for the app, and a fresh build number. Install from TestFlight on an iPhone to verify sign-in through GitHub and Google, push, and attachments.
- **Android** needs the web app served over HTTPS. Install it from Chrome on a phone to verify sign-in, notifications, and file upload.

### iOS TestFlight

The iOS app is the shared web UI (`apps/web`) inside a small native shell. See
[apps/ios](../apps/ios/README.md) for how it works and for simulator builds.

The iOS release jobs build and sign on a GitHub-hosted Intel
`macos-26-intel` runner with Xcode and the iOS SDK version 26 or later. Both jobs use the same
tool setup: Bun 1.4.3, ASC CLI 6.6.1, Python 3.9 or later, and XcodeGen, whose
installed version is recorded. The preflight builds the unsigned arm64 app from
the tagged production source before signing starts, without signing credentials.
The signed IPA is kept as a workflow artifact and uploaded to TestFlight
through the ASC CLI.

**Bosun Staging** connects to the test service given with `--api-origin`. It keeps
the production bundle ID, so installing one channel replaces the other, and it uses
the `dev.bosun.dev.*` Keychain services. Production uses `dev.bosun.*`. Each
build opens only its own entries. The packager checks the compiled app for the
service address and the Keychain services of its channel.

Use the **Bosun Codes** App Store Connect record with the registered app ID
`dev.bosun.client`. The App Store profile needs production Push Notifications.

In the `bosun-ios-release` GitHub Actions environment, restricted to version
tags, set the variable `BOSUN_PRODUCTION_API_ORIGIN` and these secrets:

- `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY_B64` for the publishing API key.
- `IOS_DIST_P12_B64` and `IOS_DIST_P12_PASSWORD` for Apple Distribution signing.
- `IOS_HOST_PROFILE_B64` for the App Store provisioning profile.
- `ASC_APP_ID` for the app's numeric Apple ID. An environment variable of that name also works.

When the distribution certificate expires, replace the identity and the profile
together. The protected signing preflight runs alongside the unsigned build. Its
one-minute check verifies the profile's type, expiry, certificate and bundle ID,
and its UUID-named copies in both Xcode profile caches. The exporter uses the
same macOS account home and cleans up the files it installs. The packager
verifies the signature and the exported entitlements. GitHub keeps the signed
IPA for 14 days. Check the build's processing status and internal-only mark in
TestFlight. Production APNs credentials belong on `bosun-api`.

Bosun implements application-level end-to-end encryption, including cryptography
outside Apple's system-only APIs. Staging leaves `ITSAppUsesNonExemptEncryption`
and `ITSEncryptionExportComplianceCode` for the App Store Connect questionnaire.
An account owner must determine the applicable classification and answer the
export questions under TestFlight → build → **Manage**, or attach previously
approved documentation if Apple requests it. [Apple's TestFlight instructions](https://developer.apple.com/help/app-store-connect/test-a-beta-version/provide-export-compliance-information-for-beta-builds).

### Android

Android is delivered as the hosted web app. There is no APK, AAB or Google Play
release, and a release tag builds nothing for Android. Build the site and serve
`apps/web/dist` over HTTPS at the root of its own origin:

```sh
VITE_BOSUN_API_ORIGIN=https://api.example.test bun run --cwd apps/web build
```

- `VITE_BOSUN_API_ORIGIN` is the HTTPS origin of `bosun-api`, without a path. A test
  site uses the origin of its own service.
- Add the site's origin to `BOSUN_WEB_ORIGINS` of `bosun-api`, which otherwise
  refuses its requests.
- Answer unknown paths with `index.html`, and serve `index.html`, `sw.js` and
  `manifest.webmanifest` with `Cache-Control: no-cache` so that an update reaches
  installed apps. Files under `assets/` have a hash in their name and can be cached
  for good.
- Set the VAPID key of `bosun-api` for notifications.

In Chrome on Android, open the site and choose **Install app**. Chrome builds
the installed app from the manifest and its icons. Users of the earlier native
Android app sign in again in the web app and approve it as a new device.
