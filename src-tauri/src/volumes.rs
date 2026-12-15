//! Mounted-volume change notifications for the Home screen.
//!
//! The drive list is read from `df`, which only reflects the current mount
//! table. Nothing in the app noticed a volume mounted or ejected in Finder while
//! it was already running, so the Home screen stayed stale until relaunch.
//!
//! This module watches `/Volumes` (FSEvents via `notify`, the same backend the
//! folder watcher uses) and emits `volumes-changed` with the current list of
//! mount points. A slow poll runs as a safety net: some network mounts never
//! surface as a directory event, and a missed event must not leave the Home
//! screen wrong. Events are only emitted when the mount list actually changes,
//! so the poll is silent in the steady state.
//!
//! A mount point is recognised by its device id differing from `/Volumes`'s:
//! a leftover empty mount-point directory (the same device) is not a mount.

use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

const VOLUMES_ROOT: &str = "/Volumes";
/// Coalesce the burst of events one mount or eject produces before reporting.
const DEBOUNCE: Duration = Duration::from_millis(450);
/// Safety net for mounts that produce no directory event (e.g. some network
/// shares). Two seconds is invisible for a drive appearing in a list.
const POLL: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct VolumesChanged {
    pub mounts: Vec<String>,
}

struct Active {
    watcher: RecommendedWatcher,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Active {
    fn shutdown(self) {
        self.stop.store(true, Ordering::Relaxed);
        drop(self.watcher);
        if let Some(worker) = self.worker {
            let _ = worker.join();
        }
    }
}

/// Managed state holding the one `/Volumes` watcher.
#[derive(Default)]
pub struct VolumeWatch {
    inner: Mutex<Option<Active>>,
}

/// True when `path` is a real mount point rather than a plain directory on the
/// `/Volumes` filesystem itself (such as a leftover mount-point directory).
fn is_mount_point(path: &Path, parent_dev: u64) -> bool {
    std::fs::symlink_metadata(path)
        .map(|metadata| metadata.is_dir() && metadata.dev() != parent_dev)
        .unwrap_or(false)
}

/// Sorted mount paths currently visible under `/Volumes`.
pub(crate) fn current_mounts() -> Vec<String> {
    let parent_dev = match std::fs::symlink_metadata(VOLUMES_ROOT) {
        Ok(metadata) => metadata.dev(),
        Err(_) => return Vec::new(),
    };
    let Ok(entries) = std::fs::read_dir(VOLUMES_ROOT) else {
        return Vec::new();
    };
    let mut mounts: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| is_mount_point(path, parent_dev))
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    mounts.sort();
    mounts
}

/// Start watching `/Volumes`, replacing any previous watcher.
pub fn start(app: &AppHandle, state: &VolumeWatch) {
    stop(state);

    let (sender, receiver) = mpsc::channel::<()>();
    let mut watcher =
        match notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
            if let Ok(event) = result {
                if matches!(
                    event.kind,
                    EventKind::Create(_)
                        | EventKind::Remove(_)
                        | EventKind::Modify(_)
                        | EventKind::Any
                ) {
                    let _ = sender.send(());
                }
            }
        }) {
            Ok(watcher) => watcher,
            Err(_) => return,
        };
    if watcher
        .watch(Path::new(VOLUMES_ROOT), RecursiveMode::NonRecursive)
        .is_err()
    {
        return;
    }

    let stop_flag = Arc::new(AtomicBool::new(false));
    let worker_stop = Arc::clone(&stop_flag);
    let worker_app = app.clone();
    let worker = thread::spawn(move || {
        let mut last = current_mounts();
        while !worker_stop.load(Ordering::Relaxed) {
            let signalled = matches!(receiver.recv_timeout(POLL), Ok(()));
            if worker_stop.load(Ordering::Relaxed) {
                break;
            }
            if signalled {
                // Swallow the rest of the burst, then let the mount settle.
                let deadline = Instant::now() + DEBOUNCE;
                while Instant::now() < deadline {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    match receiver.recv_timeout(remaining) {
                        Ok(()) => {}
                        Err(mpsc::RecvTimeoutError::Timeout) => break,
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            }
            let mounts = current_mounts();
            if mounts != last {
                last = mounts.clone();
                let _ = worker_app.emit("volumes-changed", VolumesChanged { mounts });
            }
        }
    });

    if let Ok(mut inner) = state.inner.lock() {
        *inner = Some(Active {
            watcher,
            stop: stop_flag,
            worker: Some(worker),
        });
    }
}

/// Stop watching, if a watcher is running.
pub fn stop(state: &VolumeWatch) {
    let removed = state.inner.lock().ok().and_then(|mut inner| inner.take());
    if let Some(active) = removed {
        active.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mount_points_are_sorted_volumes_children() {
        let mounts = current_mounts();
        let mut sorted = mounts.clone();
        sorted.sort();
        assert_eq!(mounts, sorted, "mount list must be deterministic");
        for mount in &mounts {
            assert!(mount.starts_with("/Volumes/"), "unexpected mount {mount}");
            assert!(
                Path::new(mount).is_dir(),
                "mount {mount} must be a directory"
            );
        }
    }

    #[test]
    fn a_plain_directory_is_not_a_mount_point() {
        // A temporary directory sits on the same device as its parent, like a
        // leftover mount-point directory under /Volumes.
        let base = std::env::temp_dir();
        let Ok(base_meta) = std::fs::symlink_metadata(&base) else {
            return;
        };
        let probe = base.join(format!("sunburst-mount-probe-{}", std::process::id()));
        if std::fs::create_dir_all(&probe).is_err() {
            return;
        }
        let probe_dev = std::fs::symlink_metadata(&probe)
            .map(|metadata| metadata.dev())
            .unwrap_or(0);
        if probe_dev == base_meta.dev() {
            assert!(!is_mount_point(&probe, base_meta.dev()));
        }
        let _ = std::fs::remove_dir(&probe);
    }

    #[test]
    fn stopping_an_idle_watcher_is_a_noop() {
        let state = VolumeWatch::default();
        stop(&state);
        stop(&state);
    }
}
