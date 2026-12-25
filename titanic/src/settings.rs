use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use path_clean::PathClean;
use sentry::types::Dsn;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex;
use tracing::{info, warn};

use crate::AppState;
use crate::error::AppError;

// ---------------------------------------------------------------------------
// Settings struct
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Settings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sentry_dsn: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sentry_environment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sentry_traces_sample_rate: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub people: Option<Vec<Person>>,
}

/// Someone who uploads clips.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Person {
    pub email: String,
    pub name: String,
    /// Leaves them out of the library's filter. Their clips still show their name.
    #[serde(default)]
    pub hidden: bool,
}

/// Tidies the list, or says what's wrong with it.
fn check_people(people: &mut [Person]) -> Result<(), String> {
    for person in people.iter_mut() {
        person.name = person.name.trim().into();
        person.email = person.email.trim().to_lowercase();
        if person.name.is_empty() || !person.email.contains('@') {
            return Err("Everyone needs a name and an email address".into());
        }
    }
    for (i, a) in people.iter().enumerate() {
        for b in &people[i + 1..] {
            if a.email == b.email || a.name.eq_ignore_ascii_case(&b.name) {
                return Err(format!("{} is listed twice", b.name));
            }
        }
    }
    Ok(())
}

impl Settings {
    /// Load settings from a JSON file.  Returns `Default` when the file does
    /// not exist or cannot be parsed.
    pub fn load(path: &Path) -> Self {
        match std::fs::read_to_string(path) {
            Ok(contents) => serde_json::from_str(&contents).unwrap_or_else(|e| {
                warn!("Failed to parse settings file: {e}; using defaults");
                Self::default()
            }),
            Err(_) => Self::default(),
        }
    }

    /// Persist settings to a JSON file, creating parent dirs if needed.
    pub fn save(&self, path: &Path) -> anyhow::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(self)?;
        std::fs::write(path, json)?;
        Ok(())
    }

    /// Resolve the path to the settings file for a given data directory.
    pub fn file_path(data_dir: &str) -> PathBuf {
        let base = Path::new(data_dir);
        // Canonicalize to resolve symlinks and .. components; fall back to
        // lexical cleaning so .. is still stripped when the path doesn't exist yet.
        let canonical_base = base.canonicalize().unwrap_or_else(|_| base.to_path_buf().clean());
        canonical_base.join("settings.json")
    }
}

// ---------------------------------------------------------------------------
// Sentry initialisation
// ---------------------------------------------------------------------------

pub type SentryGuard = Arc<Mutex<Option<sentry::ClientInitGuard>>>;

/// Initialise (or re-initialise) the Sentry SDK from the given settings,
/// falling back to environment variables for any field not set.
pub fn init_sentry(settings: &Settings) -> Option<sentry::ClientInitGuard> {
    let dsn = settings
        .sentry_dsn
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| std::env::var("SENTRY_DSN").ok().filter(|s| !s.is_empty()));

    // sentry::init panics on an invalid DSN.
    let dsn = match dsn?.trim().parse::<Dsn>() {
        Ok(dsn) => dsn,
        Err(e) => {
            // Runs before tracing is set up, so warn! would be lost.
            eprintln!("Invalid Sentry DSN ({e}); starting without Sentry");
            return None;
        }
    };

    let environment = settings
        .sentry_environment
        .clone()
        .or_else(|| std::env::var("SENTRY_ENVIRONMENT").ok());

    let traces_sample_rate = settings
        .sentry_traces_sample_rate
        .or_else(|| {
            std::env::var("SENTRY_TRACES_SAMPLE_RATE")
                .ok()
                .and_then(|v| {
                    v.trim().parse::<f32>().ok().or_else(|| {
                        warn!("Invalid SENTRY_TRACES_SAMPLE_RATE={v}; ignoring");
                        None
                    })
                })
        })
        .unwrap_or(1.0);

    // ClientOptions::traces_sample_rate panics outside [0, 1].
    let traces_sample_rate = if (0.0..=1.0).contains(&traces_sample_rate) {
        traces_sample_rate
    } else {
        warn!("Sentry traces_sample_rate={traces_sample_rate} is outside [0, 1]; using 1.0");
        1.0
    };

    info!("Initialising Sentry (environment={environment:?}, traces_sample_rate={traces_sample_rate})");

    let mut options = sentry::ClientOptions::new()
        // SENTRY_RELEASE is baked into the image; the crate version never changes.
        .maybe_release(
            std::env::var("SENTRY_RELEASE")
                .ok()
                .filter(|r| !r.is_empty())
                .map(Into::into)
                .or(sentry::release_name!()),
        )
        .send_default_pii(true)
        .traces_sample_rate(traces_sample_rate);
    if let Some(environment) = environment {
        options = options.environment(environment);
    }

    let guard = sentry::init((dsn, options));
    // init only updates this thread's hub, but requests take theirs from the main one.
    sentry::Hub::main().bind_client(sentry::Hub::current().client());
    Some(guard)
}

