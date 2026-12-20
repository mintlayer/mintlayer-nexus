#!/bin/sh
# feature-enabler test harness - runs enabler.sh --once against a fake docker
# CLI and a scratch project, asserting the fixed action set, env-flag updates,
# allowlist rejections and result files. Exits non-zero on the first failure.
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d)
PATH_DIR="$WORK/bin"
PROJ="$WORK/project"
REQ="$WORK/requests"
mkdir -p "$PATH_DIR" "$PROJ" "$REQ"
trap 'rm -rf "$WORK"' EXIT

fail() { printf 'FAIL: %s\n' "$*"; exit 1; }
pass() { printf 'ok: %s\n' "$*"; }

# --- fake docker -----------------------------------------------------------
cat > "$PATH_DIR/docker" << 'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_LOG"
if [ "$1 $2" = 'image inspect' ]; then
    for ref do :; done
    printf '%s@sha256:%064d\n' "${ref%:*}" 1
    exit 0
fi
case "$*" in *"up -d node-daemon"*) [ "${FAIL_RESTART:-}" != yes ] || exit 1 ;; esac
if [ -n "${DOCKER_FAIL:-}" ] && [ -e "$DOCKER_FAIL" ]; then printf '%b' "${DOCKER_FAIL_MSG:-boom: compose failed}" | tr -d '\r\n' >&2; printf '\n' >&2; exit 1; fi
exit 0
EOF
chmod +x "$PATH_DIR/docker"
export DOCKER_LOG="$WORK/docker.log"
: > "$DOCKER_LOG"

# --- shared env -------------------------------------------------------------
cat > "$PROJ/.env" << 'EOF'
NETWORK=mainnet
SESSION_SECRET=secret-do-not-touch
BITCOIN_ENABLED=false
BITCOIN_RPC_PASSWORD=
BITCOIN_WALLET_HTTP_PASSWORD=
BITCOIN_WALLET_SEED_KEY=unchanged-fixture
EOF

export PROJECT_DIR="$PROJ" ENV_FILE="$PROJ/.env" REQUESTS_DIR="$REQ" COMPOSE_FILES=docker-compose.yml

req() { # req FILE JSON
    printf '%s\n' "$2" > "$REQ/$1"
    sleep 0.01
}

envhas() { grep -q "^$1=$2$" "$PROJ/.env"; }

run_enabler() { PATH="$PATH_DIR:$PATH" sh "$HERE/enabler.sh" --once; }

# 1. enable bitcoin, pruned default (missing pruned field -> true)
req bitcoin.req '{"action":"enable","service":"bitcoin","network":"mainnet"}'
run_enabler || fail "enabler exited non-zero (case 1)"
envhas BITCOIN_ENABLED true || fail "BITCOIN_ENABLED not set (case 1)"
for key in BITCOIN_RPC_PASSWORD BITCOIN_WALLET_HTTP_PASSWORD; do
    grep -Eq "^$key=[a-zA-Z0-9]{32}$" "$ENV_FILE" || fail "first enable missing $key"
