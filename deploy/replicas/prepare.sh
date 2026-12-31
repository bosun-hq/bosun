#!/bin/sh
# Creates .env and secrets/ for a first start. Existing files are kept.
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p secrets
random() { openssl rand -hex 32; }
[ -f .env ] || printf 'POSTGRES_PASSWORD=%s\nREDIS_PASSWORD=%s\n' "$(random)" "$(random)" > .env
. ./.env
[ -f secrets/auth-secret ] || printf %s "$(random)" > secrets/auth-secret
[ -f secrets/database-url ] || printf %s "postgres://bosun:$POSTGRES_PASSWORD@pgbouncer:5432/bosun" > secrets/database-url
[ -f secrets/database-lease-url ] || printf %s "postgres://bosun:$POSTGRES_PASSWORD@postgres:5432/bosun" > secrets/database-lease-url
[ -f secrets/redis-url ] || printf %s "redis://:$REDIS_PASSWORD@redis:6379/0" > secrets/redis-url
if [ ! -f secrets/signing-key ]; then
  base64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
  key=$(mktemp)
  trap 'rm -f "$key"' EXIT
  openssl genpkey -algorithm ed25519 -outform DER > "$key"
  # The raw 32 bytes are at the end of both DER forms.
  tail -c 32 "$key" | base64url > secrets/signing-key
  printf '{"replicas":"%s"}' "$(openssl pkey -inform DER -in "$key" -pubout -outform DER | tail -c 32 | base64url)" > secrets/relay-public-keys.json
fi
# The containers run as UID 65532.
chmod 0755 secrets
chmod 0644 secrets/*