/// Re-initialise Sentry with new settings and store the guard.
pub async fn reinit_sentry(settings: &Settings, guard: &SentryGuard) {
    let mut g = guard.lock().await;
    // Drop the old guard (shuts down the old client).
    *g = None;
    // Init with the new settings.
    *g = init_sentry(settings);
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

static SETTINGS_HTML: &str = include_str!("settings.html");

/// `GET /settings` — serve the settings page.
pub async fn settings_page() -> impl IntoResponse {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        SETTINGS_HTML,
    )
}

/// Separate struct so a new `Settings` field can't leak onto the tailnet.
#[derive(Debug, Serialize, Deserialize)]
pub struct PublicSettings {
    pub default_folder: Option<String>,
}

pub async fn get_public_settings(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<PublicSettings>, AppError> {
    state.auth.verify_token(&headers).await?;

    let path = Settings::file_path(&state.data_dir);
    let settings = Settings::load(&path);

    Ok(Json(PublicSettings {
        default_folder: settings.default_folder,
    }))
}

/// `GET /api/settings` — return current saved settings as JSON.
pub async fn get_settings(
    State(state): State<Arc<AppState>>,
) -> Json<Settings> {
    let path = Settings::file_path(&state.data_dir);
    Json(Settings::load(&path))
}

/// `PUT /api/settings` — save settings and hot-reload Sentry.
pub async fn put_settings(
    State(state): State<Arc<AppState>>,
    Json(mut payload): Json<Settings>,
) -> Result<Json<Settings>, (StatusCode, Json<serde_json::Value>)> {
    // Validate traces sample rate if provided.
    if let Some(rate) = payload.sentry_traces_sample_rate {
        if !(0.0..=1.0).contains(&rate) {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "sentry_traces_sample_rate must be between 0.0 and 1.0"
                })),
            ));
        }
    }

    if let Some(dsn) = payload.sentry_dsn.as_deref().filter(|s| !s.is_empty())
        && let Err(e) = dsn.trim().parse::<Dsn>()
    {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("sentry_dsn is not valid: {e}") })),
        ));
    }

    let path = Settings::file_path(&state.data_dir);

    match &mut payload.people {
        Some(people) => check_people(people)
            .map_err(|e| (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e }))))?,
        None => payload.people = Settings::load(&path).people,
    }

    payload.save(&path).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("Failed to save settings: {e}") })),
        )
    })?;

    info!("Settings saved to {}", path.display());

    // Hot-reload Sentry.
    reinit_sentry(&payload, &state.sentry_guard).await;

    Ok(Json(payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn load_missing_file_returns_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("does_not_exist").join("settings.json");
        let settings = Settings::load(&path);
        assert!(settings.sentry_dsn.is_none());
        assert!(settings.sentry_environment.is_none());
        assert!(settings.sentry_traces_sample_rate.is_none());
        assert!(settings.default_folder.is_none());
    }

    #[test]
    fn save_and_load_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");

        let original = Settings {
            sentry_dsn: Some("https://example@sentry.io/123".into()),
            sentry_environment: Some("test".into()),
            sentry_traces_sample_rate: Some(0.5),
            default_folder: Some("Movies".into()),
            people: Some(vec![Person { email: "a@b.c".into(), name: "A".into(), hidden: true }]),
        };

        original.save(&path).unwrap();
        let loaded = Settings::load(&path);

        assert_eq!(loaded.sentry_dsn, original.sentry_dsn);
        assert_eq!(loaded.sentry_environment, original.sentry_environment);
        assert_eq!(loaded.sentry_traces_sample_rate, original.sentry_traces_sample_rate);
        assert_eq!(loaded.default_folder, original.default_folder);
        assert_eq!(loaded.people, original.people);
    }

    #[test]
    fn init_sentry_tolerates_out_of_range_sample_rate() {
        let settings = Settings {
            sentry_dsn: Some("https://key@o0.ingest.sentry.io/0".into()),
            sentry_traces_sample_rate: Some(5.0),
            ..Default::default()
        };
        assert!(init_sentry(&settings).is_some());
    }

    #[test]
    fn init_sentry_tolerates_invalid_dsn() {
        for dsn in ["not a dsn", "https://o0.ingest.sentry.io/0", "   "] {
            let settings = Settings {
                sentry_dsn: Some(dsn.into()),
                ..Default::default()
            };
            assert!(init_sentry(&settings).is_none(), "{dsn:?}");
        }
    }

    #[test]
    fn load_malformed_json_returns_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, "not json at all").unwrap();

        let settings = Settings::load(&path);
        assert!(settings.sentry_dsn.is_none());
    }

    #[test]
    fn file_path_construction() {
        let dir = tempfile::tempdir().unwrap();
        let path = Settings::file_path(dir.path().to_str().unwrap());
        let expected = dir.path().canonicalize().unwrap().join("settings.json");
        assert_eq!(path, expected);
    }

    #[test]
    fn save_creates_parent_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("deep").join("settings.json");

        let settings = Settings::default();
        settings.save(&path).unwrap();

        assert!(path.exists());
    }
}