done
credentials=$(grep '^BITCOIN_.*PASSWORD=' "$ENV_FILE")
[ "$(printf '%s\n' "$credentials" | cut -d= -f2 | sort -u | wc -l)" -eq 2 ] || fail 'shared Bitcoin credentials'
envhas BITCOIN_WALLET_SEED_KEY unchanged-fixture || fail 'wallet storage key changed'
envhas BITCOIN_NETWORK mainnet || fail "BITCOIN_NETWORK not set (case 1)"
envhas BITCOIN_PRUNE 550 || fail "BITCOIN_PRUNE not pruned-default (case 1)"
envhas BITCOIN_TXINDEX 0 || fail "BITCOIN_TXINDEX not pruned-default (case 1)"
grep -q 'up -d' "$DOCKER_LOG" || fail "compose up not called (case 1)"
grep -q -- '--profile bitcoin' "$DOCKER_LOG" || fail "profile flag missing (case 1)"
grep -q -- 'up -d bitcoind btc-explorer bdk-wallet' "$DOCKER_LOG" || fail "explicit bitcoin service list missing (case 1)"
grep -q 'mkdir -p /pd/bitcoin-data /pd/bitcoin-wallet-data' "$DOCKER_LOG" || fail "bind-mount dirs not pre-created (case 1)"
grep -q 'chown -R "10001:10001"' "$DOCKER_LOG" || fail "wallet directories must default to the GUI and signing sidecar UID (case 1)"
grep -q '"ok":true' "$REQ/bitcoin.result" || fail "ok result missing (case 1)"
[ ! -e "$REQ/bitcoin.req" ] && [ ! -e "$REQ/bitcoin.req.lock" ] || fail "request not consumed (case 1)"
# 1b. pretty-printed / hostile pruned values must not silently default true
# (a drift-induced pruned=true irreversibly deletes chain data on restart)
req bitcoin.req '{"action":"enable","service":"bitcoin","network":"mainnet","pruned":false}'
run_enabler >/dev/null || fail "enabler exited non-zero (case 1b)"
envhas BITCOIN_PRUNE 0 || fail "explicit pruned=false not honored (case 1b)"
[ "$(grep '^BITCOIN_.*PASSWORD=' "$ENV_FILE")" = "$credentials" ] || fail 'existing Bitcoin credentials changed'
req bitcoin.req '{"action":"enable","service":"bitcoin","network":"mainnet","pruned":" True"}'
run_enabler >/dev/null || fail "enabler exited non-zero (case 1b hostile)"
grep -q '"ok":false' "$REQ/bitcoin.result" || fail "hostile pruned value not rejected (case 1b)"
grep -q '^BITCOIN_PRUNE=0$' "$PROJ/.env" || fail "hostile pruned value changed flags (case 1b)"

grep -q 'SESSION_SECRET=secret-do-not-touch' "$PROJ/.env" || fail ".env secrets damaged (case 1)"
pass "enable bitcoin pruned default"

req bitcoin.req '{"action":"enable","service":"bitcoin","network":"testnet"}'
run_enabler || fail "testnet enable failed"
envhas BITCOIN_NETWORK testnet || fail "wallet network must be testnet"
envhas BITCOIN_CORE_CHAIN test || fail "Core chain must be test"
pass "testnet Core chain name"

# 2. enable bitcoin, explicit pruned=false replaces existing keys
: > "$DOCKER_LOG"
req bitcoin.req '{"action":"enable","service":"bitcoin","network":"regtest","pruned":false}'
run_enabler || fail "enabler exited non-zero (case 2)"
envhas BITCOIN_PRUNE 0 || fail "PRUNE not 0 (case 2)"
envhas BITCOIN_TXINDEX 1 || fail "TXINDEX not 1 (case 2)"
envhas BITCOIN_NETWORK regtest || fail "NETWORK not replaced (case 2)"
pass "enable bitcoin full node replaces env keys"

# 3. invalid network rejected, env untouched, failure result
: > "$DOCKER_LOG"
cp "$PROJ/.env" "$WORK/env.before"
req bitcoin.req '{"action":"enable","service":"bitcoin","network":"signet"}'
run_enabler || fail "enabler exited non-zero (case 3)"
cmp -s "$PROJ/.env" "$WORK/env.before" || fail ".env changed on invalid request (case 3)"
grep -q '"ok":false' "$REQ/bitcoin.result" || fail "failure result missing (case 3)"
grep -q 'invalid network' "$REQ/bitcoin.result" || fail "wrong failure reason (case 3)"
[ -s "$DOCKER_LOG" ] && fail "docker called on invalid request (case 3)"
pass "invalid network rejected fail-closed"

# 4. compose failure produces ok:false with the error tail
: > "$DOCKER_LOG"
touch "$WORK/fail"
export DOCKER_FAIL="$WORK/fail"
req bitcoin.req '{"action":"enable","service":"bitcoin","network":"mainnet"}'
run_enabler || fail "enabler exited non-zero (case 4)"
grep -q '"ok":false' "$REQ/bitcoin.result" || fail "compose failure not reported (case 4)"
grep -q 'boom' "$REQ/bitcoin.result" || fail "error tail missing (case 4)"
pass "compose failure reported"

