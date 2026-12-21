# Mintlayer Nexus — Desktop App (Tauri v2)

Native cross-platform desktop distribution of **Mintlayer Nexus** for **Linux**, **macOS**, and **Windows**. Runs the exact same full Mintlayer node (`node-daemon`), headless wallet (`wallet-rpc-daemon`), optional local blockchain indexer, and Astro SSR interface as the Docker Compose stack—without requiring Docker.

## Sovereignty Principles

- **100% Local Execution:** All services (`node-daemon`, `wallet-rpc-daemon`, Astro SSR server, and the optional embedded PostgreSQL + `api-blockchain-scanner-daemon` + `api-web-server`) bind strictly to `127.0.0.1` on dynamic/non-conflicting loopback ports (`13030`/`13034`/`14321`/`13000`/`15432`).
- **Zero External APIs:** Never falls back to `api-server.mintlayer.org`. Release builds compile with `--features bundled-postgres` (`postgresql_embedded`), embedding a portable unprivileged PostgreSQL runtime directly inside the installer so enabling the Local Indexer requires zero system setup and zero third-party downloads.
- **Minimize to System Tray:** Closing the window hides it to the OS system tray so blockchain syncing, staking, and optional Telegram notifications continue uninterrupted. Select **Quit Node & Exit** from the tray menu for a clean multi-daemon shutdown.
- **Side-by-Side Safe:** Default desktop ports do not collide with the Docker Compose ports (`3030`/`3034`/`4321`/`3000`/`5432`), and occupied ports automatically roll over to free loopback ports.

## OS Data Directories

| OS | Default App Data Root (`ML_DESKTOP_DATA_DIR` overrides) |
| --- | --- |
| **Linux** | `~/.local/share/org.mintlayer.nexus/` |
| **macOS** | `~/Library/Application Support/org.mintlayer.nexus/` |
| **Windows** | `%APPDATA%\org.mintlayer.nexus\` |

Subdirectories created automatically:
- `config.json` (`0600` on Unix) — per-install CSPRNG `SESSION_SECRET`, RPC passwords, active network, and port assignments
- `data/` — `mintlayer-mainnet.wallet`, `mintlayer-testnet.wallet`, `uploads/`, and `chain-mainnet/` / `chain-testnet/`. The legacy `mintlayer.wallet` is left untouched. Select its original network and use Setup → Upload with a backup copy.
- `prefs/mintlayer_prefs.sqlite` — UI login hash, TOTP secret, passkeys, MCP permissions
- `plugins/` — installed `.tgz` plugins
- `postgres/` — portable PostgreSQL runtime & persistent database when Local Indexer is enabled
- `logs/` — rotated daemon & SSR logs (`node-daemon.log`, `wallet-rpc-daemon.log`, `astro-web.log`, `api-*.log`)

## Local Development & Building

From the repository root:

```bash
# Run Rust unit tests for config, port allocation, and indexer request queue
make desktop-test

# Launch the Tauri desktop app locally (uses ../mintlayer-core/target/release if present)
make desktop-dev ML_CORE_DIR=/path/to/mintlayer-core

# Build production OS installers (.deb/.rpm/.AppImage, .dmg/.app, .msi/-setup.exe)
# Requires `cargo install tauri-cli --version "^2.0.0"`
make desktop-build ML_CORE_DIR=/path/to/mintlayer-core
```
