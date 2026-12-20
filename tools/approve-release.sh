#!/usr/bin/env bash
# Run on the Compose host, not in the GUI or the Docker-socket sidecar.
set -euo pipefail
tag=${1:-}
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || { echo 'Usage: bash tools/approve-release.sh vX.Y.Z' >&2; exit 2; }
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
repo=mintlayer/mintlayer-nexus
umask 077
mkdir -p "$root/approved-releases"
tmp=$(mktemp -d "$root/approved-releases/.verify.XXXXXXXX")
trap 'rm -f "$tmp/nexus-images.txt"; rmdir "$tmp"' EXIT
gh release download "$tag" -R "$repo" -p nexus-images.txt -D "$tmp"
gh attestation verify "$tmp/nexus-images.txt" -R "$repo" \
  --signer-workflow "$repo/.github/workflows/build.yml" --source-ref "refs/tags/$tag"
mv "$tmp/nexus-images.txt" "$root/approved-releases/$tag.images"
printf 'Approved %s for this installation. No containers were changed.\n' "$tag"
