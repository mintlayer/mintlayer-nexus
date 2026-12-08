#!/usr/bin/env bash
set -euo pipefail

# Runs as root in a disposable CI container, never on the CI host.
manager=$1
version=$2
export HOME=/tmp/nexus-package-smoke
mkdir -p "$HOME/mintlayer"
printf 'disposable-test-marker\n' > "$HOME/mintlayer/.env"

case "$manager" in
  apt)
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y /packages/*.deb
    ;;
  dnf) dnf install -y /packages/*.rpm ;;
  zypper) zypper --non-interactive install --allow-unsigned-rpm /packages/*.rpm ;;
  pacman)
    pacman -Syu --noconfirm
    pacman -U --noconfirm /packages/*.pkg.tar.zst
    ;;
  *) exit 2 ;;
esac

[[ "$(mintlayer-nexus --version)" == "Mintlayer Nexus $version" ]]
cd /tmp
case "$manager" in
  apt) apt-get purge -y mintlayer-nexus ;;
  dnf) dnf remove -y mintlayer-nexus ;;
  zypper) zypper --non-interactive remove mintlayer-nexus ;;
  pacman) pacman -R --noconfirm mintlayer-nexus ;;
esac
if command -v mintlayer-nexus; then
  printf 'Package did not remove the launcher\n' >&2
  exit 1
fi
[[ "$(<"$HOME/mintlayer/.env")" == 'disposable-test-marker' ]]
[[ -z "$(find "$HOME" -type f ! -name .env -print -quit)" ]]
