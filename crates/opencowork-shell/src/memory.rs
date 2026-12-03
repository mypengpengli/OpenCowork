use super::*;
use opencowork_runtime::{fixed_memory_fits, write_file_atomic, ExclusiveLease};
use opencowork_tools::file_history::version;
use std::io::Read;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Destination {
    ProjectNote,
    ProjectFixed,
    Personal,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RememberRequest {
    destination: Destination,
    content: String,
    session_id: Option<String>,
    source_message_index: Option<usize>,
    source_text: Option<String>,
    source_material: Option<String>,
}

pub(super) async fn remember(
    State(state): State<ShellState>,
    Json(payload): Json<RememberRequest>,
) -> Result<Json<MemoryDocumentContentView>, ApiError> {
    tokio::task::spawn_blocking(move || save(&state, payload).map(Json))
        .await
        .map_err(internal_error)?
}

pub(super) fn parse_command(input: &str, session_id: Option<String>) -> Option<RememberRequest> {
    let name_end = input.find(char::is_whitespace).unwrap_or(input.len());
    if &input[..name_end] != "/remember" {
        return None;
    }
    let args = input[name_end..].trim_start();
    let flag_end = args.find(char::is_whitespace).unwrap_or(args.len());
    let (destination, content) = match &args[..flag_end] {
        "--pin" => (Destination::ProjectFixed, args[flag_end..].trim_start()),
        "--personal" => (Destination::Personal, args[flag_end..].trim_start()),
        _ => (Destination::ProjectNote, args),
    };
    Some(RememberRequest {
        destination,
        content: content.into(),
        session_id,
        source_message_index: None,
        source_text: None,
        source_material: None,
    })
}

pub(super) fn edit_lease(state: &ShellState, scope: &str) -> Result<ExclusiveLease, ApiError> {
    let root = if scope == "personal" {
        state.config_home.join("memory")
    } else {
        project_memory_root(&state.config_home, &state.cwd)
    };
    ExclusiveLease::acquire(&root.join(".write.lock")).map_err(|error| ApiError {
        status: StatusCode::CONFLICT,
        message: format!(
            "记忆正在被修改或无法锁定，请重试。 Memory is busy or could not be locked: {error}"
        ),
    })
}

pub(super) fn current_text(path: &Path) -> Result<Option<String>, ApiError> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(internal_error(error)),
    }
}

pub(super) fn revision(text: Option<&str>) -> String {
    text.map(|content| version(content.as_bytes()))
        .unwrap_or_default()
}

fn history_root(state: &ShellState, document: &MemoryDocumentView) -> PathBuf {
    let root = if document.scope == "personal" {
        state.config_home.join("memory")
    } else {
        project_memory_root(&state.config_home, &state.cwd)
    };
    root.join(".history").join(version(
        format!("{}/{}", document.scope, document.relative_path).as_bytes(),
    ))
}

pub(super) fn archive(
    state: &ShellState,
    document: &MemoryDocumentView,
    current: Option<&str>,
) -> Result<(), ApiError> {
    let Some(current) = current.filter(|_| document.scope != "session") else {
        return Ok(());
    };
    let path = history_root(state, document).join(format!("{}.md", version(current.as_bytes())));
    if !path.is_file() {
        write_file_atomic(&path, current.as_bytes()).map_err(internal_error)?;
    }
    Ok(())
}

pub(super) fn sync_project_pin(
    state: &ShellState,
    document: &MemoryDocumentView,
    content: Option<&str>,
) -> Result<(), ApiError> {
    if document.scope != "project"
        || !document.relative_path.starts_with("notes/")
        || document.relative_path.matches('/').count() != 1
    {
        return Ok(());
    }
    let Some(id) = Path::new(&document.relative_path)
        .file_stem()
        .and_then(|value| value.to_str())
    else {
        return Ok(());
    };
    let homepage = resolve_memory_document_view(state, "project", "MEMORY.md", None)?;
    let path = Path::new(&homepage.path);
    let Some(original) = current_text(path)? else {
        return Ok(());
    };
    let marker = format!(" <!-- memory:{id} -->");
    let pinned = |line: &str| {
        line.strip_suffix(" <!-- pinned:user -->")
            .unwrap_or(line)
            .ends_with(&marker)
    };
    if !original.lines().any(pinned) {
        return Ok(());
    }
    let summary = content.map(|text| {
        let body = text
            .strip_prefix("---\n")
            .and_then(|rest| rest.split_once("\n---\n"))
            .map_or(text, |(_, body)| body);
        body.split_whitespace().collect::<Vec<_>>().join(" ")
    });
    let updated = original
        .lines()
        .filter_map(|line| {
            if pinned(line) {
                summary
                    .as_ref()
                    .map(|summary| format!("- {summary}{marker} <!-- pinned:user -->"))
            } else {
                Some(line.to_string())
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    if original != updated {
        archive(state, &homepage, Some(&original))?;
        write_file_atomic(path, updated.as_bytes()).map_err(internal_error)?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct VersionRequest {
    scope: String,
    relative_path: String,
    revision: Option<String>,
}

pub(super) async fn versions(
    State(state): State<ShellState>,
    Json(request): Json<VersionRequest>,
) -> Result<Json<Value>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let document =
            resolve_memory_document_view(&state, &request.scope, &request.relative_path, None)?;
        let root = history_root(&state, &document);
        if let Some(id) = request.revision {
            if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err(ApiError::bad_request("Invalid revision"));
            }
            let content =
                fs::read_to_string(root.join(format!("{id}.md"))).map_err(internal_error)?;
            return Ok(Json(serde_json::json!({"content":content,"revision":id})));
        }
        let mut items = fs::read_dir(root)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                let id = path.file_stem()?.to_str()?;
                if path.extension()? != "md" {
                    return None;
                }
                Some((
                    file_metadata_summary(&path).1.unwrap_or_default(),
                    id.to_owned(),
                ))
            })
            .collect::<Vec<_>>();
        items.sort_by(|a, b| b.cmp(a));
        Ok(Json(
            serde_json::json!({"versions":items.into_iter().take(100).map(|(date, revision)|
            serde_json::json!({"revision":revision,"updatedAtUnixMs":date})).collect::<Vec<_>>() }),
        ))
    })
    .await
    .map_err(internal_error)?
}

