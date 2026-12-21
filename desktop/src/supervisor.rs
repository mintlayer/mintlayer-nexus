use crate::bitcoin::BitcoinSupervisor;
use crate::config::{AppLayout, DesktopConfig, MlNetwork};
use crate::indexer::IndexerSupervisor;
use crate::power::SleepInhibitor;
use anyhow::{Context, Result};
use std::fs::{self, OpenOptions};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use tracing::{error, info, warn};

/// Paths to the bundled sidecar binaries and staged Astro SSR bundle.
#[derive(Debug, Clone)]
pub struct RuntimeBinaries {
    pub node_runtime: PathBuf,
    pub node_daemon: PathBuf,
    pub wallet_rpc_daemon: PathBuf,
    pub scanner_daemon: PathBuf,
    pub api_web_server: PathBuf,
    pub bitcoind: PathBuf,
    pub bdk_wallet: PathBuf,
    pub astro_app_dir: PathBuf,
    pub resource_dir: Option<PathBuf>,
}

impl RuntimeBinaries {
    /// Resolve binaries from explicit env overrides (dev workflow), adjacent Tauri sidecar
    /// binaries (`<exe_dir>/<name>`), or `PATH` fallback for local developer runs.
    pub fn resolve(resource_dir: Option<&Path>) -> Result<Self> {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf));
        let bin_override = std::env::var_os("ML_BIN_DIR").map(PathBuf::from);

        let find_bin = |name: &str| -> PathBuf {
            let bin_name = if cfg!(windows) {
                format!("{name}.exe")
            } else {
                name.to_string()
            };
            if let Some(dir) = &bin_override {
                let candidate = dir.join(&bin_name);
                if candidate.exists() {
                    return candidate;
                }
            }
            if let Some(dir) = &exe_dir {
                let candidate = dir.join(&bin_name);
                if candidate.exists() {
                    return candidate;
                }
            }
            PathBuf::from(bin_name)
        };

        let astro_app_dir = if let Some(override_dir) = std::env::var_os("ML_ASTRO_APP_DIR") {
            PathBuf::from(override_dir)
        } else {
            let mut candidates = Vec::new();
            if let Some(res) = resource_dir {
                candidates.push(res.join("resources").join("app"));
                candidates.push(res.join("app"));
            }
            if let Some(dir) = &exe_dir {
                candidates.push(dir.join("resources").join("app"));
                candidates.push(dir.join("app"));
            }
            if let Some(found) = candidates
                .into_iter()
                .find(|p| p.join("dist").join("server").join("entry.mjs").exists())
            {
                found
            } else {
                resolve_dev_app_dir()?
            }
        };

        Ok(Self {
            node_runtime: find_bin("node"),
            node_daemon: find_bin("node-daemon"),
            wallet_rpc_daemon: find_bin("wallet-rpc-daemon"),
            scanner_daemon: find_bin("api-blockchain-scanner-daemon"),
            api_web_server: find_bin("api-web-server"),
            bitcoind: find_bin("bitcoind"),
            bdk_wallet: find_bin("bdk-wallet"),
            astro_app_dir,
            resource_dir: resource_dir.map(Path::to_path_buf),
        })
    }
}

fn resolve_dev_app_dir() -> Result<PathBuf> {
    let cwd = std::env::current_dir().context("failed to read current_dir")?;
    for candidate in [cwd.join("app"), cwd.join("..").join("app")] {
        if candidate.join("package.json").exists() {
            return Ok(fs::canonicalize(&candidate).unwrap_or(candidate));
        }
    }
    anyhow::bail!(
        "could not locate Astro app directory (set ML_ASTRO_APP_DIR or build Tauri resources)"
    )
}

pub fn open_log_stdio(logs_dir: &Path, name: &str) -> Result<(Stdio, Stdio)> {
    let log_path = logs_dir.join(format!("{name}.log"));
    // Rotate log file if > 25 MiB so long-running desktop nodes don't fill disk
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > 25 * 1024 * 1024 {
            let rotated = logs_dir.join(format!("{name}.log.1"));
            let _ = fs::rename(&log_path, rotated);
        }
    }
    let out = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .with_context(|| format!("failed to open log file {}", log_path.display()))?;
    let err = out.try_clone()?;
    Ok((Stdio::from(out), Stdio::from(err)))
}

