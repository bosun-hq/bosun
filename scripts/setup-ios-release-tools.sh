#!/usr/bin/env bash
set -euo pipefail

tools="$(mktemp -d "$RUNNER_TEMP/bosun-ios-tools.XXXXXXXX")"
printf 'BOSUN_IOS_TOOLS=%s\n' "$tools" >> "$GITHUB_ENV"
curl --fail --silent --show-error --location --output "$tools/asc" \
  https://github.com/rudrankriyam/App-Store-Connect-CLI/releases/download/6.6.1/asc_6.6.1_macOS_arm64
printf '63cf0cb8f16ce3976d844b135befc4906fe8a4c702ada4beda80a9b6a566d16e  %s\n' "$tools/asc" | shasum -a 256 -c
chmod 0755 "$tools/asc"
ASC_BYPASS_KEYCHAIN=1 ASC_TELEMETRY_DISABLED=1 "$tools/asc" --version | grep -E '(^|[^0-9.])6\.6\.1([^0-9.]|$)'
printf '%s\n' "$tools" >> "$GITHUB_PATH"
if [[ "${1:-}" == --asc-only ]]; then exit 0; fi

test "$(uname -m)" = arm64
xcodebuild -version
xcode="$(xcodebuild -version | awk '/^Xcode / {print $2}')"
test "${xcode%%.*}" -ge 26
sdk="$(xcrun --sdk iphoneos --show-sdk-version)"
printf 'iPhoneOS SDK %s\n' "$sdk"
test "${sdk%%.*}" -ge 26
test "$(bun --version)" = 1.4.3
python3 -c 'import sys; print(sys.version); sys.exit(sys.version_info < (3, 9))'
jq --version

if ! command -v xcodegen >/dev/null; then brew install xcodegen; fi
xcodegen --version
