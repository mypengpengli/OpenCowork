//! The host owns desktop conversations. Pages only subscribe and request snapshots.
use super::{internal_error, ApiError, ShellState};
use axum::{extract::Path, Extension, Json};
use opencowork_runtime::Session;
use serde::Serialize;
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};

pub(super) type History = Arc<Mutex<VecDeque<Item>>>;
pub(super) type Probe = oneshot::Sender<Session>;
pub(super) type Inbox = mpsc::Receiver<Probe>;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Item {
    pub id: String,
    pub session_id: String,
    pub workspace: PathBuf,
    pub title: String,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub status: &'static str,
    pub phase: &'static str,
    pub revision: u64,
    pub calls: usize,
}

impl Item {
    pub fn new(id: &str, session: &str, cwd: PathBuf, text: &str) -> Self {
        Self {
            id: id.into(),
            session_id: session.into(),
            workspace: cwd,
            title: text
                .trim()
                .lines()
                .next()
                .unwrap_or("")
                .chars()
                .take(80)
                .collect(),
            started_at: opencowork_agents::jobs::now_ms(),
            finished_at: None,
            status: "running",
            phase: "waiting",
            revision: 0,
            calls: 0,
        }
    }
}

// Keep only brief history for this process. Session JSON remains authoritative.
pub(super) fn finish(state: &ShellState, id: &str, status: &str) {
    let Ok(turns) = state.turns.lock() else {
        return;
    };
    let Some(turn) = turns.get(id) else { return };
    if !turn.detached {
        return;
    }
    let mut entry = turn.item.clone();
    entry.status = match status {
        "completed" => "completed",
        "cancelled" => "cancelled",
        _ => "failed",
    };
    entry.finished_at = Some(opencowork_agents::jobs::now_ms());
    if let Ok(mut recent) = state.background.lock() {
        recent.retain(|e| e.session_id != entry.session_id);
        recent.push_front(entry);
        recent.truncate(30);
    }
}

pub(super) async fn list(
    Extension(state): Extension<ShellState>,
) -> Result<Json<Vec<Item>>, ApiError> {
    let mut active: Vec<_> = state
        .turns
        .lock()
        .map_err(internal_error)?
        .values()
        .filter(|t| t.detached)
        .map(|t| {
            let mut item = t.item.clone();
            if *t.cancel.borrow() {
                item.status = "stopping";
            }
            item
        })
        .collect();
    active.sort_by_key(|e| std::cmp::Reverse(e.started_at));
    let recent = state.background.lock().map_err(internal_error)?;
    for e in recent.iter() {
        if !active.iter().any(|a| a.session_id == e.session_id) {
            active.push(e.clone());
        }
    }
    Ok(Json(active))
}

pub(super) async fn snapshot(
    Extension(state): Extension<ShellState>,
    Path(id): Path<String>,
) -> Result<Json<Session>, ApiError> {
    let inbox = {
        let turns = state.turns.lock().map_err(internal_error)?;
        let turn = turns
            .get(&id)
            .filter(|t| t.detached && t.workspace == state.cwd)
            .ok_or_else(|| ApiError::not_found("Task finished or belongs to another workspace"))?;
        turn.probes.clone()
    };
    let (tx, rx) = oneshot::channel();
    inbox
        .try_send(tx)
        .map_err(|_| ApiError::internal("Task snapshot busy"))?;
    let session = tokio::time::timeout(Duration::from_secs(3), rx)
        .await
        .map_err(|_| ApiError::internal("Task snapshot timeout"))?
        .map_err(|_| ApiError::not_found("Task finished"))?;
    Ok(Json(session))
}

// The closing desktop creates a one-use marker. A new window and the idle
// reaper race to remove it. Only the winner may take ownership of the host.
pub(super) async fn shutdown_when_idle(
    turns: super::chat::TurnRegistry,
    port: u16,
    host_id: String,
) {
    let Some(dir) = std::env::var_os("OPENCOWORK_DESKTOP_PARK_DIR") else {
        return std::future::pending::<()>().await;
    };
    let marker = PathBuf::from(dir).join(format!("{port}.{host_id}.park"));
    let mut idle = 0;
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if !marker.is_file() || !turns.lock().is_ok_and(|t| t.is_empty()) {
            idle = 0;
            continue;
        }
        idle += 1;
        if idle >= 3 && std::fs::remove_file(&marker).is_ok() {
            return;
        }
    }
}