# 5. disable bitcoin stops services and recreates web-gui
: > "$DOCKER_LOG"
# Installer .env files carry COMPOSE_PROFILES; a UI-disable must drop the
# service from it or the next host-side `docker compose up -d` resurrects
# what the user just switched off. pf_add seeds the key when missing (a
# fresh .env has no profile line), so normalize instead of appending - a
# blind append would leave TWO COMPOSE_PROFILES lines and get_env_key
# reads only the first.
sed -i 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=indexer,bitcoin,watchtower/' "$PROJ/.env"
grep -q '^COMPOSE_PROFILES=' "$PROJ/.env" || printf 'COMPOSE_PROFILES=indexer,bitcoin,watchtower\n' >> "$PROJ/.env"
req bitcoin.req '{"action":"disable","service":"bitcoin"}'
run_enabler || fail "enabler exited non-zero (case 5)"
grep -q 'stop bitcoind btc-explorer bdk-wallet' "$DOCKER_LOG" || fail "stop services missing (case 5)"
grep -q 'up -d web-gui' "$DOCKER_LOG" || fail "web-gui recreate missing (case 5)"
envhas BITCOIN_ENABLED false || fail "BITCOIN_ENABLED not disabled (case 5)"
envhas COMPOSE_PROFILES indexer,watchtower || fail "COMPOSE_PROFILES still names bitcoin (case 5)"
pass "disable bitcoin"

# 5b. enable bitcoin adds the profile back
: > "$DOCKER_LOG"
req bitcoin.req '{"action":"enable","service":"bitcoin","network":"mainnet","pruned":false}'
run_enabler || fail "enabler exited non-zero (case 5b)"
envhas COMPOSE_PROFILES indexer,watchtower,bitcoin || fail "COMPOSE_PROFILES missing bitcoin (case 5b)"
pass "enable bitcoin keeps COMPOSE_PROFILES in sync"

# 6. indexer enable/disable
: > "$DOCKER_LOG"
req indexer.req '{"action":"enable","service":"indexer"}'
run_enabler || fail "enabler exited non-zero (case 6)"
envhas INDEXER_ENABLED true || fail "INDEXER_ENABLED not set (case 6)"
grep -q -- '--profile indexer' "$DOCKER_LOG" || fail "indexer profile missing (case 6)"
grep -q -- 'up -d postgres api-blockchain-scanner-daemon api-web-server' "$DOCKER_LOG" || fail "explicit indexer service list missing (case 6)"
: > "$DOCKER_LOG"
req indexer.req '{"action":"disable","service":"indexer"}'
run_enabler || fail "enabler exited non-zero (case 7)"
grep -q 'stop postgres api-blockchain-scanner-daemon api-web-server' "$DOCKER_LOG" || fail "indexer stop missing (case 7)"
envhas INDEXER_ENABLED false || fail "INDEXER_ENABLED not disabled (case 7)"
pass "indexer enable/disable"

# 7. unknown file removed, invalid action result
req evil.req '{"action":"enable","service":"node"}'
req bitcoin.req '{"action":"reboot","service":"bitcoin"}'
run_enabler || fail "enabler exited non-zero (case 8)"
[ ! -e "$REQ/evil.req" ] || fail "unknown file kept (case 8)"
grep -q '"ok":false' "$REQ/bitcoin.result" || fail "invalid action result missing (case 8)"
grep -q 'invalid action' "$REQ/bitcoin.result" || fail "invalid action reason (case 8)"
pass "unknown file + invalid action rejected"

# 8. stale request archived untouched
: > "$DOCKER_LOG"
req bitcoin.req '{"action":"enable","service":"bitcoin","network":"mainnet"}'
touch -d '2 days ago' "$REQ/bitcoin.req"
run_enabler || fail "enabler exited non-zero (case 9)"
[ -e "$REQ/bitcoin.req.expired" ] || fail "stale request not archived (case 9)"
[ -s "$DOCKER_LOG" ] && fail "docker called for stale request (case 9)"
pass "stale request archived"

# 9. escaping: hostile error text cannot break the result JSON
: > "$DOCKER_LOG"
touch "$WORK/fail"
export DOCKER_FAIL="$WORK/fail" DOCKER_FAIL_MSG='boom \r CR \013 VT \303\251 utf8 "quoted" \\ backslash'
req bitcoin.req '{"action":"enable","service":"bitcoin","network":"mainnet"}'
run_enabler || fail "enabler exited non-zero (case 10)"
grep -q '"ok":false' "$REQ/bitcoin.result" || fail "escaping case result missing (case 10)"
node -e "JSON.parse(require('fs').readFileSync('$REQ/bitcoin.result','utf8'))" || fail "result is not valid JSON (case 10)"
unset DOCKER_FAIL DOCKER_FAIL_MSG
pass "error text escaped into valid JSON"

