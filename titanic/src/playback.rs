//! Signed playback links. The VPS signs them, and both it and this server check them,
//! so being on the tailnet is not enough to read a clip.

use axum::{
    Json,
    body::Body,
    extract::{Path as UrlPath, Query, Request, State},
    http::{HeaderMap, HeaderValue, header},
    response::Response,
};
use hmac::{Hmac, KeyInit, Mac};
use http_body_util::BodyExt;
use sentry::Hub;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use tower::ServiceExt;
use tower_http::services::ServeFile;
use tracing::{error, warn};

use crate::AppState;
use crate::error::AppError;
use crate::library;

const MIN_KEY_LEN: usize = 32;

/// One bad key makes every thumbnail on a page fail, so report it at most this often.
const BAD_SIGNATURE_REPORT_SECS: i64 = 600;

pub struct PlaybackKey(String);

impl PlaybackKey {
    pub fn new(key: &str) -> Result<Self, AppError> {
        let key = key.trim();
        if key.len() < MIN_KEY_LEN {
            return Err(AppError::ConfigError(format!(
                "Playback key must be at least {MIN_KEY_LEN} characters"
            )));
        }
        Ok(Self(key.to_string()))
    }

    /// `PLAYBACK_KEY` if set (dev and tests), else the key file, created on first start.
    pub fn load(data_dir: &str) -> Result<Self, AppError> {
        if let Ok(key) = std::env::var("PLAYBACK_KEY")
            && !key.is_empty()
        {
            return Self::new(&key);
        }
        Self::load_file(&Path::new(data_dir).join("playback.key"))
    }

    fn load_file(path: &Path) -> Result<Self, AppError> {
        let failed = |e| AppError::ConfigError(format!("Playback key file is unusable: {e}"));

        match std::fs::read_to_string(path) {
            Ok(key) => Self::new(&key),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let key = format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                );
                std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(path)
                    .and_then(|mut file| file.write_all(key.as_bytes()))
                    .map_err(failed)?;
                Self::new(&key)
            }
            Err(e) => Err(failed(e)),
        }
    }

    /// `url_path` is percent-decoded, so the two sides can't disagree over encoding.
    fn mac(&self, url_path: &str, exp: i64) -> Hmac<Sha256> {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.0.as_bytes())
            .expect("HMAC accepts keys of any length");
        mac.update(format!("{url_path}\n{exp}").as_bytes());
        mac
    }

    pub fn sign(&self, url_path: &str, exp: i64) -> String {
        hex::encode(self.mac(url_path, exp).finalize().into_bytes())
    }

    fn matches(&self, url_path: &str, exp: i64, sig: &str) -> bool {
        hex::decode(sig).is_ok_and(|sig| self.mac(url_path, exp).verify_slice(&sig).is_ok())
    }
}

#[derive(Deserialize)]
pub struct LinkQuery {
    exp: i64,
    sig: String,
    #[serde(default)]
    dl: Option<String>,
}

/// Accepts a Firebase login, or `Authorization: Signed {exp}:{sig}` from the VPS's
/// unattended jobs, which have no user to log in as.
pub async fn authorize(
    state: &AppState,
    headers: &HeaderMap,
    url_path: &str,
) -> Result<(), AppError> {
    let signed = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok()?.strip_prefix("Signed "));
    let Some(signed) = signed else {
        state.auth.verify_token(headers).await?;
        return Ok(());
    };
    let (exp, sig) = signed
        .split_once(':')
        .and_then(|(exp, sig)| Some((exp.parse().ok()?, sig)))
        .ok_or_else(|| AppError::Forbidden("Malformed signature".into()))?;
    verify(state, url_path, exp, sig)
}

fn verify(state: &AppState, url_path: &str, exp: i64, sig: &str) -> Result<(), AppError> {
    // Reported once at startup.
    let key = state
        .playback_key
        .as_ref()
        .ok_or_else(|| AppError::Unavailable("Playback is not configured".into()))?;

    if !key.matches(url_path, exp, sig) {
        report_bad_signature(url_path);
        return Err(AppError::Forbidden("Invalid link".into()));
    }
    if exp < chrono::Utc::now().timestamp() {
        return Err(AppError::Forbidden("Link expired".into()));
    }
    Ok(())
}

/// The VPS checks links first, so reaching this usually means the two keys differ.
fn report_bad_signature(url_path: &str) {
    static LAST_REPORT: AtomicI64 = AtomicI64::new(0);

    let now = chrono::Utc::now().timestamp();
    let last = LAST_REPORT.load(Ordering::Relaxed);
    if now - last >= BAD_SIGNATURE_REPORT_SECS
        && LAST_REPORT
            .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
    {
        error!(url_path, "Playback link has a bad signature; check that the VPS has the same key");
    } else {
        warn!(url_path, "Playback link has a bad signature");
    }
}

