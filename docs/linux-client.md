# Bosun on Linux

## Headless servers

Install the Bosun daemon and CLI from the signed release over SSH. Run this
as the non-root account that should own Bosun and your runtimes. This
installer supports x86-64 Linux with systemd.

```sh
curl -fsSL https://downloads.example.com/bosun/v0.1.0/install.sh | sh
```

Replace the example URL with the versioned installer provided by your release
maintainer. The installer verifies the release signature and pinned archive
checksum, installs `bosun` and `bosund` under `~/.local/bin`, enables the daemon
at boot, and starts `bosun join` in your terminal. For staging, prepend
`BOSUN_ACCOUNT_URL=https://accounts-staging.example.com` to the receiving
`sh` command using your actual staging account origin.

In Bosun, open **Connect a machine**. Scan the terminal QR code on a signed-in
iPhone or enter the short code on a signed-in iPhone or Mac. Approve the machine in
Bosun and confirm the account at the server prompt. The machine and its
detected runtimes appear with their online status. Pairing is retained on
upgrades. The systemd service starts at boot without a graphical session
or an active login. Check it after reconnecting over SSH with
`~/.local/bin/bosun service status --headless`.

To install first and pair later, append `-s -- --skip-join` to the receiving
`sh` command. Run the join command printed by the installer from an
interactive terminal. See [packaging.md](./packaging.md) for verification
and service management.

## Optional Linux desktop app

Bosun uses the NSH 0.6.1 GTK desktop host on Linux. Ubuntu 24.04 provides
GTK 4.14 and WebKitGTK 6.0. The Linux client uses the same relay enrollment,
device approval, remote `bosun join` and encrypted sync as the macOS client.
To connect a daemon on the same Linux machine, use the remote pairing flow.
The one-click same-user socket flow is available on macOS.

## Credential storage

Bosun prefers the current desktop session's Secret Service, such as GNOME
Keyring or KWallet with its Secret Service interface enabled. Unlock the
default collection before opening Bosun. A locked collection, a cancelled
unlock, a missing default collection, a failing provider, a broken
configured D-Bus address or an invalid `XDG_RUNTIME_DIR` stops credential
access. Restore the session and retry with the same profile.

A fresh Linux profile can opt in to encrypted file storage when the session
bus is absent or advertises no Secret Service provider. Supply an
independently managed file containing exactly 32 random bytes. Its absolute
path is the value of `BOSUN_LINUX_CREDENTIAL_KEY_FILE` and the file must
belong to your account with group and other access disabled. Keep this key
on a separately protected volume or provision it from a password manager
into a private runtime directory for the Bosun session. Keep a protected
copy of the key if you need to reopen the profile later. The path can be
passed in the launcher environment and the bytes stay inside the file.

For example, after mounting a protected volume, generate the key once and
launch Bosun with its path:

```sh
key=/absolute/path/on/protected-volume/bosun-key
(umask 077; set -C; head -c 32 /dev/urandom > "$key")
BOSUN_LINUX_CREDENTIAL_KEY_FILE="$key" /absolute/path/to/Bosun
```

Bosun prints a warning to standard error when it opens the encrypted file
backend. The native `secureStore.backend()` call reports `secret-service`
or `encrypted-file` for an accessible store. Credential storage is under
`${XDG_DATA_HOME:-$HOME/.local/share}/bosun/credentials`. The encrypted
files cover the device credentials and the SQLCipher database key. Choose a
profile path under directories owned by root or your account. A shared
writable ancestor must have the sticky bit set. Directory symlinks require
a non-shared parent and a trusted target. Back up the profile and its key
separately.

Each profile records its credential backend. A profile initialized with
Secret Service, including an older profile with a local database, needs
its original provider. An encrypted-file profile requires the same key
and a session without Secret Service. If the provider becomes available
again, Bosun stops instead of combining or moving credentials. To use the
provider, enroll a clean profile with a different `XDG_DATA_HOME` and
a clean default collection for Bosun credentials. Keep the previous
profile and key until you have recovered
the account and any local-only data you need.

## Notifications and online status

While Bosun is running, NSH sends local alerts through
`org.freedesktop.Notifications` on the graphical session bus. Bosun uses
its existing in-app banners if the notification service is unavailable.
Machine presence uses the relay WebSocket heartbeat and the account-scoped
presence feed. It does not depend on Linux network-interface reporting.

To start Bosun when you sign in to a desktop session, use your desktop's
Startup Applications settings or install the exported desktop entry in
`${XDG_CONFIG_HOME:-$HOME/.config}/autostart` with an absolute `Exec` path.
Keep the client running or minimize its window to continue receiving
notifications. Closing the window exits the NSH 0.6.1 Linux client. Tray
and close-to-background operation are outside this smoke test.

## Native smoke test

With NSH 0.6.1, Rust 1.97.0, Bun 1.4.3 and the Ubuntu dependencies listed
in [CI](../.github/workflows/ci.yml), run from the repository root:

```sh
bun install --frozen-lockfile
bash scripts/linux-client-smoke.sh
```

The script creates isolated data directories and session buses. It starts
the actual app on GTK under Xvfb, checks the enrollment entry, round-trips
a fixture through the native bridge and SQLCipher, and shows and closes a
synthetic notification through a freedesktop notification daemon. It also
exercises the primary credential provider, the fallback across processes,
and the errors that must keep a profile on its original backend. The
existing Bun integration job covers relay-backed workflows independently
of the native display job. See [packaging.md](./packaging.md) for release
artifacts and service installation.
