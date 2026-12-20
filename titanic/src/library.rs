//! The clip listing and the thumbnails that go with it.

use axum::{
    Json,
    body::Bytes,
    extract::{Path as UrlPath, State},
    http::{HeaderMap, StatusCode},
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::UNIX_EPOCH;
use tracing::error;

use crate::error::AppError;
use crate::{AppState, is_valid_video_file, playback};

pub const MAX_THUMBNAIL_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct Clip {
    /// Relative to the Clips directory; playback links are built from it.
    pub path: String,
    pub name: String,
    pub folder: String,
    pub size: u64,
    pub modified: i64,
    /// Seconds. Missing for formats other than MP4 and MOV.
    pub duration: Option<f64>,
    pub thumbnail: bool,
}

#[derive(Debug, Serialize)]
pub struct LibraryResponse {
    clips: Vec<Clip>,
}

struct CachedDuration {
    size: u64,
    modified: i64,
    duration: Option<f64>,
}

#[derive(Default)]
pub struct DurationCache(Mutex<HashMap<String, CachedDuration>>);

/// `GET /api/library` — every clip, newest first.
pub async fn list_clips(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<LibraryResponse>, AppError> {
    playback::authorize(&state, &headers, "/api/library").await?;

    let scan_state = state.clone();
    let scan = tokio::task::spawn_blocking(move || {
        scan(
            &scan_state.uploader.clips_dir(),
            &thumbnails_dir(&scan_state.data_dir),
            &scan_state.durations,
        )
    })
    .await
    .map_err(|e| AppError::InternalError(format!("Library scan crashed: {e}")))?;

    // One bad entry must not hide the rest. Reported here because the scan's thread
    // doesn't have this request's Sentry hub.
    if let Some(first) = scan.problems.first() {
        error!(count = scan.problems.len(), first, "Library scan skipped entries");
    }

    Ok(Json(LibraryResponse { clips: scan.clips }))
}

#[derive(Default)]
struct Scan {
    clips: Vec<Clip>,
    problems: Vec<String>,
}

fn scan(clips_dir: &Path, thumbnails_dir: &Path, durations: &DurationCache) -> Scan {
    let mut scan = Scan::default();

    let thumbnails: HashSet<String> = match fs::read_dir(thumbnails_dir) {
        Ok(entries) => entries
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .collect(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => HashSet::new(),
        Err(e) => {
            scan.problems.push(format!("thumbnails: {e}"));
            HashSet::new()
        }
    };

    walk(clips_dir, "", &mut scan);

    let mut cache = durations.0.lock().unwrap_or_else(PoisonError::into_inner);
    let mut fresh = HashMap::with_capacity(scan.clips.len());
    for clip in &mut scan.clips {
        clip.thumbnail = thumbnails.contains(&thumbnail_name(&clip.path));

        let duration = match cache.get(&clip.path) {
            Some(c) if c.size == clip.size && c.modified == clip.modified => c.duration,
            _ => match mp4_duration(&clips_dir.join(&clip.path)) {
                Ok(duration) => duration,
                Err(e) => {
                    scan.problems.push(format!("{}: {e}", clip.path));
                    continue;
                }
            },
        };
        clip.duration = duration;
        fresh.insert(
            clip.path.clone(),
            CachedDuration { size: clip.size, modified: clip.modified, duration },
        );
    }
    *cache = fresh;

    scan.clips.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.path.cmp(&b.path)));
    scan
}

fn walk(dir: &Path, folder: &str, scan: &mut Scan) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        // Gone since it was listed, or nothing has been uploaded yet.
        Err(e) if e.kind() == io::ErrorKind::NotFound => return,
        Err(e) => return scan.problems.push(format!("{folder:?}: {e}")),
    };

    for entry in entries {
        let Ok(entry) = entry.inspect_err(|e| scan.problems.push(format!("{folder:?}: {e}")))
        else {
            continue;
        };
        let name = match entry.file_name().into_string() {
            Ok(name) => name,
            Err(name) => {
                scan.problems.push(format!("{folder:?}: name is not UTF-8: {name:?}"));
                continue;
            }
        };
        // Includes uploads still being written and macOS "._" files.
        if name.starts_with('.') {
            continue;
        }
        let path = if folder.is_empty() { name.clone() } else { format!("{folder}/{name}") };

        // Doesn't follow symlinks, which resolve_clip would refuse to serve anyway.
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => {
                scan.problems.push(format!("{path}: {e}"));
                continue;
            }
        };

        if metadata.is_dir() {
            walk(&entry.path(), &path, scan);
        } else if metadata.is_file() && is_valid_video_file(&name) {
            let modified = metadata
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs() as i64);
            scan.clips.push(Clip {
                path,
                name,
                folder: folder.to_string(),
                size: metadata.len(),
                modified,
                duration: None,
                thumbnail: false,
            });
        }
    }
}

