pub mod auth;
pub mod config;
pub mod error;
pub mod library;
pub mod playback;
pub mod settings;
pub mod upload;

use axum::{
    Router,
    extract::{DefaultBodyLimit, Multipart, State},
    http::HeaderMap,
    response::Json,
    routing::{get, post, put},
};
use axum::extract::multipart::{Field, MultipartError};
use axum::http::{HeaderName, HeaderValue, Method};
use tower_http::{cors::CorsLayer, limit::RequestBodyLimitLayer, trace::TraceLayer};

use serde::{Deserialize, Serialize};
use sentry::Hub;
use sentry::integrations::tower::{SentryHttpLayer, SentryLayer};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::fs::File;
use tokio::io::AsyncWriteExt;
use tracing::{error, info};

use error::AppError;
use upload::SpaceInfo;

#[derive(Debug, Serialize, Deserialize)]
struct HealthResponse {
    status: String,
    timestamp: chrono::DateTime<chrono::Utc>,
}

#[derive(Debug, Serialize, Deserialize)]
struct UploadResponse {
    message: String,
    filename: String,
    plex_path: String,
    /// Relative to the Clips directory, as in `/api/library`.
    path: String,
    thumbnail: bool,
    folder: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct FoldersResponse {
    folders: Vec<String>,
}

pub struct AppState {
    pub auth: auth::FirebaseAuth,
    pub uploader: upload::VideoUploader,
    pub data_dir: String,
    pub sentry_guard: settings::SentryGuard,
    /// `None` if the key is unusable: playback is off, uploads still work.
    pub playback_key: Option<playback::PlaybackKey>,
    pub durations: library::DurationCache,
}

impl From<MultipartError> for AppError {
    fn from(err: MultipartError) -> Self {
        AppError::UploadError(err.body_text())
    }
}

const CONTENT_LENGTH_LIMIT: usize = 20 * 1024 * 1024 * 1024; // 20GB

const SETTINGS_BODY_LIMIT: usize = 64 * 1024; // 64KB

/// Gives each request its own Sentry scope. Based on the main hub, which settings changes
/// update, rather than the worker thread's copy, which they don't.
fn request_hub<B>(_: &axum::http::Request<B>) -> Arc<Hub> {
    Arc::new(Hub::new_from_top(Hub::main()))
}

/// Published port (3029): every route verifies a token or a signed link; no settings writes.
pub fn build_public_router(state: Arc<AppState>) -> Router<()> {
    let cors = CorsLayer::new()
        .allow_origin([
            HeaderValue::from_static("https://titanic.ivan.boston"),
            HeaderValue::from_static("http://localhost:5173"),
            HeaderValue::from_static("http://localhost:6969"),
            HeaderValue::from_static("http://localhost:5002"),
        ])
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::OPTIONS,
        ])
        .allow_headers([
            HeaderName::from_static("content-type"),
            HeaderName::from_static("authorization"),
            HeaderName::from_static("x-firebase-appcheck"),
            HeaderName::from_static("baggage"),
            HeaderName::from_static("sentry-trace"),
        ]);

    let api = Router::new()
        .route("/api/upload", post(upload_video))
        .route("/api/space", get(space_check))
        .route("/api/folders", get(list_folders))
        .route("/api/library", get(library::list_clips))
        .route(
            "/api/thumbnail/{*path}",
            put(library::put_thumbnail)
                .layer(DefaultBodyLimit::max(library::MAX_THUMBNAIL_BYTES)),
        )
        .route("/api/settings", get(settings::get_public_settings))
        .layer(SentryHttpLayer::default().enable_transaction());

    // No SentryHttpLayer: a player sends many range requests, and it would record link signatures.
    let media = Router::new()
        .route("/v/{*path}", get(playback::serve_clip))
        .route("/t/{*path}", get(playback::serve_thumbnail));

    Router::new()
        .route("/health", get(health_check))
        .merge(api)
        .merge(media)
        .layer(TraceLayer::new_for_http().on_failure(())) // AppError already reports these
        .layer(SentryLayer::new(request_hub))
        .layer(cors)
        .layer(DefaultBodyLimit::disable())
        .layer(RequestBodyLimitLayer::new(CONTENT_LENGTH_LIMIT))
        .with_state(state)
}

