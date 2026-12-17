//! Prevents OS idle system sleep (while still allowing the monitor/screen to turn off)
//! so PoS staking block production and P2P sync do not stall overnight:
//! - **Windows**: dedicated thread holding `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`
//!   (`kernel32.dll`, thread-scoped per Win32 documentation; omits `ES_DISPLAY_REQUIRED` so the display sleeps).
//! - **macOS**: `/usr/bin/caffeinate -i -w <pid>` (`-i` prevents idle system sleep only; `-w` auto-exits with parent).
//! - **Linux**: best-effort `systemd-inhibit --what=idle` helper when `systemd-inhibit` is available.

use tracing::{debug, info};

#[cfg(not(windows))]
use std::process::{Child, Command, Stdio};

#[cfg(windows)]
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
#[cfg(windows)]
use std::thread::JoinHandle;
#[cfg(windows)]
use std::time::Duration;

#[cfg(windows)]
const ES_CONTINUOUS: u32 = 0x8000_0000;
#[cfg(windows)]
const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;

#[cfg(windows)]
extern "system" {
    fn SetThreadExecutionState(es_flags: u32) -> u32;
}

pub struct SleepInhibitor {
    enabled: bool,
    #[cfg(windows)]
    stop_tx: Option<Sender<()>>,
    #[cfg(windows)]
    worker: Option<JoinHandle<()>>,
    #[cfg(not(windows))]
    helper: Option<Child>,
}

impl Default for SleepInhibitor {
    fn default() -> Self {
        Self::new()
    }
}

impl SleepInhibitor {
    pub fn new() -> Self {
        Self {
            enabled: false,
            #[cfg(windows)]
            stop_tx: None,
            #[cfg(windows)]
            worker: None,
            #[cfg(not(windows))]
            helper: None,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    pub fn set_enabled(&mut self, enable: bool) {
        if enable == self.enabled {
            return;
        }
        if enable {
            self.acquire();
            self.enabled = true;
        } else {
            self.release();
            self.enabled = false;
        }
    }

    #[cfg(windows)]
    fn acquire(&mut self) {
        self.release();
        let (tx, rx) = mpsc::channel::<()>();
        let handle = std::thread::Builder::new()
            .name("ml-sleep-inhibitor".to_string())
            .spawn(move || {
                // Keep CPU & network awake; allow monitor to sleep normally.
                unsafe {
                    SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
                }
                loop {
                    match rx.recv_timeout(Duration::from_secs(60)) {
                        Ok(()) | Err(RecvTimeoutError::Disconnected) => break,
                        Err(RecvTimeoutError::Timeout) => unsafe {
                            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
                        },
                    }
                }
                unsafe {
                    SetThreadExecutionState(ES_CONTINUOUS);
                }
            });
        match handle {
            Ok(worker) => {
                info!("enabled Windows system sleep prevention (ES_SYSTEM_REQUIRED; display sleep still allowed)");
                self.stop_tx = Some(tx);
                self.worker = Some(worker);
            }
            Err(err) => {
                debug!("could not spawn Windows sleep inhibitor thread: {err}");
            }
        }
    }

    #[cfg(windows)]
    fn release(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
            info!("released Windows system sleep prevention");
        }
    }

    #[cfg(target_os = "macos")]
    fn acquire(&mut self) {
        self.release();
        let pid = std::process::id().to_string();
        match Command::new("/usr/bin/caffeinate")
            .args(["-i", "-w", &pid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => {
                info!("enabled macOS idle sleep prevention (caffeinate -i)");
                self.helper = Some(child);
            }
            Err(err) => {
                debug!("caffeinate unavailable on macOS: {err}");
            }
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    fn acquire(&mut self) {
        self.release();
        // Skip in test/CI or headless environments without a system/session D-Bus
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none()
            && std::env::var_os("WAYLAND_DISPLAY").is_none()
            && std::env::var_os("DISPLAY").is_none()
        {
            return;
        }
        match Command::new("systemd-inhibit")
            .args([
                "--what=idle",
                "--who=Mintlayer Nexus",
                "--why=Running local full node and PoS staking",
                "--mode=block",
                "sleep",
                "infinity",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => {
                info!("enabled Linux idle sleep prevention (systemd-inhibit --what=idle)");
                self.helper = Some(child);
            }
            Err(err) => {
                debug!("systemd-inhibit idle lock not active: {err}");
            }
        }
    }

    #[cfg(not(windows))]
    fn release(&mut self) {
        if let Some(mut child) = self.helper.take() {
            let _ = child.kill();
            let _ = child.wait();
            info!("released OS idle sleep prevention");
        }
    }
}

impl Drop for SleepInhibitor {
    fn drop(&mut self) {
        self.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toggles_sleep_inhibitor_cleanly() {
        let mut inhibitor = SleepInhibitor::new();
        assert!(!inhibitor.is_enabled());

        inhibitor.set_enabled(true);
        assert!(inhibitor.is_enabled());

        // Idempotent repeat
        inhibitor.set_enabled(true);
        assert!(inhibitor.is_enabled());

        inhibitor.set_enabled(false);
        assert!(!inhibitor.is_enabled());
    }
}
