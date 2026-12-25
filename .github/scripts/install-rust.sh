#!/usr/bin/env bash
# Installs the pinned Rust toolchain and selects it for the following steps of the job.
set -euo pipefail

version=1.100.0
if command -v rustup >/dev/null; then
  rustup toolchain install "$version" --profile minimal
else
  dir=$(mktemp -d "$RUNNER_TEMP/bosun-rustup.XXXXXX")
  curl --fail --location --silent --show-error --retry 3 https://sh.rustup.rs --output "$dir/rustup-init.sh"
  sh "$dir/rustup-init.sh" -y --no-modify-path --profile minimal --default-toolchain "$version"
  rm -rf -- "$dir"
  echo "$HOME/.cargo/bin" >> "$GITHUB_PATH"
fi
echo "RUSTUP_TOOLCHAIN=$version" >> "$GITHUB_ENV"
