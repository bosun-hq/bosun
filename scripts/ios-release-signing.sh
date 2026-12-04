#!/usr/bin/env bash
set -euo pipefail

mode="$1"
packager="$(dirname "$0")/package-ios-release.py"
umask 077
for name in IOS_DIST_P12_B64 IOS_DIST_P12_PASSWORD IOS_HOST_PROFILE_B64 IOS_WIDGET_PROFILE_B64; do
  [[ -n "${!name}" ]] || { echo "::error::Set $name in bosun-ios-release"; exit 1; }
done
if [[ "$mode" == package ]]; then df -k "$RUNNER_TEMP"; fi
signing="$(mktemp -d "$RUNNER_TEMP/bosun-ios-signing.XXXXXXXX")"
cleanup() {
  if [[ -f "$signing/release.keychain-db" ]]; then
    env -u ASC_PRIVATE_KEY_B64 asc signing keychain delete --keychain "$signing/release.keychain-db" --confirm || true
  fi
  rm -rf -- "$signing"
  if [[ "$mode" == package ]]; then df -k "$RUNNER_TEMP"; fi
}
trap cleanup EXIT
printf '%s' "$IOS_DIST_P12_B64" | base64 -D > "$signing/ios.p12"
printf '%s' "$IOS_DIST_P12_PASSWORD" > "$signing/identity-password"
printf '%s' "$IOS_HOST_PROFILE_B64" | base64 -D > "$signing/host.mobileprovision"
printf '%s' "$IOS_WIDGET_PROFILE_B64" | base64 -D > "$signing/widget.mobileprovision"
unset IOS_DIST_P12_B64 IOS_DIST_P12_PASSWORD IOS_HOST_PROFILE_B64 IOS_WIDGET_PROFILE_B64
openssl rand -hex 32 > "$signing/keychain-password"
env -u ASC_PRIVATE_KEY_B64 asc signing keychain install --identity "$signing/ios.p12" \
  --identity-password-file "$signing/identity-password" \
  --keychain "$signing/release.keychain-db" --keychain-password-file "$signing/keychain-password" \
  --add-to-search-list --confirm --output json > /dev/null
rm -f -- "$signing/ios.p12" "$signing/identity-password" "$signing/keychain-password"
profile_args=(
  --host-profile "$signing/host.mobileprovision"
  --widget-profile "$signing/widget.mobileprovision"
  --keychain "$signing/release.keychain-db"
)
if [[ "$mode" == check ]]; then
  python3 "$packager" --check-signing "${profile_args[@]}"
  exit 0
fi
test "$mode" = package
export CARGO_TARGET_DIR="$signing/cargo"
echo "CARGO_TARGET_DIR=$CARGO_TARGET_DIR"
action=(--channel "$CHANNEL")
if [[ "$CHANNEL" == staging ]]; then action+=(--testflight "$TESTFLIGHT"); fi
if [[ "$CHANNEL" == production ]]; then unset ASC_APP_ID ASC_KEY_ID ASC_ISSUER_ID ASC_PRIVATE_KEY_B64; fi
python3 "$packager" --source-root source "${action[@]}" "${profile_args[@]}" \
  --version "$VERSION" --build "$BUILD_NUMBER" --output "$RUNNER_TEMP/bosun-testflight/Bosun.ipa"
