use super::*;
use opencowork_runtime::ContentBlock;
use opencowork_tools::agent_memory::sensitive;
use serde_json::json;

pub(super) fn slice(
    messages: &[ConversationMessage],
    start: usize,
    end: usize,
    archived: bool,
) -> Vec<Value> {
    let start = start.min(messages.len());
    let end = end.min(messages.len()).max(start).min(start + 24);
    let mut rows = Vec::new();
    let mut remaining = 500 * 1024;
    for (offset, message) in messages[start..end].iter().enumerate() {
        let index = start + offset;
        for block in &message.blocks {
            let (text, tool, id, error, kind) = match block {
                ContentBlock::Text { text } => (text, None, None, false, "text"),
                ContentBlock::ToolUse { id, name, input } if name == "memory" => {
                    (input, Some(name), Some(id), false, "call")
                }
                ContentBlock::ToolResult {
                    output,
                    tool_name,
                    tool_use_id,
                    is_error,
                } => (
                    output,
                    Some(tool_name),
                    Some(tool_use_id),
                    *is_error,
                    "result",
                ),
                _ => continue,
            };
            if remaining == 0 || sensitive(text) {
                continue;
            }
            let mut limit = remaining.min(16 * 1024).min(text.len());
            while !text.is_char_boundary(limit) {
                limit -= 1;
            }
            let row = json!({"role":message.role,"index":index,"archived":archived,"text":&text[..limit],"tool":tool,"id":id,"error":error,"kind":kind});
            let size = row.to_string().len() + 1;
            if size > remaining {
                continue;
            }
            remaining -= size;
            rows.push(row);
        }
    }
    rows
}

pub(super) fn recent(messages: &[ConversationMessage], first: usize) -> Vec<Value> {
    let latest = messages
        .len()
        .saturating_sub(23)
        .max(first.saturating_add(1));
    let mut rows = slice(messages, first, first.saturating_add(1), false);
    rows.extend(slice(messages, latest, messages.len(), false));
    while serde_json::to_vec(&rows).is_ok_and(|bytes| bytes.len() > 512 * 1024) {
        rows.pop();
    }
    rows
}

pub(super) fn scoped_session(home: &Path, cwd: &Path, id: &str) -> Result<Session, String> {
    if !workflows::valid(id) {
        return Err("Invalid session ID".into());
    }
    let session = SessionStore::new(home.join("sessions"))
        .load(id)
        .map_err(|error| error.to_string())?;
    if session.workspace.as_deref() != Some(cwd.to_string_lossy().as_ref()) {
        return Err("Session belongs to another workspace".into());
    }
    Ok(session)
}

pub(super) fn visit_sessions(home: &Path, cwd: &Path, mut visit: impl FnMut(String, u64, Session)) {
    let store = SessionStore::new(home.join("sessions"));
    for entry in fs::read_dir(store.root()).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.extension().is_none_or(|ext| ext != "json")
            || !entry.file_type().is_ok_and(|kind| kind.is_file())
        {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|name| name.to_str()) else {
            continue;
        };
        let Ok(session) = scoped_session(home, cwd, id) else {
            continue;
        };
        let updated = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |time| time.as_secs());
        visit(id.to_string(), updated, session);
    }
}

pub(super) fn by_title(
    memory: &opencowork_tools::agent_memory::Memory,
    title: &str,
) -> Vec<(String, String)> {
    use opencowork_tools::agent_memory::metadata;
    let title = normalize(title);
    let mut paths = fs::read_dir(memory.root().join("notes"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.ends_with(".md") && !name.starts_with('.'))
        .map(|name| format!("notes/{name}"))
        .filter_map(|path| {
            let text = memory.read(&path).ok().flatten()?;
            if matches!(
                metadata(&text, "status"),
                Some("deleted" | "refuted" | "superseded" | "outdated")
            ) {
                return None;
            }
            (metadata(&text, "title")
                .or_else(|| metadata(&text, "name"))
                .is_some_and(|name| normalize(name) == title))
            .then_some((path, text))
        })
        .collect::<Vec<_>>();
    paths.sort_by(|a, b| a.0.cmp(&b.0));
    paths
}

pub(super) fn normalize(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
        .replace('，', ",")
}
