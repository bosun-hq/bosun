#!/usr/bin/env bash
# Puts XcodeGen into the given directory and on the PATH of the later steps, and prints the directory of its program.
# Homebrew has no build of XcodeGen for Intel Macs and compiles it there, which takes from seven to more than twenty minutes.
set -euo pipefail

curl --fail --silent --show-error --location --connect-timeout 20 --max-time 180 --retry 3 --output "$1/xcodegen.zip" \
  https://github.com/yonaskolb/XcodeGen/releases/download/2.49.1/xcodegen.zip
echo "85a9fc411a8d0c1679093b9cd56f6cc4d6b360758eb8a0819cc730e10730f63b  $1/xcodegen.zip" | shasum -a 256 -c >&2
unzip -q "$1/xcodegen.zip" -d "$1"
echo "$1/xcodegen/bin" >> "$GITHUB_PATH"
echo "$1/xcodegen/bin"
