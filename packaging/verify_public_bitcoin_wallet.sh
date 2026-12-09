#!/usr/bin/env bash
set -euo pipefail

tag=${1:?A versioned Bitcoin wallet image tag is required}
[[ "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || exit 1
repo=mintlayer/bdk-wallet
# Obtain an anonymous registry token, even if the release job is logged in.
token=$(curl -fsSG --max-time 10 'https://auth.docker.io/token' \
  --data 'service=registry.docker.io' --data-urlencode "scope=repository:$repo:pull" | jq -er '.token')
curl -fsS --max-time 15 -H "Authorization: Bearer $token" \
  -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
  "https://registry-1.docker.io/v2/$repo/manifests/$tag" | jq -e '
    [.manifests[] | select(.platform.os == "linux") | .platform.architecture] as $arches
    | ($arches | index("amd64") != null) and ($arches | index("arm64") != null)
  ' >/dev/null