/// Reads the length out of an MP4 or MOV header. `None` if the file doesn't have one.
fn mp4_duration(path: &Path) -> io::Result<Option<f64>> {
    let is_mp4 = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| ["mp4", "mov", "m4v"].contains(&e.to_lowercase().as_str()));
    if !is_mp4 {
        return Ok(None);
    }

    let mut file = fs::File::open(path)?;
    let mut end = file.metadata()?.len();
    let mut pos = 0u64;

    // Real files have a handful of boxes before mvhd; the cap is for corrupt ones.
    for _ in 0..256 {
        if pos + 8 > end {
            return Ok(None);
        }
        file.seek(SeekFrom::Start(pos))?;
        let mut header_len = 8;
        let mut size = u64::from(read_u32(&mut file)?);
        let mut kind = [0u8; 4];
        file.read_exact(&mut kind)?;
        if size == 1 {
            if pos + 16 > end {
                return Ok(None);
            }
            size = read_u64(&mut file)?;
            header_len = 16;
        } else if size == 0 {
            size = end - pos;
        }
        // Also rejects a box that claims to run past its parent, as in a truncated file.
        if size < header_len || size > end - pos {
            return Ok(None);
        }

        match &kind {
            b"moov" => {
                end = pos + size;
                pos += header_len;
            }
            b"mvhd" => {
                if size < header_len + 32 {
                    return Ok(None);
                }
                let version = read_u32(&mut file)? >> 24;
                let (timescale, duration) = if version == 1 {
                    file.seek(SeekFrom::Current(16))?;
                    (read_u32(&mut file)?, read_u64(&mut file)?)
                } else {
                    file.seek(SeekFrom::Current(8))?;
                    (read_u32(&mut file)?, u64::from(read_u32(&mut file)?))
                };
                return Ok((timescale > 0 && duration > 0)
                    .then(|| duration as f64 / f64::from(timescale)));
            }
            _ => pos += size,
        }
    }
    Ok(None)
}

fn read_u32(reader: &mut impl Read) -> io::Result<u32> {
    let mut buf = [0; 4];
    reader.read_exact(&mut buf)?;
    Ok(u32::from_be_bytes(buf))
}

fn read_u64(reader: &mut impl Read) -> io::Result<u64> {
    let mut buf = [0; 8];
    reader.read_exact(&mut buf)?;
    Ok(u64::from_be_bytes(buf))
}

/// The file for a clip path, confined to the Clips directory even through symlinks.
pub async fn resolve_clip(clips_dir: &Path, path: &str) -> Result<PathBuf, AppError> {
    let not_found = || AppError::NotFound("Clip not found".into());

    let plain = Path::new(path)
        .components()
        .all(|c| matches!(c, Component::Normal(_)));
    if !plain || !is_valid_video_file(path) {
        return Err(not_found());
    }

    let canonicalize = async |p: &Path| match tokio::fs::canonicalize(p).await {
        Ok(path) => Ok(path),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Err(not_found()),
        Err(e) => Err(AppError::InternalError(format!("Failed to resolve clip: {e}"))),
    };
    let base = canonicalize(clips_dir).await?;
    let file = canonicalize(&base.join(path)).await?;
    if !file.starts_with(&base) || !file.is_file() {
        return Err(not_found());
    }
    Ok(file)
}

