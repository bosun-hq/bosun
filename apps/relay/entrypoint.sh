#!/bin/sh
set -eu

: "${BOSUN_RELAY_PUBLIC_KEYS_FILE:=/tmp/bosun-relay/keys.json}"
export BOSUN_RELAY_PUBLIC_KEYS_FILE

# A restart of this container retains any keys installed by the operator.
# A replacement container seeds its writable layer from saved public config.
if [ ! -e "$BOSUN_RELAY_PUBLIC_KEYS_FILE" ] && [ "${BOSUN_RELAY_PUBLIC_KEYS_JSON+x}" = x ]; then
  umask 077
  mkdir -p "$(dirname "$BOSUN_RELAY_PUBLIC_KEYS_FILE")"
  public_keys_tmp=$(mktemp "${BOSUN_RELAY_PUBLIC_KEYS_FILE}.XXXXXX")
  trap 'rm -f "$public_keys_tmp"' EXIT
  printf '%s\n' "$BOSUN_RELAY_PUBLIC_KEYS_JSON" > "$public_keys_tmp"
  mv -f "$public_keys_tmp" "$BOSUN_RELAY_PUBLIC_KEYS_FILE"
  trap - EXIT
fi

unset BOSUN_RELAY_PUBLIC_KEYS_JSON
exec "$@"