pub(super) fn validate_path(root: &Path, path: &Path) -> Result<(), ApiError> {
    if root.exists() {
        opencowork_runtime::check_write_root(root, path).map_err(ApiError::bad_request)?;
    }
    Ok(())
}

pub(super) fn matches(document: &MemoryDocumentView, query: &str) -> bool {
    if [
        &document.title,
        &document.description,
        &document.relative_path,
        &document.path,
    ]
    .iter()
    .any(|value| value.to_lowercase().contains(query))
    {
        return true;
    }
    preview(Path::new(&document.path), 64 * 1024)
        .is_some_and(|text| text.to_lowercase().contains(query))
}

#[derive(Default)]
pub(super) struct NoteMetadata {
    pub(super) title: Option<String>,
    pub(super) session: Option<String>,
    pub(super) material: Option<String>,
}

pub(super) fn note_metadata(path: &Path) -> NoteMetadata {
    let Some(text) = preview(path, 4096) else {
        return NoteMetadata::default();
    };
    let text = text.replace("\r\n", "\n");
    let Some((header, _)) = text
        .strip_prefix("---\n")
        .and_then(|text| text.split_once("\n---\n"))
    else {
        return NoteMetadata {
            title: text
                .lines()
                .next()
                .and_then(|line| line.strip_prefix("# "))
                .map(str::to_string),
            ..Default::default()
        };
    };
    let title = header
        .lines()
        .filter_map(|line| line.split_once(": "))
        .find(|(key, _)| matches!(*key, "title" | "name"))
        .map(|(_, title)| {
            serde_json::from_str(title).unwrap_or_else(|_| title.trim_matches('"').to_string())
        });
    let session = header
        .lines()
        .find_map(|line| line.strip_prefix("source_session: "))
        .filter(|id| workspace::validate_id(id).is_ok())
        .map(str::to_string);
    let material = header
        .lines()
        .find_map(|line| line.strip_prefix("source_material: "))
        .filter(|citation| citation.starts_with("@material/"))
        .map(str::to_string);
    NoteMetadata {
        title,
        session,
        material,
    }
}

fn preview(path: &Path, limit: u64) -> Option<String> {
    let mut preview = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(limit)
        .read_to_end(&mut preview)
        .ok()?;
    Some(String::from_utf8_lossy(&preview).into_owned())
}

