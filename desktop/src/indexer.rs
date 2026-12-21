use crate::config::{AppLayout, DesktopConfig};
use crate::supervisor::{
    open_log_stdio, stop_child, wait_for_tcp_port, RuntimeBinaries, SharedSupervisor,
};
use anyhow::{Context, Result};
use postgresql_embedded::{PostgreSQL, Settings as PgSettings, BOOTSTRAP_SUPERUSER};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tracing::{error, info, warn};

#[cfg(windows)]
fn apply_no_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn apply_no_window(_cmd: &mut Command) {}

/// Supervises the self-contained local Mintlayer indexer stack:
/// 1. Embedded PostgreSQL (`postgresql_embedded`, bound strictly to `127.0.0.1:<postgres_port>`)
/// 2. `api-blockchain-scanner-daemon`
/// 3. `api-web-server` (bound strictly to `127.0.0.1:<indexer_api_port>`)
///
/// Never contacts any external API. Release builds compile with `--features bundled-postgres`,
/// embedding the portable PostgreSQL archive directly in the binary for 100% offline setup.
pub struct IndexerSupervisor {
    layout: AppLayout,
    binaries: RuntimeBinaries,
    postgres: Option<PostgreSQL>,
    scanner_daemon: Option<Child>,
    api_web_server: Option<Child>,
}

impl IndexerSupervisor {
    pub fn new(layout: AppLayout, binaries: RuntimeBinaries) -> Self {
        Self {
            layout,
            binaries,
            postgres: None,
            scanner_daemon: None,
            api_web_server: None,
        }
    }

    pub fn running(&mut self) -> bool {
        [&mut self.scanner_daemon, &mut self.api_web_server]
            .into_iter()
            .all(|slot| {
                slot.as_mut()
                    .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
            })
    }

    pub async fn start(&mut self, cfg: &DesktopConfig) -> Result<()> {
        self.stop().await;
        let result = self.start_components(cfg).await;
        if result.is_err() {
            self.stop().await;
        }
        result
    }

