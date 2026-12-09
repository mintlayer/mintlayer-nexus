#!/usr/bin/env bash
set -eu
# Compatibility entry point for deployments that saved a separate tailnet helper.
cd -P -- "$(dirname -- "$0")"
exec python3 .nexus-access.py