pub(super) fn save(
    state: &ShellState,
    payload: RememberRequest,
) -> Result<MemoryDocumentContentView, ApiError> {
    let fact = payload.content.trim().replace("\r\n", "\n");
    if fact.is_empty() || fact.len() > 3000 || fact.contains('\0') {
        return Err(ApiError::bad_request(
            "请输入一条简短记忆（最多 3000 字节）。 Enter a short memory (up to 3000 bytes).",
        ));
    }
    let (scope, relative_path) = match payload.destination {
        Destination::ProjectNote => (
            "project",
            format!("notes/{}.md", &version(fact.as_bytes())[..24]),
        ),
        Destination::ProjectFixed => ("project", "MEMORY.md".into()),
        Destination::Personal => ("personal", "USER.md".into()),
    };
    let _lease = edit_lease(state, scope)?;
    let document = resolve_memory_document_view(state, scope, &relative_path, None)?;
    let path = Path::new(&document.path);
    let previous = current_text(path)?;
    let content = match payload.destination {
        Destination::ProjectNote => {
            let title = fact
                .lines()
                .next()
                .unwrap_or_default()
                .chars()
                .take(72)
                .collect::<String>();
            let mut source = String::new();
            if let Some(citation) = payload.source_material.as_deref() {
                let (id, sequence) = citation
                    .strip_prefix("@material/")
                    .and_then(|text| text.split_once("#L"))
                    .ok_or_else(|| ApiError::bad_request("Invalid material citation"))?;
                let sequence = sequence.parse::<usize>().map_err(internal_error)?;
                opencowork_tools::materials::Store::new(&state.config_home, &state.cwd)
                    .excerpt(id, sequence)
                    .map_err(ApiError::bad_request)?;
                source.push_str(&format!("source_material: {citation}\n"));
            }
            if let Some(id) = payload.session_id.as_deref() {
                workspace::validate_id(id)?;
                if let Some(session) = load_memory_session(state, Some(id))? {
                    source.push_str(&format!("source_session: {id}\n"));
                    if let Some(index) = payload.source_message_index {
                        let (message, text) = session.messages.get(index)
                            .and_then(|message| Some((message, message.first_text()?)))
                            .filter(|(_, text)| payload.source_text.as_deref().is_none_or(|source| text.trim() == source))
                            .ok_or_else(|| ApiError::bad_request("来源消息已变化，请重新打开会话。 The source message changed; reopen the session."))?;
                        source.push_str(&format!(
                            "source_message_index: {index}\nsource_role: {}\nsource_message_digest: {}\n",
                            message.role, version(text.as_bytes())
                        ));
                    }
                } else if payload.source_message_index.is_some() {
                    return Err(ApiError::bad_request(
                        "来源会话不存在。 Source conversation no longer exists.",
                    ));
                }
            }
            let now = std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let id = relative_path
                .trim_start_matches("notes/")
                .trim_end_matches(".md");
            if let Some(existing) = previous.as_deref() {
                let normalized = existing.replace("\r\n", "\n");
                let body = normalized
                    .strip_prefix("---\n")
                    .and_then(|text| text.split_once("\n---\n"))
                    .map(|(_, body)| body.trim());
                if body != Some(fact.as_str()) {
                    return Err(ApiError::bad_request(
                        "这条记忆已有编辑版本，请在记忆页核对。 This memory has been edited; review it in Memory settings.",
                    ));
                }
                existing.to_string()
            } else {
                let title = serde_json::to_string(&title).map_err(internal_error)?;
                format!("---\nid: {id}\ntitle: {title}\ntype: project\nsource: manual\n{source}created_at: {now}\n---\n\n{fact}\n")
            }
        }
        Destination::Personal | Destination::ProjectFixed => {
            let stable = version(fact.as_bytes());
            let id = &stable[..24];
            let path = project_memory_root(&state.config_home, &state.cwd)
                .join("notes")
                .join(format!("{id}.md"));
            let linked = scope == "project"
                && current_text(&path)?.is_some_and(|note| {
                    note.split_once("\n---\n")
                        .is_some_and(|(_, body)| body.trim() == fact)
                });
            let entry = if linked {
                format!(
                    "- {} <!-- memory:{id} --> <!-- pinned:user -->",
                    fact.split_whitespace().collect::<Vec<_>>().join(" ")
                )
            } else {
                format!("- {} <!-- pinned:user -->", fact.replace('\n', "\n  "))
            };
            let heading = if scope == "personal" {
                "# Personal memory"
            } else {
                "# Project memory"
            };
            let previous = previous.as_deref().unwrap_or(heading);
            let wrapped = format!("\n{}\n", previous.trim_end());
            let legacy = entry
                .strip_suffix(" <!-- pinned:user -->")
                .unwrap_or(&entry);
            let content = if wrapped.contains(&format!("\n{entry}\n"))
                || wrapped.contains(&format!("\n{legacy}\n"))
            {
                previous.to_string()
            } else {
                format!("{}\n\n{entry}\n", previous.trim_end())
            };
            let config = ConfigLoader::new(state.cwd.clone(), state.config_home.clone())
                .load()
                .map_err(internal_error)?;
            if !fixed_memory_fits(
                &content,
                config.context().max_instruction_tokens(),
                scope == "personal",
            ) {
                return Err(ApiError::bad_request(
                    "首页已达到加载预算，请精简首页或存为按需读取的项目笔记。 Fixed memory exceeds its loading budget. Shorten it or save a project note.",
                ));
            }
            content
        }
    };
    if previous.as_deref() != Some(content.as_str()) {
        archive(state, &document, previous.as_deref())?;
        write_file_atomic(path, content.as_bytes()).map_err(internal_error)?;
    }
    Ok(MemoryDocumentContentView {
        document: resolve_memory_document_view(state, scope, &relative_path, None)?,
        revision: revision(Some(&content)),
        content,
    })
}
