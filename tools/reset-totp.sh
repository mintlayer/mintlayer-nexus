#!/usr/bin/env bash
# reset-totp.sh - Reset the UI TOTP 2FA secret stored in the prefs database
#
# Usage:
#   ./tools/reset-totp.sh                     # auto-detects Desktop vs Docker prefs DB
#   ./tools/reset-totp.sh --desktop           # reset the Tauri desktop app's 2FA
#   ./tools/reset-totp.sh --docker            # reset the Docker stack's 2FA (./mintlayer-data/prefs)
#   ./tools/reset-totp.sh --db /path/to.sqlite
#
# Generates a fresh Base32 TOTP secret, displays a terminal QR code + manual
# secret, verifies one 6-digit code from your authenticator app before saving,
# writes 'auth.totp_secret' to mintlayer_prefs.sqlite, and bumps
# 'auth.session_version' so all existing UI sessions are immediately signed out.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

DOCKER_DB="$REPO_ROOT/mintlayer-data/prefs/mintlayer_prefs.sqlite"

resolve_desktop_db() {
  if [[ -n "${ML_DESKTOP_DATA_DIR:-}" ]]; then
    printf '%s/prefs/mintlayer_prefs.sqlite' "$ML_DESKTOP_DATA_DIR"
    return
  fi
  case "$(uname -s)" in
    Darwin)
      printf '%s/Library/Application Support/org.mintlayer.nexus/prefs/mintlayer_prefs.sqlite' "$HOME"
      ;;
    MINGW*|MSYS*|CYGWIN*)
      printf '%s/org.mintlayer.nexus/prefs/mintlayer_prefs.sqlite' "${APPDATA:-$HOME/AppData/Roaming}"
      ;;
    *)
      printf '%s/org.mintlayer.nexus/prefs/mintlayer_prefs.sqlite' "${XDG_DATA_HOME:-$HOME/.local/share}"
      ;;
  esac
}

DESKTOP_DB="$(resolve_desktop_db)"
TARGET_MODE=""
EXPLICIT_DB="${PREFS_DB_PATH:-}"

usage() {
  cat <<'EOF'
Usage: ./tools/reset-totp.sh [OPTIONS]

Reset the Mintlayer Nexus UI two-factor authentication (TOTP) secret.

Options:
  --local, --desktop   Target the Local (Tauri desktop app) database
  --docker             Target the Docker Compose database (./mintlayer-data/prefs)
  --db <path>          Target an explicit mintlayer_prefs.sqlite file
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local|--desktop)
      TARGET_MODE="desktop"
      shift
      ;;
    --docker)
      TARGET_MODE="docker"
      shift
      ;;
    --db)
      [[ $# -ge 2 ]] || { echo "Error: --db requires a file path." >&2; exit 2; }
      EXPLICIT_DB="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

PREFS_DB=""
if [[ -n "$EXPLICIT_DB" ]]; then
  PREFS_DB="$EXPLICIT_DB"
elif [[ "$TARGET_MODE" == "desktop" ]]; then
  PREFS_DB="$DESKTOP_DB"
elif [[ "$TARGET_MODE" == "docker" ]]; then
  PREFS_DB="$DOCKER_DB"
else
  local_state="not found"
  docker_state="not found"
  [[ -f "$DESKTOP_DB" ]] && local_state="found"
  [[ -f "$DOCKER_DB" ]] && docker_state="found"

  default_choice=""
  if [[ "$local_state" == "found" && "$docker_state" != "found" ]]; then
    default_choice="1"
  elif [[ "$docker_state" == "found" && "$local_state" != "found" ]]; then
    default_choice="2"
  fi

  echo "Select which Mintlayer Nexus version to reset:"
  echo "  [1] Local (Desktop app) : $DESKTOP_DB ($local_state)"
  echo "  [2] Docker stack        : $DOCKER_DB ($docker_state)"
  if [[ -n "$default_choice" ]]; then
    read -rp "Choice [1/2] (default: $default_choice): " CHOICE
    CHOICE="${CHOICE:-$default_choice}"
  else
    read -rp "Choice [1/2]: " CHOICE
  fi
  case "$CHOICE" in
    1|local|Local|desktop|Desktop) PREFS_DB="$DESKTOP_DB" ;;
    2|docker|Docker)               PREFS_DB="$DOCKER_DB" ;;
    *) echo "Error: invalid selection '$CHOICE' (enter 1 for Local or 2 for Docker)." >&2; exit 1 ;;
  esac
