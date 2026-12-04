#!/usr/bin/env bash
set -euo pipefail

install_options=(-y)
if [[ "${1:-}" == --no-install-recommends ]]; then
  install_options+=("$1")
  shift
fi

native_arch=$(dpkg --print-architecture)
packages_installed() {
  local package
  for package; do
    if ! dpkg-query -W -f='${Architecture} ${db:Status-Eflag} ${db:Status-Status}\n' -- "$package" 2>/dev/null |
      grep -Fx -e "$native_arch ok installed" -e 'all ok installed' >/dev/null; then
      return 1
    fi
  done
}

if packages_installed "$@"; then
  exit 0
fi

# Every runner on this host can lock the same root-owned directory.
# Hold this lock across update too, since the dpkg timeout covers only dpkg locks.
exec 9</var/lib/apt
flock --exclusive 9
if packages_installed "$@"; then
  exit 0
fi

sudo apt-get -o DPkg::Lock::Timeout=600 update
sudo apt-get -o DPkg::Lock::Timeout=600 install "${install_options[@]}" -- "$@"
