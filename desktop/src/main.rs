// Hide the extra console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bitcoin;
mod config;
mod indexer;
mod power;
mod supervisor;
mod tray;

use config::{AppLayout, DesktopConfig};
use std::path::PathBuf;
use std::sync::Arc;
use supervisor::{RuntimeBinaries, SharedSupervisor, StackSupervisor};
use tauri::{Manager, RunEvent, WindowEvent};
use tokio::sync::Mutex;
use tracing::{error, info};

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let builder =
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            info!("secondary launch detected; focusing existing Mintlayer Nexus window");
            tray::show_main_window(app);
        }));

    #[cfg(feature = "updater")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    let shared_supervisor: Arc<std::sync::OnceLock<SharedSupervisor>> =
        Arc::new(std::sync::OnceLock::new());
    let sup_for_setup = shared_supervisor.clone();
    let sup_for_events = shared_supervisor.clone();
    let sup_for_load = shared_supervisor.clone();
    let early_error = Arc::new(std::sync::OnceLock::<String>::new());
    let error_for_load = early_error.clone();
    let error_for_close = early_error.clone();

    let app = builder
        .on_page_load(move |view, event| {
            if view.label() != "main" || !matches!(event.event(), tauri::webview::PageLoadEvent::Finished) {
                return;
            }
            if let Some(message) = error_for_load.get() {
                tray::show_startup_error(view.app_handle(), message, std::path::Path::new(""));
                return;
            }
            if event.url().path() != "/login" { return; }
            let Some(sup) = sup_for_load.get().cloned() else { return };
            let origin = event.url().origin().ascii_serialization();
            let view = view.clone();
            tauri::async_runtime::spawn(async move {
                let mut guard = sup.lock().await;
                if origin != guard.web_url() || !guard.web_child_running() { return; }
                // No grant in the URL, logs, browser storage or server-rendered HTML.
                let grant = &guard.enrollment_grant;
                let _ = view.eval(format!(
                    "if(location.origin === '{origin}' && location.pathname === '/login') {{ const input = document.getElementById('desktop-enrollment'); if(input) input.value = '{grant}'; }}"
                ));
            });
        })
        .setup(move |app| {
            let prepare = || -> anyhow::Result<_> {
                let root = std::env::var_os("ML_DESKTOP_DATA_DIR")
                    .map(PathBuf::from)
                    .or_else(|| app.path().app_data_dir().ok())
                    .ok_or_else(|| anyhow::anyhow!("failed to resolve OS app_data_dir"))?;
                let layout = AppLayout::prepare(root)?;
                let cfg = DesktopConfig::load_or_create(&layout.root)?;
                let binaries = RuntimeBinaries::resolve(app.path().resource_dir().ok().as_deref())?;
                Ok((layout, cfg, binaries))
            };
            let (layout, cfg, binaries) = match prepare() {
                Ok(parts) => parts,
                Err(err) => {
                    let message = format!("Cannot start Nexus: {err:#}\nCheck the installation and data folder permissions. Do not delete wallet files. Close and reopen Nexus after correcting the problem.");
                    error!("{message}");
                    let _ = early_error.set(message.clone());
                    tray::show_startup_error(app.handle(), &message, std::path::Path::new(""));
                    return Ok(());
                }
            };
            let initial_net = cfg.network;
            let initial_prevent_sleep = cfg.prevent_sleep;

            info!(
                "Mintlayer Nexus desktop data root: {}",
                layout.root.display()
            );

            let supervisor: SharedSupervisor =
                Arc::new(Mutex::new(StackSupervisor::new(layout, binaries, cfg)));
            let _ = sup_for_setup.set(supervisor.clone());

            tray::setup_tray(
                app.handle(),
                supervisor.clone(),
                initial_net,
                initial_prevent_sleep,
            )?;

            // Boot local daemons + Astro SSR server in the background while the splash renders,
            // Navigate only after the child has acknowledged its loopback bind.
            let handle = app.handle().clone();
            let boot_sup = supervisor.clone();
            tauri::async_runtime::spawn(async move {
                let (result, web_url, logs_dir) = {
                    let mut guard = boot_sup.lock().await;
                    let logs_dir = guard.layout.logs_dir.clone();
                    supervisor::append_supervisor_log(&logs_dir, "Starting Mintlayer Nexus desktop stack…");
                    let res = guard.start_all().await;
                    (res, guard.web_url(), logs_dir)
                };
                match result {
                    Ok(()) => {
                        supervisor::append_supervisor_log(
                            &logs_dir,
                            &format!("Desktop stack ready; navigating WebView to {web_url}"),
                        );
                        tray::navigate_main_window(&handle, &web_url);
                    }
                    Err(err) => {
                        let msg = format!("{err:#}");
                        error!("desktop stack startup error: {msg}");
                        supervisor::append_supervisor_log(
                            &logs_dir,
                            &format!("ERROR: desktop stack startup failed:\n{msg}"),
                        );
                        tray::show_startup_error(&handle, &msg, &logs_dir);
                    }
                }
            });

            // Background watcher for Settings -> Optional services -> Local Indexer requests.
            let req_sup = supervisor.clone();
            tauri::async_runtime::spawn(async move {
                indexer::watch_feature_requests(req_sup).await;
            });

            Ok(())
        })
        .on_window_event(move |window, event| {
            if error_for_close.get().is_some() { return; }
            // Minimize to system tray on window close so node syncing & staking continue uninterrupted.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                info!("main window hidden to system tray (node & staking continue in background)");
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build Mintlayer Nexus Tauri application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(sup) = sup_for_events.get().cloned() {
                tauri::async_runtime::block_on(async move {
                    sup.lock().await.shutdown_all().await;
                });
            }
        }
    });
}
