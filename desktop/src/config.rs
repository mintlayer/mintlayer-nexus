use anyhow::{Context, Result};
use rand::{distributions::Alphanumeric, Rng};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MlNetwork {
    Mainnet,
    Testnet,
}

impl MlNetwork {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mainnet => "mainnet",
            Self::Testnet => "testnet",
        }
    }
}

/// Persistent desktop configuration stored in `<AppData>/config.json` (mode `0600` on Unix).
///
/// Default loopback ports start in the `13xxx–15xxx` range so a desktop user or developer
/// can run the Desktop app alongside an existing Docker Compose stack (`3030`/`3034`/`4321`)
/// without port collisions. If a configured port is occupied at boot, the supervisor
/// automatically selects a free loopback port on `127.0.0.1`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopConfig {
    pub network: MlNetwork,
    pub session_secret: String,
    pub node_rpc_username: String,
    pub node_rpc_password: String,
    pub wallet_rpc_username: String,
    pub wallet_rpc_password: String,
    pub postgres_user: String,
    pub postgres_password: String,
    pub postgres_db: String,
    pub indexer_enabled: bool,
    pub node_rpc_port: u16,
    pub wallet_rpc_port: u16,
    pub web_gui_port: u16,
    pub indexer_api_port: u16,
    pub postgres_port: u16,
    #[serde(default)]
    pub bitcoin_enabled: bool,
    #[serde(default = "default_bitcoin_network")]
    pub bitcoin_network: String,
    #[serde(default = "default_true")]
    pub bitcoin_pruned: bool,
    #[serde(default = "default_bitcoin_rpc_username")]
    pub bitcoin_rpc_username: String,
    #[serde(default)]
    pub bitcoin_rpc_password: String,
    #[serde(default = "default_bitcoin_wallet_http_username")]
    pub bitcoin_wallet_http_username: String,
    #[serde(default)]
    pub bitcoin_wallet_http_password: String,
    #[serde(default)]
    pub bitcoin_wallet_seed_key: String,
    #[serde(default = "default_bitcoin_rpc_port")]
    pub bitcoin_rpc_port: u16,
    #[serde(default = "default_bitcoin_p2p_port")]
    pub bitcoin_p2p_port: u16,
    #[serde(default = "default_bitcoin_wallet_port")]
    pub bitcoin_wallet_port: u16,
    /// Keeps CPU & network awake (while allowing display sleep) so PoS staking and chain sync
    /// do not stall when the desktop is left idle overnight.
    #[serde(default = "default_true")]
    pub prevent_sleep: bool,
}

fn default_true() -> bool {
    true
}
fn default_bitcoin_network() -> String {
    "mainnet".to_string()
}
fn default_bitcoin_rpc_username() -> String {
    "bitcoin_user".to_string()
}
fn default_bitcoin_wallet_http_username() -> String {
    "bdk_user".to_string()
}
fn default_bitcoin_rpc_port() -> u16 {
    18332
}
fn default_bitcoin_p2p_port() -> u16 {
    18333
}
fn default_bitcoin_wallet_port() -> u16 {
    18080
}

impl DesktopConfig {
    pub fn generate_default() -> Self {
        Self {
            network: MlNetwork::Mainnet,
            session_secret: random_hex(32), // 64 hex chars (>= 32 requirement in auth.ts)
            node_rpc_username: "node_user".to_string(),
            node_rpc_password: random_alnum(32),
            wallet_rpc_username: "wallet_user".to_string(),
            wallet_rpc_password: random_alnum(32),
            // Must match `postgresql_embedded::BOOTSTRAP_SUPERUSER` ("postgres"), which
            // `initdb` and `PostgreSQL::database_exists` / `create_database` hardcode.
            postgres_user: "postgres".to_string(),
            postgres_password: random_alnum(32),
            postgres_db: "mintlayer".to_string(),
            indexer_enabled: false,
            node_rpc_port: 13030,
            wallet_rpc_port: 13034,
            web_gui_port: 14321,
            indexer_api_port: 13000,
            postgres_port: 15432,
            bitcoin_enabled: false,
            bitcoin_network: default_bitcoin_network(),
            bitcoin_pruned: true,
            bitcoin_rpc_username: default_bitcoin_rpc_username(),
            bitcoin_rpc_password: random_alnum(32),
            bitcoin_wallet_http_username: default_bitcoin_wallet_http_username(),
            bitcoin_wallet_http_password: random_alnum(32),
            bitcoin_wallet_seed_key: random_hex(32), // 64 hex chars for BITCOIN_WALLET_SEED_KEY
            bitcoin_rpc_port: default_bitcoin_rpc_port(),
            bitcoin_p2p_port: default_bitcoin_p2p_port(),
            bitcoin_wallet_port: default_bitcoin_wallet_port(),
            prevent_sleep: true,
        }
    }

