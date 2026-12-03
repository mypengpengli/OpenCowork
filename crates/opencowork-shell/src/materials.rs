use super::*;
use axum::body::Bytes;
use opencowork_tools::materials::{Hit, Item, Store};

fn store(state: &ShellState) -> Store {
    Store::new(&state.config_home, &state.cwd)
}

#[derive(Deserialize)]
pub(super) struct Upload {
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Search {
    q: Option<String>,
    version_id: Option<String>,
    kind: Option<String>,
    tool: Option<String>,
    from_ms: Option<i64>,
    until_ms: Option<i64>,
}

pub(super) async fn import(
    State(state): State<ShellState>,
    Query(upload): Query<Upload>,
    body: Bytes,
) -> Result<Json<Item>, ApiError> {
    blocking(move || store(&state).import(&upload.name, &body))
        .await
        .map(Json)
}

pub(super) async fn list(State(state): State<ShellState>) -> Result<Json<Vec<Item>>, ApiError> {
    blocking(move || {
        Store::recover_logs(&state.config_home, &state.cwd);
        store(&state).list()
    })
    .await
    .map(Json)
}

#[derive(Deserialize)]
pub(super) struct Retention {
    enabled: bool,
}

pub(super) async fn get_retention(
    State(state): State<ShellState>,
) -> Result<Json<Value>, ApiError> {
    let config = load_config(&state)?;
    Ok(Json(
        serde_json::json!({"enabled":config.merged()["memory"]["keepToolLogs"].as_bool() == Some(true)}),
    ))
}

pub(super) async fn set_retention(
    State(state): State<ShellState>,
    Json(request): Json<Retention>,
) -> Result<Json<Value>, ApiError> {
    let mut settings = read_settings(&state.cwd)?;
    let settings_root = settings
        .as_object_mut()
        .ok_or_else(|| ApiError::bad_request("Settings must be an object"))?;
    let memory = settings_root
        .entry("memory")
        .or_insert_with(|| Value::Object(Map::new()));
    memory
        .as_object_mut()
        .ok_or_else(|| ApiError::bad_request("Memory settings must be an object"))?
        .insert("keepToolLogs".into(), request.enabled.into());
    let path = shell_settings_path(&state.cwd);
    opencowork_runtime::write_json_atomic(&path, &settings).map_err(internal_error)?;
    get_retention(State(state)).await
}

pub(super) async fn rebuild(State(state): State<ShellState>) -> Result<Json<Vec<Item>>, ApiError> {
    blocking(move || store(&state).rebuild()).await.map(Json)
}

pub(super) async fn search(
    State(state): State<ShellState>,
    Query(query): Query<Search>,
) -> Result<Json<Vec<Hit>>, ApiError> {
    blocking(move || {
        store(&state).search_filtered(
            query.q.as_deref().unwrap_or_default(),
            &opencowork_tools::materials::Filters {
                version_id: query.version_id,
                kind: query.kind,
                tool: query.tool,
                from_ms: query.from_ms,
                until_ms: query.until_ms,
            },
            15,
        )
    })
    .await
    .map(Json)
}

pub(super) async fn excerpt(
    State(state): State<ShellState>,
    AxumPath((id, seq)): AxumPath<(String, usize)>,
) -> Result<Json<Hit>, ApiError> {
    blocking(move || store(&state).excerpt(&id, seq))
        .await
        .map(Json)
}

pub(super) async fn original(
    State(state): State<ShellState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Response, ApiError> {
    blocking(move || {
        let (document, path) = store(&state).original(&id)?;
        let bytes = fs::read(path).map_err(|error| error.to_string())?;
        let mime = if document.kind == "pdf" {
            "application/pdf"
        } else {
            "application/octet-stream"
        };
        Ok((
            [
                (header::CONTENT_TYPE, mime),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            bytes,
        )
            .into_response())
    })
    .await
}

pub(super) async fn dependents(
    State(state): State<ShellState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Vec<String>>, ApiError> {
    blocking(move || {
        store(&state).original(&id)?;
        let overview = build_memory_overview(&state, None).map_err(|error| error.message)?;
        let prefix = format!("@material/{id}#L");
        Ok(overview
            .documents
            .iter()
            .filter(|doc| {
                doc.scope == "project"
                    && fs::read_to_string(&doc.path).is_ok_and(|body| body.contains(&prefix))
            })
            .map(|doc| doc.relative_path.clone())
            .collect())
    })
    .await
    .map(Json)
}

pub(super) async fn remove(
    State(state): State<ShellState>,
    AxumPath(id): AxumPath<String>,
) -> Result<StatusCode, ApiError> {
    blocking(move || store(&state).remove(&id)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn blocking<T: Send + 'static>(
    action: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(action)
        .await
        .map_err(internal_error)?
        .map_err(ApiError::bad_request)
}
