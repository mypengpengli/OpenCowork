//! A disposable directory of summaries. The session JSON files remain authoritative.
use super::{derive_session_preview, derive_session_title, Session, SessionListItem};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs, io,
    path::Path,
    sync::{Arc, Mutex},
    time::UNIX_EPOCH,
};

#[derive(Serialize, Deserialize)]
pub(super) struct Entry {
    bytes: u64,
    modified: u128,
    item: SessionListItem,
}
type Directory = BTreeMap<String, Entry>;
pub(super) type Index = Arc<Mutex<Option<Directory>>>;

pub(super) fn list(home: &Path, index: &Index) -> io::Result<Vec<SessionListItem>> {
    let root = home.join("sessions");
    let cache = root.join(".catalog/v1.json");
    let mut guard = index
        .lock()
        .map_err(|_| io::Error::other("Session index unavailable"))?;
    let rows = guard.get_or_insert_with(|| {
        fs::read(&cache)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    });
    let files = match fs::read_dir(&root) {
        Ok(files) => files,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            rows.clear();
            return Ok(vec![]);
        }
        Err(e) => return Err(e),
    };
    let mut changed = false;
    let mut present = std::collections::HashSet::new();
    let mut output = Vec::new();
    for file in files {
        let file = file?;
        let path = file.path();
        let Some(id) = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_suffix(".json"))
        else {
            continue;
        };
        let Ok(meta) = file.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |m| m.as_nanos());
        let bytes = meta.len();
        if modified == 0
            || !rows
                .get(id)
                .is_some_and(|e| e.item.id == id && e.bytes == bytes && e.modified == modified)
        {
            // An unreadable or partially copied session must not block other chats.
            let Ok(session) = Session::load_from_path(&path) else {
                eprintln!("Skipping unreadable session {id}");
                continue;
            };
            let title = derive_session_title(&session, id);
            let preview =
                derive_session_preview(&session).filter(|v| !v.eq_ignore_ascii_case(&title));
            let item = SessionListItem {
                id: id.to_owned(),
                title,
                preview,
                workspace: session.workspace,
                message_count: session.messages.len(),
                updated_at_unix_ms: modified / 1_000_000,
            };
            rows.insert(
                id.to_owned(),
                Entry {
                    bytes,
                    modified,
                    item,
                },
            );
            changed = true;
        }
        present.insert(id.to_owned());
        output.push(rows[id].item.clone());
    }
    changed |= rows.len() != present.len();
    if changed {
        rows.retain(|id, _| present.contains(id));
        // Cache failures are non-fatal, including another process rebuilding it.
        let _ = opencowork_runtime::write_json_atomic(&cache, rows);
    }
    output.sort_by_key(|item| std::cmp::Reverse(item.updated_at_unix_ms));
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tracks_external_changes_rebuilds_and_ignores_broken_files() {
        let home = std::env::temp_dir().join(format!("oc-list-{}", uuid::Uuid::new_v4()));
        let index = Index::default();
        let root = home.join("sessions");
        fs::create_dir_all(&root).unwrap();
        let mut session = Session::new();
        session.title = Some("first".into());
        session.save_to_path(root.join("one.json")).unwrap();
        fs::write(root.join("bad.json"), b"bad").unwrap();
        let initial = list(&home, &index).unwrap();
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].title, "first");
        assert_eq!(list(&home, &Index::default()).unwrap()[0].title, "first");
        session.title = Some("renamed".into());
        session.save_to_path(root.join("one.json")).unwrap();
        assert_eq!(list(&home, &index).unwrap()[0].title, "renamed");
        fs::write(root.join(".catalog/v1.json"), b"bad").unwrap();
        assert_eq!(list(&home, &Index::default()).unwrap()[0].title, "renamed");
        fs::remove_file(root.join("one.json")).unwrap();
        assert!(list(&home, &index).unwrap().is_empty());
        fs::remove_dir_all(home).unwrap();
    }
}
