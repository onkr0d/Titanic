//! Who uploaded each clip. Emails stay on the Umbrel; the library only gets names.

use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::{fs, io};
use tracing::error;

use crate::error::AppError;
use crate::settings::{Person, Settings};
use crate::{AppState, library};

/// Clip paths and the email of whoever uploaded them.
type ByClip = BTreeMap<String, String>;

pub struct Uploaders {
    file: PathBuf,
    by_clip: Mutex<ByClip>,
}

impl Uploaders {
    pub fn load(data_dir: &str) -> Self {
        let file = PathBuf::from(data_dir).join("uploaders.json");
        let by_clip = match fs::read(&file) {
            Ok(json) => serde_json::from_slice(&json).unwrap_or_else(|e| {
                // Set aside rather than overwritten by the next upload.
                let _ = fs::rename(&file, file.with_extension("json.broken"));
                error!("The list of uploaders is unreadable: {e}");
                ByClip::new()
            }),
            Err(e) if e.kind() == io::ErrorKind::NotFound => ByClip::new(),
            Err(e) => {
                error!("Couldn't read the list of uploaders: {e}");
                ByClip::new()
            }
        };
        Self { file, by_clip: Mutex::new(by_clip) }
    }

    fn all(&self) -> ByClip {
        self.by_clip.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn update<T>(&self, change: impl FnOnce(&mut ByClip) -> T) -> Result<T, AppError> {
        let mut current = self.by_clip.lock().unwrap_or_else(PoisonError::into_inner);
        let mut next = current.clone();
        let result = change(&mut next);
        let temp = self.file.with_extension("json.part");
        serde_json::to_vec(&next)
            .map_err(io::Error::from)
            .and_then(|json| fs::write(&temp, json))
            .and_then(|()| fs::rename(&temp, &self.file))
            .map_err(|e| AppError::InternalError(format!("Failed to save the uploaders: {e}")))?;
        *current = next;
        Ok(result)
    }

    pub fn set(&self, clip: &str, email: Option<&str>) -> Result<(), AppError> {
        self.update(|by_clip| match email {
            Some(email) => by_clip.insert(clip.into(), email.to_lowercase()),
            None => by_clip.remove(clip),
        })?;
        Ok(())
    }
}

fn people(state: &AppState) -> Vec<Person> {
    Settings::load(&Settings::file_path(&state.data_dir)).people.unwrap_or_default()
}

/// A person as the library sees them.
#[derive(Debug, Serialize)]
pub struct Named {
    name: String,
    /// Left out of the filter.
    hidden: bool,
}

/// Puts names on the clips and returns everyone who has one.
pub(crate) fn label(state: &AppState, clips: &mut [library::Clip]) -> Vec<Named> {
    let people = people(state);
    let by_clip = state.uploaders.all();
    for clip in clips {
        clip.uploader = by_clip
            .get(&clip.path)
            .and_then(|email| people.iter().find(|p| p.email == *email))
            .map(|p| p.name.clone());
    }
    people.into_iter().map(|p| Named { name: p.name, hidden: p.hidden }).collect()
}

#[derive(Deserialize)]
pub struct Assignment {
    path: String,
    /// A name from the library's list of people, or null for nobody.
    uploader: Option<String>,
}

/// `PUT /api/uploader` — corrects who uploaded a clip.
pub async fn assign(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(Assignment { path, uploader }): Json<Assignment>,
) -> Result<StatusCode, AppError> {
    state.auth.verify_token(&headers).await?;
    library::resolve_clip(&state.uploader.clips_dir(), &path).await?;
    let email = match uploader {
        None => None,
        Some(name) => Some(
            people(&state)
                .into_iter()
                .find(|p| p.name == name)
                .ok_or_else(|| AppError::NotFound("Nobody has that name".into()))?
                .email,
        ),
    };
    state.uploaders.set(&path, email.as_deref())?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Import {
    path: String,
    uploader: String,
}

#[derive(Serialize)]
pub struct Imported {
    added: usize,
    kept: usize,
}

/// `POST /api/uploaders/import` — fills in older clips from a list of paths and names.
/// Clips that already have an uploader keep theirs.
pub async fn import(
    State(state): State<Arc<AppState>>,
    Json(list): Json<Vec<Import>>,
) -> Result<Json<Imported>, AppError> {
    let people = people(&state);
    let email_of = |name: &str| people.iter().find(|p| p.name.eq_ignore_ascii_case(name.trim()));
    let mut missing: Vec<_> =
        list.iter().map(|i| i.uploader.trim()).filter(|name| email_of(name).is_none()).collect();
    missing.sort_unstable();
    missing.dedup();
    if !missing.is_empty() {
        return Err(AppError::NotFound(format!("Add and save these people first: {}", missing.join(", "))));
    }

    let total = list.len();
    let added = state.uploaders.update(|by_clip| {
        let mut added = 0;
        for item in &list {
            if let (false, Some(person)) = (by_clip.contains_key(&item.path), email_of(&item.uploader)) {
                by_clip.insert(item.path.clone(), person.email.clone());
                added += 1;
            }
        }
        added
    })?;
    Ok(Json(Imported { added, kept: total - added }))
}