    pub fn load_or_create(app_data_dir: &Path) -> Result<Self> {
        fs::create_dir_all(app_data_dir)
            .with_context(|| format!("failed to create app data dir {}", app_data_dir.display()))?;
        let path = Self::config_path(app_data_dir);
        if path.exists() {
            let raw = fs::read_to_string(&path)
                .with_context(|| format!("failed to read {}", path.display()))?;
            let mut cfg: Self = serde_json::from_str(&raw)
                .with_context(|| format!("failed to parse {}", path.display()))?;
            // Backfill newly introduced Bitcoin credentials when upgrading an older config.json
            let mut migrated = false;
            if cfg.bitcoin_rpc_password.is_empty() {
                cfg.bitcoin_rpc_password = random_alnum(32);
                migrated = true;
            }
            if cfg.bitcoin_wallet_http_password.is_empty() {
                cfg.bitcoin_wallet_http_password = random_alnum(32);
                migrated = true;
            }
            if cfg.bitcoin_wallet_seed_key.len() != 64 {
                cfg.bitcoin_wallet_seed_key = random_hex(32);
                migrated = true;
            }
            if cfg.bitcoin_network.is_empty() {
                cfg.bitcoin_network = cfg.network.as_str().to_string();
                migrated = true;
            }
            if cfg.postgres_user.is_empty() || cfg.postgres_user == "mintlayer" {
                cfg.postgres_user = "postgres".to_string();
                migrated = true;
            }
            if migrated {
                cfg.save(app_data_dir)?;
            }
            return Ok(cfg);
        }

        let cfg = Self::generate_default();
        cfg.save(app_data_dir)?;
        Ok(cfg)
    }

    pub fn save(&self, app_data_dir: &Path) -> Result<()> {
        fs::create_dir_all(app_data_dir)?;
        let path = Self::config_path(app_data_dir);
        let tmp_path = app_data_dir.join(".config.json.tmp");
        let payload = serde_json::to_string_pretty(self)?;

        write_private_file(&tmp_path, payload.as_bytes())?;
        fs::rename(&tmp_path, &path)
            .with_context(|| format!("failed to atomically replace {}", path.display()))?;
        Ok(())
    }

    pub fn config_path(app_data_dir: &Path) -> PathBuf {
        app_data_dir.join("config.json")
    }

    /// Ensure every service port is available on `127.0.0.1`, reassigning occupied ports
    /// without colliding with sibling services.
    pub fn resolve_runtime_ports(&mut self) -> Result<()> {
        let mut reserved = Vec::with_capacity(8);
        self.node_rpc_port = pick_available_loopback_port(self.node_rpc_port, &reserved)?;
        reserved.push(self.node_rpc_port);

        self.wallet_rpc_port = pick_available_loopback_port(self.wallet_rpc_port, &reserved)?;
        reserved.push(self.wallet_rpc_port);

        self.web_gui_port = pick_available_loopback_port(self.web_gui_port, &reserved)?;
        reserved.push(self.web_gui_port);

        self.indexer_api_port = pick_available_loopback_port(self.indexer_api_port, &reserved)?;
        reserved.push(self.indexer_api_port);

        self.postgres_port = pick_available_loopback_port(self.postgres_port, &reserved)?;
        reserved.push(self.postgres_port);

        self.bitcoin_rpc_port = pick_available_loopback_port(self.bitcoin_rpc_port, &reserved)?;
        reserved.push(self.bitcoin_rpc_port);

        self.bitcoin_p2p_port = pick_available_loopback_port(self.bitcoin_p2p_port, &reserved)?;
        reserved.push(self.bitcoin_p2p_port);

        self.bitcoin_wallet_port =
            pick_available_loopback_port(self.bitcoin_wallet_port, &reserved)?;
        Ok(())
    }
}

/// Directory layout under `<AppData>` used by all desktop child processes.
#[derive(Debug, Clone)]
pub struct AppLayout {
    pub root: PathBuf,
    pub data_dir: PathBuf,
    pub uploads_dir: PathBuf,
    pub prefs_db_path: PathBuf,
    pub plugins_dir: PathBuf,
    pub requests_dir: PathBuf,
    pub postgres_dir: PathBuf,
    pub bitcoin_data_dir: PathBuf,
    pub bitcoin_wallet_data_dir: PathBuf,
    pub logs_dir: PathBuf,
}