fn thumbnails_dir(data_dir: &str) -> PathBuf {
    Path::new(data_dir).join("thumbs")
}

/// Hashed because a clip's name may already be as long as the filesystem allows.
fn thumbnail_name(clip_path: &str) -> String {
    format!("{}.jpg", hex::encode(Sha256::digest(clip_path.as_bytes())))
}

pub fn thumbnail_path(data_dir: &str, clip_path: &str) -> PathBuf {
    thumbnails_dir(data_dir).join(thumbnail_name(clip_path))
}

/// Stores a clip's thumbnail. `None` removes the one left by an earlier clip at this path.
pub async fn set_thumbnail(
    data_dir: &str,
    clip_path: &str,
    jpeg: Option<&[u8]>,
) -> Result<(), AppError> {
    let failed = |e: io::Error| AppError::InternalError(format!("Failed to store thumbnail: {e}"));
    let target = thumbnail_path(data_dir, clip_path);

    let Some(jpeg) = jpeg else {
        return match tokio::fs::remove_file(&target).await {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(failed(e)),
            _ => Ok(()),
        };
    };

    if jpeg.len() > MAX_THUMBNAIL_BYTES || !jpeg.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Err(AppError::UploadError("Thumbnail must be a JPEG under 2 MB".into()));
    }
    let temp = target.with_extension(format!("{}.part", uuid::Uuid::new_v4().simple()));
    tokio::fs::create_dir_all(thumbnails_dir(data_dir)).await.map_err(failed)?;
    tokio::fs::write(&temp, jpeg).await.map_err(failed)?;
    tokio::fs::rename(&temp, &target).await.map_err(failed)
}

