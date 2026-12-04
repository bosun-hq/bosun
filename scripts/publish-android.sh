#!/usr/bin/env bash
# Verify a locally signed AAB and upload it to Google Play internal testing.
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }

[[ $# -eq 1 || $# -eq 2 ]] ||
  fail 'Usage: bash scripts/publish-android.sh BUNDLE.aab [--draft|--active]'
bundle=$1
[[ "$bundle" == /* ]] || bundle="$PWD/$bundle"
[[ "$bundle" == *.aab && -f "$bundle" && -r "$bundle" ]] ||
  fail 'Provide a readable Android App Bundle (.aab).'

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
publish_args=(publish android "$bundle" --entry "$repo/apps/client")
case "${2:---draft}" in
  --draft) publish_args+=(--draft) ;;
  --active) ;;
  *) fail 'Choose --draft or --active for the internal testing release.' ;;
esac

credentials=${NSH_PLAY_CREDENTIALS:-}
[[ -f "$credentials" && -r "$credentials" && -s "$credentials" ]] ||
  fail 'Set NSH_PLAY_CREDENTIALS to the private Play publisher JSON file.'
mode=$(stat -c '%a' -- "$credentials" 2>/dev/null || stat -f '%Lp' -- "$credentials")
[[ "$mode" =~ ^[0-7]{3,4}$ ]] && (( (8#$mode & 077) == 0 )) ||
  fail 'The Play publisher file must be accessible only by its owner.'

unzip -Z1 "$bundle" BundleConfig.pb >/dev/null 2>&1 &&
  unzip -Z1 "$bundle" base/manifest/AndroidManifest.xml >/dev/null 2>&1 ||
  fail 'The artifact is missing Android App Bundle metadata.'

# Jarsigner returns 4 for an untrusted upload certificate, including self-signed
# keys registered with Play. App Bundle entries still have to be signed and intact.
verify_exit=0
report=$(LC_ALL=C jarsigner -J-Duser.language=en -J-Duser.country=US -verify -strict "$bundle" 2>&1) || verify_exit=$?
if (( verify_exit != 0 && verify_exit != 4 )) ||
  ! grep -Eq '^jar verified(\.|, with signer errors\.)$' <<<"$report"; then
  fail 'The Android App Bundle did not pass signature verification.'
fi

[[ "$(nsh --version)" == 'nsh 0.6.1 (2f51d86)' ]] || fail 'Native Shell 0.6.1 is required.'
unset NSH_VERBOSE
exec nsh "${publish_args[@]}"