/// `GET /v/{path}` — a clip, with byte ranges. `?dl=1` downloads it.
pub async fn serve_clip(
    State(state): State<Arc<AppState>>,
    UrlPath(path): UrlPath<String>,
    Query(link): Query<LinkQuery>,
    request: Request,
) -> Result<Response, AppError> {
    verify(&state, &format!("/v/{path}"), link.exp, &link.sig)?;

    let file = library::resolve_clip(&state.uploader.clips_dir(), &path)
        .await
        .inspect_err(|e| error!(path, "Signed clip can't be served: {e}"))?;

    let mut response = serve_file(file, request).await;
    if link.dl.is_some() {
        let name = path.rsplit('/').next().unwrap_or(&path);
        response
            .headers_mut()
            .insert(header::CONTENT_DISPOSITION, attachment(name));
    }
    Ok(response)
}

/// `GET /t/{path}` — the thumbnail for the clip at `path`.
pub async fn serve_thumbnail(
    State(state): State<Arc<AppState>>,
    UrlPath(path): UrlPath<String>,
    Query(link): Query<LinkQuery>,
    request: Request,
) -> Result<Response, AppError> {
    verify(&state, &format!("/t/{path}"), link.exp, &link.sig)?;

    let file = library::thumbnail_path(&state.data_dir, &path);
    if !tokio::fs::try_exists(&file).await.unwrap_or(false) {
        return Err(AppError::NotFound("No thumbnail".into()));
    }
    Ok(serve_file(file, request).await)
}

async fn serve_file(file: PathBuf, request: Request) -> Response {
    let Ok(response) = ServeFile::new(&file).oneshot(request).await;

    // The body is sent after the handler returns, when this request's hub is no longer current.
    let hub = Hub::current();
    let mut response = response.map(|body| {
        Body::new(body.map_err(move |e| {
            Hub::run(hub.clone(), || error!(file = %file.display(), "Reading a file failed midway: {e}"));
            e
        }))
    });

    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=86400"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response
}

fn attachment(name: &str) -> HeaderValue {
    let encoded: String = name
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect();
    HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{encoded}"))
        .unwrap_or(HeaderValue::from_static("attachment"))
}

#[derive(Serialize)]
pub struct KeyResponse {
    key: String,
}

/// Private listener only: the key is copied from the settings page to the VPS.
pub async fn get_key(State(state): State<Arc<AppState>>) -> Result<Json<KeyResponse>, AppError> {
    let key = state
        .playback_key
        .as_ref()
        .ok_or_else(|| AppError::Unavailable("Playback is not configured".into()))?;
    Ok(Json(KeyResponse { key: key.0.clone() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signature_matches_the_shared_vector() {
        // Shared with the backend's tests, which sign the same link in Python.
        let vector: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/playback-vector.json")).unwrap();
        let text = |name: &str| vector[name].as_str().unwrap();

        let key = PlaybackKey::new(text("key")).unwrap();
        assert_eq!(key.sign(text("path"), vector["exp"].as_i64().unwrap()), text("sig"));
    }

    #[test]
    fn signature_covers_path_expiry_and_key() {
        let key = PlaybackKey::new(&"a".repeat(32)).unwrap();
        let other = PlaybackKey::new(&"b".repeat(32)).unwrap();
        let sig = key.sign("/v/a.mp4", 10);

        assert!(key.matches("/v/a.mp4", 10, &sig));
        assert!(!key.matches("/v/b.mp4", 10, &sig));
        assert!(!key.matches("/t/a.mp4", 10, &sig));
        assert!(!key.matches("/v/a.mp4", 11, &sig));
        assert!(!other.matches("/v/a.mp4", 10, &sig));
        assert!(!key.matches("/v/a.mp4", 10, "not hex"));
        assert!(!key.matches("/v/a.mp4", 10, ""));
    }

    #[test]
    fn key_file_is_created_once_and_private() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("playback.key");

        let first = PlaybackKey::load_file(&path).unwrap();
        let second = PlaybackKey::load_file(&path).unwrap();

        assert_eq!(first.0.len(), 64);
        assert_eq!(first.0, second.0);
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn short_or_empty_key_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("playback.key");
        std::fs::write(&path, "").unwrap();

        assert!(PlaybackKey::load_file(&path).is_err());
        assert!(PlaybackKey::new("short").is_err());
    }

    #[test]
    fn download_name_is_encoded() {
        assert_eq!(
            attachment("it's \"él\".mp4"),
            "attachment; filename*=UTF-8''it%27s%20%22%C3%A9l%22.mp4"
        );
    }
}