    async fn start_components(&mut self, cfg: &DesktopConfig) -> Result<()> {
        let install_dir = self.layout.postgres_dir.join("runtime");
        let pg_data_dir = self
            .layout
            .postgres_dir
            .join(format!("data-{}", cfg.network.as_str()));
        fs::create_dir_all(&install_dir)?;
        fs::create_dir_all(&pg_data_dir)?;

        // Extract any target-specific offline PostgreSQL archive bundled in Tauri `resources/postgres/`
        // (used by cross-compiled installers where `postgresql_embedded`'s `build.rs` cannot embed
        // a non-host target archive).
        seed_bundled_postgres_runtime(self.binaries.resource_dir.as_deref(), &install_dir)
            .context("failed to unpack bundled offline PostgreSQL runtime")?;

        // Sovereignty guard: refuse runtime internet downloads unless compiled with
        // `bundled-postgres` (which extracts from embedded bytes) or explicitly opted in
        // during local development (`ML_ALLOW_DEV_PG_DOWNLOAD=1`).
        #[cfg(not(feature = "bundled-postgres"))]
        {
            let has_cached_runtime = fs::read_dir(&install_dir)
                .map(|mut it| it.next().is_some())
                .unwrap_or(false);
            let allow_dev_dl = std::env::var("ML_ALLOW_DEV_PG_DOWNLOAD").as_deref() == Ok("1");
            if !has_cached_runtime && !allow_dev_dl {
                anyhow::bail!(
                    "Embedded PostgreSQL archive was not compiled into this dev build (build with `--features bundled-postgres` or set ML_ALLOW_DEV_PG_DOWNLOAD=1 in dev)"
                );
            }
        }

        let settings = build_embedded_pg_settings(&self.layout, cfg);
        let pwfile_path = settings.password_file.clone();

        info!(
            "initializing embedded PostgreSQL on 127.0.0.1:{}",
            cfg.postgres_port
        );
        let mut pg = PostgreSQL::new(settings);
        let setup_res = pg.setup().await;
        // Remove any temporary initdb password file immediately so credentials do not sit on disk.
        let _ = fs::remove_file(&pwfile_path);
        setup_res.context("failed to initialize embedded PostgreSQL")?;
        // Work around `postgresql_embedded` / `theseus` archive extraction omitting hardlink
        // aliases (`UTC`, `Etc/UTC`, `GMT`) for `Etc/Universal` in `share/timezone/`, which
        // otherwise causes `sqlx` connections (`TimeZone=UTC`) to fail with
        // `FATAL: invalid value for parameter "TimeZone": "UTC"`.
        ensure_postgres_utc_tzdata(&self.layout.postgres_dir.join("runtime"));
        pg.start()
            .await
            .context("failed to start embedded PostgreSQL")?;

        self.postgres = Some(pg);
        let pg = self
            .postgres
            .as_ref()
            .context("missing PostgreSQL instance")?;
        if !pg
            .database_exists(&cfg.postgres_db)
            .await
            .context("failed to check embedded PostgreSQL database")?
        {
            pg.create_database(&cfg.postgres_db)
                .await
                .with_context(|| format!("failed to create database {}", cfg.postgres_db))?;
        }
        self.start_scanner_daemon(cfg)?;
        self.start_api_web_server(cfg)?;

        // Give the daemons a brief window to trap immediate startup errors (e.g. dev stub binaries)
        tokio::time::sleep(Duration::from_millis(350)).await;
        if let Some(child) = self.api_web_server.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                self.stop().await;
                anyhow::bail!(
                    "api-web-server exited immediately ({status}) - ensure real mintlayer-core binaries are staged (not dev stubs); check logs/api-web-server.log"
                );
            }
        }

        anyhow::ensure!(
            wait_for_tcp_port(cfg.indexer_api_port, Duration::from_secs(15)),
            "Indexer API did not become ready; check api-web-server.log"
        );
        Ok(())
    }

    fn start_scanner_daemon(&mut self, cfg: &DesktopConfig) -> Result<()> {
        let (stdout, stderr) = open_log_stdio(&self.layout.logs_dir, "api-blockchain-scanner")?;
        let node_addr = format!("127.0.0.1:{}", cfg.node_rpc_port);

        let mut cmd = Command::new(&self.binaries.scanner_daemon);
        apply_no_window(&mut cmd);
        cmd.current_dir(&self.layout.data_dir)
            .env("RUST_LOG", "info")
            .env("ML_API_SCANNER_DAEMON_NETWORK", cfg.network.as_str())
            .env("ML_API_SCANNER_DAEMON_NODE_RPC_ADDRESS", &node_addr)
            .env(
                "ML_API_SCANNER_DAEMON_NODE_RPC_USERNAME",
                &cfg.node_rpc_username,
            )
            .env(
                "ML_API_SCANNER_DAEMON_NODE_RPC_PASSWORD",
                &cfg.node_rpc_password,
            )
            .env("ML_API_SCANNER_DAEMON_POSTGRES_HOST", "127.0.0.1")
            .env(
                "ML_API_SCANNER_DAEMON_POSTGRES_PORT",
                cfg.postgres_port.to_string(),
            )
            .env("ML_API_SCANNER_DAEMON_POSTGRES_USER", BOOTSTRAP_SUPERUSER)
            .env(
                "ML_API_SCANNER_DAEMON_POSTGRES_PASSWORD",
                &cfg.postgres_password,
            )
            .env("ML_API_SCANNER_DAEMON_POSTGRES_DATABASE", &cfg.postgres_db)
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr);

        let child = cmd.spawn().with_context(|| {
            format!(
                "failed to spawn api-blockchain-scanner-daemon ({:?})",
                self.binaries.scanner_daemon
            )
        })?;
        self.scanner_daemon = Some(child);
        Ok(())
    }

    fn start_api_web_server(&mut self, cfg: &DesktopConfig) -> Result<()> {
        let (stdout, stderr) = open_log_stdio(&self.layout.logs_dir, "api-web-server")?;
        let bind_addr = format!("127.0.0.1:{}", cfg.indexer_api_port);
        let node_addr = format!("127.0.0.1:{}", cfg.node_rpc_port);

        let mut cmd = Command::new(&self.binaries.api_web_server);
        apply_no_window(&mut cmd);
        cmd.current_dir(&self.layout.data_dir)
            .env("RUST_LOG", "info")
            .env("ML_API_WEB_SRV_NETWORK", cfg.network.as_str())
            .env("ML_API_WEB_SRV_BIND_ADDRESS", &bind_addr)
            .env("ML_API_WEB_SRV_NODE_RPC_ADDRESS", &node_addr)
            .env("ML_API_WEB_SRV_NODE_RPC_USERNAME", &cfg.node_rpc_username)
            .env("ML_API_WEB_SRV_NODE_RPC_PASSWORD", &cfg.node_rpc_password)
            .env("ML_API_WEB_SRV_POSTGRES_HOST", "127.0.0.1")
            .env(
                "ML_API_WEB_SRV_POSTGRES_PORT",
                cfg.postgres_port.to_string(),
            )
            .env("ML_API_WEB_SRV_POSTGRES_USER", BOOTSTRAP_SUPERUSER)
            .env("ML_API_WEB_SRV_POSTGRES_PASSWORD", &cfg.postgres_password)
            .env("ML_API_WEB_SRV_POSTGRES_DATABASE", &cfg.postgres_db)
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr);

        info!("starting local api-web-server on {bind_addr}");
        let child = cmd.spawn().with_context(|| {
            format!(
                "failed to spawn api-web-server ({:?})",
                self.binaries.api_web_server
            )
        })?;
        self.api_web_server = Some(child);
        Ok(())
    }

    pub async fn stop(&mut self) {
        stop_child(&mut self.api_web_server, "api-web-server");
        stop_child(&mut self.scanner_daemon, "api-blockchain-scanner-daemon");
        if let Some(pg) = self.postgres.take() {
            if let Err(err) = pg.stop().await {
                warn!("embedded PostgreSQL stop reported: {err}");
            } else {
                info!("embedded PostgreSQL stopped cleanly");
            }
        }
    }
}

