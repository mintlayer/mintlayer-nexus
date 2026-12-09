#!/usr/bin/env bash
set -euo pipefail

name=${PAGES_ARTIFACT_NAME:?}
id=${PAGES_ARTIFACT_ID:?}
endpoint="repos/${GITHUB_REPOSITORY:?}/actions/runs/${GITHUB_RUN_ID:?}/artifacts"

# Upload completion can precede visibility in the artifact listing. Wait for
# this attempt's exact upload before handing the name to deploy-pages.
for delay in 3 3 6 10 15; do
  sleep "$delay"
  listing=$(timeout 10s gh api --method GET "$endpoint" -f "name=$name" 2>/dev/null) || continue
  matches=$(jq -ce --arg name "$name" '[.artifacts[] | select(.name == $name)]' <<< "$listing") || continue
  if jq -e 'length > 1' <<< "$matches" >/dev/null; then
    printf 'Multiple artifacts named %s; refusing to deploy.\n' "$name" >&2
    exit 1
  fi
  if jq -e --arg id "$id" 'any(.[]; (.id | tostring) == $id and .expired == false and .size_in_bytes > 0)' \
    <<< "$matches" >/dev/null; then
    printf 'Pages artifact %s (ID %s) is visible.\n' "$name" "$id"
    exit 0
  fi
done

printf 'Pages artifact %s (ID %s) did not become visible for this run. Rerun the failed job to upload a fresh artifact.\n' "$name" "$id" >&2
exit 1
