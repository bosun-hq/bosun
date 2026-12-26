#!/usr/bin/env bash
# Builds the iOS app for the simulator and runs its tests there. Leaves the app, the test results and the
# screenshots in the given directory. A second directory has the built page, which is built here without it.
set -euo pipefail

out="$1"
page="${2:-}"
if ! command -v xcodegen >/dev/null; then
  # Homebrew has no build of XcodeGen for Intel Macs and compiles it there, which takes about ten minutes.
  tools="$(mktemp -d "$RUNNER_TEMP/bosun-xcodegen.XXXXXX")"
  curl --fail --silent --show-error --location --retry 3 --output "$tools/xcodegen.zip" \
    https://github.com/yonaskolb/XcodeGen/releases/download/2.49.1/xcodegen.zip
  echo "85a9fc411a8d0c1679093b9cd56f6cc4d6b360758eb8a0819cc730e10730f63b  $tools/xcodegen.zip" | shasum -a 256 -c
  unzip -q "$tools/xcodegen.zip" -d "$tools"
  export PATH="$tools/xcodegen/bin:$PATH"
  # The later steps of the job build the app too.
  echo "$tools/xcodegen/bin" >> "$GITHUB_PATH"
fi
xcodegen --version
xcodebuild -version
device="$(xcrun simctl list devices available --json | jq -r '
  [.devices | to_entries[] | select(.key | contains("SimRuntime.iOS")) | . as $runtime | .value[]
    | select(.name | startswith("iPhone")) | {udid, name, runtime: $runtime.key}]
  | sort_by(.runtime | [scan("[0-9]+") | tonumber]) | last | .udid // empty')"
[[ -n "$device" ]] || { echo "::error::This runner has no iPhone simulator"; exit 1; }
# With a hardware keyboard connected the simulator never shows its own.
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
# The first start takes many minutes on a busy runner. The app is built in the meantime.
xcrun simctl boot "$device" || true

mkdir -p "$out"
bun apps/ios/Tests/server.ts > "$out/server" &
server=$!
trap 'kill "$server"' EXIT
until [[ -s "$out/server" ]]; do sleep 0.2; done
# xcodebuild passes TEST_RUNNER_* to the tests without the prefix.
status=0
TEST_RUNNER_BOSUN_TEST_SERVER="$(cat "$out/server")" \
  bun scripts/build-ios-app.ts simulator --out "$out" --test "$device" ${page:+--web "$page"} || status=$?
if [[ -d "$out/Tests.xcresult" ]]; then
  xcrun xcresulttool export attachments --path "$out/Tests.xcresult" --output-path "$out/screenshots" || true
fi
exit "$status"