# 10. stale lock recovery: an interrupted apply is retried after restart
: > "$DOCKER_LOG"
printf '%s\n' '{"action":"disable","service":"bitcoin"}' > "$REQ/bitcoin.req.lock"
run_enabler || fail "enabler exited non-zero (case 11)"
[ -e "$REQ/bitcoin.req.lock" ] && fail "stale lock not recovered (case 11)"
grep -q '"ok":true' "$REQ/bitcoin.result" || fail "recovered request not applied (case 11)"
pass "stale lock recovered and applied"

# 11. a request queued while the sidecar was down beats a stranded lock: the
# lock is archived, the newer request is the one applied
: > "$DOCKER_LOG"
rm -f "$REQ/bitcoin.result"
printf '%s\n' '{"action":"enable","service":"bitcoin","network":"mainnet"}' > "$REQ/bitcoin.req.lock"
printf '%s\n' '{"action":"disable","service":"bitcoin"}' > "$REQ/bitcoin.req"
run_enabler || fail "enabler exited non-zero (case 11b)"
[ -e "$REQ/bitcoin.req.lock" ] && fail "stale lock not archived (case 11b)"
[ -e "$REQ/bitcoin.req.lock.expired" ] || fail "stale lock not archived as expired (case 11b)"
[ -e "$REQ/bitcoin.req" ] && fail "newer request clobbered by stale lock (case 11b)"
grep -q 'stop bitcoin' "$DOCKER_LOG" || fail "newer disable request not applied (case 11b)"
pass "newer request wins over stranded lock"

# 11. non-regular files in the watch dir are removed, not followed
: > "$DOCKER_LOG"
mkdir -p "$REQ/indexer.req"
run_enabler || fail "enabler exited non-zero (case 12)"
[ -e "$REQ/indexer.req" ] && fail "directory request not removed (case 12)"
[ -s "$DOCKER_LOG" ] && fail "docker called on directory request (case 12)"
pass "non-regular request ignored"

printf 'keep' > "$WORK/sentinel"
ln -s "$WORK/sentinel" "$REQ/bitcoin.result.tmp"
req bitcoin.req '{"action":"disable","service":"bitcoin"}'
run_enabler
[ "$(cat "$WORK/sentinel")" = keep ] || fail "result touched a pre-existing path"
[ "$(stat -c %a "$REQ/.claimed")" = 711 ] || fail "claim directory is writable by other users"
pass "private request staging and atomic result publication"

approve_fixture() {
    mkdir -p "$1/approved-releases"
    for tag in v1.0.0-rc3 v1.0.0-rc4 v1.0.0-rc5 v1.0.0-rc6 v1.0.0-rc99; do
        {
            for svc in node-daemon wallet-rpc-daemon web-gui bdk-wallet btc-explorer api-blockchain-scanner-daemon api-web-server; do
                printf 'ghcr.io/mintlayer/web-gui/%s:%s@sha256:%064d\n' "$svc" "$tag" 2
            done
            printf 'bitcoin/bitcoin:26@sha256:%064d\n' 3
        } > "$1/approved-releases/$tag.images"
    done
}
approve_fixture "$PROJ"
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc88"}'
run_enabler
grep -q '"ok":false' "$REQ/web-gui.result" || fail "unapproved upgrade accepted"
grep -q 'Awaiting host approval' "$REQ/web-gui.result" || fail "missing approval instructions"
pass "unapproved release is rejected"

