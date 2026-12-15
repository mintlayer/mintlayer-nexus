#!/usr/bin/env bash
# reset-password.sh - Reset the UI login password stored in the prefs database
#
# Usage:
#   ./tools/reset-password.sh                     # asks Local (Desktop) vs Docker, then prompts for new password
#   ./tools/reset-password.sh --local             # target the Local (Tauri desktop app) prefs DB
#   ./tools/reset-password.sh --docker            # target the Docker Compose prefs DB (./mintlayer-data/prefs)
#   ./tools/reset-password.sh --db /path/to.sqlite
#
# The password hash is written to the 'auth.password_hash' pref in
# mintlayer_prefs.sqlite - the same store the app reads (login.astro /
# password-change.ts) - and 'auth.session_version' is bumped atomically so all
# active UI sessions are signed out immediately.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

DOCKER_DB="$REPO_ROOT/mintlayer-data/prefs/mintlayer_prefs.sqlite"

resolve_local_db() {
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

LOCAL_DB="$(resolve_local_db)"
TARGET_MODE=""
EXPLICIT_DB="${PREFS_DB_PATH:-}"

usage() {
  cat <<'EOF'
Usage: ./tools/reset-password.sh [OPTIONS]

Reset the Mintlayer Nexus UI login password.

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
      TARGET_MODE="local"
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
elif [[ "$TARGET_MODE" == "local" ]]; then
  PREFS_DB="$LOCAL_DB"
elif [[ "$TARGET_MODE" == "docker" ]]; then
  PREFS_DB="$DOCKER_DB"
else
  local_state="not found"
  docker_state="not found"
  [[ -f "$LOCAL_DB" ]] && local_state="found"
  [[ -f "$DOCKER_DB" ]] && docker_state="found"

  default_choice=""
  if [[ "$local_state" == "found" && "$docker_state" != "found" ]]; then
    default_choice="1"
  elif [[ "$docker_state" == "found" && "$local_state" != "found" ]]; then
    default_choice="2"
  fi

  echo "Select which Mintlayer Nexus version to reset:"
  echo "  [1] Local (Desktop app) : $LOCAL_DB ($local_state)"
  echo "  [2] Docker stack        : $DOCKER_DB ($docker_state)"
  if [[ -n "$default_choice" ]]; then
    read -rp "Choice [1/2] (default: $default_choice): " CHOICE
    CHOICE="${CHOICE:-$default_choice}"
  else
    read -rp "Choice [1/2]: " CHOICE
  fi

  case "$CHOICE" in
    1|local|Local|desktop|Desktop) PREFS_DB="$LOCAL_DB" ;;
    2|docker|Docker)               PREFS_DB="$DOCKER_DB" ;;
    *)
      echo "Error: invalid selection '$CHOICE' (enter 1 for Local or 2 for Docker)." >&2
      exit 1
      ;;
  esac
fi

if [[ ! -f "$PREFS_DB" ]]; then
  echo "Error: prefs database not found at $PREFS_DB" >&2
  echo "Complete first-time login setup first, or pass --db /path/to/mintlayer_prefs.sqlite." >&2
  exit 1
fi

PREFS_DIR="$(cd "$(dirname "$PREFS_DB")" && pwd)"
DB_BASENAME="$(basename "$PREFS_DB")"
PREFS_DB="$PREFS_DIR/$DB_BASENAME"

echo "Target database: $PREFS_DB"

# Get password (interactive only - argv mode leaked the password to the
# process list and shell history).
read -rsp "New UI password (min 8 chars): " PASSWORD
echo
read -rsp "Confirm password: " PASSWORD2
echo
if [[ "$PASSWORD" != "$PASSWORD2" ]]; then
  echo "Error: passwords do not match." >&2
  exit 1
fi

