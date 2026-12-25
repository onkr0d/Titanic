//! Makes a thumbnail for each upload, and for any clip that turns up without one.

use sentry::{Hub, SentryFutureExt};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;
use tracing::{error, info, warn};

use crate::{AppState, library};

const SCAN_EVERY: Duration = Duration::from_secs(300);
const TIMEOUT: Duration = Duration::from_secs(120);
/// Clips changed more recently than this may still be copying.
const SETTLED_SECS: i64 = 60;
const MAX_TRIES: u8 = 3;

/// Failed attempts for each version of a clip, so a broken file isn't retried forever.
#[derive(Default)]
pub struct Failures(HashMap<(String, u64, i64), u8>);

pub async fn keep_filled(state: Arc<AppState>) {
    let mut failures = Failures::default();
    loop {
        // The settings page can swap the main hub's Sentry client at any time.
        let hub = Arc::new(Hub::new_from_top(Hub::main()));
        fill(&state, &mut failures, from_clip).bind_hub(hub).await;
        tokio::time::sleep(SCAN_EVERY).await;
    }
}

/// Makes every missing thumbnail once, one at a time.
pub async fn fill(
    state: &Arc<AppState>,
    failures: &mut Failures,
    make: impl AsyncFn(PathBuf) -> Result<Vec<u8>, String>,
) {
    let scan = match library::scan_clips(state).await {
        Ok(scan) => scan,
        Err(e) => return error!("Couldn't look for missing thumbnails: {e}"),
    };
    let now = chrono::Utc::now().timestamp();
    let mut given_up = Vec::new();
    let mut made = 0;

    for clip in scan.clips {
        let version = (clip.path.clone(), clip.size, clip.modified);
        let tries = failures.0.get(&version).copied().unwrap_or(0);
        let settling = (0..SETTLED_SECS).contains(&(now - clip.modified));
        if clip.thumbnail || settling || tries >= MAX_TRIES {
            continue;
        }

        match store(state, &clip.path, &make).await {
            Ok(()) => made += 1,
            Err(e) => {
                failures.0.insert(version, tries + 1);
                warn!("No thumbnail for {}: {e}", clip.path);
                if tries + 1 == MAX_TRIES {
                    given_up.push(format!("{}: {e}", clip.path));
                }
            }
        }
    }

    if made > 0 {
        info!("Made {made} missing thumbnails");
    }
    // One event, however many clips failed.
    if let Some(first) = given_up.first() {
        error!(count = given_up.len(), first, "Couldn't make thumbnails");
    }
}

/// For a clip that was just saved. If this fails, the background scan tries again.
pub async fn replace(state: &AppState, path: &str) {
    // An earlier clip at this path may have left one.
    let _ = tokio::fs::remove_file(library::thumbnail_path(&state.data_dir, path)).await;
    if let Err(e) = store(state, path, &from_clip).await {
        warn!("No thumbnail for {path}: {e}");
    }
}

async fn store(
    state: &AppState,
    path: &str,
    make: &impl AsyncFn(PathBuf) -> Result<Vec<u8>, String>,
) -> Result<(), String> {
    let jpeg = make(state.uploader.clips_dir().join(path)).await?;
    if jpeg.is_empty() {
        return Err("ffmpeg produced no frame".into());
    }
    library::set_thumbnail(&state.data_dir, path, &jpeg).await.map_err(|e| e.to_string())
}

/// Runs at low priority, so it doesn't get in the way of playback.
async fn run<S: AsRef<OsStr>>(args: impl IntoIterator<Item = S>) -> Result<Vec<u8>, String> {
    let output = Command::new("nice")
        .args(["-n", "19"])
        .args(args)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(TIMEOUT, output)
        .await
        .map_err(|_| "timed out".to_string())?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("{}: {}", output.status, stderr.trim()));
    }
    Ok(output.stdout)
}

/// A JPEG of a representative frame.
async fn from_clip(clip: PathBuf) -> Result<Vec<u8>, String> {
    let probe = ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"];
    let length = run(probe.iter().map(OsStr::new).chain([clip.as_os_str()])).await?;
    let length: f64 = String::from_utf8_lossy(&length).trim().parse().unwrap_or(0.0);

    // Past any fade-in; a seek before -i skips straight there.
    let start = format!("{:.2}", length * 0.1);
    let before = ["ffmpeg", "-v", "error", "-ss", &start, "-i"];
    let after = [
        "-map", "0:v:0", "-vf", "thumbnail=30,scale=640:-2", "-frames:v", "1", "-q:v", "4",
        "-pix_fmt", "yuvj420p", "-f", "mjpeg", "pipe:1",
    ];
    let args = before.iter().map(OsStr::new).chain([clip.as_os_str()]);
    run(args.chain(after.iter().map(OsStr::new))).await
}