/// `PUT /api/thumbnail/{path}` — for clips uploaded before thumbnails existed.
pub async fn put_thumbnail(
    State(state): State<Arc<AppState>>,
    UrlPath(path): UrlPath<String>,
    headers: HeaderMap,
    jpeg: Bytes,
) -> Result<StatusCode, AppError> {
    playback::authorize(&state, &headers, &format!("/api/thumbnail/{path}")).await?;
    resolve_clip(&state.uploader.clips_dir(), &path).await?;
    set_thumbnail(&state.data_dir, &path, Some(&jpeg)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = (body.len() as u32 + 8).to_be_bytes().to_vec();
        out.extend(kind);
        out.extend(body);
        out
    }

    fn mvhd(version: u8, timescale: u32, duration: u64) -> Vec<u8> {
        let mut body = vec![version, 0, 0, 0];
        if version == 1 {
            body.extend([0; 16]);
            body.extend(timescale.to_be_bytes());
            body.extend(duration.to_be_bytes());
        } else {
            body.extend([0; 8]);
            body.extend(timescale.to_be_bytes());
            body.extend((duration as u32).to_be_bytes());
        }
        body.extend([0; 80]);
        mp4_box(b"mvhd", &body)
    }

    fn duration_of(bytes: &[u8]) -> Option<f64> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        fs::write(&path, bytes).unwrap();
        mp4_duration(&path).unwrap()
    }

    #[test]
    fn reads_duration_wherever_the_header_is() {
        let moov = mp4_box(b"moov", &mvhd(0, 1000, 60_500));
        let mdat = mp4_box(b"mdat", &[0; 500]);
        let ftyp = mp4_box(b"ftyp", b"isom0000");

        assert_eq!(duration_of(&[&ftyp[..], &moov, &mdat].concat()), Some(60.5));
        assert_eq!(duration_of(&[&ftyp[..], &mdat, &moov].concat()), Some(60.5));
    }

    #[test]
    fn reads_64_bit_boxes_and_version_1_headers() {
        let mut big_mdat = 1u32.to_be_bytes().to_vec();
        big_mdat.extend(b"mdat");
        big_mdat.extend(116u64.to_be_bytes());
        big_mdat.extend([0; 100]);
        let moov = mp4_box(b"moov", &mvhd(1, 90_000, 900_000));

        assert_eq!(duration_of(&[big_mdat, moov].concat()), Some(10.0));
    }

    #[test]
    fn broken_files_have_no_duration() {
        let moov = mp4_box(b"moov", &mvhd(0, 1000, 5000));
        let zero_timescale = mp4_box(b"moov", &mvhd(0, 0, 5000));

        for bytes in [&b""[..], b"junk", &[0; 4096], &[0xFF; 4096], &moov[..20], &zero_timescale] {
            assert_eq!(duration_of(bytes), None);
        }
    }

    #[test]
    fn scan_lists_nested_videos_only() {
        let dir = tempfile::tempdir().unwrap();
        let clips = dir.path().join("Clips");
        fs::create_dir_all(clips.join("Minecraft/raw")).unwrap();
        for name in ["a.mp4", "Minecraft/b?.MKV", "Minecraft/raw/c.mp4", "notes.txt", "._a.mp4", ".x.mp4.part"] {
            fs::write(clips.join(name), b"x").unwrap();
        }
        std::os::unix::fs::symlink("/etc", clips.join("escape")).unwrap();
        let thumbs = dir.path().join("thumbs");
        fs::create_dir(&thumbs).unwrap();
        fs::write(thumbs.join(thumbnail_name("a.mp4")), b"x").unwrap();

        let scan = scan(&clips, &thumbs, &DurationCache::default());

        assert!(scan.problems.is_empty(), "{:?}", scan.problems);
        let mut found: Vec<_> = scan
            .clips
            .iter()
            .map(|c| (c.path.as_str(), c.folder.as_str(), c.thumbnail))
            .collect();
        found.sort();
        assert_eq!(
            found,
            [
                ("Minecraft/b?.MKV", "Minecraft", false),
                ("Minecraft/raw/c.mp4", "Minecraft/raw", false),
                ("a.mp4", "", true),
            ]
        );
    }

    #[test]
    fn scan_survives_an_unreadable_folder() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.mp4"), b"x").unwrap();
        let locked = dir.path().join("locked");
        fs::create_dir(&locked).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let readable_anyway = fs::read_dir(&locked).is_ok(); // root ignores permissions

        let scan = scan(dir.path(), &dir.path().join("thumbs"), &DurationCache::default());
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(scan.clips.len(), 1);
        assert_eq!(scan.problems.len(), usize::from(!readable_anyway));
    }

    #[test]
    fn scan_of_a_missing_library_is_empty() {
        let dir = tempfile::tempdir().unwrap();
        let scan = scan(&dir.path().join("Clips"), &dir.path().join("thumbs"), &DurationCache::default());
        assert!(scan.clips.is_empty() && scan.problems.is_empty());
    }

    #[tokio::test]
    async fn resolve_clip_stays_inside_the_library() {
        let dir = tempfile::tempdir().unwrap();
        let clips = dir.path().join("Clips");
        fs::create_dir_all(clips.join("sub.mp4")).unwrap();
        fs::write(clips.join("ok.mp4"), b"x").unwrap();
        fs::write(clips.join("notes.txt"), b"x").unwrap();
        fs::write(dir.path().join("secret.mp4"), b"x").unwrap();
        std::os::unix::fs::symlink(dir.path().join("secret.mp4"), clips.join("link.mp4")).unwrap();
        let absolute = dir.path().join("secret.mp4").to_string_lossy().into_owned();

        assert!(resolve_clip(&clips, "ok.mp4").await.is_ok());
        for bad in ["../secret.mp4", "sub.mp4/../../secret.mp4", &absolute, "link.mp4", "notes.txt", "sub.mp4", "", "gone.mp4"] {
            assert!(
                matches!(resolve_clip(&clips, bad).await, Err(AppError::NotFound(_))),
                "{bad:?}"
            );
        }
    }
}
