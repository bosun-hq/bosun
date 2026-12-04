#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo"
export BOSUN_RELEASE_STORAGE=0

if [[ -n "${1:-}" && "${XDG_DATA_HOME:-}" != "${BOSUN_LINUX_SMOKE_TMP:?}"/?* ]]; then
  echo "Linux smoke sessions require a disposable data directory" >&2
  exit 1
fi

if [[ "${1:-}" == "session" ]]; then
  case "$2" in
    primary)
      printf 'Linux smoke: initialize the test keyring\n'
      head -c 32 /dev/urandom | base64 | timeout --foreground --kill-after=5s 30s \
        gnome-keyring-daemon --unlock --components=secrets >/dev/null

      cargo test --locked --manifest-path apps/client/ext/Cargo.toml -p bosun-credentials \
        --test store native_store_lifecycle -- --ignored --exact

      env BOSUN_TEST_LINUX_CREDENTIAL_CASE=primary bash "$0" check

      # Activate the installed xfce4-notifyd service on this session bus.
      gdbus call --session --dest org.freedesktop.Notifications \
        --object-path /org/freedesktop/Notifications \
        --method org.freedesktop.Notifications.GetServerInformation >/dev/null
      printf 'Linux smoke: build the GTK test runner and test the primary backend\n'
      (cd apps/client && PATH="$BOSUN_LINUX_SMOKE_TMP/bin:$PATH" nsh test ./.smoke/LinuxNative.test.tsx --target linux --filter "Linux native primary")
      (cd apps/client && PATH="$BOSUN_LINUX_SMOKE_TMP/bin:$PATH" nsh test EnrollmentNativeAccount.test.tsx --target linux)

      gdbus call --session --dest org.freedesktop.secrets \
        --object-path /org/freedesktop/secrets --method org.freedesktop.Secret.Service.Lock \
        "['/org/freedesktop/secrets/collection/login']" >/dev/null
      env BOSUN_TEST_LINUX_CREDENTIAL_CASE=locked bash "$0" check
      ;;
    native-fallback)
      (cd apps/client && PATH="$BOSUN_LINUX_SMOKE_TMP/bin:$PATH" nsh test ./.smoke/LinuxNative.test.tsx --target linux --filter "Linux native fallback")
      ;;
    uninitialized|restored-service)
      # A fresh provider is available, but it has no default collection yet.
      default_collection=$(gdbus call --session --dest org.freedesktop.secrets \
        --object-path /org/freedesktop/secrets --method org.freedesktop.Secret.Service.ReadAlias default)
      [[ "$default_collection" == "(objectpath '/',)" ]]
      env BOSUN_TEST_LINUX_CREDENTIAL_CASE="$2" bash "$0" check
      ;;
    *)
      env BOSUN_TEST_LINUX_CREDENTIAL_CASE="$2" bash "$0" check
      ;;
  esac
  exit
fi

if [[ "${1:-}" == "check" ]]; then
  printf 'Credential case: %s\n' "$BOSUN_TEST_LINUX_CREDENTIAL_CASE"
  # The enclosing phase owns the timeout and must be able to signal Cargo.
  cargo test --locked --manifest-path apps/client/ext/Cargo.toml -p bosun-credentials \
    --test store linux_backend_selection -- --ignored --exact
  exit
fi

case "$(nsh --version)" in
  "nsh 0.6.1 "*) ;;
  *) echo "Linux native smoke requires NSH 0.6.1" >&2; exit 1 ;;
esac

