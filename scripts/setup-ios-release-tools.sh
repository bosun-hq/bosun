#!/usr/bin/env bash
set -euo pipefail

tools="$(mktemp -d "$RUNNER_TEMP/bosun-ios-tools.XXXXXXXX")"
printf 'BOSUN_IOS_TOOLS=%s\n' "$tools" >> "$GITHUB_ENV"
case "$(uname -m)" in
  arm64) asc=arm64 sum=63cf0cb8f16ce3976d844b135befc4906fe8a4c702ada4beda80a9b6a566d16e ;;
  x86_64) asc=amd64 sum=7430c11ecb5d6ef1b8f660c8ebe846f1719fe6c1d1aeaea393445797a4ce3ae4 ;;
  *) echo "No App Store Connect CLI for $(uname -m)" >&2; exit 1 ;;
esac
curl --fail --silent --show-error --location --connect-timeout 20 --max-time 180 --retry 3 \
  --output "$tools/asc" \
  "https://github.com/rudrankriyam/App-Store-Connect-CLI/releases/download/6.6.1/asc_6.6.1_macOS_$asc"
printf '%s  %s\n' "$sum" "$tools/asc" | shasum -a 256 -c
chmod 0755 "$tools/asc"
ASC_BYPASS_KEYCHAIN=1 ASC_TELEMETRY_DISABLED=1 "$tools/asc" --version | grep -E '(^|[^0-9.])6\.6\.1([^0-9.]|$)'
printf '%s\n' "$tools" >> "$GITHUB_PATH"
if [[ "${1:-}" == --asc-only ]]; then exit 0; fi

xcodebuild -version
xcode="$(xcodebuild -version | awk '/^Xcode / {print $2}')"
test "${xcode%%.*}" -ge 26
sdk="$(xcrun --sdk iphoneos --show-sdk-version)"
printf 'iPhoneOS SDK %s\n' "$sdk"
test "${sdk%%.*}" -ge 26
test "$(bun --version)" = 1.4.3
python3 -c 'import sys; print(sys.version); sys.exit(sys.version_info < (3, 9))'
jq --version

if ! command -v xcodegen >/dev/null; then
  bin="$(bash "$(dirname "$0")/../.github/scripts/install-xcodegen.sh" "$tools")"
  export PATH="$bin:$PATH"
fi
xcodegen --version
