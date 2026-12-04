#!/usr/bin/env bash
# Build a local debug APK or a signed Play upload bundle with the installed tools.
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }

[[ $# == 2 ]] || fail 'Usage: bash scripts/package-android.sh debug|release OUTPUT'
variant=$1
out=$2
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
relay_packager="$repo/scripts/package-client-relay.ts"
case "$variant" in
  debug)
    task=assembleDebug
    artifact=outputs/apk/debug/app-debug.apk
    app_id=dev.bosun.client.dev
    release_storage=0
    ;;
  release)
    bun "$relay_packager" check
    task=bundleRelease
    app_id=dev.bosun.client
    release_storage=1
    artifact=outputs/bundle/release/app-release.aab
    [[ -f "${BOSUN_ANDROID_KEYSTORE_FILE:-}" && -n "${BOSUN_ANDROID_KEY_ALIAS:-}" &&
       -n "${BOSUN_ANDROID_KEYSTORE_PASSWORD:-}" && -n "${BOSUN_ANDROID_KEY_PASSWORD:-}" ]] ||
      fail 'A release requires the upload keystore, alias and passwords via the build environment.'
    [[ "${BOSUN_ANDROID_VERSION_CODE:-}" =~ ^[1-9][0-9]{0,9}$ ]] &&
      ((BOSUN_ANDROID_VERSION_CODE <= 2100000000)) || fail 'Provide a Play version code from 1 to 2100000000.'
    ;;
  *) fail 'Variant must be debug or release.' ;;
esac

android="$repo/apps/client/android"
nsh_revision=2f51d8611677c8a6bbad937b39756e8d0cc45350
nsh_java=crates/nsh-platform-android/java
[[ -n "${BOSUN_ANDROID_NSH_SOURCE:-}" ]] &&
  git -C "$BOSUN_ANDROID_NSH_SOURCE" cat-file -e "$nsh_revision:$nsh_java" 2>/dev/null ||
  fail 'Set BOSUN_ANDROID_NSH_SOURCE to a Native Shell v0.6.1 source checkout.'
[[ "$(nsh --version)" == 'nsh 0.6.1 (2f51d86)' ]] || fail 'Native Shell 0.6.1 is required.'
command -v gradle >/dev/null || fail 'Gradle 8.13 is required on PATH.'

sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
[[ -f "$sdk/platforms/android-36/android.jar" && -d "$sdk/build-tools/35.0.0" ]] ||
  fail 'Set ANDROID_HOME to an Android SDK with platform 36 and build-tools 35.0.0.'
export ANDROID_HOME="$sdk"
ndk=${ANDROID_NDK_HOME:-$sdk/ndk/27.1.12297006}
export ANDROID_NDK_HOME="$ndk"
case "$(uname -s)" in
  Darwin) ndk_host=darwin-x86_64 ;;
  Linux) ndk_host=linux-x86_64 ;;
  *) fail 'Build Bosun for Android from macOS or Linux.' ;;
esac
triple=aarch64-linux-android
toolchain="$ndk/toolchains/llvm/prebuilt/$ndk_host"
compiler="$toolchain/bin/${triple}26-clang"
[[ -x "$compiler" ]] || fail 'Set ANDROID_NDK_HOME to an installed Android NDK with ARM64 tooling.'
rustlib=$(rustc --target "$triple" --print target-libdir)
[[ -d "$rustlib" ]] || fail 'Rust standard library for aarch64-linux-android is required.'
clang_include=$(find "$toolchain/lib/clang" -maxdepth 2 -type d -name include -print -quit)
[[ -n "$clang_include" ]] || fail 'Cannot locate the Android NDK Clang headers.'

scratch_parent=${TMPDIR:-/tmp}
df -k "$scratch_parent"
work=$(mktemp -d "$scratch_parent/bosun-android.XXXXXXXX")
export CARGO_TARGET_DIR="$work/cargo"
export BOSUN_ANDROID_INPUTS="$work"
printf 'CARGO_TARGET_DIR=%s\n' "$CARGO_TARGET_DIR"
cleanup() {
  du -sk "$work"
  rm -rf -- "$CARGO_TARGET_DIR"
  rm -rf -- "$work"
  df -k "$scratch_parent"
}
trap cleanup EXIT

git -C "$BOSUN_ANDROID_NSH_SOURCE" archive "$nsh_revision" "$nsh_java" | tar -x -C "$work"
mv -- "$work/$nsh_java" "$work/java"
mkdir -p "$work/packaged" "$work/assets/nsh" "$work/jni/arm64-v8a" "$work/res/mipmap-xxxhdpi"
cp -- "$repo/apps/client/assets/brand/app-icon-macos.png" "$work/res/mipmap-xxxhdpi/ic_launcher.png"
if [[ "$variant" == release ]]; then
  bun "$relay_packager" nsh "$repo/apps/client" build --release --out "$work/packaged"
else
  nsh build "$repo/apps/client/App.tsx" --release --out "$work/packaged"
fi
# nsh build takes its ID from nsh.json. Match the Gradle package for this artifact.
bun -e '
  const [path, id] = process.argv.slice(1);
  const manifest = await Bun.file(path).json();
  await Bun.write(path, JSON.stringify({ ...manifest, id }));
' "$work/packaged/app.json" "$app_id"
for file in app.json bundle.nshc capabilities.json; do
  cp -- "$work/packaged/$file" "$work/assets/nsh/$file"
done
if [[ -d "$work/packaged/assets" ]]; then
  cp -R -- "$work/packaged/assets" "$work/assets/nsh/assets"
fi

BOSUN_RELEASE_STORAGE="$release_storage" \
CC_aarch64_linux_android="$compiler" \
AR_aarch64_linux_android="$toolchain/bin/llvm-ar" \
CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$compiler" \
BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android="--target=${triple}26 --sysroot=\"$toolchain/sysroot\" -idirafter \"$clang_include\"" \
  cargo build --locked --release --target "$triple" --manifest-path "$android/runner/Cargo.toml"
"$toolchain/bin/llvm-strip" --strip-unneeded \
  -o "$work/jni/arm64-v8a/libnsh.so" "$CARGO_TARGET_DIR/$triple/release/libbosun_android_runner.so"

gradle --no-daemon --project-dir "$android" --project-cache-dir "$work/gradle-project" \
  -Pandroid.builder.sdkDownload=false ":app:$task"
mkdir -p -- "$(dirname -- "$out")"
cp -- "$work/build/$artifact" "$out"
