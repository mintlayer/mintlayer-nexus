use crate::config::{AppLayout, DesktopConfig};
use crate::supervisor::{
    open_log_stdio, stop_child_with_timeout, wait_for_tcp_port, RuntimeBinaries,
};
use anyhow::{Context, Result};
use std::fs;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tracing::info;

#[cfg(windows)]
fn apply_no_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn apply_no_window(_cmd: &mut Command) {}

/// Maps `BITCOIN_NETWORK` (`"mainnet" | "testnet" | "regtest"`) to Bitcoin Core's `-chain` flag.
pub fn bitcoin_core_chain_arg(bitcoin_network: &str) -> Result<&'static str> {
    match bitcoin_network {
        "mainnet" => Ok("main"),
        "testnet" => Ok("test"),
        "regtest" => Ok("regtest"),
        other => anyhow::bail!(
            "unsupported Bitcoin network '{other}' (expected mainnet, testnet, or regtest)"
        ),
    }
}

/// Supervises the self-contained local Bitcoin stack:
/// 1. `bitcoind` (Bitcoin Core 25.x, RPC bound strictly to `127.0.0.1:<bitcoin_rpc_port>`)
/// 2. `bdk-wallet` (BIP84 HTTP wallet sidecar bound strictly to `127.0.0.1:<bitcoin_wallet_port>`)
///
/// Never contacts any third-party Bitcoin wallet API — all chain data and transaction
/// broadcasts flow exclusively through the user's own local `bitcoind`.
pub struct BitcoinSupervisor {
    layout: AppLayout,
    binaries: RuntimeBinaries,
    bitcoind: Option<Child>,
    bdk_wallet: Option<Child>,
}

impl BitcoinSupervisor {
    pub fn new(layout: AppLayout, binaries: RuntimeBinaries) -> Self {
        Self {
            layout,
            binaries,
            bitcoind: None,
            bdk_wallet: None,
        }
    }

    pub async fn start(&mut self, cfg: &DesktopConfig) -> Result<()> {
        self.stop();

        let core_chain = bitcoin_core_chain_arg(&cfg.bitcoin_network)?;
        fs::create_dir_all(&self.layout.bitcoin_data_dir)?;

        let wallet_net_dir = self
            .layout
            .bitcoin_wallet_data_dir
            .join(&cfg.bitcoin_network);
        fs::create_dir_all(&wallet_net_dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&wallet_net_dir, fs::Permissions::from_mode(0o700));
        }

        self.start_bitcoind(cfg, core_chain)?;
        self.start_bdk_wallet(cfg, &wallet_net_dir)?;