#[cfg(windows)]
fn apply_no_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn apply_no_window(_cmd: &mut Command) {}

/// Manages the lifecycle of `node-daemon`, `wallet-rpc-daemon`, the optional local
/// `IndexerSupervisor`, the optional local `BitcoinSupervisor`, and the Astro standalone Node SSR server.
pub struct StackSupervisor {
    pub layout: AppLayout,
    pub binaries: RuntimeBinaries,
    pub config: DesktopConfig,
    node_daemon: Option<Child>,
    wallet_daemon: Option<Child>,
    astro_server: Option<Child>,
    pub(crate) enrollment_grant: String,
    pub indexer: IndexerSupervisor,
    pub bitcoin: BitcoinSupervisor,
    pub sleep_inhibitor: SleepInhibitor,
}

impl StackSupervisor {
    pub fn new(layout: AppLayout, binaries: RuntimeBinaries, config: DesktopConfig) -> Self {
        let indexer = IndexerSupervisor::new(layout.clone(), binaries.clone());
        let bitcoin = BitcoinSupervisor::new(layout.clone(), binaries.clone());
        Self {
            layout,
            binaries,
            config,
            node_daemon: None,
            wallet_daemon: None,
            astro_server: None,
            enrollment_grant: String::new(),
            indexer,
            bitcoin,
            sleep_inhibitor: SleepInhibitor::new(),
        }
    }

    pub fn web_url(&self) -> String {
        format!("http://localhost:{}", self.config.web_gui_port)
    }

    /// Boot all active services in dependency order (`node-daemon` -> `wallet-rpc-daemon`
    /// -> optional local `indexer` -> optional local `bitcoin` -> `astro` SSR server).
    pub async fn start_all(&mut self) -> Result<()> {
        self.config.resolve_runtime_ports()?;
        self.sleep_inhibitor.set_enabled(self.config.prevent_sleep);

        self.start_node_daemon()?;
        anyhow::ensure!(
            wait_for_tcp_port(self.config.node_rpc_port, Duration::from_secs(20)),
            "Node RPC startup timed out"
        );

        self.start_wallet_daemon()?;
        anyhow::ensure!(
            wait_for_tcp_port(self.config.wallet_rpc_port, Duration::from_secs(15)),
            "Wallet RPC startup timed out"
        );

        if self.config.indexer_enabled {
            if let Err(err) = self.indexer.start(&self.config).await {
                error!("local indexer failed to start on boot: {err:#}");
            }
        }

        if self.config.bitcoin_enabled {
            if let Err(err) = self.bitcoin.start(&self.config).await {
                error!("local bitcoin stack failed to start on boot: {err:#}");
            }
        }

        self.start_astro_server(Duration::from_secs(90))?;

        self.config.save(&self.layout.root)
    }

    fn start_node_daemon(&mut self) -> Result<()> {
        let net = self.config.network;
        let chain_dir = self.layout.chain_datadir(net)?;
        let bind_addr = format!("127.0.0.1:{}", self.config.node_rpc_port);
        let (stdout, stderr) = open_log_stdio(&self.layout.logs_dir, "node-daemon")?;

        let mut cmd = Command::new(&self.binaries.node_daemon);
        apply_no_window(&mut cmd);
        cmd.arg("--datadir")
            .arg(&chain_dir)
            .arg(net.as_str())
            .current_dir(&self.layout.data_dir)
            .env("RUST_LOG", "info")
            .env("ML_MAINNET_NODE_RPC_BIND_ADDRESS", &bind_addr)
            .env("ML_TESTNET_NODE_RPC_BIND_ADDRESS", &bind_addr)
            .env(
                "ML_MAINNET_NODE_RPC_USERNAME",
                &self.config.node_rpc_username,
            )
            .env(
                "ML_MAINNET_NODE_RPC_PASSWORD",
                &self.config.node_rpc_password,
            )
            .env(
                "ML_TESTNET_NODE_RPC_USERNAME",
                &self.config.node_rpc_username,
            )
            .env(
                "ML_TESTNET_NODE_RPC_PASSWORD",
                &self.config.node_rpc_password,
            )
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr);

