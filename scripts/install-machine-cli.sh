#!/bin/sh
# Release packaging replaces the pinned values below before publication.
# Supports verified installation of Bosun CLI + daemon on Linux x86_64 and macOS arm64.
set -eu
umask 077
unset TAR_OPTIONS GZIP

release_url='@BOSUN_RELEASE_URL@'
linux_archive='@BOSUN_LINUX_X64_ARCHIVE@'
linux_sha='@BOSUN_LINUX_X64_SHA256@'
darwin_archive='@BOSUN_DARWIN_ARM64_ARCHIVE@'
darwin_sha='@BOSUN_DARWIN_ARM64_SHA256@'
require_sig='@BOSUN_REQUIRE_SIGNATURE@'
account_url=${BOSUN_ACCOUNT_URL:-'@BOSUN_ACCOUNT_URL@'}

fail() {
    printf 'Bosun install: %s\n' "$*" >&2
    exit 1
}

join=false
skip_service=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        --join) join=true ;;
        --skip-join) join=false ;;
        --skip-service) skip_service=true ;;
        *) fail 'usage: sh install.sh [--join] [--skip-join] [--skip-service]' ;;
    esac
    shift
done

os=$(uname -s)
arch=$(uname -m)
case "$os:$arch" in
    Linux:x86_64)
        platform=linux-x64
        archive="$linux_archive"
        archive_sha="$linux_sha"
        ;;
    Darwin:arm64)
        platform=darwin-arm64
        archive="$darwin_archive"
        archive_sha="$darwin_sha"
        ;;
    *)
        fail "unsupported platform: $os $arch (available: Linux x86_64, macOS arm64)"
        ;;
esac

[ -n "$archive" ] && [ -n "$archive_sha" ] || fail "no release archive configured for $platform"
[ "$(id -u)" -ne 0 ] || fail 'run this installer as the user account that will own the daemon'
case "${HOME-}" in
    /*) ;;
    *) fail 'HOME must be an absolute path' ;;
esac
case "$release_url" in
    https://*/) ;;
    *) fail 'use an install.sh generated from a Bosun release' ;;
esac

if ( : </dev/tty ) 2>/dev/null; then
    terminal=/dev/tty
elif [ "$join" = true ]; then
    fail 'an interactive terminal is required for pairing. Use --skip-join to install and pair afterwards.'
else
    terminal=/dev/null
fi

for cmd in curl tar gzip grep cmp install readlink mktemp mv ln dirname; do
    command -v "$cmd" >/dev/null 2>&1 || fail "required command is unavailable: $cmd"
done

verify_sha256() {
    expected_sha="$1"
    target_file="$2"
    if command -v sha256sum >/dev/null 2>&1; then
        actual_sha=$(sha256sum -- "$target_file" | awk '{print $1}')
    elif command -v shasum >/dev/null 2>&1; then
        actual_sha=$(shasum -a 256 -- "$target_file" | awk '{print $1}')
    else
        fail 'required checksum tool is unavailable: sha256sum or shasum'
    fi
    [ "$actual_sha" = "$expected_sha" ] || fail "SHA-256 verification failed for $target_file"
}

relay_ws=
if [ "$join" = true ]; then
    case "$account_url" in
        *[[:space:]]*) fail 'BOSUN_ACCOUNT_URL must be a single HTTPS origin' ;;
    esac
    printf '%s\n' "$account_url" |
        LC_ALL=C grep -Eq '^https://([a-zA-Z0-9.-]+|\[[0-9a-fA-F:.]+\])(:[0-9]+)?$' ||
        fail 'BOSUN_ACCOUNT_URL must be an HTTPS origin without a path or credentials'
    relay_ws="wss://${account_url#https://}"
fi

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

download() {
    curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
        --output "$scratch/$1" "${release_url}$1"
}

download SHA256SUMS
if [ "$require_sig" = "1" ]; then
    command -v openssl >/dev/null 2>&1 || fail 'required command is unavailable: openssl'
    cat > "$scratch/release-public.pem" <<'RELEASE_PUBLIC_KEY'
@BOSUN_RELEASE_PUBLIC_KEY@
RELEASE_PUBLIC_KEY
    download SHA256SUMS.sig
    openssl dgst -sha256 -verify "$scratch/release-public.pem" \
        -signature "$scratch/SHA256SUMS.sig" "$scratch/SHA256SUMS" >/dev/null ||
        fail 'release checksum signature did not verify'
fi

grep -Fqx -- "$archive_sha  $archive" "$scratch/SHA256SUMS" ||
    fail 'release SHA256SUMS does not match this pinned installer'

download "$archive"
verify_sha256 "$archive_sha" "$scratch/$archive"

[ "$(tar -tzf "$scratch/$archive")" = bosun ] || fail 'unexpected archive contents (expected single bosun binary)'
tar -xOzf "$scratch/$archive" -- bosun > "$scratch/bosun"
printf 'Verified %s (%s).\n' "$archive" "$platform"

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
            *) fail "refusing to replace an unmanaged symlink at $link" ;;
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
        fail "installed release differs from verified download at $version_dir"
else
    staged=$(mktemp -d "$lib_dir/.version.XXXXXX")
    install -m 0755 -- "$scratch/bosun" "$staged/bosun"
    install -m 0755 -- "$scratch/bosund" "$staged/bosund"
    mv -- "$staged" "$version_dir"
    staged=
fi

links=$(mktemp -d "$bin_dir/.bosun-links.XXXXXX")
for name in bosun bosund; do
    ln -s -- "$version_dir/$name" "$links/$name"
    mv -f -- "$links/$name" "$bin_dir/$name"
done

if [ "$skip_service" = false ]; then
    if [ "$platform" = "linux-x64" ]; then
        "$version_dir/bosun" service install --headless < "$terminal" ||
            printf 'Note: background service registration skipped (no systemd user session); you can run "%s daemon" directly.\n' "$bin_dir/bosun" >&2
    else
        "$version_dir/bosun" service install < "$terminal" ||
            printf 'Note: background service registration skipped; you can run "%s daemon" directly.\n' "$bin_dir/bosun" >&2
    fi
fi

printf 'Installed %s and %s.\n' "$bin_dir/bosun" "$bin_dir/bosund"
cleanup
trap - 0 HUP INT TERM

if [ "$join" = true ]; then
    printf 'Open Connect a machine in Bosun, then complete pairing with this machine.\n' > "$terminal"
    exec "$version_dir/bosun" join --if-needed --relay "$relay_ws" < "$terminal" > "$terminal" 2>&1
fi