        // Trap immediate startup failures (e.g. dev stub binaries or missing bitcoind)
        tokio::time::sleep(Duration::from_millis(400)).await;
        if let Some(child) = self.bitcoind.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                self.stop();
                anyhow::bail!(
                    "bitcoind exited immediately ({status}) - ensure a real Bitcoin Core 25 binary is staged (check logs/bitcoind.log)"
                );
            }
        }
        if let Some(child) = self.bdk_wallet.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                self.stop();
                anyhow::bail!(
                    "bdk-wallet exited immediately ({status}) - check logs/bdk-wallet.log"
                );
            }
        }

        wait_for_tcp_port(cfg.bitcoin_wallet_port, Duration::from_secs(15));
        Ok(())
    }

    fn start_bitcoind(&mut self, cfg: &DesktopConfig, core_chain: &str) -> Result<()> {
        let (stdout, stderr) = open_log_stdio(&self.layout.logs_dir, "bitcoind")?;
        let rpc_bind = format!("127.0.0.1:{}", cfg.bitcoin_rpc_port);
        let (prune_arg, txindex_arg) = if cfg.bitcoin_pruned {
            ("-prune=550", "-txindex=0")
        } else {
            ("-prune=0", "-txindex=1")
        };
        let chain_dir = core_chain_dir(&self.layout.bitcoin_data_dir, core_chain);
        let needs_reindex = should_reindex_on_unprune(&chain_dir, cfg.bitcoin_pruned);

        let mut cmd = Command::new(&self.binaries.bitcoind);
        apply_no_window(&mut cmd);
        cmd.arg(format!(
            "-datadir={}",
            self.layout.bitcoin_data_dir.display()
        ))
        .arg("-printtoconsole=1")
        .arg("-server=1")
        .arg(format!("-chain={core_chain}"))
        .arg(format!("-port={}", cfg.bitcoin_p2p_port))
        .arg(format!("-rpcbind={rpc_bind}"))
        .arg("-rpcallowip=127.0.0.1")
        .arg(format!("-rpcport={}", cfg.bitcoin_rpc_port))
        .arg(format!("-rpcuser={}", cfg.bitcoin_rpc_username))
        .arg(format!("-rpcpassword={}", cfg.bitcoin_rpc_password))
        .arg(txindex_arg)
        .arg(prune_arg)
        .arg("-fallbackfee=0.0002");
        if needs_reindex {
            info!(
                "switching existing Bitcoin datadir from pruned to full archival mode (-reindex)"
            );
            cmd.arg("-reindex");
        }
        cmd.stdin(Stdio::null()).stdout(stdout).stderr(stderr);

        info!(
            "starting local bitcoind ({}, pruned={}, reindex={}) on RPC {}",
            cfg.bitcoin_network, cfg.bitcoin_pruned, needs_reindex, rpc_bind
        );
        let child = cmd.spawn().with_context(|| {
            format!(
                "failed to spawn bitcoind ({:?}) - ensure Bitcoin Core 25 is staged",
                self.binaries.bitcoind
            )
        })?;
        record_prune_mode(&chain_dir, cfg.bitcoin_pruned);
        self.bitcoind = Some(child);
        Ok(())
    }

    fn start_bdk_wallet(
        &mut self,
        cfg: &DesktopConfig,
        wallet_data_dir: &std::path::Path,
    ) -> Result<()> {
        let (stdout, stderr) = open_log_stdio(&self.layout.logs_dir, "bdk-wallet")?;
        let bind_addr = format!("127.0.0.1:{}", cfg.bitcoin_wallet_port);
        let rpc_url = format!("http://127.0.0.1:{}", cfg.bitcoin_rpc_port);

        let mut cmd = Command::new(&self.binaries.bdk_wallet);
        apply_no_window(&mut cmd);
        cmd.current_dir(wallet_data_dir)
            .env("RUST_LOG", "info")
            .env("BIND_ADDR", &bind_addr)
            .env("DATA_DIR", wallet_data_dir)
            .env("BITCOIN_NETWORK", &cfg.bitcoin_network)
            .env("BITCOIN_RPC_URL", &rpc_url)
            .env("BITCOIN_RPC_USERNAME", &cfg.bitcoin_rpc_username)
            .env("BITCOIN_RPC_PASSWORD", &cfg.bitcoin_rpc_password)
            .env("WALLET_HTTP_USERNAME", &cfg.bitcoin_wallet_http_username)
            .env("WALLET_HTTP_PASSWORD", &cfg.bitcoin_wallet_http_password)
            .env("BITCOIN_WALLET_SEED_KEY", &cfg.bitcoin_wallet_seed_key)
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr);

        info!("starting local bdk-wallet on {bind_addr}");
        let child = cmd.spawn().with_context(|| {
            format!(
                "failed to spawn bdk-wallet ({:?})",
                self.binaries.bdk_wallet
            )
        })?;
        self.bdk_wallet = Some(child);
        Ok(())
    }

    pub fn stop(&mut self) {
        stop_child_with_timeout(&mut self.bdk_wallet, "bdk-wallet", Duration::from_secs(8));
        // bitcoind flushes LevelDB UTXO chainstate on SIGTERM; give it 20s before SIGKILL.
        stop_child_with_timeout(&mut self.bitcoind, "bitcoind", Duration::from_secs(20));
    }

    /// The BDK directory contains recovery material, not just a cache.
    pub fn purge_data(&mut self) -> Result<()> {
        self.stop();
        clear_chain_data(&self.layout.bitcoin_data_dir)
    }
}

fn clear_chain_data(root: &Path) -> Result<()> {
    for network in ["", "testnet3", "regtest", "signet", "testnet4"] {
        let dir = if network.is_empty() {
            root.to_owned()
        } else {
            root.join(network)
        };
        if !dir.try_exists()? {
            continue;
        }
        anyhow::ensure!(
            dir.symlink_metadata()?.is_dir(),
            "invalid Bitcoin data directory"
        );
        for name in ["blocks", "chainstate", "indexes"] {
            let path = dir.join(name);
            if path.try_exists()? {
                anyhow::ensure!(
                    path.symlink_metadata()?.is_dir(),
                    "invalid Bitcoin chain directory"
                );
                fs::remove_dir_all(&path)
                    .with_context(|| format!("failed to clear {}", path.display()))?;
            }
        }
    }
    Ok(())
}

