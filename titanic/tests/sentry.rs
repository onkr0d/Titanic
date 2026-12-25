//! Checks what actually reaches Sentry, using a local server in its place.
//! One test, because the Sentry client and the tracing subscriber are process-wide.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::{Router, extract::State, routing::post};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use titanic::playback::PlaybackKey;
use tower::ServiceExt;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

type Envelopes = Arc<Mutex<Vec<String>>>;

async fn fake_sentry() -> (String, Envelopes) {
    let envelopes = Envelopes::default();
    let app = Router::new()
        .route(
            "/api/1/envelope/",
            post(async |State(seen): State<Envelopes>, body: String| {
                seen.lock().unwrap().push(body);
            }),
        )
        .with_state(envelopes.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dsn = format!("http://key@{}/1", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await });
    (dsn, envelopes)
}

/// Runs on a spawned task, so requests are spread over the runtime's threads.
async fn status(app: &Router<()>, uri: &str) -> StatusCode {
    let request = Request::get(uri)
        .header("host", "umbrel")
        .header("authorization", "Bearer secret-token")
        .body(Body::empty())
        .unwrap();
    tokio::spawn(app.clone().oneshot(request)).await.unwrap().unwrap().status()
}

/// Everything sent since the last call, as (events, transactions).
fn take(envelopes: &Envelopes) -> (Vec<String>, Vec<String>) {
    let client = sentry::Hub::main().client().expect("a client on the main hub");
    assert!(client.flush(Some(Duration::from_secs(5))));
    let all = std::mem::take(&mut *envelopes.lock().unwrap());
    for envelope in &all {
        assert!(!envelope.contains("secret-token"), "leaks a login token: {envelope}");
        assert!(!envelope.contains("sig="), "leaks a link signature: {envelope}");
    }
    let of_type = |kind: &str| -> Vec<String> {
        let marker = format!("\"type\":\"{kind}\"");
        all.iter().filter(|e| e.contains(&marker)).cloned().collect()
    };
    (of_type("event"), of_type("transaction"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn failures_reach_sentry_once_and_without_secrets() {
    tracing_subscriber::fmt()
        .with_test_writer()
        .finish()
        .with(sentry::integrations::tracing::layer())
        .init();

    let tmp = tempfile::tempdir().unwrap();
    let media = tmp.path().join("media");
    let config = titanic::config::Config {
        bind_address: String::new(),
        settings_bind_address: String::new(),
        firebase_project_id: "test".into(),
        plex_media_path: media.to_string_lossy().into_owned(),
        is_dev: true,
        dev_auth_bypass: true,
        data_dir: tmp.path().to_string_lossy().into_owned(),
    };
    let random_key = || uuid::Uuid::new_v4().simple().to_string();
    let (secret, other_secret) = (random_key(), random_key());
    let state = Arc::new(titanic::AppState {
        auth: titanic::auth::FirebaseAuth::new(&config).unwrap(),
        uploader: titanic::upload::VideoUploader::new(&config.plex_media_path).unwrap(),
        data_dir: config.data_dir.clone(),
        sentry_guard: Default::default(),
        playback_key: Some(PlaybackKey::new(&secret).unwrap()),
        durations: Default::default(),
        uploaders: titanic::uploaders::Uploaders::load(&config.data_dir),
    });
    let app = titanic::build_public_router(state.clone());
    let settings = titanic::build_private_router(state);

    // Touch every thread before Sentry exists, so each has a stale hub.
    for _ in 0..32 {
        assert_eq!(status(&app, "/api/library").await, StatusCode::OK);
    }

    // Turned on from the settings page, as in production.
    let (dsn, envelopes) = fake_sentry().await;
    let request = Request::put("/api/settings")
        .header("content-type", "application/json")
        .body(Body::from(format!(r#"{{"sentry_dsn":"{dsn}"}}"#)))
        .unwrap();
    let saved = tokio::spawn(settings.oneshot(request)).await.unwrap().unwrap();
    assert_eq!(saved.status(), StatusCode::OK);

    // A server error is one event, whichever thread it happens on.
    std::fs::write(media.join("Clips"), b"a file where the folder should be").unwrap();
    for _ in 0..16 {
        assert_eq!(status(&app, "/api/folders").await, StatusCode::INTERNAL_SERVER_ERROR);
    }
    let (events, _) = take(&envelopes);
    assert_eq!(events.len(), 16);
    assert!(events[0].contains("Failed to create Clips directory"));
    assert!(events[0].contains("/api/folders"), "the event should name the request");

    // An unreadable library is reported even though the request succeeds.
    assert_eq!(status(&app, "/api/library").await, StatusCode::OK);
    let (events, _) = take(&envelopes);
    assert_eq!(events.len(), 1);
    assert!(events[0].contains("Library scan skipped entries"));

    std::fs::remove_file(media.join("Clips")).unwrap();
    std::fs::create_dir(media.join("Clips")).unwrap();
    std::fs::write(media.join("Clips/a.mp4"), b"x").unwrap();

    let link = |key: &str, path: &str, expires_in: i64| {
        let exp = chrono::Utc::now().timestamp() + expires_in;
        format!("{path}?exp={exp}&sig={}", PlaybackKey::new(key).unwrap().sign(path, exp))
    };

    // Normal traffic: no events, and API calls are traced while playback isn't.
    assert_eq!(status(&app, &link(&secret, "/v/a.mp4", 60)).await, StatusCode::OK);
    assert_eq!(status(&app, &link(&secret, "/v/a.mp4", -60)).await, StatusCode::FORBIDDEN);
    assert_eq!(status(&app, "/health").await, StatusCode::OK);
    assert_eq!(status(&app, "/api/library").await, StatusCode::OK);
    let (events, transactions) = take(&envelopes);
    assert!(events.is_empty(), "{events:?}");
    assert_eq!(transactions.len(), 1);
    assert!(transactions[0].contains("GET /api/library"));

    // A signed link to nothing is a bug somewhere.
    assert_eq!(status(&app, &link(&secret, "/v/gone.mp4", 60)).await, StatusCode::NOT_FOUND);
    let (events, _) = take(&envelopes);
    assert_eq!(events.len(), 1);
    assert!(events[0].contains("gone.mp4"));

    // Mismatched keys fail every request but are reported once.
    for _ in 0..20 {
        let uri = link(&other_secret, "/v/a.mp4", 60);
        assert_eq!(status(&app, &uri).await, StatusCode::FORBIDDEN);
    }
    let (events, _) = take(&envelopes);
    assert_eq!(events.len(), 1);
    assert!(events[0].contains("same key"));
}
