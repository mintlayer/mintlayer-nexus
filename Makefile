.PHONY: up down restart nuke restart-gui build logs dev dev-build dev-local dev-env wallet-cli bitcoin bitcoin-cli nft-images-public pending-transactions list-utxos desktop-icons desktop-stage-dev desktop-test desktop-dev desktop-build

ACCOUNT ?= 0
# Compose derives the network name from the project directory
# (checkout folder), not from a fixed string - derive it the same way.
COMPOSE_NETWORK ?= $(notdir $(CURDIR))_default
# Helper tools read RPC credentials from the env file; dev stacks
# only have .env.dev.
ENV_FILE := $(if $(wildcard .env),.env,.env.dev)

## Start all services
up:
	@test -f .env || { echo "ERROR: no .env found - run ./init.sh to configure a real deployment (or 'make dev' for a loopback dev stack)."; exit 1; }
	docker compose up -d

## Stop and remove all containers (including optional profiles and orphaned run containers)
down:
	docker compose --profile indexer --profile wallet_cli --profile bitcoin --profile web --profile watchtower down --remove-orphans

## Full clean restart: tear down everything, fix stuck networks, then bring up fresh
## Fixes "Network still in use" / "network not found" errors from dangling containers.
restart: down
	@# Disconnect any containers still clinging to the project network
	@NETWORK=$(COMPOSE_NETWORK); \
	CONTAINERS=$$(docker network inspect $$NETWORK --format '{{range .Containers}}{{.Name}} {{end}}' 2>/dev/null || true); \
	if [ -n "$$CONTAINERS" ]; then \
		echo "Disconnecting dangling containers from $$NETWORK: $$CONTAINERS"; \
		for c in $$CONTAINERS; do docker network disconnect -f $$NETWORK $$c 2>/dev/null || true; done; \
	fi
	@# Remove the network if it still exists so Docker recreates it cleanly
	@docker network rm $(COMPOSE_NETWORK) 2>/dev/null || true
	docker compose up -d

## Nuclear option: remove this project's containers/volumes/networks, then
## restart. Use when restart still fails. Deliberately project-scoped -
## host-wide `docker prune` would eat stopped containers from unrelated
## projects on shared machines.
nuke:
	docker compose --profile indexer --profile wallet_cli --profile bitcoin --profile web --profile watchtower down --remove-orphans --volumes 2>/dev/null || true
	docker compose up -d

## Rebuild and restart only the web-gui container
restart-gui:
	docker compose up -d --build web-gui

## Rebuild all images without starting
build:
	docker compose build

## Tail logs for all services (Ctrl+C to stop)
logs:
	docker compose logs -f

## Start all services in dev mode with HMR (rebuilds web-gui image, includes indexer stack)
## Tears down existing containers first so you always start clean.
dev: dev-env
	docker compose --profile indexer --env-file .env.dev -f docker-compose.yml -f docker-compose.dev.yml down --remove-orphans 2>/dev/null || true
	docker compose --profile indexer --env-file .env.dev -f docker-compose.yml -f docker-compose.dev.yml up --build

## Like dev, but uses locally-built core images (run ./build-core-images.sh first)
dev-local: dev-env
	docker compose --profile indexer --env-file .env.dev -f docker-compose.yml -f docker-compose.dev.yml up

## Rebuild dev image only (run after adding npm packages, then re-run make dev)
dev-build: dev-env
	docker compose --profile indexer --env-file .env.dev -f docker-compose.yml -f docker-compose.dev.yml build web-gui

## Generate .env.dev (fixed dev credentials + fresh random SESSION_SECRET) on first use.
## Dev-only: loopback-bound, never valid for a real deployment (use ./init.sh for that).
dev-env:
	@if [ ! -f .env.dev ]; then \
		set -e; umask 077; \
		explorer=$$(node -e 'const c=require("node:crypto"), p=c.randomBytes(24).toString("hex"), s=c.randomBytes(16).toString("hex"); console.log("BTC_EXPLORER_PASSWORD="+p+"\nBTC_EXPLORER_SALT="+s+"\nBTC_EXPLORER_HASH="+c.createHmac("sha256",s).update(p).digest("hex"))'); \
		cp env.dev.example .env.dev; \
		printf '\n%s\n' "$$explorer" >> .env.dev; \
		secret=$$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'); \
		chmod 600 .env.dev; \
		printf 'SESSION_SECRET=%s\n' "$$secret" >> .env.dev; \
		seed_key=$$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'); \
		printf 'BITCOIN_WALLET_SEED_KEY=%s\n' "$$seed_key" >> .env.dev; \
		printf 'ML_USER_ID=%s\nML_GROUP_ID=%s\n' "$$(id -u)" "$$(id -g)" >> .env.dev; \
		printf 'PROJECT_DIR_HOST=%s\n' "$$PWD" >> .env.dev; \
		printf 'ENV_FILE_HOST=%s/.env.dev\n' "$$PWD" >> .env.dev; \
		echo "Generated .env.dev with dev credentials and a fresh SESSION_SECRET."; \
	fi
	@mkdir -p mintlayer-data/prefs && chmod 0777 mintlayer-data/prefs
	@# Rootless docker maps the container uid to an unrelated host uid; the bind-
	@# mounted prefs dir must stay world-writable or the app cannot open its sqlite.

## Open an interactive wallet-cli session connected to the running wallet-rpc-daemon
wallet-cli:
	docker compose --profile wallet_cli run --rm wallet-cli

