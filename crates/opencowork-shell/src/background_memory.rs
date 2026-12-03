use super::*;

fn root(state: &ShellState) -> PathBuf {
    project_memory_root(&state.config_home, &state.cwd).join(".background")
}

pub(super) async fn provenance(State(state): State<ShellState>) -> Result<Json<Value>, ApiError> {
    let dir = root(&state);
    let facts: Value = fs::read(dir.join("facts.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(serde_json::json!({}));
    let sources = facts
        .as_object()
        .into_iter()
        .flat_map(|m| m.values())
        .filter(|v| v["path"].as_str().is_some_and(|p| Path::new(p).is_file()))
        .cloned()
        .collect::<Vec<_>>();
    let mut conflicts = Vec::new();
    for entry in fs::read_dir(dir.join("conflicts"))
        .into_iter()
        .flatten()
        .flatten()
    {
        let p = entry.path();
        if p.extension().is_none_or(|e| e != "json") {
            continue;
        }
        if let Ok(mut v) = fs::read(&p)
            .and_then(|b| serde_json::from_slice::<Value>(&b).map_err(std::io::Error::other))
        {
            v["id"] = p.file_stem().unwrap().to_string_lossy().as_ref().into();
            conflicts.push(v);
        }
    }
    conflicts.truncate(100);
    Ok(Json(
        serde_json::json!({"sources":sources,"conflicts":conflicts}),
    ))
}
pub(super) async fn resolve_conflict(
    State(state): State<ShellState>,
    Json(v): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let id = v["id"].as_str().unwrap_or("");
    if id.len() != 33 || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err(ApiError::bad_request("Invalid conflict ID"));
    }
    let dir = root(&state);
    let _lease =
        opencowork_runtime::ExclusiveLease::acquire(&dir.join("running.lock")).map_err(|_| {
            ApiError::bad_request("Memory extraction is running; try again after it completes")
        })?;
    let p = dir.join("conflicts").join(format!("{id}.json"));
    let mut conflict: Value =
        serde_json::from_slice(&fs::read(&p).map_err(internal_error)?).map_err(internal_error)?;
    if conflict["status"] != "needs_review" {
        return Err(ApiError::bad_request("Conflict already resolved"));
    }
    match v["action"].as_str().unwrap_or("") {
        "keep" => conflict["status"] = "kept_previous".into(),
        "replace" => {
            let path = Path::new(
                conflict["previous"]["path"]
                    .as_str()
                    .ok_or_else(|| ApiError::bad_request("Original note missing"))?,
            );
            let memory_root = project_memory_root(&state.config_home, &state.cwd);
            opencowork_runtime::check_write_root(&memory_root, path)
                .map_err(ApiError::bad_request)?;
            let expected = conflict["expectedVersion"].as_str().ok_or_else(|| {
                ApiError::bad_request("Original note was deleted; create a new note explicitly")
            })?;
            let content = format!(
                "---\nname: {}\ntype: project\nsource_session: {}\n---\n\n{}\n",
                quote_yaml(conflict["title"].as_str().unwrap_or("")),
                quote_yaml(conflict["sourceSession"].as_str().unwrap_or("")),
                conflict["fact"].as_str().unwrap_or("")
            );
            opencowork_tools::file_history::write(path, &content, Some(expected))
                .map_err(ApiError::bad_request)?;
            let facts_path = dir.join("facts.json");
            let mut facts: Value =
                serde_json::from_slice(&fs::read(&facts_path).map_err(internal_error)?)
                    .map_err(internal_error)?;
            let key = conflict["key"]
                .as_str()
                .ok_or_else(|| ApiError::bad_request("Missing memory key"))?;
            facts[key] = serde_json::json!({"path":path,"hash":conflict["hash"],"sourceSession":conflict["sourceSession"]});
            opencowork_runtime::write_json_atomic(&facts_path, &facts).map_err(internal_error)?;
            conflict["status"] = "replaced".into();
        }
        _ => return Err(ApiError::bad_request("Choose keep or replace")),
    }
    opencowork_runtime::write_json_atomic(&p, &conflict).map_err(internal_error)?;
    Ok(Json(conflict))
}
