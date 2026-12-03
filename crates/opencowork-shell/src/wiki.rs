use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct NewTopic {
    title: String,
    summary: String,
    sources: Vec<String>,
}

pub(super) async fn create(
    State(state): State<ShellState>,
    Json(request): Json<NewTopic>,
) -> Result<Json<MemoryDocumentView>, ApiError> {
    tokio::task::spawn_blocking(move || create_topic(&state, request).map(Json))
        .await
        .map_err(internal_error)?
}

fn create_topic(state: &ShellState, request: NewTopic) -> Result<MemoryDocumentView, ApiError> {
    let title = request.title.trim();
    let summary = request.summary.trim();
    if title.is_empty()
        || title.chars().count() > 80
        || title.contains(['\r', '\n', '[', ']'])
        || summary.len() > 800
        || request.sources.len() > 12
    {
        return Err(ApiError::bad_request(
            "请输入简短主题和说明，最多关联 12 条项目笔记。",
        ));
    }
    let _lease = memory::edit_lease(state, "project")?;
    let id = opencowork_tools::file_history::version(title.to_lowercase().as_bytes());
    let relative = format!("wiki/topic-{}.md", &id[..20]);
    let document = resolve_memory_document_view(state, "project", &relative, None)?;
    let path = Path::new(&document.path);
    if !path.exists() {
        let mut body = format!("# {title}\n\n{summary}\n");
        if !request.sources.is_empty() {
            body.push_str("\n## 相关记忆\n");
        }
        for source in request.sources {
            if source.starts_with("wiki/") || source == "MEMORY.md" || source.starts_with("team/") {
                return Err(ApiError::bad_request("请选择已保存的项目笔记作为来源。"));
            }
            let note = resolve_memory_document_view(state, "project", &source, None)?;
            if !note.exists {
                return Err(ApiError::bad_request("关联的笔记不存在。"));
            }
            let label = note.title.replace(['[', ']'], "");
            let target = encode_memory_path(&note.relative_path);
            body.push_str(&format!("- [{label}](@memory/{target})\n"));
        }
        opencowork_runtime::write_file_atomic(path, body.as_bytes()).map_err(internal_error)?;
    }
    let index = resolve_memory_document_view(state, "project", "wiki/index.md", None)?;
    let index_path = Path::new(&index.path);
    let current = memory::current_text(index_path)?;
    let mut body = current.clone().unwrap_or_else(|| "# 项目 Wiki\n\n".into());
    if !body.contains(&format!("@memory/{relative})")) {
        body.push_str(&format!("\n- [{title}](@memory/{relative})"));
        if !summary.is_empty() {
            body.push_str(" · ");
            body.push_str(
                &summary
                    .lines()
                    .next()
                    .unwrap_or_default()
                    .chars()
                    .take(120)
                    .collect::<String>(),
            );
        }
        body.push('\n');
        memory::archive(state, &index, current.as_deref())?;
        opencowork_runtime::write_file_atomic(index_path, body.as_bytes())
            .map_err(internal_error)?;
    }
    resolve_memory_document_view(state, "project", &relative, None)
}

fn encode_memory_path(path: &str) -> String {
    let mut escaped = String::new();
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'_' | b'-' | b'.') {
            escaped.push(byte as char);
        } else {
            escaped.push_str(&format!("%{byte:02X}"));
        }
    }
    escaped
}