/// Builds hardened `postgresql_embedded::Settings` aligned with `BOOTSTRAP_SUPERUSER` (`"postgres"`),
/// loopback-only TCP binding (`127.0.0.1`), durable `fsync=on`, and a private app-local `initdb`
/// password file path (cleaning up the empty `/tmp` directories created by `PgSettings::default()`).
pub fn build_embedded_pg_settings(layout: &AppLayout, cfg: &DesktopConfig) -> PgSettings {
    let mut settings = PgSettings::default();
    if let Some(leaked_pw_dir) = settings.password_file.parent() {
        let _ = fs::remove_dir(leaked_pw_dir);
    }
    let _ = fs::remove_dir(&settings.data_dir);

    settings.host = "127.0.0.1".to_string();
    settings.port = cfg.postgres_port;
    settings.username = BOOTSTRAP_SUPERUSER.to_string();
    settings.password = cfg.postgres_password.clone();
    settings.installation_dir = layout.postgres_dir.join("runtime");
    settings.data_dir = layout
        .postgres_dir
        .join(format!("data-{}", cfg.network.as_str()));
    settings.password_file = layout.postgres_dir.join(".pgpass.init");
    settings.temporary = false;
    settings.timeout = Some(Duration::from_secs(60));
    settings
        .configuration
        .insert("listen_addresses".to_string(), "127.0.0.1".to_string());
    settings
        .configuration
        .insert("fsync".to_string(), "on".to_string());
    settings
}

