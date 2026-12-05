#!/usr/bin/env bash
set -euo pipefail

case "$(nsh --version)" in
  "nsh 0.6.1"|"nsh 0.6.1 "*) ;;
  *) echo "The development frame-limit backport requires NSH 0.6.1" >&2; exit 1 ;;
esac

checksum=5a5a74aadf76568a5ee98a2d96e429e93c99bec736d54172bdc734a68cbe5bd0

prepare() {
  local scratch=$1 dev_crate="$1/nsh-dev-0.6.1" dev_archive="$1/nsh-dev-0.6.1.crate"
  # Backport the larger frame limit for the single-frame development bundle.
  curl --fail --location --silent --show-error --retry 3 \
    https://static.crates.io/crates/nsh-dev/nsh-dev-0.6.1.crate --output "$dev_archive"
  if command -v sha256sum >/dev/null; then
    printf '%s  %s\n' "$checksum" "$dev_archive" | sha256sum -c -
  else
    printf '%s  %s\n' "$checksum" "$dev_archive" | shasum -a 256 -c -
  fi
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
  rm -- "$dev_archive"

  mkdir "$scratch/bin"
  cat > "$scratch/bin/cargo" <<'CARGO'
#!/usr/bin/env bash
set -euo pipefail
scratch=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# Resolve Cargo from the original PATH after NSH finds this wrapper.
PATH=$BOSUN_NSH_CARGO_PATH
export PATH
path="$scratch/nsh-dev-0.6.1"
path=${path//\\/\\\\}
path=${path//\"/\\\"}
exec cargo --config "patch.crates-io.nsh-dev.path=\"$path\"" "$@"
CARGO
  chmod +x "$scratch/bin/cargo"
}

case "${1:-}" in
  --prepare)
    # The Linux smoke caller owns and cleans up this directory.
    [[ $# == 2 && -d "$2" && -O "$2" ]]
    prepare "$2"
    exit
    ;;
  nsh) shift ;;
  *) echo "Usage: $0 nsh {run|test} [arguments...]" >&2; exit 2 ;;
esac

original_umask=$(umask)
umask 077
cache_root="${XDG_CACHE_HOME:-$HOME/.cache}/bosun/nsh-dev-frame-limit"
mkdir -p -- "$cache_root"
cache_root=$(cd -- "$cache_root" && pwd -P)
patch_dir="$cache_root/0.6.1-$checksum-v1"
if [[ ! -x "$patch_dir/bin/cargo" ]]; then
  staging=$(mktemp -d "$cache_root/build.XXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  prepare "$staging"
  # Publish only complete trees. Concurrent launches share the winner.
  if ln -sn "$staging" "$patch_dir" 2>/dev/null; then
    trap - EXIT
  elif [[ ! -x "$patch_dir/bin/cargo" ]]; then
    echo "Could not initialize development host cache at $patch_dir" >&2
    exit 1
  else
    rm -rf -- "$staging"
    trap - EXIT
  fi
fi

export NSH_CACHE="$patch_dir/nsh-cache"
export BOSUN_NSH_CARGO_PATH="$PATH"
export PATH="$patch_dir/bin:$PATH"
umask "$original_umask"
exec nsh "$@"