# 12. upgrade web-gui: pulls first, then flips pins, saves PREVIOUS_*, moves core
: > "$DOCKER_LOG"
cat > "$PROJ/.env" << EOF
NETWORK=mainnet
SESSION_SECRET=secret-do-not-touch
WEB_GUI_IMAGE=ghcr.io/mintlayer/web-gui/web-gui:v1.0.0-rc2
ML_NODE_DAEMON_IMAGE=ghcr.io/mintlayer/web-gui/node-daemon:v1.0.0-rc2
EOF
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc3","bitcoind":"26"}'
run_enabler || fail "enabler exited non-zero (case 13)"
grep -q '"ok":true' "$REQ/web-gui.result" || fail "upgrade result not ok (case 13)"
pulls=$(grep -c '^pull ghcr.io/' "$DOCKER_LOG")
[ "$pulls" -eq 7 ] || fail "expected 7 pulls, got $pulls (case 13)"
grep -q '^pull bitcoin/bitcoin:26@sha256:' "$DOCKER_LOG" || fail "declared core not pulled (case 13)"
grep -q '^WEB_GUI_IMAGE=ghcr.io/mintlayer/web-gui/web-gui:v1.0.0-rc3@sha256:' "$PROJ/.env" || fail "web pin not updated (case 13)"
grep -q '^PREVIOUS_WEB_GUI_IMAGE=ghcr.io/mintlayer/web-gui/web-gui:v1.0.0-rc2@sha256:' "$PROJ/.env" || fail "previous web pin not saved (case 13)"
grep -q '^BITCOIND_IMAGE=bitcoin/bitcoin:26@sha256:' "$PROJ/.env" || fail "core pin not set (case 13)"
grep -q '^MANAGED_BITCOIND_IMAGE=bitcoin/bitcoin:26@sha256:' "$PROJ/.env" || fail "managed core mirror not set (case 13)"
grep -q 'up -d web-gui' "$DOCKER_LOG" || fail "web-gui not recreated (case 13)"
grep -q 'SESSION_SECRET=secret-do-not-touch' "$PROJ/.env" || fail ".env secrets damaged (case 13)"
pass "upgrade pulls first, pins moved, core bumped"

# 13. upgrade with a failed pull changes nothing
: > "$DOCKER_LOG"
touch "$WORK/fail"
export DOCKER_FAIL="$WORK/fail"
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc4"}'
# The whole .env must be byte-identical: the buggy code used to write
# PREVIOUS_ anchors and flip the active pin on a failed pull (a bare
# ':v1.0.0-rc3' grep passed vacuously off its own anchor line). Anchors
# from earlier successful cases are expected to persist, hence the diff.
cp "$PROJ/.env" "$WORK/env-before-case14"
run_enabler || fail "enabler exited non-zero (case 14)"
grep -q '"ok":false' "$REQ/web-gui.result" || fail "failed pull not reported (case 14)"
cp "$PROJ/.env" "$WORK/env-after-case14"
diff -u "$WORK/env-before-case14" "$WORK/env-after-case14" >/dev/null || fail "env changed despite failed pull (case 14)"
unset DOCKER_FAIL
pass "failed pull aborts before env write"

# 14. user-pinned core is respected
: > "$DOCKER_LOG"
# update the pin in place (a real .env never carries duplicate keys)
sed -i 's|^BITCOIND_IMAGE=.*|BITCOIND_IMAGE=bitcoin/bitcoin:27|' "$PROJ/.env"
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc4","bitcoind":"28"}'
run_enabler || fail "enabler exited non-zero (case 15)"
grep -q '^BITCOIND_IMAGE=bitcoin/bitcoin:27$' "$PROJ/.env" || fail "user core pin overwritten (case 15)"
grep -q '^MANAGED_BITCOIND_IMAGE=bitcoin/bitcoin:26@sha256:' "$PROJ/.env" || fail "managed mirror clobbered (case 15)"
grep -q '^PREVIOUS_BITCOIN_IMAGE=' "$PROJ/.env" && fail "stale core anchor kept past a no-bump upgrade (case 15)"
pass "user-pinned core respected"

# 15. rollback restores the previous pins and clears the anchors
: > "$DOCKER_LOG"
req web-gui.req '{"action":"rollback","service":"web-gui"}'
run_enabler || fail "enabler exited non-zero (case 16)"
grep -q '"ok":true' "$REQ/web-gui.result" || fail "rollback result not ok (case 16)"
grep -q '^WEB_GUI_IMAGE=ghcr.io/mintlayer/web-gui/web-gui:v1.0.0-rc3@sha256:' "$PROJ/.env" || fail "rollback did not restore web pin (case 16)"
grep -q '^PREVIOUS_WEB_GUI_IMAGE=' "$PROJ/.env" && fail "rollback left stale anchor (case 16)"
grep -q '^BITCOIND_IMAGE=bitcoin/bitcoin:27$' "$PROJ/.env" || fail "rollback lost user core pin (case 16)"
grep -q '^PREVIOUS_BITCOIN_IMAGE=' "$PROJ/.env" && fail "rollback left core anchor (case 16)"
pass "rollback restores pins and clears anchors"