/// Unpacks a target-specific `postgresql-<version>*.tar.gz` bundled under Tauri's
/// `resources/postgres/` directory into `<AppData>/postgres/runtime/<version>/` on first run.
/// Strips the single top-level archive folder (matching `postgresql_archive`'s `theseus` extractor)
/// and renames atomically so an interrupted boot never leaves a partial installation.
pub fn seed_bundled_postgres_runtime(
    resource_dir: Option<&Path>,
    install_dir: &Path,
) -> Result<()> {
    let already_has_version = fs::read_dir(install_dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| e.path().join("bin").is_dir());
    if already_has_version {
        return Ok(());
    }

    let mut search_dirs = Vec::new();
    if let Some(res) = resource_dir {
        search_dirs.push(res.join("resources").join("postgres"));
        search_dirs.push(res.join("postgres"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            search_dirs.push(exe_dir.join("resources").join("postgres"));
            search_dirs.push(exe_dir.join("postgres"));
        }
    }

    let mut found_archive: Option<(String, PathBuf)> = None;
    'outer: for dir in search_dirs {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if let Some(rest) = fname
                .strip_prefix("postgresql-")
                .and_then(|s| s.strip_suffix(".tar.gz"))
            {
                // Accept both `postgresql-19.0.0.tar.gz` and `postgresql-19.0.0-<triple>.tar.gz`
                let ver: String = rest.split('-').next().unwrap_or("").trim().to_string();
                if ver.split('.').count() == 3
                    && ver.chars().all(|c| c.is_ascii_digit() || c == '.')
                {
                    found_archive = Some((ver, path));
                    break 'outer;
                }
            }
        }
    }

    let Some((version, archive_path)) = found_archive else {
        return Ok(());
    };

    let dest_dir = install_dir.join(&version);
    if dest_dir.join("bin").is_dir() {
        return Ok(());
    }

    info!(
        "unpacking bundled PostgreSQL {} runtime from {}",
        version,
        archive_path.display()
    );
    fs::create_dir_all(install_dir)?;
    let staging_dir = install_dir.join(format!(".extracting-{version}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging_dir);
    fs::create_dir_all(&staging_dir)?;

    let extract_res = (|| -> Result<()> {
        let file = fs::File::open(&archive_path)
            .with_context(|| format!("failed to open {}", archive_path.display()))?;
        let decoder = flate2::read::GzDecoder::new(std::io::BufReader::new(file));
        let mut archive = tar::Archive::new(decoder);

        for entry_res in archive.entries()? {
            let mut entry = entry_res?;
            let entry_type = entry.header().entry_type();
            let raw_path = entry.path()?.into_owned();
            // Reject traversal components defensively
            if raw_path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                continue;
            }
            let comps: Vec<_> = raw_path.components().collect();
            if comps.is_empty() {
                continue;
            }
            let first = comps[0].as_os_str().to_string_lossy();
            let rel_path: PathBuf = if matches!(first.as_ref(), "bin" | "lib" | "share" | "include")
            {
                raw_path
            } else {
                comps.into_iter().skip(1).collect()
            };
            if rel_path.as_os_str().is_empty() {
                continue;
            }
            let out_path = staging_dir.join(&rel_path);
            if entry_type.is_dir() {
                fs::create_dir_all(&out_path)?;
            } else if entry_type.is_file() {
                if let Some(parent) = out_path.parent() {
                    fs::create_dir_all(parent)?;
                }
                let mut out_file = fs::File::create(&out_path)?;
                std::io::copy(&mut entry, &mut out_file)?;
                #[cfg(unix)]
                if let Ok(mode) = entry.header().mode() {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = out_file.set_permissions(fs::Permissions::from_mode(mode));
                }
            }
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(err);
    }

    if dest_dir.exists() {
        let _ = fs::remove_dir_all(&dest_dir);
    }
    fs::rename(&staging_dir, &dest_dir).with_context(|| {
        format!(
            "failed to move extracted PostgreSQL runtime into {}",
            dest_dir.display()
        )
    })?;
    Ok(())
}

/// Ensures `UTC`, `Etc/UTC`, `GMT`, and `Etc/GMT` exist in every extracted embedded PostgreSQL
/// `share/timezone` directory (copying from `Etc/Universal` or `Etc/GMT+0` when `theseus` tar
/// extraction omitted hardlink/symlink timezone aliases).
pub fn ensure_postgres_utc_tzdata(runtime_root: &Path) {
    let Ok(entries) = fs::read_dir(runtime_root) else {
        return;
    };
    for entry in entries.flatten() {
        let ver_dir = entry.path();
        if !ver_dir.is_dir() {
            continue;
        }
        for rel in [
            Path::new("share").join("timezone"),
            Path::new("share").join("postgresql").join("timezone"),
        ] {
            let tz_dir = ver_dir.join(rel);
            if !tz_dir.is_dir() {
                continue;
            }
            let etc_dir = tz_dir.join("Etc");
            let source = [
                etc_dir.join("Universal"),
                etc_dir.join("GMT+0"),
                PathBuf::from("/usr/share/zoneinfo/UTC"),
            ]
            .into_iter()
            .find(|p| p.is_file());

            let Some(src) = source else {
                continue;
            };
            let _ = fs::create_dir_all(&etc_dir);
            for target in [
                tz_dir.join("UTC"),
                tz_dir.join("GMT"),
                etc_dir.join("UTC"),
                etc_dir.join("GMT"),
            ] {
                if !target.exists() {
                    let _ = fs::copy(&src, &target);
                }
            }
        }
    }
}

// ── Feature-request queue watcher (mirrors feature-enabler/enabler.sh) ────────

#[derive(Debug, Deserialize)]
struct FeatureRequestPayload {
    action: String,
    service: String,
    #[serde(default)]
    network: Option<String>,
    #[serde(default)]
    pruned: Option<bool>,
}

#[derive(Debug, Serialize)]
struct FeatureResultPayload {
    ok: bool,
    at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn recover_stale_locks(requests_dir: &Path) {
    let Ok(entries) = fs::read_dir(requests_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !name.ends_with(".req.lock") {
            continue;
        }
        let live = requests_dir.join(name.trim_end_matches(".lock"));
        if live.exists() {
            let _ = fs::rename(&path, requests_dir.join(format!("{name}.expired")));
        } else {
            let _ = fs::rename(&path, live);
        }
    }
}

pub fn write_feature_result(requests_dir: &Path, service: &str, ok: bool, err: Option<String>) {
    let truncated = err.map(|mut s| {
        if s.len() > 400 {
            s.truncate(400);
        }
        s
    });
    let payload = FeatureResultPayload {
        ok,
        at: now_epoch_ms(),
        error: truncated,
    };
    if let Ok(json) = serde_json::to_string(&payload) {
        let tmp = requests_dir.join(format!(".{service}.result.tmp"));
        let final_path = requests_dir.join(format!("{service}.result"));
        if fs::write(&tmp, format!("{json}\n")).is_ok() {
            let _ = fs::rename(&tmp, final_path);
        }
    }
}

/// Background watcher loop consuming `<AppData>/requests/*.req` written by the
/// 2FA-protected Settings page (`lib/feature-requests.ts`).
pub async fn watch_feature_requests(supervisor: SharedSupervisor) {
    let requests_dir = {
        let guard = supervisor.lock().await;
        guard.layout.requests_dir.clone()
    };
    recover_stale_locks(&requests_dir);

    loop {
        tokio::time::sleep(Duration::from_secs(2)).await;

        let Ok(entries) = fs::read_dir(&requests_dir) else {
            continue;
        };

        let mut succeeded_services: Vec<String> = Vec::new();

        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if !name.ends_with(".req") {
                continue;
            }
            let service_from_file = name.trim_end_matches(".req");
            if !matches!(service_from_file, "indexer" | "bitcoin" | "web-gui") {
                let _ = fs::remove_file(&path);
                continue;
            }

            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if !meta.file_type().is_file() || meta.len() > 65_536 {
                let _ = fs::remove_file(&path);
                write_feature_result(
                    &requests_dir,
                    service_from_file,
                    false,
                    Some("invalid request file".to_string()),
                );
                continue;
            }

            let lock_path = requests_dir.join(format!("{name}.lock"));
            if fs::rename(&path, &lock_path).is_err() {
                continue;
            }

            let raw = match fs::read_to_string(&lock_path) {
                Ok(s) => s,
                Err(_) => {
                    let _ = fs::remove_file(&lock_path);
                    write_feature_result(
                        &requests_dir,
                        service_from_file,
                        false,
                        Some("unreadable request".to_string()),
                    );
                    continue;
                }
            };

            let parsed: Result<FeatureRequestPayload, _> = serde_json::from_str(&raw);
            let _ = fs::remove_file(&lock_path);

            let Ok(req) = parsed else {
                write_feature_result(
                    &requests_dir,
                    service_from_file,
                    false,
                    Some("malformed request JSON".to_string()),
                );
                continue;
            };

            if req.service != service_from_file {
                write_feature_result(
                    &requests_dir,
                    service_from_file,
                    false,
                    Some("service field did not match request filename".to_string()),
                );
                continue;
            }

            if !matches!(req.service.as_str(), "indexer" | "bitcoin") {
                write_feature_result(
                    &requests_dir,
                    service_from_file,
                    false,
                    Some(format!(
                        "{} is managed via native desktop releases, not service toggles",
                        req.service
                    )),
                );
                continue;
            }

            let mut sup = supervisor.lock().await;
            let mut requires_astro_restart = true;
            let outcome: Result<()> = match (req.service.as_str(), req.action.as_str()) {
                ("indexer", "enable") => {
                    info!("enabling local embedded PostgreSQL indexer");
                    let mut next = sup.config.clone();
                    next.indexer_enabled = true;
                    let started = sup
                        .indexer
                        .start(&next)
                        .await
                        .and_then(|()| next.save(&sup.layout.root));
                    if started.is_ok() {
                        sup.config = next;
                    } else {
                        sup.indexer.stop().await;
                    }
                    started
                }
                ("indexer", "disable") => {
                    info!("disabling local embedded PostgreSQL indexer");
                    sup.indexer.stop().await;
                    sup.config.indexer_enabled = false;
                    sup.config.save(&sup.layout.root)
                }
                ("bitcoin", "enable") => {
                    let net = req
                        .network
                        .clone()
                        .unwrap_or_else(|| sup.config.network.as_str().to_string());
                    match crate::bitcoin::bitcoin_core_chain_arg(&net) {
                        Err(err) => Err(err),
                        Ok(_) => {
                            let pruned = req.pruned.unwrap_or(true);
                            info!("enabling local Bitcoin node + BDK wallet (network={net}, pruned={pruned})");
                            sup.config.bitcoin_network = net;
                            sup.config.bitcoin_pruned = pruned;
                            let cfg_snapshot = sup.config.clone();
                            sup.bitcoin.start(&cfg_snapshot).await.and_then(|()| {
                                sup.config.bitcoin_enabled = true;
                                sup.config.save(&sup.layout.root)
                            })
                        }
                    }
                }
                ("bitcoin", "mode") => {
                    if let (true, Some(pruned), None) =
                        (sup.config.bitcoin_enabled, req.pruned, &req.network)
                    {
                        let previous = sup.config.clone();
                        let mut next = previous.clone();
                        next.bitcoin_pruned = pruned;
                        match sup
                            .bitcoin
                            .start(&next)
                            .await
                            .and_then(|_| next.save(&sup.layout.root))
                        {
                            Ok(()) => {
                                sup.config = next;
                                Ok(())
                            }
                            Err(err) => match sup.bitcoin.start(&previous).await {
                                Ok(()) => {
                                    Err(err.context("Mode change failed; previous mode restored"))
                                }
                                Err(restore) => Err(anyhow::anyhow!(
                                    "Mode change failed: {err:#}; restart failed: {restore:#}"
                                )),
                            },
                        }
                    } else {
                        Err(anyhow::anyhow!("Invalid mode change for this Bitcoin node"))
                    }
                }
                ("bitcoin", "disable") => {
                    info!("disabling local Bitcoin node + BDK wallet");
                    sup.bitcoin.stop();
                    sup.config.bitcoin_enabled = false;
                    sup.config.save(&sup.layout.root)
                }
                ("bitcoin", "purgechain") => {
                    info!("stopping local Bitcoin node and purging downloaded Bitcoin chain data");
                    requires_astro_restart = sup.config.bitcoin_enabled;
                    sup.bitcoin.purge_data().and_then(|()| {
                        sup.config.bitcoin_enabled = false;
                        sup.config.save(&sup.layout.root)
                    })
                }
                (_, other) => Err(anyhow::anyhow!(
                    "unsupported {} action: {other}",
                    req.service
                )),
            };
            drop(sup);

            match outcome {
                Ok(()) => {
                    if requires_astro_restart {
                        succeeded_services.push(req.service);
                    } else {
                        write_feature_result(&requests_dir, &req.service, true, None);
                    }
                }
                Err(err) => {
                    error!("{} {} failed: {err:#}", req.service, req.action);
                    write_feature_result(
                        &requests_dir,
                        &req.service,
                        false,
                        Some(format!("{err:#}")),
                    );
                }
            }
        }

        // Restart the Astro SSR server once per batch so simultaneously enabling
        // both Indexer and Bitcoin picks up both updated env flags in a single reload.
        if !succeeded_services.is_empty() {
            let restart_res = {
                let mut sup = supervisor.lock().await;
                sup.restart_astro_server()
            };
            match restart_res {
                Ok(()) => {
                    for svc in &succeeded_services {
                        write_feature_result(&requests_dir, svc, true, None);
                    }
                }
                Err(err) => {
                    error!("Astro server restart after service toggle failed: {err:#}");
                    for svc in &succeeded_services {
                        write_feature_result(
                            &requests_dir,
                            svc,
                            false,
                            Some(format!("service updated, but UI restart failed: {err:#}")),
                        );
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pg_settings_has_non_empty_releases_repository() {
        let dir = std::env::temp_dir().join(format!("ml-nexus-pgset-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let layout = AppLayout::prepare(dir.clone()).unwrap();
        let mut cfg = DesktopConfig::generate_default();
        cfg.postgres_user = "mintlayer".to_string(); // simulate legacy config

        let settings = build_embedded_pg_settings(&layout, &cfg);
        assert!(
            !settings.releases_url.is_empty(),
            "postgresql_embedded must have a repository provider feature (e.g. `theseus`) enabled"
        );
        assert_eq!(settings.username, "postgres");
        assert_eq!(settings.host, "127.0.0.1");
        assert_eq!(
            settings
                .configuration
                .get("listen_addresses")
                .map(String::as_str),
            Some("127.0.0.1")
        );
        assert_eq!(
            settings.configuration.get("fsync").map(String::as_str),
            Some("on")
        );
        assert_eq!(
            settings.password_file,
            layout.postgres_dir.join(".pgpass.init")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backfills_missing_utc_timezone_aliases_from_universal() {
        let dir = std::env::temp_dir().join(format!("ml-nexus-tz-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let etc = dir
            .join("19.0.0")
            .join("share")
            .join("timezone")
            .join("Etc");
        fs::create_dir_all(&etc).unwrap();
        fs::write(etc.join("Universal"), b"TZif2-mock-utc").unwrap();

        ensure_postgres_utc_tzdata(&dir);

        let tz = dir.join("19.0.0").join("share").join("timezone");
        assert_eq!(fs::read(tz.join("UTC")).unwrap(), b"TZif2-mock-utc");
        assert_eq!(fs::read(tz.join("GMT")).unwrap(), b"TZif2-mock-utc");
        assert_eq!(fs::read(etc.join("UTC")).unwrap(), b"TZif2-mock-utc");
        assert_eq!(fs::read(etc.join("GMT")).unwrap(), b"TZif2-mock-utc");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn recovers_stale_locks_and_writes_valid_result_json() {
        let dir = std::env::temp_dir().join(format!("ml-nexus-req-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Stale lock with no newer request -> restored to indexer.req
        let lock = dir.join("indexer.req.lock");
        fs::write(&lock, r#"{"action":"enable","service":"indexer"}"#).unwrap();
        recover_stale_locks(&dir);
        assert!(dir.join("indexer.req").exists());
        assert!(!lock.exists());

        // Write a result file and confirm schema matches lib/feature-requests.ts
        write_feature_result(&dir, "indexer", false, Some("boom".to_string()));
        let raw = fs::read_to_string(dir.join("indexer.result")).unwrap();
        let val: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(val["ok"], false);
        assert_eq!(val["error"], "boom");
        assert!(val["at"].as_u64().is_some());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn seeds_bundled_postgres_tar_gz_stripping_top_level_dir() {
        let dir = std::env::temp_dir().join(format!("ml-nexus-pgseed-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let res_pg = dir.join("resources").join("postgres");
        let install_dir = dir.join("install");
        fs::create_dir_all(&res_pg).unwrap();
        fs::create_dir_all(&install_dir).unwrap();

        let tar_gz_path = res_pg.join("postgresql-19.0.0-x86_64-pc-windows-msvc.tar.gz");
        {
            let f = fs::File::create(&tar_gz_path).unwrap();
            let enc = flate2::write::GzEncoder::new(f, flate2::Compression::fast());
            let mut builder = tar::Builder::new(enc);
            let payload = b"mock-postgres-exe";
            let mut header = tar::Header::new_gnu();
            header.set_size(payload.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder
                .append_data(
                    &mut header,
                    "postgresql-19.0.0-x86_64-pc-windows-msvc/bin/postgres.exe",
                    &payload[..],
                )
                .unwrap();
            builder.into_inner().unwrap().finish().unwrap();
        }

        seed_bundled_postgres_runtime(Some(&dir), &install_dir).unwrap();
        assert_eq!(
            fs::read(install_dir.join("19.0.0").join("bin").join("postgres.exe")).unwrap(),
            b"mock-postgres-exe"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