        info!("starting node-daemon ({}) on {}", net.as_str(), bind_addr);
        match cmd.spawn() {
            Ok(child) => {
                self.node_daemon = Some(child);
            }
            Err(err) => {
                warn!(
                    "could not spawn node-daemon ({:?}): {err} - UI will show daemon offline until binaries are staged",
                    self.binaries.node_daemon
                );
            }
        }
        Ok(())
    }

    fn start_wallet_daemon(&mut self) -> Result<()> {
        let net = self.config.network;
        let node_addr = format!("127.0.0.1:{}", self.config.node_rpc_port);
        let wallet_bind = format!("127.0.0.1:{}", self.config.wallet_rpc_port);
        let (stdout, stderr) = open_log_stdio(&self.layout.logs_dir, "wallet-rpc-daemon")?;

        let mut cmd = Command::new(&self.binaries.wallet_rpc_daemon);
        apply_no_window(&mut cmd);
        cmd.arg(net.as_str())
            .current_dir(&self.layout.data_dir)
            .env("RUST_LOG", "info")
            .env("ML_MAINNET_WALLET_RPC_DAEMON_NODE_RPC_ADDRESS", &node_addr)
            .env(
                "ML_MAINNET_WALLET_RPC_DAEMON_NODE_RPC_USERNAME",
                &self.config.node_rpc_username,
            )
            .env(
                "ML_MAINNET_WALLET_RPC_DAEMON_NODE_RPC_PASSWORD",
                &self.config.node_rpc_password,
            )
            .env(
                "ML_MAINNET_WALLET_RPC_DAEMON_RPC_BIND_ADDRESS",
                &wallet_bind,
            )
            .env(
                "ML_MAINNET_WALLET_RPC_DAEMON_RPC_USERNAME",
                &self.config.wallet_rpc_username,
            )
            .env(
                "ML_MAINNET_WALLET_RPC_DAEMON_RPC_PASSWORD",
                &self.config.wallet_rpc_password,
            )
            .env("ML_TESTNET_WALLET_RPC_DAEMON_NODE_RPC_ADDRESS", &node_addr)
            .env(
                "ML_TESTNET_WALLET_RPC_DAEMON_NODE_RPC_USERNAME",
                &self.config.node_rpc_username,
            )
            .env(
                "ML_TESTNET_WALLET_RPC_DAEMON_NODE_RPC_PASSWORD",
                &self.config.node_rpc_password,
            )
            .env(
                "ML_TESTNET_WALLET_RPC_DAEMON_RPC_BIND_ADDRESS",
                &wallet_bind,
            )
            .env(
                "ML_TESTNET_WALLET_RPC_DAEMON_RPC_USERNAME",
                &self.config.wallet_rpc_username,
            )
            .env(
                "ML_TESTNET_WALLET_RPC_DAEMON_RPC_PASSWORD",
                &self.config.wallet_rpc_password,
            )
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr);

        info!(
            "starting wallet-rpc-daemon ({}) on {}",
            net.as_str(),
            wallet_bind
        );
        match cmd.spawn() {
            Ok(child) => {
                self.wallet_daemon = Some(child);
            }
            Err(err) => {
                warn!(
                    "could not spawn wallet-rpc-daemon ({:?}): {err}",
                    self.binaries.wallet_rpc_daemon
                );
            }
        }
        Ok(())
    }

    fn start_astro_server(&mut self, timeout: Duration) -> Result<()> {
        let indexer_ready = self.config.indexer_enabled && self.indexer.running();
        let entry = self
            .binaries
            .astro_app_dir
            .join("dist")
            .join("server")
            .join("entry.mjs");
        if !entry.exists() {
            anyhow::bail!(
                "Astro server build missing at {} (run `npm run build` in app/ or `node desktop/scripts/stage-app.mjs`)",
                entry.display()
            );
        }

        let (_, stderr) = open_log_stdio(&self.layout.logs_dir, "astro-web")?;
        self.enrollment_grant = crate::config::random_hex(32);
        let net_str = self.config.network.as_str();
        let wallet_rpc_cmd = format!("wallet-rpc-daemon {net_str}");

        let mut cmd = Command::new(&self.binaries.node_runtime);
        apply_no_window(&mut cmd);
        cmd.arg("--disable-warning=ExperimentalWarning")
            .args([
                "--input-type=module",
                "-e",
                include_str!("../scripts/start-astro.mjs"),
            ])
            .current_dir(&self.binaries.astro_app_dir)
            .env("ML_ENROLLMENT_GRANT", &self.enrollment_grant)
            .env("ML_RUNTIME", "desktop")
            .env("HOST", "127.0.0.1")
            .env(
                "INDEXER_START_FAILED",
                (self.config.indexer_enabled && !indexer_ready).to_string(),
            )
            .env("PORT", self.config.web_gui_port.to_string())
            .env("NETWORK", net_str)
            .env("WALLET_RPC_CMD", wallet_rpc_cmd)
            .env("SESSION_SECRET", &self.config.session_secret)
            .env(
                "WALLET_RPC_URL",
                format!("http://127.0.0.1:{}", self.config.wallet_rpc_port),
            )
            .env("WALLET_RPC_USERNAME", &self.config.wallet_rpc_username)
            .env("WALLET_RPC_PASSWORD", &self.config.wallet_rpc_password)
            .env(
                "NODE_RPC_URL",
                format!("http://127.0.0.1:{}", self.config.node_rpc_port),
            )
            .env("NODE_RPC_USERNAME", &self.config.node_rpc_username)
            .env("NODE_RPC_PASSWORD", &self.config.node_rpc_password)
            .env(
                "INDEXER_ENABLED",
                if indexer_ready { "true" } else { "false" },
            )
            .env(
                "INDEXER_URL",
                format!("http://127.0.0.1:{}", self.config.indexer_api_port),
            )
            .env(
                "BITCOIN_ENABLED",
                if self.config.bitcoin_enabled {
                    "true"
                } else {
                    "false"
                },
            )
            .env("BITCOIN_NETWORK", &self.config.bitcoin_network)
            .env(
                "BITCOIN_PRUNE",
                if self.config.bitcoin_pruned {
                    "550"
                } else {
                    "0"
                },
            )
            .env(
                "BITCOIN_WALLET_URL",
                format!("http://127.0.0.1:{}", self.config.bitcoin_wallet_port),
            )
            .env(
                "BITCOIN_WALLET_USERNAME",
                &self.config.bitcoin_wallet_http_username,
            )
            .env(
                "BITCOIN_WALLET_PASSWORD",
                &self.config.bitcoin_wallet_http_password,
            )
            .env("ML_LOCAL_DATA_DIR", &self.layout.data_dir)
            .env("ML_DAEMON_DATA_DIR", &self.layout.data_dir)
            .env("ML_LOCAL_UPLOADS_DIR", &self.layout.uploads_dir)
            .env("ML_DAEMON_UPLOADS_DIR", &self.layout.uploads_dir)
            .env("ML_BITCOIN_DATA_DIR", &self.layout.bitcoin_data_dir)
            .env(
                "ML_BITCOIN_WALLET_DATA_DIR",
                &self.layout.bitcoin_wallet_data_dir,
            )
            .env("PREFS_DB_PATH", &self.layout.prefs_db_path)
            .env("PLUGINS_DIR", &self.layout.plugins_dir)
            .env("FEATURE_REQUESTS_DIR", &self.layout.requests_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(stderr);

        info!("starting Astro SSR server at {}", self.web_url());
        let mut child = cmd.spawn().with_context(|| {
            format!(
                "failed to spawn Node runtime {:?}",
                self.binaries.node_runtime
            )
        })?;
        let pipe = child
            .stdout
            .take()
            .context("missing server readiness pipe")?;
        let (send, ready) = std::sync::mpsc::channel();
        let expected = format!("NEXUS_READY {}", self.config.web_gui_port);
        std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            for line in BufReader::new(pipe)
                .lines()
                .map_while(std::result::Result::ok)
            {
                if line == expected {
                    let _ = send.send(());
                }
            }
        });
        self.astro_server = Some(child);
        let result = wait_for_child_port(
            &mut self.astro_server,
            "Astro local web server",
            self.config.web_gui_port,
            &self.layout.logs_dir.join("astro-web.log"),
            timeout,
            &ready,
        );
        if result.is_err() {
            stop_child(&mut self.astro_server, "astro-web");
            self.enrollment_grant.clear();
        }
        result
    }

    pub fn restart_astro_server(&mut self) -> Result<()> {
        stop_child(&mut self.astro_server, "astro-web");
        self.start_astro_server(Duration::from_secs(45))
    }

    pub fn web_child_running(&mut self) -> bool {
        self.astro_server
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }

    pub async fn switch_network(&mut self, network: MlNetwork) -> Result<()> {
        if self.config.network == network && self.web_child_running() {
            return Ok(());
        }
        info!("switching desktop stack to {}", network.as_str());
        let previous = self.config.clone();
        self.shutdown_all().await;
        self.config.network = network;
        // Keep Bitcoin network aligned unless explicitly configured to regtest
        if self.config.bitcoin_network != "regtest" {
            self.config.bitcoin_network = network.as_str().to_string();
        }
        let switch = self.start_all().await;
        if let Err(err) = switch {
            self.shutdown_all().await;
            self.config = previous;
            if let Err(restore) = self.start_all().await {
                self.shutdown_all().await;
                anyhow::bail!("Switch failed: {err:#}. Restore failed: {restore:#}. Select the network to retry.");
            }
            return Err(err.context("Previous network restored"));
        }
        Ok(())
    }

    pub fn set_prevent_sleep(&mut self, enabled: bool) -> Result<()> {
        self.config.prevent_sleep = enabled;
        self.sleep_inhibitor.set_enabled(enabled);
        self.config.save(&self.layout.root)
    }

    /// Graceful teardown in reverse dependency order so chainstate & SQLite/Postgres flush cleanly.
    pub async fn shutdown_all(&mut self) {
        info!("shutting down Mintlayer Nexus services…");
        self.sleep_inhibitor.set_enabled(false);
        stop_child(&mut self.astro_server, "astro-web");
        self.bitcoin.stop();
        self.indexer.stop().await;
        stop_child(&mut self.wallet_daemon, "wallet-rpc-daemon");
        stop_child(&mut self.node_daemon, "node-daemon");
        info!("all Mintlayer Nexus services stopped");
    }
}