# 16. rollback without a previous version fails honestly
: > "$DOCKER_LOG"
req web-gui.req '{"action":"rollback","service":"web-gui"}'
run_enabler || fail "enabler exited non-zero (case 17)"
grep -q '"ok":false' "$REQ/web-gui.result" || fail "empty rollback not rejected (case 17)"
grep -q 'docker' "$DOCKER_LOG" && fail "docker called without previous pins (case 17)"
pass "rollback without previous fails honestly"

# 17. upgrade/rollback only restart services this install actually runs
: > "$DOCKER_LOG"
cat > "$PROJ/.env" << EOF
NETWORK=mainnet
SESSION_SECRET=secret-do-not-touch
WEB_GUI_IMAGE=ghcr.io/mintlayer/web-gui/web-gui:v1.0.0-rc2
EOF
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc3"}'
run_enabler || fail "enabler exited non-zero (case 18)"
up_line=$(grep 'up -d node-daemon' "$DOCKER_LOG" | tail -1)
[ -n "$up_line" ] || fail "daemon up line missing (case 18)"
case "$up_line" in
    *bdk-wallet*|*btc-explorer*|*bitcoind*|*api-blockchain-scanner*) fail "disabled stacks in up list (case 18): $up_line" ;;
esac
printf 'BITCOIN_ENABLED=true\nINDEXER_ENABLED=true\n' >> "$PROJ/.env"
: > "$DOCKER_LOG"
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc4"}'
run_enabler || fail "enabler exited non-zero (case 18b)"
up_line=$(grep 'up -d node-daemon' "$DOCKER_LOG" | tail -1)
for svc in bitcoind bdk-wallet btc-explorer api-blockchain-scanner-daemon api-web-server; do
    case "$up_line" in *" $svc"*) ;; *) fail "enabled $svc missing from up list (case 18b)" ;; esac
done
pass "up list follows enabled flags"

# 18. re-running the same upgrade is a no-op that keeps the rollback anchor
: > "$DOCKER_LOG"
cp "$PROJ/.env" "$WORK/env.before.18"
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc4"}'
run_enabler || fail "enabler exited non-zero (case 19)"
grep -q '"ok":true' "$REQ/web-gui.result" || fail "same-target rerun not ok (case 19)"
pulls=$(grep -c '^pull ghcr.io/' "$DOCKER_LOG")
[ "$pulls" -eq 0 ] || fail "same-target rerun pulled $pulls images (case 19)"
grep -q 'up -d' "$DOCKER_LOG" && fail "same-target rerun restarted services (case 19)"
diff -q "$PROJ/.env" "$WORK/env.before.18" >/dev/null || fail "same-target rerun rewrote .env (case 19)"
pass "same-target upgrade is a clean no-op"

export FAIL_RESTART=yes
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc99"}'
run_enabler
grep -q '"ok":false' "$REQ/web-gui.result" || fail "daemon restart failure masked"
envhas NEXUS_RESTART_PENDING true || fail "restart retry not recorded"
unset FAIL_RESTART
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc99"}'
run_enabler
grep -q '"ok":true' "$REQ/web-gui.result" || fail "restart retry failed"
export FAIL_RESTART=yes
req web-gui.req '{"action":"rollback","service":"web-gui"}'
run_enabler
grep -q '"ok":false' "$REQ/web-gui.result" || fail "rollback failure masked"
grep -q '^PREVIOUS_WEB_GUI_IMAGE=' "$PROJ/.env" || fail "lost rollback anchor"
unset FAIL_RESTART
req web-gui.req '{"action":"rollback","service":"web-gui"}'
run_enabler
grep -q '"ok":true' "$REQ/web-gui.result" || fail "rollback retry failed"
pass "failed restart and rollback are retryable"

# 19. a declared core version that survives extraction but breaks policy is rejected
: > "$DOCKER_LOG"
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc5","bitcoind":"26.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0"}'
run_enabler || fail "enabler exited non-zero (case 20)"
grep -q '"ok":false' "$REQ/web-gui.result" || fail "invalid bitcoind not rejected (case 20)"
grep -q 'invalid bitcoind' "$REQ/web-gui.result" || fail "invalid bitcoind reason (case 20)"
[ -s "$DOCKER_LOG" ] && fail "docker called with invalid bitcoind (case 20)"
pass "invalid declared core version rejects"

