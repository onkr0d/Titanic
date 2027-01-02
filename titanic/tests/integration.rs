//! Integration tests that spin up the full axum router and exercise
//! endpoints via `tower::ServiceExt::oneshot`.  All tests run with
//! `is_dev: true` in the config so Firebase auth is bypassed.

use axum::body::Body;
use axum::http::{Request, StatusCode, Method, header};
use axum::Router;
use http_body_util::BodyExt;
use tower::ServiceExt;

use std::sync::{Arc, LazyLock};
use tokio::sync::Mutex;

// We build the router the same way `main()` does, but pointed at temp dirs.

static PLAYBACK_KEY: LazyLock<String> = LazyLock::new(|| uuid::Uuid::new_v4().simple().to_string());

/// Build a test router with dev-mode auth and temp directories.
/// State is consumed via `.with_state()`, so the router is `Router<()>`.
fn test_app() -> (Router<()>, tempfile::TempDir) {
    let (_public, private, tmp) = test_apps(true);
    (private, tmp)
}

/// `bypass_auth` mirrors `DEV_AUTH_BYPASS`.
fn test_state(bypass_auth: bool) -> (Arc<titanic::AppState>, tempfile::TempDir) {
    // Create temp dirs for media and data
    let tmp = tempfile::tempdir().unwrap();
    let media_dir = tmp.path().join("media");
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&media_dir).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();

    let config = titanic::config::Config {
        bind_address: "0.0.0.0:0".into(),
        settings_bind_address: "0.0.0.0:0".into(),
        firebase_project_id: "test-project".into(),
        plex_media_path: media_dir.to_string_lossy().into_owned(),
        is_dev: true,
        dev_auth_bypass: bypass_auth,
        data_dir: data_dir.to_string_lossy().into_owned(),
    };

    let auth = titanic::auth::FirebaseAuth::new(&config).unwrap();
    let uploader = titanic::upload::VideoUploader::new(&config.plex_media_path).unwrap();

    let sentry_guard = Arc::new(Mutex::new(None));

    let state = Arc::new(titanic::AppState {
        auth,
        uploader,
        uploaders: titanic::uploaders::Uploaders::load(&config.data_dir),
        data_dir: config.data_dir,
        sentry_guard,
        playback_key: Some(titanic::playback::PlaybackKey::new(&PLAYBACK_KEY).unwrap()),
        durations: Default::default(),
    });

    (state, tmp)
}

fn test_apps(bypass_auth: bool) -> (Router<()>, Router<()>, tempfile::TempDir) {
    let (state, tmp) = test_state(bypass_auth);
    let public = titanic::build_public_router(state.clone());
    let private = titanic::build_private_router(state);

    (public, private, tmp)
}

fn public_app() -> (Router<()>, tempfile::TempDir) {
    let (public, _private, tmp) = test_apps(true);
    (public, tmp)
}

async fn status_of(app: Router<()>, method: Method, uri: &str, body: Body) -> StatusCode {
    app.oneshot(
        Request::builder()
            .method(method)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json")
            .body(body)
            .unwrap(),
    )
    .await
    .unwrap()
    .status()
}

