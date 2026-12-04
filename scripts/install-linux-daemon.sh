#!/bin/sh
# Release packaging replaces the pinned values below before publication.
set -eu
umask 077
unset TAR_OPTIONS GZIP

release_url='@BOSUN_RELEASE_URL@'
archive='@BOSUN_ARCHIVE@'
archive_sha='@BOSUN_ARCHIVE_SHA256@'
account_url=${BOSUN_ACCOUNT_URL:-'@BOSUN_ACCOUNT_URL@'}

fail() {
    printf 'Bosun install: %s\n' "$*" >&2
    exit 1
}

case "${1-}" in
    '') join=true ;;
    --skip-join) join=false ;;
    *) fail 'usage: sh install.sh [--skip-join]' ;;
esac
[ "$#" -le 1 ] || fail 'usage: sh install.sh [--skip-join]'
[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] ||
    fail 'this release installer supports x86-64 Linux'
[ "$(id -u)" -ne 0 ] || fail 'run this installer as the account that will own the daemon'
case "${HOME-}" in
    /*) ;;
    *) fail 'HOME must be an absolute path' ;;
esac
case "$release_url" in
    https://*/) ;;
    *) fail 'use an install.sh generated from a signed Bosun release' ;;
esac
if ( : </dev/tty ) 2>/dev/null; then
    terminal=/dev/tty
elif [ "$join" = true ]; then
    fail 'an interactive terminal is required for pairing. Use --skip-join to install and pair later.'
else
    terminal=/dev/null
fi
for command in curl openssl sha256sum tar gzip grep cmp install readlink mktemp mv ln dirname; do
    command -v "$command" >/dev/null 2>&1 || fail "required command is unavailable: $command"
done
case "$account_url" in
    *[[:space:]]*) fail 'BOSUN_ACCOUNT_URL must be a single HTTPS origin' ;;
esac
printf '%s\n' "$account_url" |
    LC_ALL=C grep -Eq '^https://([a-zA-Z0-9.-]+|\[[0-9a-fA-F:.]+\])(:[0-9]+)?$' ||
    fail 'BOSUN_ACCOUNT_URL must be an HTTPS origin without a path or credentials'

scratch=$(mktemp -d)
lock=
staged=
links=
cleanup() {
    [ -z "$staged" ] || rm -rf -- "$staged"
    [ -z "$links" ] || rm -rf -- "$links"
    [ -z "$lock" ] || rmdir -- "$lock"
    rm -rf -- "$scratch"
}
trap cleanup 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

cat > "$scratch/release-public.pem" <<'RELEASE_PUBLIC_KEY'
@BOSUN_RELEASE_PUBLIC_KEY@
RELEASE_PUBLIC_KEY

download() {
    curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
        --output "$scratch/$1" "${release_url}$1"
}
download SHA256SUMS
download SHA256SUMS.sig
openssl dgst -sha256 -verify "$scratch/release-public.pem" \
    -signature "$scratch/SHA256SUMS.sig" "$scratch/SHA256SUMS" >/dev/null ||
    fail 'release checksum signature did not verify'
printf '%s  %s\n' "$archive_sha" "$archive" > "$scratch/pinned-checksum"
grep -Fqx -- "$archive_sha  $archive" "$scratch/SHA256SUMS" ||
    fail 'the signed checksum does not match this installer'
download "$archive"
(cd "$scratch" && sha256sum --check --status pinned-checksum) ||
    fail 'daemon archive SHA-256 did not match'
[ "$(tar -tzf "$scratch/$archive")" = bosun ] || fail 'unexpected daemon archive contents'
tar -xOzf "$scratch/$archive" -- bosun > "$scratch/bosun"
printf 'Verified the release signature and SHA-256 for %s.\n' "$archive"

lib_dir="$HOME/.local/lib/bosun"
bin_dir="$HOME/.local/bin"
version_dir="$lib_dir/$archive_sha"
mkdir -p -- "$lib_dir" "$bin_dir"
mkdir -- "$lib_dir/.install-lock" || fail "another installer holds $lib_dir/.install-lock"
lock="$lib_dir/.install-lock"

for name in bosun bosund; do
    link="$bin_dir/$name"
    if [ -L "$link" ]; then
        case "$(readlink -- "$link")" in
            "$lib_dir/"*/"$name") ;;
            *) fail "refusing to replace an unmanaged link at $link" ;;
        esac
    elif [ -e "$link" ]; then
        fail "refusing to replace an unmanaged file at $link"
    fi
done

cat > "$scratch/bosund" <<'DAEMON_LAUNCHER'
#!/bin/sh
exec "$(dirname -- "$0")/bosun" daemon "$@"
DAEMON_LAUNCHER

if [ -e "$version_dir" ] || [ -L "$version_dir" ]; then
    [ ! -L "$version_dir" ] && [ -x "$version_dir/bosun" ] && [ -x "$version_dir/bosund" ] &&
        cmp -s "$scratch/bosun" "$version_dir/bosun" && cmp -s "$scratch/bosund" "$version_dir/bosund" ||
        fail "the installed release differs from the verified download at $version_dir"
else
    staged=$(mktemp -d "$lib_dir/.version.XXXXXX")
    install -m 0755 -- "$scratch/bosun" "$staged/bosun"
    install -m 0755 -- "$scratch/bosund" "$staged/bosund"
    mv -T -- "$staged" "$version_dir"
    staged=
fi

"$version_dir/bosun" service install --headless < "$terminal"
links=$(mktemp -d "$bin_dir/.bosun-links.XXXXXX")
for name in bosun bosund; do
    ln -s -- "$version_dir/$name" "$links/$name"
    mv -fT -- "$links/$name" "$bin_dir/$name"
done
printf 'Installed %s and %s. The daemon service starts without a login.\n' "$bin_dir/bosun" "$bin_dir/bosund"
cleanup
trap - 0 HUP INT TERM

if [ "$join" = true ]; then
    printf 'Open Connect a machine in Bosun on your iPhone or Mac, then scan the QR or enter the pairing code.\n' > "$terminal"
    exec "$version_dir/bosun" join --if-needed --relay "$account_url" < "$terminal" > "$terminal" 2>&1
fi
printf 'Pair from an interactive terminal with %s join --relay %s.\n' "$bin_dir/bosun" "$account_url"