## Start the optional Bitcoin stack (bitcoind + BTC wallet sidecar) alongside core services
bitcoin:
	docker compose --profile bitcoin up -d
	@echo "Bitcoin node + BTC wallet started. First sync can take a long time on mainnet."
	@echo "Open the Bitcoin page in the web UI to create your BTC wallet."

## bitcoin-cli shell inside the Bitcoin node container
## Usage: make bitcoin-cli CMD='getblockchaininfo'
bitcoin-cli:
	docker compose --profile bitcoin exec bitcoind bitcoin-cli -rpcport=8332 -rpcuser=$$(grep '^BITCOIN_RPC_USERNAME=' .env | cut -d= -f2-) -rpcpassword=$$(grep '^BITCOIN_RPC_PASSWORD=' .env | cut -d= -f2-) $(CMD)

## List pending transactions for account ACCOUNT (default 0) via wallet RPC.
## Usage: make pending-transactions  or  make pending-transactions ACCOUNT=1
pending-transactions:
	docker run --rm \
		--network $(COMPOSE_NETWORK) \
		-v "$(CURDIR)/tools:/tools:ro" \
		-v "$(CURDIR)/$(ENV_FILE):/.env:ro" \
		-e WALLET_RPC_HOST=wallet-rpc-daemon \
		alpine sh -c 'apk add -q bash curl jq >/dev/null && bash /tools/list-pending-transactions.sh $(ACCOUNT)'

## List UTXOs for account ACCOUNT (default 0) via wallet RPC.
## Usage: make list-utxos  or  make list-utxos ACCOUNT=1
list-utxos:
	docker run --rm \
		--network $(COMPOSE_NETWORK) \
		-v "$(CURDIR)/tools:/tools:ro" \
		-v "$(CURDIR)/$(ENV_FILE):/.env:ro" \
		-e WALLET_RPC_HOST=wallet-rpc-daemon \
		alpine sh -c 'apk add -q bash curl jq >/dev/null && bash /tools/list-utxos.sh $(ACCOUNT)'

## Ensure all NFT images stored on Pinata are publicly accessible.
## Runs inside Docker so it can reach wallet-rpc-daemon on the internal network.
nft-images-public:
	docker run --rm \
		--network $(COMPOSE_NETWORK) \
		-v "$(CURDIR)/tools:/tools:ro" \
		-v "$(CURDIR)/$(ENV_FILE):/.env:ro" \
		-e WALLET_RPC_URL=http://wallet-rpc-daemon:3034 \
		node:lts-alpine \
		node /tools/make-nft-images-public.mjs

# ─────────────────────────────────────────────────────────────────────────────
# Desktop (Tauri v2 alternative runtime — runs natively without Docker)
# ─────────────────────────────────────────────────────────────────────────────

ML_CORE_DIR ?= ../mintlayer-core

## Regenerate Tauri desktop icons (PNG / ICO / ICNS) from app/public/mintlayer-nexus-m-icon.svg
desktop-icons:
	node desktop/scripts/generate-icons.mjs

## Stage Astro SSR bundle, local Node 22 binary, Bitcoin Core 25, and Mintlayer + BDK daemons
desktop-stage-dev: desktop-icons
	node desktop/scripts/stage-app.mjs
	node desktop/scripts/fetch-node.mjs --local
	node desktop/scripts/fetch-bitcoind.mjs --local
	@if node desktop/scripts/stage-daemons.mjs --verify-release >/dev/null 2>&1; then \
		echo "[desktop-stage-dev] Verified real daemon sidecars already staged in desktop/binaries/."; \
	elif [ -f "$(ML_CORE_DIR)/target/release/node-daemon" ] && [ -f "$(ML_CORE_DIR)/target/release/api-web-server" ]; then \
		node desktop/scripts/stage-daemons.mjs --from-dir "$(ML_CORE_DIR)/target/release"; \
	elif node desktop/scripts/stage-daemons.mjs --from-docker 2>/dev/null; then \
		true; \
	else \
		echo "NOTE: $(ML_CORE_DIR)/target/release/node-daemon not found; staging dev stubs (pass ML_CORE_DIR=/path/to/mintlayer-core to build real daemons)."; \
		node desktop/scripts/stage-daemons.mjs --stub; \
	fi

## Run Rust unit tests for the Tauri desktop supervisor & embedded indexer queue
desktop-test: desktop-stage-dev
	cd desktop && cargo test

## Launch the Tauri v2 desktop app locally
desktop-dev: desktop-stage-dev
	cd desktop && ML_ALLOW_DEV_PG_DOWNLOAD=1 cargo run

## Build release desktop installers (with compile-time bundled portable PostgreSQL & Bitcoin Core 25)
desktop-build: desktop-icons
	node desktop/scripts/stage-app.mjs
	node desktop/scripts/fetch-node.mjs
	node desktop/scripts/fetch-bitcoind.mjs
	node desktop/scripts/stage-daemons.mjs --build-core "$(ML_CORE_DIR)"
	node desktop/scripts/stage-daemons.mjs --verify-release
	cd desktop && cargo tauri build --features bundled-postgres

## Cross-compile Windows x86_64 NSIS installer (-setup.exe) + Portable .zip from Linux via Docker
desktop-build-windows:
	bash desktop/scripts/build-windows.sh

## Verify all release version manifests match versions.json
release-check:
	node tools/bump-version.mjs --check

## Bump Nexus release version across versions.json, app/, desktop/, and CI workflows (e.g. make release-bump VERSION=1.0.0-rc8)
release-bump:
	@test -n "$(VERSION)" || { echo "Usage: make release-bump VERSION=1.0.0-rc8"; exit 1; }
	node tools/bump-version.mjs "$(VERSION)"
