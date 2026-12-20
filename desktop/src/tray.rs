use crate::config::MlNetwork;
use crate::supervisor::SharedSupervisor;
use anyhow::Result;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WebviewUrl,
};
use tracing::{error, info};

const ID_OPEN_WINDOW: &str = "open_window";
const ID_OPEN_BROWSER: &str = "open_browser";
const ID_OPEN_DATA_DIR: &str = "open_data_dir";
const ID_PREVENT_SLEEP: &str = "prevent_sleep";
const ID_NET_MAINNET: &str = "net_mainnet";
const ID_NET_TESTNET: &str = "net_testnet";
const ID_QUIT: &str = "quit_all";

pub fn setup_tray(
    app: &AppHandle,
    supervisor: SharedSupervisor,
    initial_net: MlNetwork,
    initial_prevent_sleep: bool,
) -> Result<()> {
    let open_item = MenuItem::with_id(
        app,
        ID_OPEN_WINDOW,
        "Open Mintlayer Nexus",
        true,
        None::<&str>,
    )?;
    let browser_item = MenuItem::with_id(
        app,
        ID_OPEN_BROWSER,
        "Open in Default Browser (EVM Bridge / Extensions)",
        true,
        None::<&str>,
    )?;
    let data_dir_item = MenuItem::with_id(
        app,
        ID_OPEN_DATA_DIR,
        "Open Data Folder",
        true,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let prevent_sleep_item = CheckMenuItem::with_id(
        app,
        ID_PREVENT_SLEEP,
        "Prevent System Sleep (Staking)",
        true,
        initial_prevent_sleep,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let net_mainnet = CheckMenuItem::with_id(
        app,
        ID_NET_MAINNET,
        "Network: Mainnet",
        true,
        initial_net == MlNetwork::Mainnet,
        None::<&str>,
    )?;
    let net_testnet = CheckMenuItem::with_id(
        app,
        ID_NET_TESTNET,
        "Network: Testnet",
        true,
        initial_net == MlNetwork::Testnet,
        None::<&str>,
    )?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, ID_QUIT, "Quit Node & Exit", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &browser_item,
            &data_dir_item,
            &sep1,
            &prevent_sleep_item,
            &sep2,
            &net_mainnet,
            &net_testnet,
            &sep3,
            &quit_item,
        ],
    )?;

    let mainnet_handle = net_mainnet.clone();
    let testnet_handle = net_testnet.clone();
    let sleep_handle = prevent_sleep_item.clone();

    let mut builder = TrayIconBuilder::with_id("nexus-tray")
        .tooltip("Mintlayer Nexus — Local Full Node Running")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .on_menu_event(move |app_handle, event| {
            let sup = supervisor.clone();
            let handle = app_handle.clone();
            let m_item = mainnet_handle.clone();
            let t_item = testnet_handle.clone();
            let s_item = sleep_handle.clone();

            match event.id().as_ref() {
                ID_OPEN_WINDOW => {
                    show_main_window(&handle);
                }
                ID_OPEN_BROWSER => {
                    tauri::async_runtime::spawn(async move {
                        let url = sup.lock().await.web_url();
                        if let Err(err) = open::that(&url) {
                            error!("failed to open system browser for {url}: {err}");
                        }
                    });
                }
                ID_OPEN_DATA_DIR => {
                    tauri::async_runtime::spawn(async move {
                        let dir = sup.lock().await.layout.root.clone();
                        if let Err(err) = open::that(&dir) {
                            error!(
                                "failed to open desktop data folder {}: {err}",
                                dir.display()
                            );
                        }
                    });
                }
                ID_PREVENT_SLEEP => {
                    tauri::async_runtime::spawn(async move {
                        let mut guard = sup.lock().await;
                        let next = !guard.config.prevent_sleep;
                        if let Err(err) = guard.set_prevent_sleep(next) {
                            error!("failed to update prevent_sleep setting: {err:#}");
                        }
                        let _ = s_item.set_checked(guard.config.prevent_sleep);
                    });
                }
                ID_NET_MAINNET | ID_NET_TESTNET => {
                    let target = if event.id().as_ref() == ID_NET_MAINNET {
                        MlNetwork::Mainnet
                    } else {
                        MlNetwork::Testnet
                    };
                    tauri::async_runtime::spawn(async move {
                        let mut guard = sup.lock().await;
                        let switched = guard.switch_network(target).await;
                        let _ = m_item.set_checked(guard.config.network == MlNetwork::Mainnet);
                        let _ = t_item.set_checked(guard.config.network == MlNetwork::Testnet);
                        if let Err(err) = switched {
                            let err_msg = format!(
                                "Failed to switch network to {}:\n{err:#}",
                                target.as_str()
                            );
                            let logs_dir = guard.layout.logs_dir.clone();
                            let restored = guard.web_child_running().then(|| guard.web_url());
                            crate::supervisor::append_supervisor_log(&logs_dir, &err_msg);
                            error!("{err_msg}");
                            drop(guard);
                            if let Some(url) = restored {
                                navigate_main_window(
                                    &handle,
                                    &format!("{url}/?switchFailed={}", target.as_str()),
                                );
                                show_main_window(&handle);
                            } else {
                                show_startup_error(&handle, &err_msg, &logs_dir);
                            }
                            return;
                        }
                        let url = guard.web_url();
                        drop(guard);
                        navigate_main_window(&handle, &url);
                        show_main_window(&handle);
                    });
                }
                ID_QUIT => {
                    info!("Quit Node & Exit selected from system tray");
                    tauri::async_runtime::spawn(async move {
                        sup.lock().await.shutdown_all().await;
                        handle.exit(0);
                    });
                }
                _ => {}
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn navigate_main_window(app: &AppHandle, url: &str) {
    if let Some(win) = app.get_webview_window("main") {
        if let Ok(parsed) = url.parse() {
            let _ = win.navigate(parsed);
        } else {
            let _ = win.eval(&format!(
                "window.location.replace({});",
                serde_json::to_string(&WebviewUrl::App(url.into()).to_string()).unwrap_or_default()
            ));
        }
    }
}

pub fn show_startup_error(app: &AppHandle, message: &str, logs_dir: &std::path::Path) {
    show_main_window(app);
    if let Some(win) = app.get_webview_window("main") {
        let msg_json =
            serde_json::to_string(message).unwrap_or_else(|_| "\"Startup failed\"".to_string());
        let dir_json = serde_json::to_string(&logs_dir.display().to_string())
            .unwrap_or_else(|_| "\"\"".to_string());
        let script = format!(
            "if (typeof window.__mlShowStartupError === 'function') {{ window.__mlShowStartupError({msg_json}, {dir_json}); }} else {{ document.body.innerText = {msg_json}; }}"
        );
        let _ = win.eval(&script);
    }
}