# 19b. shell metacharacters in the payload never reach docker (extraction
# drops them, the request proceeds without a core bump)
: > "$DOCKER_LOG"
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc5","bitcoind":"26; touch /tmp/pwned"}'
run_enabler || fail "enabler exited non-zero (case 20b)"
grep -q 'pull bitcoin' "$DOCKER_LOG" && fail "core pulled from hostile payload (case 20b)"
! grep -q 'touch\|;' "$DOCKER_LOG" || fail "metacharacters reached docker (case 20b)"
pass "hostile core payload degrades safely"

# 20. digest-pinned images abort with a clear message
: > "$DOCKER_LOG"
cat > "$PROJ/.env" << EOF
NETWORK=mainnet
SESSION_SECRET=secret-do-not-touch
WEB_GUI_IMAGE=ghcr.io/mintlayer/web-gui/web-gui@sha256:0000000000000000000000000000000000000000000000000000000000000000
EOF
req web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc6"}'
run_enabler || fail "enabler exited non-zero (case 21)"
grep -q '"ok":false' "$REQ/web-gui.result" || fail "digest pin not rejected (case 21)"
grep -q 'digest-pinned' "$REQ/web-gui.result" || fail "digest pin reason (case 21)"
[ -s "$DOCKER_LOG" ] && fail "docker called on digest-pinned install (case 21)"
grep -q 'SESSION_SECRET=secret-do-not-touch' "$PROJ/.env" || fail ".env secrets damaged (case 21)"
pass "digest-pinned image aborts upgrade"

# 23. pf_add seeds COMPOSE_PROFILES when missing/empty; indexer enable on a
# fresh install generates a POSTGRES_PASSWORD (empty one crash-loops postgres).
W="$WORK/case23"; mkdir -p "$W/bin" "$W/proj" "$W/req"
printf '#!/bin/sh\nexit 0\n' > "$W/bin/docker"; chmod +x "$W/bin/docker"
touch "$W/proj/docker-compose.yml"
printf 'SESSION_SECRET=x\nCOMPOSE_PROFILES=\n' > "$W/proj/.env"
printf '{"action":"enable","service":"bitcoin","network":"mainnet"}' > "$W/req/bitcoin.req"
PATH="$W/bin:$PATH" PROJECT_DIR="$W/proj" ENV_FILE="$W/proj/.env" COMPOSE_FILES=docker-compose.yml REQUESTS_DIR="$W/req" sh "$HERE/enabler.sh" --once >/dev/null || fail "enabler exited non-zero (case 23)"
grep -q '^COMPOSE_PROFILES=bitcoin$' "$W/proj/.env" || fail "pf_add did not seed the empty key (case 23)"
printf '{"action":"disable","service":"bitcoin"}' > "$W/req/bitcoin.req"
PATH="$W/bin:$PATH" PROJECT_DIR="$W/proj" ENV_FILE="$W/proj/.env" COMPOSE_FILES=docker-compose.yml REQUESTS_DIR="$W/req" sh "$HERE/enabler.sh" --once >/dev/null
printf '{"action":"enable","service":"indexer"}' > "$W/req/indexer.req"
PATH="$W/bin:$PATH" PROJECT_DIR="$W/proj" ENV_FILE="$W/proj/.env" COMPOSE_FILES=docker-compose.yml REQUESTS_DIR="$W/req" sh "$HERE/enabler.sh" --once >/dev/null || fail "re-enable exited non-zero (case 23)"
grep -q '^COMPOSE_PROFILES=indexer$' "$W/proj/.env" || fail "re-enable after key deletion did not re-seed (case 23)"
grep -qE '^POSTGRES_PASSWORD=[A-Za-z0-9]{32}$' "$W/proj/.env" || fail "indexer enable did not generate a POSTGRES_PASSWORD (case 23)"
rm -rf "$W"
pass "pf_add seeds missing profiles key; indexer enable generates POSTGRES_PASSWORD"