fi

if [[ ! -f "$PREFS_DB" ]]; then
  echo "Error: prefs database not found at $PREFS_DB" >&2
  exit 1
fi

PREFS_DIR="$(cd "$(dirname "$PREFS_DB")" && pwd)"
DB_BASENAME="$(basename "$PREFS_DB")"
PREFS_DB="$PREFS_DIR/$DB_BASENAME"

# Locate a Node >= 22.5 binary (with built-in node:sqlite)
find_node22() {
  local cand
  for cand in \
    "$(command -v node 2>/dev/null || true)" \
    "$REPO_ROOT"/desktop/binaries/node-*
  do
    [[ -n "$cand" && -x "$cand" ]] || continue
    if "$cand" --disable-warning=ExperimentalWarning -e 'require("node:sqlite")' >/dev/null 2>&1; then
      printf '%s' "$cand"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(find_node22 || true)"

# Case 1: Host Node 22+ is available and the SQLite file + directory are writable by the current user
if [[ -n "$NODE_BIN" && -w "$PREFS_DB" && -w "$PREFS_DIR" ]]; then
  exec env PREFS_DB_PATH="$PREFS_DB" \
    "$NODE_BIN" --disable-warning=ExperimentalWarning "$REPO_ROOT/app/scripts/update-totp.mjs"
fi

# Case 2: Host Node 22+ is available, but the DB file is owned by a rootless-Docker container UID
# (mirrors tools/reset-password.sh: run interactive QR + TOTP verification on the host, then apply SQL via alpine sqlite)
if [[ -n "$NODE_BIN" ]]; then
  if ! command -v docker &>/dev/null; then
    echo "Error: $PREFS_DB is not writable by $(id -un), and docker is not available." >&2
    exit 1
  fi

  SQL_TMP="$(mktemp)"
  chmod 600 "$SQL_TMP"
  trap 'rm -f "$SQL_TMP"' EXIT

  PREFS_DB_PATH="$PREFS_DB" RESET_TOTP_SQL_FD=3 \
    "$NODE_BIN" --disable-warning=ExperimentalWarning "$REPO_ROOT/app/scripts/update-totp.mjs" 3>"$SQL_TMP"

  if ! docker run --rm -i -v "$PREFS_DIR:/prefs" alpine \
      sh -c "apk add -q --no-progress sqlite >/dev/null 2>&1 && chmod 600 \"/prefs/$DB_BASENAME\" && sqlite3 -bail \"/prefs/$DB_BASENAME\"" <"$SQL_TMP"; then
    echo "Error: failed to write TOTP update into $PREFS_DB via Docker." >&2
    exit 1
  fi

  docker run --rm -v "$PREFS_DIR:/prefs" alpine \
    chown -R "$(id -u):$(id -g)" /prefs 2>/dev/null || true

  printf '\n\033[32m\033[1m✓ TOTP secret updated and existing UI sessions signed out.\033[0m\n'
  printf '\033[2mSign back in with your password and a fresh 6-digit code.\033[0m\n\n'
  exit 0
fi

# Case 3: Bare Docker server without host Node 22+ — run inside the web-gui container image
if ! command -v docker &>/dev/null; then
  echo "Error: neither Node.js 22+ nor Docker was found on this host." >&2
  exit 1
fi

WEB_GUI_IMAGE_REF="${WEB_GUI_IMAGE:-ghcr.io/mintlayer/web-gui/web-gui:latest}"
docker run --rm -it \
  -v "$PREFS_DIR:/app/prefs" \
  -e "PREFS_DB_PATH=/app/prefs/$DB_BASENAME" \
  "$WEB_GUI_IMAGE_REF" \
  node --disable-warning=ExperimentalWarning scripts/update-totp.mjs

docker run --rm -v "$PREFS_DIR:/prefs" alpine \
  chown -R "$(id -u):$(id -g)" /prefs 2>/dev/null || true