/// Unpublished port (3031): no token checks, Umbrel's app_proxy is the auth.
pub fn build_private_router(state: Arc<AppState>) -> Router<()> {
    Router::new()
        // app_proxy initialCheck
        .route("/health", get(health_check))
        .route("/", get(settings::settings_page))
        .route("/settings", get(settings::settings_page))
        .route("/api/settings", get(settings::get_settings).put(settings::put_settings))
        .route("/api/folders", get(list_folders_local))
        .route("/api/playback-key", get(playback::get_key))
        .layer(TraceLayer::new_for_http().on_failure(())) // AppError already reports these
        .layer(SentryLayer::new(request_hub))
        .layer(RequestBodyLimitLayer::new(SETTINGS_BODY_LIMIT))
        .with_state(state)
}

async fn health_check() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "healthy".to_string(),
        timestamp: chrono::Utc::now(),
    })
}

/// Deletes a partial upload however the request ends.
struct TempUpload(PathBuf);

impl Drop for TempUpload {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Reads a small field. `None` if it's over `max`, with the rest read and discarded.
async fn read_small_field(mut field: Field<'_>, max: usize) -> Result<Option<Vec<u8>>, AppError> {
    let mut data = Vec::new();
    let mut too_big = false;
    while let Some(chunk) = field.chunk().await? {
        too_big |= data.len() + chunk.len() > max;
        if !too_big {
            data.extend_from_slice(&chunk);
        }
    }
    Ok((!too_big).then_some(data))
}

async fn upload_video(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Result<Json<UploadResponse>, AppError> {
    info!("Received an upload request");
    // Log headers for debugging, redacting sensitive values
    const SENSITIVE_HEADERS: &[&str] = &["authorization", "cookie", "x-firebase-appcheck"];
    for (key, value) in headers.iter() {
        if SENSITIVE_HEADERS.contains(&key.as_str()) {
            info!("Header: {} = [REDACTED]", key.as_str());
        } else {
            info!("Header: {} = {:?}", key.as_str(), value);
        }
    }

    // Verify Firebase authentication
    let user = state.auth.verify_token(&headers).await?;
    info!("Upload request from user: {}", user.email);

    // Create a temporary file to stream the upload
    let temp_dir = std::env::temp_dir();
    let temp_file_path = temp_dir.join(format!(
        "upload_{}_{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
        "tempfile"
    ));
    let mut temp_file = File::create(&temp_file_path)
        .await
        .map_err(|e| AppError::InternalError(format!("Failed to create temp file: {e}")))?;
    let _cleanup = TempUpload(temp_file_path.clone());

    // Extract file and folder from multipart
    let mut filename: Option<String> = None;
    let mut folder: Option<String> = None;
    let mut thumbnail: Option<Vec<u8>> = None;
    let mut field_found = false;

    info!("Starting multipart processing");

    while let Some(field) = multipart.next_field().await? {
        match field.name() {
            Some("file") => {
                filename = field.file_name().map(|f| f.to_owned());
                field_found = true;

                let mut field_stream = field;
                while let Some(chunk) = field_stream.chunk().await? {
                    temp_file.write_all(&chunk).await.map_err(|e| {
                        AppError::InternalError(format!("Failed to write to temp file: {e}"))
                    })?;
                }
                // Don't break - continue processing other fields
            }
            Some("folder") => {
                if let Ok(text) = field.text().await {
                    folder = if text.trim().is_empty() {
                        None
                    } else {
                        Some(text.trim().to_string())
                    };
                    info!("Received folder parameter: {:?}", folder);
                }
            }
            Some("thumbnail") => {
                thumbnail = read_small_field(field, library::MAX_THUMBNAIL_BYTES).await?;
                if thumbnail.is_none() {
                    error!("Ignoring an oversized thumbnail");
                }
            }
            Some(other) => {
                info!("Received other field: {}", other);
            }
            _ => {} // Ignore other fields
        }
    }

    // Ensure the temp file is closed
    drop(temp_file);

    if !field_found {
        return Err(AppError::UploadError(
            "No 'file' field in multipart request".to_string(),
        ));
    }

    let filename =
        filename.ok_or_else(|| AppError::UploadError("No filename provided".to_string()))?;

    // Validate file extension
    if !is_valid_video_file(&filename) {
        return Err(AppError::UploadError("Invalid file type".to_string()));
    }

    // Upload to Plex media directory by moving the temp file
    info!(
        "About to save video: filename={}, folder={:?}",
        filename, folder
    );
    let plex_path = state
        .uploader
        .upload_video(&filename, &temp_file_path, folder.as_deref())
        .await?;
    info!("Upload completed, saved to: {}", plex_path);

    let path = PathBuf::from(&plex_path)
        .strip_prefix(state.uploader.clips_dir())
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(|e| AppError::InternalError(format!("Saved outside the library: {e}")))?;

    // The video is already saved, so a thumbnail problem must not fail the upload.
    let stored = library::set_thumbnail(&state.data_dir, &path, thumbnail.as_deref())
        .await
        .inspect_err(|e| error!(path, "Saved a clip without its thumbnail: {e}"));

    info!("Successfully saved {} to {}", filename, plex_path);

    Ok(Json(UploadResponse {
        message: "File saved successfully".to_string(),
        filename,
        plex_path,
        path,
        thumbnail: stored.is_ok() && thumbnail.is_some(),
        folder: folder.clone(),
    }))
}

async fn space_check(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<SpaceInfo>, AppError> {
    // Verify Firebase authentication
    let _user = state.auth.verify_token(&headers).await?;

    let space_info = state.uploader.get_space_info().await?;

    Ok(Json(space_info))
}

async fn list_folders(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<FoldersResponse>, AppError> {
    state.auth.verify_token(&headers).await?;

    folders_response(&state).await
}

async fn list_folders_local(
    State(state): State<Arc<AppState>>,
) -> Result<Json<FoldersResponse>, AppError> {
    folders_response(&state).await
}

async fn folders_response(state: &AppState) -> Result<Json<FoldersResponse>, AppError> {
    let folders = state.uploader.list_folders().await?;

    Ok(Json(FoldersResponse { folders }))
}

pub(crate) fn is_valid_video_file(filename: &str) -> bool {
    let valid_extensions = [
        "mp4", "avi", "mov", "mkv", "wmv", "flv", "m4v", "webm", "ts",
    ];

    if let Some(extension) = filename.split('.').next_back() {
        valid_extensions.contains(&extension.to_lowercase().as_str())
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_video_extensions() {
        for ext in ["mp4", "avi", "mov", "mkv", "wmv", "flv", "m4v", "webm", "ts"] {
            assert!(
                is_valid_video_file(&format!("video.{ext}")),
                "{ext} should be valid"
            );
        }
    }

    #[test]
    fn invalid_extensions_rejected() {
        assert!(!is_valid_video_file("image.jpg"));
        assert!(!is_valid_video_file("doc.pdf"));
        assert!(!is_valid_video_file("script.exe"));
        assert!(!is_valid_video_file("archive.zip"));
    }

    #[test]
    fn no_extension_rejected() {
        assert!(!is_valid_video_file("videofile"));
    }

    #[test]
    fn case_insensitive() {
        assert!(is_valid_video_file("video.MP4"));
        assert!(is_valid_video_file("video.MkV"));
        assert!(is_valid_video_file("video.AVI"));
    }
}
