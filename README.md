# Mintlayer Nexus

Runs a full Mintlayer node, a headless wallet, optional local blockchain indexer, and an Astro-based interface for wallet management — available either as a **Docker Compose stack** (servers, VPS, NAS, homelabs) or as a **native Tauri v2 Desktop App** for Linux, macOS, and Windows (no Docker required).

## Architecture

```
Browser → Astro web GUI (port 4321)
              │  server-side proxy - credentials never reach the browser
              ▼
        wallet-rpc-daemon  :3034 (internal)
              │  JSON-RPC 2.0
              ▼
         node-daemon  :3030 (internal)
              │  P2P
              ▼
        Mintlayer network

Optional (--profile indexer):
  node-daemon → api-blockchain-scanner-daemon → postgres → api-web-server :3000
              ▲
        web-gui reads the REST API to power Token Management and Trading pages
```

> **Without the indexer:** the Token Management and Trading pages are hidden. All other features (balance, send, receive, staking, address management) work without it.

## Prerequisites

- [Docker](https://docs.docker.com/get-docker/) with the Compose plugin (v2) or `docker-compose` (v1)

### Browser support

The UI is built with Tailwind CSS 4 and modern CSS (cascade layers, `color-mix()`),
which sets the minimum supported browsers:

| Browser | Minimum version |
| --- | --- |
| Chrome / Edge | 111+ |
| Firefox | 128+ |
| Safari (macOS) | 16.4+ |
| Safari (iOS) | 16.4+ |

Older releases - in particular Safari 16.3 and earlier - may render, but are untested
and unsupported.

---

## Running

### Install from a release package

Download the package for your system from the [release assets](https://github.com/mintlayer/mintlayer-nexus/releases). Compare its SHA-256 hash with `SHA256SUMS` from the same release. These are direct downloads, not packages from an APT, DNF, pacman or WinGet repository. The RPM and Windows installers are not code-signed.

| System | Install the downloaded package |
|---|---|
| Ubuntu / Debian | `sudo apt install ./mintlayer-nexus_<version>_all.deb` |
| Fedora / RHEL family | `sudo dnf install ./mintlayer-nexus-<version>-1.noarch.rpm` |
| openSUSE | `sudo zypper install --allow-unsigned-rpm ./mintlayer-nexus-<version>-1.noarch.rpm` |
| Arch Linux | `sudo pacman -U ./mintlayer-nexus-<version>-1-any.pkg.tar.zst` |
| Windows x64 | Open `mintlayer-nexus-windows-x64-setup.exe` and click **Finish** with **Launch Mintlayer Nexus Setup** selected. Use the ZIP to start setup yourself, or the passive MSI if the release includes one. |

**Windows:** The guided EXE launches the wizard as your user. If Docker Desktop is missing, the wizard checks WSL 2 before asking permission to download and run Docker's verified installer. If prompted to set up WSL 2, run `wsl --install --no-distribution` in administrator PowerShell, restart, and open **Mintlayer Nexus Setup** from Start. Complete Docker's own first-run prompts. The MSI (**Mintlayer Nexus Setup (managed)** in Start) and portable ZIP don't install Docker; install and start Docker Desktop in Linux container mode before using them.

**Linux:** Install local, rootful Docker Engine with Compose v2, then run `mintlayer-nexus setup` as your regular user. The packaged wizard requires matching host and container user/group IDs (both at least 1000) and does not support rootless or user-namespace-remapped Docker. This keeps the generated bind mounts and private preferences accessible to the app. On a distribution that doesn't use these package formats, extract the Linux archive and run `./mintlayer-nexus setup` (requires Bash and Python 3). For macOS and other installation paths, see [get.mintlayer.org](https://get.mintlayer.org/).

Setup is for a **new directory**. For values saved directly in the Compose environment file (RPC/database passwords and the DuckDNS token), use letters, digits, or `._:@+/=%~-` so Compose reads the value as entered. Installing, upgrading or removing the package only changes the wizard files; it does not change a running stack or its wallet data. Back up existing deployments and follow the release notes to upgrade the stack. Do not rerun setup over an existing deployment. To start a fresh deployment after deferring startup, run `bash ./nexus-start.sh` on Linux or `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\nexus-start.ps1` on Windows, from the deployment directory. These helpers use the saved Docker endpoint and refuse to start an incomplete setup or a project that already has resources. If startup partially succeeded, keep the files and credentials and inspect that project before any manual recovery.

The Windows standalone and packaged wizards offer local access, public HTTPS, and private Tailscale access. Approve the Tailscale device in your browser; the wizard ends with the private Nexus URL, or a command to resume access checks without reinstalling. Compatible image builds also offer local Kubo. On Windows, LAN HTTPS is a test-only option (`$env:NEXUS_WINDOWS_LAN_PREVIEW = '1'` before starting the wizard on an isolated test network). Docker Desktop LAN forwarding and source-subnet filtering must be verified from other devices before using it routinely.

### Interactive Linux web installer

Install Docker Engine and Compose v2 from a signed package repository first. The Linux installer asks before starting a stopped Docker service or granting Docker access. Docker group membership is equivalent to root access on that host. The installer can continue in a fresh process after a group change; if local policy prevents the handoff, it explains how to resume without reinstalling Docker.

If run as root, the installer asks which regular account will run Nexus and can create it with your approval. It does not grant the new account sudo, set a password, or change SSH access. Non-interactive setup never installs Docker or creates accounts; prepare Docker and run setup as a regular user. Package installation and removal stay separate from these interactive steps.

### Interactive setup from a source checkout

```bash
./init.sh
```

The script walks you through every option (network, wallet, passwords, ports, indexer, Pinata JWT), writes `.env`, and starts the stack. That's all you need for a first run.

**Prebuilt images.** CI publishes multi-arch (amd64 + arm64) images to
`ghcr.io/mintlayer/web-gui` (`web-gui`, `bdk-wallet`, `btc-explorer`), and
`init.sh` pulls them automatically - nothing is compiled on the target.
First-time pulls of a private package need `docker login ghcr.io` (or flip the
package to public in the GitHub UI). To build from source instead, run
`docker compose build` after checkout.

---

### Using Make

A `Makefile` wraps the most common Docker Compose commands:

| Target | What it does |
|---|---|
| `make up` | Start all services |
| `make down` | Stop and remove all containers (all profiles + orphans) |
| `make restart-gui` | Rebuild and restart only the web-gui container |
| `make build` | Rebuild all images without starting |
| `make logs` | Tail logs for all services |
| `make dev` | Start web-gui in dev mode with HMR - full stack including the indexer profile (node + wallet use prod images) |
| `make dev-build` | Rebuild the dev image (run after adding npm packages) |
| `make wallet-cli` | Open an interactive wallet-cli session |
| `make bitcoin` | Start the optional Bitcoin node + BTC wallet |
| `make bitcoin-cli CMD='getblockchaininfo'` | Run bitcoin-cli inside the node |
| `make desktop-dev` | Run the native Tauri v2 desktop app locally (no Docker) |
| `make desktop-build` | Build native desktop installers (`.deb`/`.rpm`/`.AppImage`, `.dmg`, `.msi`/`.exe`) |

---

### Alternative: Native Desktop App (No Docker)

**Upgrading an existing desktop wallet:** New default wallets use `mintlayer-mainnet.wallet` and `mintlayer-testnet.wallet` in the desktop data directory. Nexus leaves the older `mintlayer.wallet` in place because its filename does not identify a network. If Setup appears after an upgrade, choose the network you originally used and open a backup copy with **Upload**. Do not create a replacement wallet to recover an existing balance. Keep the original file and recovery phrase until you have verified the wallet and addresses.

Changing the open wallet invalidates forms from the previous wallet. Refresh those tabs and verify the active wallet before submitting. If a wallet was opened outside Nexus, close it and reopen the intended file through Nexus before downloading a backup.

For desktop users on **Linux**, **macOS**, and **Windows**, Mintlayer Nexus also ships as a self-contained **Tauri v2** desktop application (see [`desktop/README.md`](desktop/README.md)):

- **100% Local & Sovereign:** Supervises `node-daemon`, `wallet-rpc-daemon`, the Astro interface, and an optional embedded PostgreSQL local indexer (`postgresql_embedded`) strictly on `127.0.0.1` — never relying on external Mintlayer APIs.
- **System Tray Staking:** Closing the window minimizes to the system tray so chain sync and staking continue in the background (`Quit Node & Exit` performs a clean shutdown).
- **Installers:** Built in CI (`.github/workflows/desktop.yml`) across `.deb`, `.rpm`, `.AppImage`, portable `.tar.gz` (Linux x64/arm64), `.dmg` / `.app` (macOS Apple Silicon & Intel), and `.msi` / NSIS `-setup.exe` / portable `.zip` (Windows x64).

---

### Manual setup

**1. Copy and edit the environment file**

```bash
cp .env.example .env
```

Open `.env` and set at minimum:

| Variable | What to change |
|---|---|
| `NETWORK` | `mainnet` or `testnet` |
| `NODE_RPC_PASSWORD` | anything strong |
| `WALLET_RPC_PASSWORD` | anything strong |

**2. Create the data directory**

```bash
mkdir -p mintlayer-data
```

Node chain data and wallet files are stored here. Inside containers it maps to `/home/mintlayer/`.

**3. Start the stack**

```bash
docker compose up -d
```

Services started:

| Container | What it does |
|---|---|
| `node-daemon` | Syncs the Mintlayer blockchain (takes hours on first run) |
| `wallet-rpc-daemon` | Headless wallet - starts with no wallet loaded |
| `web-gui` | Web interface at <http://localhost:4321> |

**4. Create your wallet**

Open <http://localhost:4321/setup> and sign in before creating or restoring a wallet.
If your installer did not provision a login, run the following on the Docker host
for the setup code. For `make dev`, use the same Compose files and `--env-file .env.dev`.

```bash
docker compose exec -T web-gui node -e 'process.stdout.write(require("node:crypto").createHmac("sha256", process.env.SESSION_SECRET).update("mintlayer-nexus:setup:v1").digest("hex") + "\n")'
```

Enter the code on the first-time login screen, then enroll your authenticator.
Keep the setup code private. After signing in, use **Create new wallet** and
write down the mnemonic shown; it will not be displayed again.

After creating your wallet at <http://localhost:4321/setup>, the dashboard at <http://localhost:4321> will show your balance and sync status.

> **Accessing the GUI from another machine (LAN)?** The session cookie is marked
> `Secure`, so browsers only accept it on `localhost` or HTTPS. Login from a
> plain-HTTP LAN hostname (e.g. `http://192.168.1.50:4321`) will silently fail.
> Keep `WEB_GUI_BIND=127.0.0.1` so the plain HTTP port stays local. Use the LAN
> HTTPS option or a TLS reverse proxy for remote access, or use the
> [Tailscale profile](#remote-access-via-tailscale).

### Open Nexus from another device on your local network

In the standalone Linux/macOS wizard, choose **From another device on my local network
(LAN HTTPS)**. Pick the host's private IPv4 address and an HTTPS port (default `8443`).
The wizard prints the exact address, for example `https://192.168.1.42:8443/setup`.
No Tailscale, public DNS, SSH tunnel, or router port forwarding is required. Only the
web UI is published; Caddy rejects requests from outside the selected subnet.

Before opening the address on a second device, securely copy `nexus-lan-ca.crt` from the
location printed by Setup. Verify its SHA-256 fingerprint against the installer terminal
and install it in that device's trusted certificate authorities. On macOS this is done in
Keychain Access; on Windows use the Trusted Root Certification Authorities store. On iOS
install the certificate, then enable full trust for it under Certificate Trust Settings.
If the certificate still isn't trusted, don't bypass the warning or enter credentials.
Use a password and authenticator code at the IP address; for passkeys use a supported
hostname instead. Reserve the host address on your router if it changes frequently.

### Remote access via Tailscale

In the standalone wizard, choose **From another device on my Tailscale network**. When
services start, open the browser approval link printed by setup and sign into your tailnet.
Setup will continue here and print the private HTTPS address. If you save and start later,
use the exact command printed by the wizard. You do not need an SSH tunnel.

If an older standalone installer enrolled the device but produced an invalid Serve JSON
file, run the current standalone installer with `--repair-tailscale /path/to/Nexus`, as
your regular setup user. It recognizes the known malformed file, asks first, backs up
that file, and restarts only Tailscale. It does not re-enroll the device, modify your
wallet, or replace a custom Serve configuration.

From a source checkout, run `./init.sh` and pick **Tailnet (Tailscale)**: it joins
the stack to your tailnet, captures the assigned `https://<name>.<tailnet>.ts.net`
name, and derives the passkey (WebAuthn) settings from it. Manual setup:

```bash
# .env - keep comments on their own line (inline '#' handling varies by
# compose version and would corrupt the values)
TAILSCALE_HOSTNAME=nexus
# empty: first start prints a login URL in the logs
TS_AUTHKEY=
# REQUIRED for manual setup: login POSTs 403 behind the sidecar without it
TRUST_PROXY=true
# TS_EXTRA_ARGS=--advertise-tags=tag:nexus

docker compose --profile tailscale up -d
docker compose logs -f tailscale   # login URL on first start (no key set)
```

After approving the login URL, wire the assigned name into `.env` (this is
what init.sh automates):

```bash
docker compose exec tailscale tailscale status --json   # Self.DNSName = your ts.net name
```

```bash
# .env - WEB_GUI_HOST and PASSKEY_RP_ID take the BARE name (no https://);
# only PASSKEY_ORIGIN carries the scheme. Then restart web-gui:
WEB_GUI_HOST=nexus.<tailnet>.ts.net
PASSKEY_RP_ID=nexus.<tailnet>.ts.net
PASSKEY_ORIGIN=https://nexus.<tailnet>.ts.net
```

```bash
docker compose up -d web-gui
```

What you get:

| | |
|---|---|
| URL | `https://nexus.<tailnet>.ts.net` - valid Let's Encrypt certificate, no CA import like the Caddy mode |
| Exposure | none on the host - only tailnet devices reach the sidecar; the LAN and the internet see nothing |
| Auth | the app's password + TOTP login still applies (matters on shared tailnets) |
| Scope | web UI only - node RPC (3030), wallet RPC (3034), Postgres and the indexer stay on the internal compose network |

Prerequisites (one-time, Tailscale admin console): **MagicDNS** and **HTTPS
certificates** enabled. The Docker host needs `/dev/net/tun` (kernel-mode
networking; Docker Desktop VMs provide it, unprivileged LXC and rootless
Docker may not). Local access on the host keeps working at
`http://localhost:4321`.

Optional hardening: tag the node (`TS_EXTRA_ARGS=--advertise-tags=tag:nexus`)
and add a tailnet ACL rule scoping reachability to it (`dst: tag:nexus:443`).

> Tailscale **Funnel** (a public internet URL) is deliberately not wired up -
> a wallet GUI must not get a public link.

> **Sync time:** balance and transaction history only appear once the node has fully synced. On first run this takes several hours for mainnet. The dashboard shows the current block height so you can track progress.

---

## Optional: indexer stack

The indexer adds a PostgreSQL database, a blockchain scanner, and a REST API for querying blocks, transactions, and addresses.

```bash
docker compose --profile indexer up -d
```

The REST API is available at <http://localhost:3000> (configurable via `API_WEB_SERVER_PORT` in `.env`).

**Use a v1.4.1 (or newer) indexer.** Older indexers still power the Token Management and Trading
pages, but some features detect the version and switch off gracefully:

- Pending-transaction awareness: toasts for outgoing transactions verify against the indexer's
  mempool endpoint, so a stuck transaction shows as *still pending* instead of a false failure.
- Supply statistics & top holders on the token manage page (v1.4.1 `/statistics` endpoints).
- Daemon images are pinned in `.env` (`ML_*_DAEMON_IMAGE`); the CI workflow builds them from the
  Mintlayer version set in `.github/workflows/mintlayer-daemons.yml`.

### Mintlayer Core 1.5.3 upgrade

- Upgrade the node and wallet daemons together. The wallet now reconnects after a node outage without reopening the wallet. It does not replay interrupted requests; check the original transaction ID if a submission response was lost.
- With the local 1.5.3 indexer and wallet synced, open **Trading → Find additional orders** for a specific account. This checks the account’s known receive and change addresses for unconcluded orders not already shown in My Orders. Results are read-only and never sent to the hosted Services API.
- **Before starting the new scanner**, pause Watchtower if enabled, stop the old scanner and take a consistent backup of the local indexer database. Prefer rehearsing on a copy. Upgrade the scanner and API web server as a pair. Core 1.5.0–1.5.2 (schema 31) can upgrade to schema 32 using stored blocks and order history, without a full rescan. Schemas below 31 require a full indexer rescan. This does not require a node or wallet rescan.
- **Rollback:** stop both new indexer daemons and restore the schema-31 backup before starting the old pair. The Nexus Rollback button switches images but does not restore the indexer database; do not use it on this upgrade until the database has been restored. An older scanner can drop a schema-32 database. See the [Core indexer upgrade instructions](https://github.com/mintlayer/mintlayer-core/blob/v1.5.3/api-server/README.md#database-schema-versions-and-upgrades).

---

## Optional: local IPFS storage (Kubo)

For a new Linux or macOS deployment, select **Local Kubo** in the IPFS provider menu to
run an IPFS node alongside Nexus. Pins are stored in the `kubo-data` Compose volume.
The RPC API and gateway aren't published on host ports, but anything you add to IPFS
may be retrieved by other peers. Upload only public token/NFT metadata, back up the
volume, and use external pinning if you need the files to stay available while Nexus is offline.

If the download-site wizard labels the option as a prerelease, it will ask before pinning
that Nexus version. Declining keeps the stable images and leaves Kubo disabled. Filebase
and Pinata do not opt in to the prerelease. Don't rerun setup to migrate an existing deployment.

---

## Optional: automatic image updates (Linux)

Watchtower is off unless you opt in during setup. If enabled, it checks the Mintlayer
node and optional indexer image tags daily and recreates those containers when it finds
new images. This briefly interrupts those services. It does not update the wallet daemon,
web UI, PostgreSQL, or other Compose projects. It does not clean up images or roll back
a failed update. Inspect results with `docker compose logs watchtower`.

Only opt in if you accept that Watchtower's Docker socket access is equivalent to root,
even with a read-only bind mount. Existing monitor-only deployments do not switch to
automatic updates. The check follows your configured tags; it does not switch releases
or update images pinned by digest.

This replaces the archived automatic updater for newly generated deployments. Existing
installations do not change automatically; do not rerun setup over an existing data directory.

---

## Optional: Bitcoin node + BTC wallet

Adds a Bitcoin Core node and a built-in BTC wallet (balance, receive, send) to the web UI.
Fresh interactive setup defaults to **Yes** and offers pruned or full storage. On Windows,
macOS, and standalone Linux downloads, the prompt is available when the installer has a
published public Bitcoin wallet image. Unattended setup leaves Bitcoin off. Existing
installations are unchanged; do not rerun setup over them.

The standalone installs keep Bitcoin chain data in the deployment's Docker volume and
wallet data under `bitcoin-wallet-data/`. They use the configured explorer links rather
than starting a local explorer by default. Tagged packages use the matching version of
`mintlayer/bdk-wallet`. The download site offers Bitcoin when `NEXUS_PAGES_BITCOIN_TAG`
points to a release whose wallet image can be pulled anonymously for both amd64 and arm64.

```bash
docker compose --profile bitcoin up -d      # or: make bitcoin
```

On source-checkout deployments, you can also start/stop both optional stacks (Bitcoin and indexer) from the web UI under
**Settings → Optional services** (2FA-protected): the UI writes a request to a shared volume
and the `feature-enabler` sidecar applies a fixed set of compose actions and recreates the web
container. It is the only container besides watchtower with a Docker socket; remove the
`feature-enabler` service from `docker-compose.yml` if you prefer CLI-only management. Dev
stacks must set `COMPOSE_FILES=docker-compose.yml:docker-compose.dev.yml` and
`ENV_FILE_HOST=<absolute path to .env.dev>` so the enabler applies the same files and
reads the same variables the stack runs with (see `env.dev.example`; `make dev-env` writes
both).

How it works:

- **`bitcoind`** provides chain data and broadcasts transactions. It needs no host ports.
- **`bdk-wallet`** is a light-wallet sidecar (BDK, BIP84) that holds the BTC keys and signs
  transactions locally. The web GUI talks to it over the internal Docker network.
- The wallet seed is generated in the web UI and **shown exactly once** - back it up when prompted.
- All BTC API routes require a logged-in session; the sidecar is not reachable from outside.

**Requirements and warnings**

- Mainnet chain data is roughly **700 GB** with the default `txindex=1`. The first sync can
  take days. Use `BITCOIN_NETWORK=testnet` (or `regtest`) to try it out cheaply.
- The BTC wallet is a **hot wallet** - keep only spending amounts on it.
- The Bitcoin sidecar uses `BITCOIN_WALLET_SEED_KEY` to protect its on-disk seed.
  New installations generate this key. On an existing or manual installation
  with no key set, generate a 64-character hex value (`openssl rand -hex 32`),
  add it to the protected `.env`, and recreate `bdk-wallet` with the updated
  Compose file. The sidecar upgrades existing seed storage after it opens the
  wallet successfully. Confirm the upgrade in the sidecar log and check that
  the wallet opens after a restart. Existing wallets remain usable until the key
  is configured; new wallets require it.
  Keep an independent mnemonic backup and a secure copy of the key, separate
  from the wallet-data backup. Do not regenerate an existing key. The upgrade
  does not change old backups or snapshots, and an older sidecar cannot open
  the upgraded seed file.
- **Storage modes** - `./init.sh` asks; the default is pruned:
  - **Full** (`BITCOIN_PRUNE=0`, `BITCOIN_TXINDEX=1`, ~700 GB): complete history - restoring
    any old seed rescans everything.
  - **Pruned** (`BITCOIN_PRUNE=550`, `BITCOIN_TXINDEX=0`, ~15–25 GB): keeps only recent
    blocks. Wallets created from now work normally (balance, receive, send); **restoring an
    old seed is refused** - a pruned node cannot rescan history it no longer stores, and a
    partial scan would silently miss coins. Switching back to full requires a full resync.
- Bitcoin Core is pinned to **25.x**: the BDK rpc backend cannot parse the `warnings`
  format used by Core 26+. Override only if you know what you are doing (`BITCOIND_IMAGE`).

---

## Useful commands

```bash
# Start everything
make up                        # or: docker compose up -d

# Stop everything
make down                      # or: docker compose --profile indexer down --remove-orphans

# Watch logs
docker compose logs -f
docker compose logs -f wallet-rpc-daemon

# Interactive wallet CLI (connects to the running daemon)
make wallet-cli                # or: docker compose --profile wallet_cli run --rm wallet-cli

# Restart after changing .env
docker compose restart

# Pull latest images
docker compose pull && docker compose up -d
```

---

## Web GUI pages

| Page | URL | Description |
|---|---|---|
| Dashboard | `/` | Balance, sync status, staking state |
| Balances | `/balances` | Detailed balance breakdown |
| Management | `/management` | Wallet management overview |
| → Addresses | `/management/addresses` | List and generate receive addresses |
| → Transactions | `/management/transactions` | Transaction history |
| → UTXOs | `/management/utxos` | UTXO list |
| → Wallet | `/management/wallet` | Wallet settings and info |
| Send | `/send` | Send ML to an address |
| Staking | `/staking` | Staking status and instructions |
| Token Management | `/token-management` | Issue and manage tokens - **requires indexer** |
| Trading | `/trading` | DEX trading - **requires indexer** |
| Bitcoin | `/bitcoin` | BTC balance, receive and send - **requires bitcoin profile** |
| Wallet setup | `/setup` | Create or open a wallet |

> **Token Management** and **Trading** are hidden when `INDEXER_ENABLED=false` in `.env`.

---

## Development

The quickest loop is `make dev`: it boots the full stack (node + wallet prod images, indexer
profile) with the web-gui source mounted for hot reload at <http://localhost:4321>.

On first use it generates `.env.dev` automatically: fixed development credentials (`dev` / `dev`
etc., from `env.dev.example`), your host UID/GID, and a fresh random `SESSION_SECRET`. The dev
stack binds the web UI to `127.0.0.1` and publishes no daemon ports, so those fixed credentials
are local-only by design - they are never valid for a real deployment (use `./init.sh`, which
generates random secrets, for that). Delete `.env.dev` to re-roll the secret.

> The daemon images (`ghcr.io/mintlayer/web-gui/node-daemon`, `wallet-rpc-daemon`,
> `api-blockchain-scanner-daemon`, `api-web-server`) are private. Pull them after
> `docker login ghcr.io` (a GitHub PAT with `read:packages`), or build them locally with
> `./build-core-images.sh` and run `make dev-local` instead.

To run the Astro app directly against a running daemon, use Node 22.23.4 or newer. The dev
server listens on loopback by default; keep it off untrusted networks.

```bash
cd app
npm install

export WALLET_RPC_URL=http://localhost:3034
export WALLET_RPC_USERNAME=wallet_user
export WALLET_RPC_PASSWORD=your_password

npm run dev
# → http://localhost:4321
```

To expose the wallet RPC port to the host, uncomment the `ports` block for `wallet-rpc-daemon` in `docker-compose.yml`.

---

Bridge and NFT media use the local IPFS gateway by default. Setting
`PUBLIC_REMOTE_TOKEN_MEDIA=true` **at build time** also allows automatic HTTPS
requests to token issuers, which can reveal the viewer’s IP address.

### Approving a Compose upgrade

Before using **Upgrade** in Settings, run `bash tools/approve-release.sh vX.Y.Z` on the Compose host with the intended tag. This requires a recent GitHub CLI. It verifies the release image list against the repository, build workflow and tag, and saves it in `approved-releases/`. The web UI cannot approve an image. Older releases without this attestation require a manual upgrade. The enabler uses immutable digests and records the running image for rollback; custom image repositories require host-managed upgrades.

### Bitcoin migration for existing Compose installations

Upgrade the GUI, BDK sidecar, Compose file and feature enabler together. Back up the entire Bitcoin wallet directory **and its existing `.env` storage key** before changing the deployment. Do not initialize a new key over an existing wallet. The GUI and signing sidecar need matching numeric UIDs and share only the `bitcoin-signing` socket volume, not the wallet data directory. Both images must support `BITCOIN_WALLET_SOCKET`; mixing old and new images can make the wallet unavailable. Restart the enabler after changing its script.

New installs create independent `BTC_EXPLORER_PASSWORD`, `BTC_EXPLORER_SALT` and `BTC_EXPLORER_HASH` values. On an existing installation, use Bitcoin Core's `rpcauth.py` for user `nexus_explorer` and put its separate password, salt and HMAC in these three settings. Never copy the wallet RPC credentials into the explorer. Recreate Core and the explorer after updating the settings. With no explorer credentials the explorer cannot connect.

## Optional: MCP server (AI assistants)

The image ships a [Model Context Protocol](https://modelcontextprotocol.io) server
(`app/scripts/mcp-server.mjs`, stdio) that exposes your wallet to AI assistants
such as Claude Desktop or Cursor.

**Enable it** in the web GUI: *Management → Settings → MCP Server*. Three tiers:

| Tier | Grants | Requires |
| ---- | ------ | -------- |
| read | balances, addresses, transactions, UTXOs, staking and order overviews | Enabled |
| actions | new address, start/stop staking, abandon transaction | Allow wallet actions |
| spend | send coins, sweep, token issuance/management, order trading | Allow fund-moving operations |

Granting the actions or spend tiers requires 2FA to be configured and a valid
authenticator code. Permissions are re-read from the prefs database on every
tool call, so changes apply immediately. Secret operations (seed phrase,
private-key unlock) are never available through MCP. A per-transaction send cap
can be set with the `mcp.max_send_amount` pref (decimal ML string, up to 11 decimal places).
With a positive cap, only ML sends that can be checked against the limit are allowed
in the spend tier. Sweeps, token operations and trading are disabled under this policy.

**Client configuration** (shown in the settings panel):

```json
{
  "mcpServers": {
    "mintlayer-wallet": {
      "command": "docker",
      "args": ["compose", "-f", "/path/to/mintlayer-web-gui/docker-compose.yml",
               "run", "--rm", "-T", "--no-deps",
               "web-gui", "node", "scripts/mcp-server.mjs"]
    }
  }
}
```

Tests: `cd app && npx vitest run scripts/mcp-server.test.mjs scripts/mcp-permissions.test.mjs`.

## Credential recovery

### Change password (you know the current one)

Go to **Settings → Change password** (`/management/settings`) while logged in.

### Reset password (locked out)

Run the password reset helper script (asks whether to reset the **Local** desktop app or **Docker** stack, writes a new PBKDF2-SHA512 hash, and signs out all existing sessions):

```bash
# Prompts for Local vs Docker (or pass --local / --docker / --db <path>)
./tools/reset-password.sh
```

### Reset TOTP 2FA (lost authenticator)

Run the TOTP reset helper script (asks whether to reset the **Local** desktop app or **Docker** stack, generates a new secret, renders a scannable terminal QR code, verifies one 6-digit code before saving, and signs out all existing sessions):

```bash
# Prompts for Local vs Docker (or pass --local / --docker / --db <path>)
./tools/reset-totp.sh
```

You can also invoke `update-totp.mjs` directly inside a running Docker container:

```bash
docker compose exec web-gui node --disable-warning=ExperimentalWarning scripts/update-totp.mjs
```

---

## Security

- Security policy and vulnerability reporting: see [SECURITY.md](SECURITY.md). Bug bounty rewards apply only to `mintlayer-core` - this repository is out of bounty scope; critical issues in this component go to security@mintlayer.org (PGP key linked there).
- Run `./init.sh` or set strong passwords in `.env` before exposing this to any network.
- Wallet RPC credentials are never sent to the browser - all calls are proxied server-side by the Astro app.
- Only a fixed allowlist of RPC methods is callable through the `/api/rpc` endpoint.
- The wallet RPC (3034) and node RPC (3030) ports are not exposed to the host by default.
- The optional Tailscale sidecar (profile: `tailscale`) serves only the web UI over your tailnet - RPC ports stay on the internal compose network, and Funnel (public URLs) is not shipped.