# 24. upgrade + rollback on an install with NO image pins: the rollback
# anchor must carry the RESOLVED compose default (an empty anchor made
# rollback a silent no-op while the stack already ran the new tags).
W="$WORK/case24"; mkdir -p "$W/bin" "$W/proj" "$W/req"
approve_fixture "$W/proj"
cp "$PATH_DIR/docker" "$W/bin/docker"
touch "$W/proj/docker-compose.yml"
printf 'NETWORK=mainnet\nSESSION_SECRET=x\n' > "$W/proj/.env"
req24() { printf '%s\n' "$2" > "$W/req/$1"; }
run24() { PATH="$W/bin:$PATH" PROJECT_DIR="$W/proj" ENV_FILE="$W/proj/.env" COMPOSE_FILES=docker-compose.yml REQUESTS_DIR="$W/req" sh "$HERE/enabler.sh" --once >/dev/null; }
req24 web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc6"}'
run24 || fail "enabler exited non-zero (case 24 upgrade)"
grep -q '^PREVIOUS_WEB_GUI_IMAGE=ghcr.io/mintlayer/web-gui/web-gui:latest@sha256:' "$W/proj/.env" || fail "anchor missing resolved compose default (case 24)"
grep -q '^WEB_GUI_IMAGE=ghcr.io/mintlayer/web-gui/web-gui:v1.0.0-rc6@sha256:' "$W/proj/.env" || fail "upgrade pin missing (case 24)"
req24 web-gui.req '{"action":"rollback","service":"web-gui"}'
run24 || fail "enabler exited non-zero (case 24 rollback)"
grep -q '^WEB_GUI_IMAGE=ghcr.io/mintlayer/web-gui/web-gui:latest@sha256:' "$W/proj/.env" || fail "rollback did not restore the compose default (case 24)"
grep -q '^PREVIOUS_WEB_GUI_IMAGE=' "$W/proj/.env" && fail "anchor not consumed (case 24)"
req24 web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v1.0.0-rc6"}'
run24 || fail 'upgrade after rollback exited non-zero'
grep -q '"ok":true' "$W/req/web-gui.result" || fail 'managed latest digest blocked re-upgrade'
req24 web-gui.req '{"action":"upgrade","service":"web-gui","tag":"v9.9.9"}'
run24 || fail 'missing approval exited non-zero'
grep -q '"awaitingApproval":true' "$W/req/web-gui.result" || fail 'approval wait must not look like deployment failure'
rm -rf "$W"
pass "no-pin install upgrades again after rollback and reports pending approvals"

# 25. purge:bitcoin stops bitcoin containers, disables BITCOIN_ENABLED, drops profile, and runs alpine wipe
W="$WORK/case25"; mkdir -p "$W/bin" "$W/proj" "$W/req"
cat > "$W/bin/docker" << 'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_25_LOG"
exit 0
EOF
chmod +x "$W/bin/docker"
touch "$W/proj/docker-compose.yml"
printf 'NETWORK=mainnet\nSESSION_SECRET=keep-me\nBITCOIN_ENABLED=true\nCOMPOSE_PROFILES=bitcoin,indexer\n' > "$W/proj/.env"
printf '{"action":"purgechain","service":"bitcoin"}\n' > "$W/req/bitcoin.req"
DOCKER_25_LOG="$W/docker.log" PATH="$W/bin:$PATH" PROJECT_DIR="$W/proj" ENV_FILE="$W/proj/.env" COMPOSE_FILES=docker-compose.yml REQUESTS_DIR="$W/req" sh "$HERE/enabler.sh" --once >/dev/null || fail "enabler exited non-zero (case 25)"
grep -q '"ok":true' "$W/req/bitcoin.result" || fail "purge bitcoin did not report ok (case 25)"
grep -q '^BITCOIN_ENABLED=false$' "$W/proj/.env" || fail "purge bitcoin did not set BITCOIN_ENABLED=false (case 25)"
grep -q '^COMPOSE_PROFILES=indexer$' "$W/proj/.env" || fail "purge bitcoin did not remove bitcoin profile (case 25)"
grep -q '^SESSION_SECRET=keep-me$' "$W/proj/.env" || fail "purge bitcoin damaged .env secrets (case 25)"
grep -q 'stop bitcoind btc-explorer bdk-wallet' "$W/docker.log" || fail "purge bitcoin did not stop bitcoin containers (case 25)"
grep -q '/bitcoin-data:/chain' "$W/docker.log" || fail "purge helper must mount only chain data"
if grep -q 'bitcoin-wallet-data\|:/pd' "$W/docker.log"; then fail "wallet accessible to purge helper"; fi
for dir in blocks chainstate indexes; do
  grep -q "/$dir" "$W/docker.log" || fail "chain data allowlist missing $dir"
done
rm -rf "$W"
pass "purge:bitcoin stops containers and wipes downloaded bitcoin data"

printf 'ALL ENABLER TESTS PASSED\n'