// The legacy root marker could refer to any network. Do not rely on it.
const PRUNE_MODE_MARKER: &str = ".nexus-chain-mode";

fn core_chain_dir(root: &Path, chain: &str) -> std::path::PathBuf {
    root.join(match chain {
        "main" => "",
        "test" => "testnet3",
        other => other,
    })
}

/// Bitcoin Core refuses to boot with `-prune=0 -txindex=1` on a datadir that previously
/// ran in pruned mode (`-prune=550 -txindex=0`) unless `-reindex` is passed once to
/// rebuild `blocks/index` and `indexes/txindex` from genesis.
pub fn should_reindex_on_unprune(bitcoin_data_dir: &Path, bitcoin_pruned: bool) -> bool {
    if bitcoin_pruned {
        return false;
    }
    let marker = bitcoin_data_dir.join(PRUNE_MODE_MARKER);
    bitcoin_data_dir.join("blocks").is_dir()
        && fs::read_to_string(marker).ok().as_deref().map(str::trim) != Some("full")
}

fn record_prune_mode(bitcoin_data_dir: &Path, bitcoin_pruned: bool) {
    let mode = if bitcoin_pruned { "pruned" } else { "full" };
    let _ = fs::write(bitcoin_data_dir.join(PRUNE_MODE_MARKER), mode);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_bitcoin_networks_to_core_chain_flags() {
        assert_eq!(bitcoin_core_chain_arg("mainnet").unwrap(), "main");
        assert_eq!(bitcoin_core_chain_arg("testnet").unwrap(), "test");
        assert_eq!(bitcoin_core_chain_arg("regtest").unwrap(), "regtest");
        assert!(bitcoin_core_chain_arg("signet").is_err());
        assert!(bitcoin_core_chain_arg("unknown").is_err());
    }

    #[test]
    fn triggers_reindex_only_when_switching_existing_pruned_datadir_to_full() {
        let dir = std::env::temp_dir().join(format!("ml-nexus-btc-prune-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Fresh empty datadir starting in full mode -> no reindex needed
        assert!(!should_reindex_on_unprune(&dir, false));

        // Simulate existing pruned chain data
        fs::create_dir_all(dir.join("blocks")).unwrap();
        record_prune_mode(&dir, true);
        let testnet = core_chain_dir(&dir, "test");
        fs::create_dir_all(testnet.join("blocks")).unwrap();
        record_prune_mode(&testnet, false);
        assert!(!should_reindex_on_unprune(&testnet, false));
        assert!(should_reindex_on_unprune(
            &core_chain_dir(&dir, "main"),
            false
        ));
        assert!(!should_reindex_on_unprune(&dir, true));

        // Transitioning pruned -> full triggers one-shot -reindex, then records "full"
        assert!(should_reindex_on_unprune(&dir, false));
        record_prune_mode(&dir, false);
        assert!(!should_reindex_on_unprune(&dir, false));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_preserves_wallets_and_unknown_data_on_all_networks() {
        let dir = std::env::temp_dir().join(format!("ml-nexus-btc-purge-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("blocks").join("index")).unwrap();
        fs::write(dir.join("blocks").join("blk00000.dat"), b"mock-blocks").unwrap();
        fs::write(dir.join(".nexus-prune-mode"), b"pruned").unwrap();

        fs::create_dir_all(dir.join("testnet3/chainstate")).unwrap();
        fs::create_dir_all(dir.join("wallets")).unwrap();
        fs::write(dir.join("wallets/wallet.dat"), b"wallet").unwrap();
        fs::write(dir.join("seed.json"), b"sentinel").unwrap();
        clear_chain_data(&dir).unwrap();
        assert!(!dir.join("blocks").exists());
        assert!(!dir.join("testnet3/chainstate").exists());
        assert_eq!(fs::read(dir.join("seed.json")).unwrap(), b"sentinel");
        assert_eq!(fs::read(dir.join("wallets/wallet.dat")).unwrap(), b"wallet");
        assert!(dir.join(".nexus-prune-mode").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