pub type SharedSupervisor = Arc<Mutex<StackSupervisor>>;

pub fn stop_child(slot: &mut Option<Child>, label: &str) {
    stop_child_with_timeout(slot, label, Duration::from_secs(8));
}

pub fn stop_child_with_timeout(slot: &mut Option<Child>, label: &str, timeout: Duration) {
    let Some(mut child) = slot.take() else {
        return;
    };
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }

    #[cfg(unix)]
    {
        // Send SIGTERM first so Rust/C++ daemons flush RocksDB/LMDB/LevelDB/SQLite state cleanly
        unsafe {
            libc_sigterm(child.id());
        }
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                info!("{label} exited cleanly on SIGTERM");
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    warn!("forcing kill on {label}");
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(unix)]
unsafe fn libc_sigterm(pid: u32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    const SIGTERM: i32 = 15;
    if let Ok(pid_i32) = i32::try_from(pid) {
        let _ = kill(pid_i32, SIGTERM);
    }
}

pub fn wait_for_tcp_port(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
            Duration::from_millis(250),
        )
        .is_ok()
        {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    false
}

/// Append a timestamped line to `<logs_dir>/desktop-supervisor.log` so Windows release builds
/// (`#![windows_subsystem = "windows"]`, which suppress stdout/stderr) always record diagnostics.
pub fn append_supervisor_log(logs_dir: &Path, message: &str) {
    use std::io::Write;
    let log_path = logs_dir.join("desktop-supervisor.log");
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(file, "[{ts}] {message}");
    }
}

