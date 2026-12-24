#!/usr/bin/env bash
# Fail with one annotation listing every empty secret or variable a release job needs. Prints names only.
set -euo pipefail

[[ $# -ge 2 ]] || { echo 'Usage: bash require-settings.sh ENVIRONMENT secret:NAME|variable:NAME...' >&2; exit 2; }
environment=$1
shift
missing=()
for setting in "$@"; do
  kind=${setting%%:*}
  name=${setting#*:}
  [[ "$kind" =~ ^(secret|variable)$ && "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] ||
    { echo "Invalid setting: $setting" >&2; exit 2; }
  [[ -n "${!name:-}" ]] || missing+=("$kind $name")
done
if (( ${#missing[@]} )); then
  printf -v list '%s, ' "${missing[@]}"
  echo "::error title=Missing release settings::Set these in the $environment GitHub environment, then re-run the failed jobs: ${list%, }"
  exit 1
fi
echo "All $# required settings for $environment are set."