if [[ ${#PASSWORD} -lt 8 ]]; then
  echo "Error: password must be at least 8 characters." >&2
  exit 1
fi

# Locate a Node binary (prefer Node >= 22.5 with built-in node:sqlite)
find_node() {
  local cand
  for cand in \
    "$(command -v node 2>/dev/null || true)" \
    "$REPO_ROOT"/desktop/binaries/node-*
  do
    [[ -n "$cand" && -x "$cand" ]] || continue
    printf '%s' "$cand"
    return 0
  done
  return 1
}

NODE_BIN="$(find_node || true)"
HAS_NODE_SQLITE=0
if [[ -n "$NODE_BIN" ]] && "$NODE_BIN" --disable-warning=ExperimentalWarning -e 'require("node:sqlite")' >/dev/null 2>&1; then
  HAS_NODE_SQLITE=1
fi

# Generate PBKDF2-SHA512 hash (matches app/src/lib/auth.ts format).
# Password is passed via env / stdin - never interpolated into code or argv.
PBKDF2_JS='
const crypto = require("crypto");
const salt = crypto.randomBytes(32).toString("hex");
crypto.pbkdf2(process.env.RESET_PASSWORD, salt, 210000, 64, "sha512", (err, key) => {
  if (err) { process.stderr.write(err.message); process.exit(1); }
  console.log("pbkdf2:sha512:210000:" + salt + ":" + key.toString("hex"));
});
'

if [[ -n "$NODE_BIN" ]]; then
  HASH=$(RESET_PASSWORD="$PASSWORD" "$NODE_BIN" -e "$PBKDF2_JS")
elif command -v docker &>/dev/null; then
  WEB_GUI_IMAGE_REF="${WEB_GUI_IMAGE:-node:22-alpine}"
  HASH=$(printf '%s' "$PASSWORD" | docker run --rm -i "$WEB_GUI_IMAGE_REF" node -e '
    const crypto = require("crypto");
    const fs = require("fs");
    const pw = fs.readFileSync(0, "utf8");
    const salt = crypto.randomBytes(32).toString("hex");
    crypto.pbkdf2(pw, salt, 210000, 64, "sha512", (err, key) => {
      if (err) { process.stderr.write(err.message); process.exit(1); }
      console.log("pbkdf2:sha512:210000:" + salt + ":" + key.toString("hex"));
    });
  ')
else
  unset PASSWORD PASSWORD2
  echo "Error: neither Node.js nor Docker was found on this host." >&2
  exit 1
fi
unset PASSWORD PASSWORD2

# Path A: Direct write via Node 22 built-in SQLite (Local/Desktop app or host-writable Docker DB)
if [[ "$HAS_NODE_SQLITE" -eq 1 && -w "$PREFS_DB" && -w "$PREFS_DIR" ]]; then
  chmod 600 "$PREFS_DB" 2>/dev/null || true
  PREFS_DB_PATH="$PREFS_DB" NEW_PASSWORD_HASH="$HASH" \
    "$NODE_BIN" --disable-warning=ExperimentalWarning -e '
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.env.PREFS_DB_PATH);
      try {
        db.exec("BEGIN IMMEDIATE");
        db.exec("CREATE TABLE IF NOT EXISTS prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        db.prepare("INSERT OR REPLACE INTO prefs (key, value) VALUES (\x27auth.password_hash\x27, ?)").run(
          JSON.stringify(process.env.NEW_PASSWORD_HASH)
        );
        db.exec(
          "INSERT OR REPLACE INTO prefs (key, value) VALUES (\x27auth.session_version\x27, COALESCE((SELECT CAST(CAST(value AS INTEGER) + 1 AS TEXT) FROM prefs WHERE key = \x27auth.session_version\x27), \x271\x27))"
        );
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      } finally {
        db.close();
      }
    '
  echo "Password updated. All existing UI sessions have been signed out."
  exit 0
fi

# Path B: Docker helper container (rootless-Docker subuid volume or bare Docker host without Node 22)
if ! command -v docker &>/dev/null; then
  echo "Error: $PREFS_DB is not writable by $(id -un) (or Node 22+ is unavailable), and docker is not installed." >&2
  exit 1
fi

# 1) Write the new hash into the prefs DB. The hash format
#    pbkdf2:sha512:210000:<salthex>:<keyhex> is hex + colons, so it is safe to
#    interpolate into a single-quoted SQL literal.
# 2) Revoke existing UI sessions: session tokens are stateless HMACs that
#    embed auth.session_version. The COALESCE falls back to '1' (NOT '0'):
#    tokens are minted with version 0 by default, so bumping an absent row to
#    0 would be a no-op - '1' invalidates every existing session.
if ! {
  printf 'BEGIN IMMEDIATE;\n'
  printf 'CREATE TABLE IF NOT EXISTS prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);\n'
  printf "INSERT OR REPLACE INTO prefs (key, value) VALUES ('auth.password_hash', '\"%s\"');\n" "$HASH"
  printf "INSERT OR REPLACE INTO prefs (key, value) VALUES ('auth.session_version', COALESCE((SELECT CAST(CAST(value AS INTEGER) + 1 AS TEXT) FROM prefs WHERE key = 'auth.session_version'), '1'));\n"
  printf 'COMMIT;\n'
} | docker run --rm -i -v "$PREFS_DIR:/prefs" alpine \
    sh -c "apk add -q --no-progress sqlite >/dev/null 2>&1 && chmod 600 \"/prefs/$DB_BASENAME\" && sqlite3 -bail \"/prefs/$DB_BASENAME\""; then
  echo "Error: failed to confirm the password update and session reset." >&2
  exit 1
fi

# The helper containers run as root; re-tighten ownership to the invoking
# user (same pattern as init.sh) so the app user keeps write access.
docker run --rm -v "$PREFS_DIR:/prefs" alpine \
  chown -R "$(id -u):$(id -g)" /prefs 2>/dev/null || true

# The app re-reads the prefs on every request - no restart needed.
echo "Password updated. All existing UI sessions have been signed out."