/// Read up to the last `max_lines` lines (bounded to `max_bytes` from EOF) of a daemon log file.
pub fn read_log_tail(log_path: &Path, max_lines: usize, max_bytes: usize) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = match fs::File::open(log_path) {
        Ok(f) => f,
        Err(_) => return "(log file not created yet)".to_string(),
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len == 0 {
        return "(log file is empty)".to_string();
    }
    let start = len.saturating_sub(max_bytes as u64);
    let _ = file.seek(SeekFrom::Start(start));
    let mut buf = Vec::new();
    let _ = file.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    let lines: Vec<&str> = text.lines().collect();
    let slice = if lines.len() > max_lines {
        &lines[lines.len() - max_lines..]
    } else {
        &lines[..]
    };
    slice.join("\n")
}

/// Wait for the child's private readiness pipe while monitoring `slot` so that if
/// the child process crashes prematurely we fail immediately (<200ms) with the log tail instead
/// of waiting out the full timeout and navigating WebView2 to a dead port.
pub fn wait_for_child_port(
    slot: &mut Option<Child>,
    label: &str,
    port: u16,
    log_path: &Path,
    timeout: Duration,
    ready: &std::sync::mpsc::Receiver<()>,
) -> Result<()> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(child) = slot.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                let _ = slot.take();
                // Brief pause so OS buffers flush any final stderr lines to disk
                std::thread::sleep(Duration::from_millis(50));
                let tail = read_log_tail(log_path, 30, 4096);
                anyhow::bail!(
                    "{label} exited prematurely during startup ({status}).\nLog ({}):\n{tail}",
                    log_path.display()
                );
            }
            if ready.try_recv().is_ok() {
                return Ok(());
            }
        } else {
            anyhow::bail!("{label} has no running child");
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    let tail = read_log_tail(log_path, 30, 4096);
    anyhow::bail!(
        "{label} did not listen on 127.0.0.1:{port} within {}s.\nLog ({}):\n{tail}",
        timeout.as_secs(),
        log_path.display()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn wait_for_child_port_fails_fast_with_log_tail_when_child_exits() {
        let dir = std::env::temp_dir().join(format!(
            "ml-nexus-sup-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let log_path = dir.join("astro-web.log");
        fs::write(
            &log_path,
            "Booting server...\nTypeError [ERR_INVALID_FILE_URL_PATH]: File URL path must be absolute\n",
        )
        .unwrap();

        // Reserve an unused ephemeral port and immediately drop the listener so nothing listens on it
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let unused_port = listener.local_addr().unwrap().port();
        drop(listener);

        let child = if cfg!(windows) {
            Command::new("cmd").args(["/C", "exit 1"]).spawn().unwrap()
        } else {
            Command::new("sh").args(["-c", "exit 1"]).spawn().unwrap()
        };
        let mut slot = Some(child);

        let started = Instant::now();
        let err = wait_for_child_port(
            &mut slot,
            "Astro local web server",
            unused_port,
            &log_path,
            Duration::from_secs(30),
            &std::sync::mpsc::channel().1,
        )
        .unwrap_err();
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_secs(3),
            "expected fail-fast (<3s), took {elapsed:?}"
        );
        let msg = format!("{err:#}");
        assert!(
            msg.contains("exited prematurely during startup"),
            "got: {msg}"
        );
        assert!(msg.contains("ERR_INVALID_FILE_URL_PATH"), "got: {msg}");
        assert!(slot.is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unrelated_listener_is_not_child_readiness() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut slot: Option<Child> = None;
        let log_path = std::env::temp_dir().join("nonexistent-sup-test.log");

        wait_for_child_port(
            &mut slot,
            "Astro local web server",
            port,
            &log_path,
            Duration::from_secs(2),
            &std::sync::mpsc::channel().1,
        )
        .unwrap_err();
    }
}