smoke_deadline=$((SECONDS + 70 * 60))
run_phase() {
  local limit=$1
  shift
  local remaining=$((smoke_deadline - SECONDS))
  if ((remaining <= 0)); then
    echo 'Linux smoke: shared deadline reached' >&2
    return 124
  fi
  if ((limit > remaining)); then limit=$remaining; fi
  timeout --kill-after=15s "${limit}s" "$@"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/bosun-linux-smoke.XXXXXX")
owned_target=
cleanup() {
  if [[ -n "$owned_target" ]]; then
    du -sk "$owned_target"
    rm -rf -- "$owned_target"
    df -k "$scratch"
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
if [[ -z "${CARGO_TARGET_DIR:-}" ]]; then
  owned_target=$(mktemp -d "$scratch/cargo.XXXXXX")
  export CARGO_TARGET_DIR="$owned_target"
  printf 'CARGO_TARGET_DIR=%s\n' "$CARGO_TARGET_DIR"
  df -k "$CARGO_TARGET_DIR"
fi

# NSH 0.6.1 sends the bundle in one frame and its development client still
# uses tungstenite's 16 MiB default. Backport the upstream development-only
# frame limit; release hosts do not use this transport.
dev_crate="$scratch/nsh-dev-0.6.1"
dev_archive="$scratch/nsh-dev-0.6.1.crate"
curl --fail --location --silent --show-error --retry 3 \
  https://static.crates.io/crates/nsh-dev/nsh-dev-0.6.1.crate --output "$dev_archive"
printf '%s  %s\n' 5a5a74aadf76568a5ee98a2d96e429e93c99bec736d54172bdc734a68cbe5bd0 "$dev_archive" | sha256sum --check
tar -xzf "$dev_archive" -C "$scratch"
patch --batch --forward "$dev_crate/src/client.rs" <<'PATCH'
--- client.rs
+++ client.rs
@@ -170 +170,4 @@
-                    match tungstenite::connect(url.as_str()) {
+                    let config = tungstenite::protocol::WebSocketConfig::default()
+                        .max_frame_size(Some(64 << 20));
+                    match tungstenite::client::connect_with_config(
+                        url.as_str(), Some(config), 3) {
PATCH

# NSH invokes Cargo itself to build the development host. Pass the patch via
# that invocation without editing the caller's Cargo configuration or cache.
export BOSUN_SMOKE_CARGO="$(command -v cargo)"
export BOSUN_SMOKE_CARGO_CONFIG="$scratch/cargo-patch.toml"
printf '[patch.crates-io]\nnsh-dev = { path = "%s" }\n' "$dev_crate" > "$BOSUN_SMOKE_CARGO_CONFIG"
mkdir "$scratch/bin"
cat > "$scratch/bin/cargo" <<'CARGO'
#!/usr/bin/env bash
exec "$BOSUN_SMOKE_CARGO" --config "$BOSUN_SMOKE_CARGO_CONFIG" "$@"
CARGO
chmod +x "$scratch/bin/cargo"

export BOSUN_LINUX_SMOKE_TMP="$scratch"
export XDG_RUNTIME_DIR="$scratch/runtime"
export XDG_CONFIG_HOME="$scratch/config"
export XDG_CACHE_HOME="$scratch/cache"
mkdir -m 700 -- "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
export BOSUN_CLIENT_RELAY_URL=ws://127.0.0.1:1/ws
export GTK_A11Y=none
export NO_AT_BRIDGE=1
unset GNOME_KEYRING_CONTROL
mkdir -m 700 -- "$scratch/uninitialized-runtime" "$scratch/restored-runtime"

umask 077
head -c 32 /dev/urandom > "$scratch/key"
head -c 32 /dev/urandom > "$scratch/wrong-key"
cp "$scratch/key" "$scratch/insecure-key"
chmod 0644 "$scratch/insecure-key"
export BOSUN_LINUX_CREDENTIAL_KEY_FILE="$scratch/key"

# The custom bus has no standard activation directories, so neither a host
# keyring nor a package-provided activation file can affect fallback cases.
cat > "$scratch/bus.conf" <<'DBUS'
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
  "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=/tmp</listen>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
DBUS
mkdir -- "$scratch/services"
cat > "$scratch/services/org.freedesktop.secrets.service" <<'DBUS'
[D-BUS Service]
Name=org.freedesktop.secrets
Exec=/bin/false
DBUS
sed "/<type>session<\/type>/a\
  <servicedir>$scratch/services</servicedir>" "$scratch/bus.conf" > "$scratch/broken-provider.conf"

printf 'Linux smoke: build and test the Rust workspace\n'
run_phase 1200 cargo test --locked --manifest-path apps/client/ext/Cargo.toml --workspace
umask 022

printf 'Linux smoke: run the primary GTK and D-Bus session\n'
XDG_DATA_HOME="$scratch/primary" run_phase 2400 \
  xvfb-run --auto-servernum --server-args="-screen 0 1440x900x24" \
  dbus-run-session -- bash "$0" session primary
XDG_RUNTIME_DIR="$scratch/uninitialized-runtime" XDG_DATA_HOME="$scratch/uninitialized" \
  run_phase 180 dbus-run-session -- bash "$0" session uninitialized

without_provider() {
  run_phase 180 dbus-run-session --config-file="$scratch/bus.conf" -- bash "$0" session "$1"
}
XDG_DATA_HOME="$scratch/primary" without_provider primary-absent
mkdir -p -- "$scratch/legacy/bosun-dev"
touch -- "$scratch/legacy/bosun-dev/client.sqlite"
XDG_DATA_HOME="$scratch/legacy" without_provider legacy
XDG_DATA_HOME="$scratch/no-key" run_phase 180 env -u BOSUN_LINUX_CREDENTIAL_KEY_FILE \
  dbus-run-session --config-file="$scratch/bus.conf" -- bash "$0" session no-key
XDG_DATA_HOME="$scratch/insecure" BOSUN_LINUX_CREDENTIAL_KEY_FILE="$scratch/insecure-key" without_provider insecure-key
XDG_DATA_HOME="$scratch/no-session-bus" BOSUN_TEST_LINUX_CREDENTIAL_CASE=no-session-bus \
  run_phase 180 env -u DBUS_SESSION_BUS_ADDRESS -u BOSUN_LINUX_CREDENTIAL_KEY_FILE bash "$0" check
XDG_RUNTIME_DIR="$scratch/missing-runtime" XDG_DATA_HOME="$scratch/stale-runtime" \
  BOSUN_TEST_LINUX_CREDENTIAL_CASE=stale-runtime run_phase 180 env -u DBUS_SESSION_BUS_ADDRESS bash "$0" check
XDG_DATA_HOME="$scratch/broken" run_phase 180 dbus-run-session --config-file="$scratch/broken-provider.conf" \
  -- bash "$0" session backend-failure
XDG_DATA_HOME="$scratch/broken" without_provider primary-absent
XDG_DATA_HOME="$scratch/bad-bus" DBUS_SESSION_BUS_ADDRESS="unix:path=$scratch/missing-socket" \
  BOSUN_TEST_LINUX_CREDENTIAL_CASE=bad-bus run_phase 180 bash "$0" check
fallback_data="$scratch/new-profile/fallback"
# A prior initialization may have created the ancestor without completing setup.
mkdir -m 700 -- "$scratch/new-profile"
XDG_DATA_HOME="$fallback_data" without_provider fallback
XDG_DATA_HOME="$fallback_data" BOSUN_LINUX_CREDENTIAL_KEY_FILE="$scratch/wrong-key" without_provider wrong-key
XDG_DATA_HOME="$fallback_data" without_provider reopen
# The credentials use the fallback profile; the fixture provider uses its own new keyring.
XDG_RUNTIME_DIR="$scratch/restored-runtime" XDG_DATA_HOME="$fallback_data" \
  run_phase 180 dbus-run-session -- bash "$0" session restored-service

printf 'Linux smoke: run the GTK encrypted-file session\n'
XDG_DATA_HOME="$scratch/native-fallback" run_phase 600 \
  xvfb-run --auto-servernum --server-args="-screen 0 1440x900x24" \
  dbus-run-session --config-file="$scratch/bus.conf" -- bash "$0" session native-fallback
