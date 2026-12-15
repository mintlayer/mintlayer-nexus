#!/usr/bin/env bash
set -euo pipefail

# Cross-compiles the Windows x86_64 Mintlayer Nexus NSIS installer (-setup.exe)
# and Portable .zip from Linux inside an isolated Docker builder container
# (leaving zero packages installed on the Linux host).

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

TARGET="x86_64-pc-windows-msvc"
IMAGE_TAG="mintlayer-nexus-win64-builder:latest"
OUT_DIR="$REPO_ROOT/desktop/dist/windows-x86_64"

echo "==> [1/4] Staging relocatable Astro SSR bundle, Windows x64 sidecars & offline PostgreSQL runtime…"
node desktop/scripts/generate-icons.mjs
if [[ "${1:-}" != "--skip-stage" ]]; then
  node desktop/scripts/stage-app.mjs
fi
if [[ ! -f desktop/resources/app/dist/server/entry.mjs ]]; then
  echo "ERROR: desktop/resources/app/dist/server/entry.mjs missing" >&2
  exit 1
fi
if grep -rq 'file:///home/' desktop/resources/app/dist/server/; then
  echo "ERROR: Unrelativized Linux file:///home/ URL detected in desktop/resources/app/dist/server/" >&2
  exit 1
fi
node desktop/scripts/fetch-node.mjs --target "$TARGET"
node desktop/scripts/fetch-bitcoind.mjs --target "$TARGET"
node desktop/scripts/fetch-ml-core.mjs --target "$TARGET"
node desktop/scripts/fetch-postgres.mjs --target "$TARGET"

echo "==> [2/4] Building cached Windows cross-compile Docker builder ($IMAGE_TAG)…"
docker build -t "$IMAGE_TAG" -f desktop/Dockerfile.windows-cross desktop

echo "==> [3/4] Cross-compiling bdk-wallet.exe, mintlayer-nexus-desktop.exe, and NSIS -setup.exe…"
docker volume create ml-nexus-win64-cargo >/dev/null
HOST_UID="$(id -u)"
HOST_GID="$(id -g)"

docker run --rm \
  -v "$REPO_ROOT:/work" \
  -v "ml-nexus-win64-cargo:/cargo-cache" \
  -w /work \
  -e HOST_UID="$HOST_UID" \
  -e HOST_GID="$HOST_GID" \
  -e CARGO_HOME=/cargo-cache \
  -e PATH="/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  -e XWIN_CACHE_DIR=/opt/xwin-cache \
  "$IMAGE_TAG" \
  bash -c '
    set -euo pipefail
    export CARGO_TARGET_DIR=/work/bdk-wallet/target-win64
    echo "--- Compiling bdk-wallet for x86_64-pc-windows-msvc ---"
    cargo xwin build --release --target x86_64-pc-windows-msvc --manifest-path /work/bdk-wallet/Cargo.toml
    cp -f /work/bdk-wallet/target-win64/x86_64-pc-windows-msvc/release/bdk-wallet.exe \
          /work/desktop/binaries/bdk-wallet-x86_64-pc-windows-msvc.exe

    node /work/desktop/scripts/stage-daemons.mjs --verify-release --target x86_64-pc-windows-msvc

    export CARGO_TARGET_DIR=/work/desktop/target-win64
    echo "--- Building Mintlayer Nexus Tauri NSIS installer for x86_64-pc-windows-msvc ---"
    cd /work/desktop
    tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis

    chown -R "${HOST_UID}:${HOST_GID}" \
      /work/desktop/binaries/bdk-wallet-x86_64-pc-windows-msvc.exe \
      /work/bdk-wallet/target-win64 \
      /work/desktop/target-win64
  '

echo "==> [4/4] Packaging final Windows NSIS -setup.exe and Portable .zip into desktop/dist/windows-x86_64/…"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

REL_DIR="$REPO_ROOT/desktop/target-win64/$TARGET/release"
NSIS_EXE="$(find "$REL_DIR/bundle/nsis" -maxdepth 1 -name '*-setup.exe' | head -n 1)"
if [[ -z "$NSIS_EXE" || ! -f "$NSIS_EXE" ]]; then
  echo "ERROR: Expected NSIS *-setup.exe not found under $REL_DIR/bundle/nsis" >&2
  exit 1
fi

cp -f "$NSIS_EXE" "$OUT_DIR/"

VERSION="$(node -p "require('./desktop/tauri.conf.json').version")"
PORTABLE_NAME="Mintlayer-Nexus-${VERSION}-windows-x86_64"
STAGE_PORTABLE="$(mktemp -d)"
trap 'rm -rf "$STAGE_PORTABLE"' EXIT

P_ROOT="$STAGE_PORTABLE/$PORTABLE_NAME"
mkdir -p "$P_ROOT/resources"

cp -f "$REL_DIR/mintlayer-nexus-desktop.exe" "$P_ROOT/Mintlayer Nexus.exe"
for bin in node node-daemon wallet-rpc-daemon api-blockchain-scanner-daemon api-web-server bitcoind bdk-wallet; do
  cp -f "$REPO_ROOT/desktop/binaries/${bin}-${TARGET}.exe" "$P_ROOT/${bin}.exe"
done
cp -r "$REPO_ROOT/desktop/resources/app" "$P_ROOT/resources/app"
cp -r "$REPO_ROOT/desktop/resources/postgres" "$P_ROOT/resources/postgres"

(
  cd "$STAGE_PORTABLE"
  zip -rq "$OUT_DIR/${PORTABLE_NAME}-portable.zip" "$PORTABLE_NAME"
)

(
  cd "$OUT_DIR"
  sha256sum ./*.exe ./*.zip > SHA256SUMS.txt
)

echo ""
echo "Windows x86_64 artifacts ready in $OUT_DIR:"
ls -lh "$OUT_DIR"
cat "$OUT_DIR/SHA256SUMS.txt"