#[tokio::test]
async fn health_check_returns_200() {
    let (app, _tmp) = public_app();

    let resp = app
        .oneshot(
            Request::builder()
                .uri("/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);

    let body = resp.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["status"], "healthy");
}

#[tokio::test]
async fn settings_page_returns_html() {
    let (app, _tmp) = test_app();

    let resp = app
        .oneshot(
            Request::builder()
                .uri("/settings")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);
    let ct = resp.headers().get(header::CONTENT_TYPE).unwrap();
    assert!(ct.to_str().unwrap().contains("text/html"));
}

#[tokio::test]
async fn get_settings_returns_json() {
    let (app, _tmp) = test_app();

    let resp = app
        .oneshot(
            Request::builder()
                .uri("/api/settings")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);

    let body = resp.into_body().collect().await.unwrap().to_bytes();
    let _json: serde_json::Value = serde_json::from_slice(&body).unwrap();
}

#[tokio::test]
async fn put_settings_valid_payload() {
    let (app, _tmp) = test_app();

    let payload = serde_json::json!({
        "sentry_dsn": "https://example@sentry.io/123",
        "sentry_traces_sample_rate": 0.5
    });

    let resp = app
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/api/settings")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::to_vec(&payload).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);
}

#[tokio::test]
async fn put_settings_invalid_rate_returns_400() {
    let (app, _tmp) = test_app();

    let payload = serde_json::json!({
        "sentry_traces_sample_rate": 2.0
    });

    let resp = app
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/api/settings")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::to_vec(&payload).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn put_settings_invalid_dsn_is_rejected_and_not_saved() {
    let (app, tmp) = test_app();
    let body = Body::from(r#"{"sentry_dsn":"not a dsn"}"#);

    let status = status_of(app, Method::PUT, "/api/settings", body).await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(!tmp.path().join("data/settings.json").exists());
}

#[tokio::test]
async fn get_folders_returns_json() {
    let (app, _tmp) = test_app();

    let resp = app
        .oneshot(
            Request::builder()
                .uri("/api/folders")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(resp.status(), StatusCode::OK);

    let body = resp.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(json["folders"].is_array());
}


// Listener split: settings routes must not be reachable from the published port.

#[tokio::test]
async fn settings_page_is_absent_from_public_router() {
    for uri in ["/", "/settings"] {
        let (app, _tmp) = public_app();
        assert_eq!(
            status_of(app, Method::GET, uri, Body::empty()).await,
            StatusCode::NOT_FOUND,
            "GET {uri} must not exist on the public listener"
        );
    }
}

#[tokio::test]
async fn public_router_refuses_settings_writes() {
    let (public, private, _tmp) = test_apps(true);

    // 405: the path exists as a GET-only redacted view
    assert_eq!(
        status_of(
            public,
            Method::PUT,
            "/api/settings",
            Body::from(r#"{"sentry_dsn":"https://evil@example.com/1"}"#)
        )
        .await,
        StatusCode::METHOD_NOT_ALLOWED
    );

    let resp = private
        .oneshot(
            Request::builder()
                .uri("/api/settings")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();

    assert!(
        json.get("sentry_dsn").is_none(),
        "public PUT must not reach the settings store, got: {json}"
    );
}

#[tokio::test]
async fn private_router_still_serves_settings_page_and_put() {
    let (_public, private, _tmp) = test_apps(true);

    assert_eq!(
        status_of(private.clone(), Method::GET, "/settings", Body::empty()).await,
        StatusCode::OK
    );
    assert_eq!(
        status_of(
            private,
            Method::PUT,
            "/api/settings",
            Body::from(r#"{"default_folder":"Movies"}"#)
        )
        .await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn public_settings_view_omits_the_sentry_dsn() {
    let (public, private, _tmp) = test_apps(true);

    let resp = private
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/api/settings")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"sentry_dsn":"https://secret@sentry.io/42","default_folder":"Movies"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let resp = public
        .oneshot(
            Request::builder()
                .uri("/api/settings")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let body = resp.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();

    assert_eq!(json["default_folder"], "Movies");
    assert!(
        json.get("sentry_dsn").is_none(),
        "sentry_dsn must never cross the tailnet, got: {json}"
    );
}

#[tokio::test]
async fn public_routes_reject_missing_token_without_the_dev_bypass() {
    for uri in ["/api/folders", "/api/library", "/api/settings", "/api/space"] {
        let (public, _private, _tmp) = test_apps(false);
        assert_eq!(
            status_of(public, Method::GET, uri, Body::empty()).await,
            StatusCode::UNAUTHORIZED,
            "{uri} must require a token on the public listener"
        );
    }
}

#[tokio::test]
async fn health_stays_open_on_both_routers() {
    let (public, private, _tmp) = test_apps(true);

    for app in [public, private] {
        assert_eq!(
            status_of(app, Method::GET, "/health", Body::empty()).await,
            StatusCode::OK
        );
    }
}

// Library and playback

struct Reply {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap()
    }
}

async fn send(app: &Router<()>, request: Request<Body>) -> Reply {
    let resp = app.clone().oneshot(request).await.unwrap();
    Reply {
        status: resp.status(),
        headers: resp.headers().clone(),
        body: resp.into_body().collect().await.unwrap().to_bytes().to_vec(),
    }
}

async fn get_uri(app: &Router<()>, uri: &str) -> Reply {
    send(app, Request::get(uri).body(Body::empty()).unwrap()).await
}

fn encode(path: &str) -> String {
    path.bytes()
        .map(|b| match b {
            b'/' | b'.' => (b as char).to_string(),
            b if b.is_ascii_alphanumeric() => (b as char).to_string(),
            b => format!("%{b:02X}"),
        })
        .collect()
}

fn link_at(path: &str, expires_in: i64) -> String {
    let key = titanic::playback::PlaybackKey::new(&PLAYBACK_KEY).unwrap();
    let exp = chrono::Utc::now().timestamp() + expires_in;
    format!("{}?exp={exp}&sig={}", encode(path), key.sign(path, exp))
}

fn link(path: &str) -> String {
    link_at(path, 60)
}

fn upload_request(fields: &[(&str, Option<&str>, &[u8])]) -> Request<Body> {
    let mut body = Vec::new();
    for (name, filename, data) in fields {
        let filename = filename.map(|f| format!("; filename=\"{f}\"")).unwrap_or_default();
        body.extend(
            format!("--XX\r\nContent-Disposition: form-data; name=\"{name}\"{filename}\r\n\r\n")
                .as_bytes(),
        );
        body.extend(*data);
        body.extend(b"\r\n");
    }
    body.extend(b"--XX--\r\n");
    Request::post("/api/upload")
        .header(header::CONTENT_TYPE, "multipart/form-data; boundary=XX")
        .body(Body::from(body))
        .unwrap()
}

const JPEG: &[u8] = b"\xFF\xD8\xFF\xE0 not really a picture";

#[tokio::test]
async fn upload_appears_in_the_library_and_plays() {
    let (app, tmp) = public_app();
    let path = "RV There Yet?/100% it's #1.mp4";
    let data_dir = tmp.path().join("data");
    titanic::library::set_thumbnail(data_dir.to_str().unwrap(), path, JPEG).await.unwrap();

    let uploaded = send(
        &app,
        upload_request(&[
            ("folder", None, b"RV There Yet?"),
            ("file", Some("100% it's #1.mp4"), b"0123456789"),
        ]),
    )
    .await;
    assert_eq!(uploaded.status, StatusCode::OK);
    let uploaded = uploaded.json();
    assert_eq!(uploaded["path"], path);

    let library = get_uri(&app, "/api/library").await.json();
    let clip = &library["clips"][0];
    assert_eq!(library["clips"].as_array().unwrap().len(), 1);
    assert_eq!(clip["path"], path);
    assert_eq!(clip["name"], "100% it's #1.mp4");
    assert_eq!(clip["folder"], "RV There Yet?");
    assert_eq!(clip["size"], 10);
    assert_eq!(clip["thumbnail"], false, "an earlier clip's thumbnail must not stay");

    let video = get_uri(&app, &link(&format!("/v/{path}"))).await;
    assert_eq!(video.status, StatusCode::OK);
    assert_eq!(video.headers[header::CONTENT_TYPE], "video/mp4");
    assert_eq!(video.headers[header::ACCEPT_RANGES], "bytes");
    assert!(!video.headers.contains_key(header::CONTENT_DISPOSITION));
    assert_eq!(video.body, b"0123456789");

    let left: Vec<_> = std::fs::read_dir(tmp.path().join("media/Clips/RV There Yet?"))
        .unwrap()
        .collect();
    assert_eq!(left.len(), 1, "no partial copy may be left behind");
}

#[tokio::test]
async fn the_listing_is_compressed_but_clips_are_not() {
    let (app, tmp) = public_app();
    std::fs::create_dir_all(tmp.path().join("media/Clips")).unwrap();
    std::fs::write(tmp.path().join("media/Clips/a.mp4"), [b'0'; 1000]).unwrap();

    let gzipped = async |uri: &str| {
        let request = Request::get(uri).header(header::ACCEPT_ENCODING, "gzip");
        let reply = send(&app, request.body(Body::empty()).unwrap()).await;
        assert_eq!(reply.status, StatusCode::OK);
        reply.headers.get(header::CONTENT_ENCODING).is_some_and(|encoding| encoding == "gzip")
    };
    assert!(gzipped("/api/library").await);
    assert!(!gzipped(&link("/v/a.mp4")).await);
}

#[tokio::test]
async fn clips_can_be_seeked_and_downloaded() {
    let (app, tmp) = public_app();
    std::fs::create_dir_all(tmp.path().join("media/Clips")).unwrap();
    std::fs::write(tmp.path().join("media/Clips/él.mp4"), b"0123456789").unwrap();

    let request = Request::get(link("/v/él.mp4"))
        .header(header::RANGE, "bytes=4-6")
        .body(Body::empty())
        .unwrap();
    let part = send(&app, request).await;
    assert_eq!(part.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.headers[header::CONTENT_RANGE], "bytes 4-6/10");
    assert_eq!(part.body, b"456");

    let download = get_uri(&app, &format!("{}&dl=1", link("/v/él.mp4"))).await;
    assert_eq!(
        download.headers[header::CONTENT_DISPOSITION],
        "attachment; filename*=UTF-8''%C3%A9l.mp4"
    );
}

#[tokio::test]
async fn only_valid_links_play() {
    let (app, tmp) = public_app();
    let clips = tmp.path().join("media/Clips");
    std::fs::create_dir_all(&clips).unwrap();
    std::fs::write(clips.join("a.mp4"), b"x").unwrap();
    std::fs::write(tmp.path().join("media/private.mp4"), b"x").unwrap();

    let query = link("/v/a.mp4").split_once('?').unwrap().1.to_string();
    for (uri, expected) in [
        ("/v/a.mp4".to_string(), StatusCode::BAD_REQUEST),
        (link_at("/v/a.mp4", -5), StatusCode::FORBIDDEN),
        (format!("/v/b.mp4?{query}"), StatusCode::FORBIDDEN),
        (format!("/t/a.mp4?{query}"), StatusCode::FORBIDDEN),
        (link("/v/gone.mp4"), StatusCode::NOT_FOUND),
        (link("/t/a.mp4"), StatusCode::NOT_FOUND),
        (link("/v/../private.mp4"), StatusCode::NOT_FOUND),
        (link("/v/a.mp4"), StatusCode::OK),
    ] {
        assert_eq!(get_uri(&app, &uri).await.status, expected, "{uri}");
    }
}

#[tokio::test]
async fn playback_key_is_only_on_the_private_listener() {
    let (public, private, _tmp) = test_apps(true);

    assert_eq!(get_uri(&public, "/api/playback-key").await.status, StatusCode::NOT_FOUND);
    assert_eq!(get_uri(&private, "/api/playback-key").await.json()["key"], *PLAYBACK_KEY);
}

#[tokio::test]
async fn missing_thumbnails_are_made_without_retrying_broken_clips_forever() {
    use std::sync::Mutex;
    use titanic::thumbnails::{Failures, fill};

    let (state, _tmp) = test_state(true);
    let app = titanic::build_public_router(state.clone());
    let clips = state.uploader.clips_dir();
    std::fs::create_dir_all(clips.join("Games")).unwrap();
    let settled = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    for name in ["Games/a.mkv", "broken.mp4", "still copying.mp4"] {
        let file = std::fs::File::create(clips.join(name)).unwrap();
        if name != "still copying.mp4" {
            file.set_modified(settled).unwrap();
        }
    }

    let asked = Mutex::new(Vec::new());
    let make = async |clip: std::path::PathBuf| {
        let name = clip.strip_prefix(&clips).unwrap().to_str().unwrap().to_string();
        asked.lock().unwrap().push(name.clone());
        if name == "broken.mp4" { Err("no".to_string()) } else { Ok(JPEG.to_vec()) }
    };
    let mut failures = Failures::default();
    for _ in 0..5 {
        fill(&state, &mut failures, &make).await;
    }

    let mut asked_for = asked.lock().unwrap().clone();
    asked_for.sort();
    assert_eq!(asked_for, ["Games/a.mkv", "broken.mp4", "broken.mp4", "broken.mp4"]);
    let thumbnail = get_uri(&app, &link("/t/Games/a.mkv")).await;
    assert_eq!(thumbnail.headers[header::CONTENT_TYPE], "image/jpeg");
    assert_eq!(thumbnail.body, JPEG);

    // A replaced file is worth another try.
    let file = std::fs::File::create(clips.join("broken.mp4")).unwrap();
    file.set_modified(settled + std::time::Duration::from_secs(1)).unwrap();
    fill(&state, &mut failures, &make).await;
    assert_eq!(asked.lock().unwrap().len(), 5);
}

fn json_request(method: Method, uri: &str, body: serde_json::Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

/// Everyone in the library's filter, and each clip's uploader.
async fn names(app: &Router<()>) -> (serde_json::Value, serde_json::Value) {
    let library = get_uri(app, "/api/library").await.json();
    let mut clips = serde_json::Map::new();
    for clip in library["clips"].as_array().unwrap() {
        clips.insert(clip["path"].as_str().unwrap().into(), clip["uploader"].clone());
    }
    (library["people"].clone(), clips.into())
}

#[tokio::test]
async fn clips_show_who_uploaded_them() {
    use serde_json::{Value, json};
    let (public, private, tmp) = test_apps(true);
    let clips = tmp.path().join("media/Clips");
    std::fs::create_dir_all(&clips).unwrap();
    for name in ["friend.mp4", "guest.mp4", "old.mp4"] {
        std::fs::write(clips.join(name), b"x").unwrap();
    }
    // Signs in as dev@example.com
    send(&public, upload_request(&[("file", Some("mine.mp4"), b"x")])).await;
    assert_eq!(names(&public).await.0, json!([]));

    let import = |list: Value| json_request(Method::POST, "/api/uploaders/import", list);
    let list = json!([
        {"path": "friend.mp4", "uploader": "Friend"},
        {"path": "guest.mp4", "uploader": "Guest"},
        {"path": "mine.mp4", "uploader": "Friend"},
    ]);
    let refused = send(&private, import(list.clone())).await;
    assert_eq!(refused.status, StatusCode::NOT_FOUND);
    assert_eq!(refused.json()["error"], "Add and save these people first: Friend, Guest");

    let people = json!([
        {"email": " Dev@Example.com ", "name": "Me "},
        {"email": "friend@example.com", "name": "Friend"},
        {"email": "guest@example.com", "name": "Guest", "hidden": true},
    ]);
    let saved = send(&private, json_request(Method::PUT, "/api/settings", json!({"people": people}))).await;
    assert_eq!(saved.status, StatusCode::OK);
    let imported = send(&private, import(list)).await;
    assert_eq!(imported.json(), json!({"added": 2, "kept": 1}));

    // Hiding someone from the filter keeps their name on clips, and no email leaves the Umbrel.
    let everyone = json!([
        {"name": "Me", "hidden": false}, {"name": "Friend", "hidden": false}, {"name": "Guest", "hidden": true}
    ]);
    let (shown, by_clip) = names(&public).await;
    assert_eq!(shown, everyone);
    assert_eq!(by_clip, json!({"friend.mp4": "Friend", "guest.mp4": "Guest", "mine.mp4": "Me", "old.mp4": null}));
    for uri in ["/api/library", "/api/settings"] {
        let body = String::from_utf8(get_uri(&public, uri).await.body).unwrap();
        assert!(!body.contains('@'), "{uri}: {body}");
    }

    let assign = |path: &str, who: Value| {
        json_request(Method::PUT, "/api/uploader", json!({"path": path, "uploader": who}))
    };
    for (path, who, expected) in [
        ("old.mp4", json!("Friend"), StatusCode::NO_CONTENT),
        ("mine.mp4", Value::Null, StatusCode::NO_CONTENT),
        ("friend.mp4", json!("Guest"), StatusCode::NO_CONTENT),
        ("old.mp4", json!("Nobody"), StatusCode::NOT_FOUND),
        ("gone.mp4", json!("Me"), StatusCode::NOT_FOUND),
        ("../data/settings.json", json!("Me"), StatusCode::NOT_FOUND),
    ] {
        assert_eq!(send(&public, assign(path, who)).await.status, expected, "{path}");
    }
    let expected = json!({"friend.mp4": "Guest", "guest.mp4": "Guest", "mine.mp4": null, "old.mp4": "Friend"});
    assert_eq!(names(&public).await.1, expected);

    // Survives a restart.
    let saved = std::fs::read_to_string(tmp.path().join("data/uploaders.json")).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&saved).unwrap(),
        json!({"friend.mp4": "guest@example.com", "guest.mp4": "guest@example.com", "old.mp4": "friend@example.com"})
    );

    // Saving other settings leaves people alone; nonsense is refused.
    send(&private, json_request(Method::PUT, "/api/settings", json!({"default_folder": "Games"}))).await;
    assert_eq!(names(&public).await.0, everyone);
    for people in [
        json!([{"email": "a@b.c", "name": " "}]),
        json!([{"email": "nope", "name": "A"}]),
        json!([{"email": "a@b.c", "name": "A"}, {"email": "A@b.c", "name": "B"}]),
        json!([{"email": "a@b.c", "name": "A"}, {"email": "b@b.c", "name": "a"}]),
    ] {
        let reply = send(&private, json_request(Method::PUT, "/api/settings", json!({"people": people}))).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    }

    // Reassigning needs a login, and importing isn't on the published port.
    let (locked, _private, _tmp) = test_apps(false);
    assert_eq!(send(&locked, assign("old.mp4", Value::Null)).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(send(&public, import(json!([]))).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_damaged_list_of_uploaders_is_set_aside() {
    let (_, tmp) = test_state(true);
    let file = tmp.path().join("data/uploaders.json");
    std::fs::write(&file, "{oops").unwrap();
    let uploaders = titanic::uploaders::Uploaders::load(tmp.path().join("data").to_str().unwrap());
    uploaders.set("a.mp4", Some("a@b.c")).unwrap();
    assert_eq!(std::fs::read_to_string(file.with_extension("json.broken")).unwrap(), "{oops");
}