impl AppLayout {
    pub fn prepare(root: PathBuf) -> Result<Self> {
        let data_dir = root.join("data");
        let uploads_dir = data_dir.join("uploads");
        let prefs_dir = root.join("prefs");
        let prefs_db_path = prefs_dir.join("mintlayer_prefs.sqlite");
        let plugins_dir = root.join("plugins");
        let requests_dir = root.join("requests");
        let postgres_dir = root.join("postgres");
        let bitcoin_data_dir = root.join("bitcoin-data");
        let bitcoin_wallet_data_dir = root.join("bitcoin-wallet-data");
        let logs_dir = root.join("logs");

        for dir in [
            &root,
            &data_dir,
            &uploads_dir,
            &prefs_dir,
            &plugins_dir,
            &requests_dir,
            &postgres_dir,
            &bitcoin_data_dir,
            &bitcoin_wallet_data_dir,
            &logs_dir,
        ] {
            fs::create_dir_all(dir)
                .with_context(|| format!("failed to create directory {}", dir.display()))?;
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                fs::set_permissions(&bitcoin_wallet_data_dir, fs::Permissions::from_mode(0o700));
            // Protect existing databases and SQLite side files before starting Node.
            fs::set_permissions(&prefs_dir, fs::Permissions::from_mode(0o700))?;
            for suffix in ["", "-wal", "-shm", "-journal"] {
                let file = prefs_dir.join(format!("mintlayer_prefs.sqlite{suffix}"));
                if file.try_exists()? {
                    anyhow::ensure!(
                        file.symlink_metadata()?.is_file(),
                        "invalid preferences file"
                    );
                    fs::set_permissions(file, fs::Permissions::from_mode(0o600))?;
                }
            }
        }

        Ok(Self {
            root,
            data_dir,
            uploads_dir,
            prefs_db_path,
            plugins_dir,
            requests_dir,
            postgres_dir,
            bitcoin_data_dir,
            bitcoin_wallet_data_dir,
            logs_dir,
        })
    }

    pub fn chain_datadir(&self, network: MlNetwork) -> Result<PathBuf> {
        let dir = self.data_dir.join(format!("chain-{}", network.as_str()));
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }
}

fn random_alnum(len: usize) -> String {
    rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(len)
        .map(char::from)
        .collect()
}

pub(crate) fn random_hex(num_bytes: usize) -> String {
    let mut bytes = vec![0u8; num_bytes];
    rand::thread_rng().fill(&mut bytes[..]);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn pick_available_loopback_port(preferred: u16, reserved: &[u16]) -> Result<u16> {
    if preferred > 0
        && !reserved.contains(&preferred)
        && TcpListener::bind(("127.0.0.1", preferred)).is_ok()
    {
        return Ok(preferred);
    }
    for _ in 0..16 {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .context("failed to bind ephemeral loopback port on 127.0.0.1")?;
        let port = listener.local_addr()?.port();
        drop(listener);
        if !reserved.contains(&port) {
            return Ok(port);
        }
    }
    anyhow::bail!("could not allocate distinct loopback port on 127.0.0.1")
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(path)
        .with_context(|| format!("failed to open {} for writing", path.display()))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_and_persists_secrets() {
        let tmp = std::env::temp_dir().join(format!("ml-nexus-cfg-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);

        let cfg1 = DesktopConfig::load_or_create(&tmp).expect("create config");
        assert_eq!(cfg1.session_secret.len(), 64);
        assert_eq!(cfg1.node_rpc_password.len(), 32);
        assert_eq!(cfg1.wallet_rpc_password.len(), 32);
        assert_eq!(cfg1.postgres_user, "postgres");
        assert_eq!(cfg1.network, MlNetwork::Mainnet);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(DesktopConfig::config_path(&tmp))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let cfg2 = DesktopConfig::load_or_create(&tmp).expect("reload config");
        assert_eq!(cfg1.session_secret, cfg2.session_secret);
        assert_eq!(cfg1.wallet_rpc_password, cfg2.wallet_rpc_password);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn restricts_existing_preferences_and_side_files() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("nexus-prefs-{}", random_alnum(16)));
        let prefs = root.join("prefs");
        fs::create_dir_all(&prefs).unwrap();
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let file = prefs.join(format!("mintlayer_prefs.sqlite{suffix}"));
            fs::write(&file, b"test").unwrap();
            fs::set_permissions(file, fs::Permissions::from_mode(0o644)).unwrap();
        }
        AppLayout::prepare(root.clone()).unwrap();
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&prefs), 0o700);
        for entry in fs::read_dir(&prefs).unwrap() {
            assert_eq!(mode(&entry.unwrap().path()), 0o600);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reassigns_occupied_loopback_port() {
        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let busy_port = occupied.local_addr().unwrap().port();

        let mut cfg = DesktopConfig::generate_default();
        cfg.web_gui_port = busy_port;
        cfg.resolve_runtime_ports().unwrap();

        assert_ne!(cfg.web_gui_port, busy_port);
        drop(occupied);
    }
}
