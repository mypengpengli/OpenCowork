use super::*;
use serde_json::json;

fn without_credentials(value: &Value) -> Value {
    match value {
        Value::Object(values) => Value::Object(
            values
                .iter()
                .filter_map(|(key, value)| {
                    let name = key.to_ascii_lowercase();
                    (name != "authorization"
                        && !name.ends_with("apikey")
                        && !name.ends_with("token")
                        && !name.contains("password")
                        && !name.contains("secret")
                        && name != "headers"
                        && name != "env")
                        .then(|| (key.clone(), without_credentials(value)))
                })
                .collect(),
        ),
        Value::Array(values) => Value::Array(values.iter().map(without_credentials).collect()),
        value => value.clone(),
    }
}

pub(super) async fn export(State(state): State<ShellState>) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        json!({"format":"opencowork-settings","version":1,"settings":without_credentials(&read_settings(&state.cwd)?)}),
    ))
}

pub(super) async fn apply(
    State(state): State<ShellState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let path = shell_settings_path(&state.cwd);
    let _lease = opencowork_runtime::ExclusiveLease::acquire(&path.with_extension("lock"))
        .map_err(internal_error)?;
    let old = read_settings(&state.cwd)?;
    let settings = match body["action"].as_str() {
        Some("import")
            if body["document"]["format"] == "opencowork-settings"
                && body["document"]["version"] == 1
                && body["document"]["settings"].is_object() =>
        {
            without_credentials(&body["document"]["settings"])
        }
        Some("reset") if body["confirm"] == "RESET" => json!({}),
        _ => {
            return Err(ApiError::bad_request(
                "Invalid settings document or reset confirmation",
            ))
        }
    };
    opencowork_runtime::write_json_atomic(&path.with_file_name("settings.previous.json"), &old)
        .map_err(internal_error)?;
    write_settings(&state.cwd, &settings)?;
    Ok(Json(
        json!({"saved":true,"backup":"settings.previous.json"}),
    ))
}

pub(super) async fn open(State(state): State<ShellState>) -> Result<StatusCode, ApiError> {
    let path = shell_settings_path(&state.cwd);
    if !path.is_file() {
        return Err(ApiError::not_found(
            "No workspace settings file has been saved",
        ));
    }
    let editor = if cfg!(windows) {
        "notepad.exe"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    std::process::Command::new(editor)
        .arg(path)
        .spawn()
        .map_err(internal_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub(super) struct ExtensionUpdate {
    kind: String,
    name: String,
    enabled: bool,
}

pub(super) async fn extension(
    State(state): State<ShellState>,
    Json(update): Json<ExtensionUpdate>,
) -> Result<StatusCode, ApiError> {
    let exists = match update.kind.as_str() {
        "skills" => skill_views(&state)
            .iter()
            .any(|item| item.name == update.name),
        "mcp" => load_config(&state)?
            .mcp_servers()
            .contains_key(&update.name),
        _ => false,
    };
    if !exists {
        return Err(ApiError::bad_request("Unknown extension"));
    }
    let _lease = opencowork_runtime::ExclusiveLease::acquire(
        &shell_settings_path(&state.cwd).with_extension("lock"),
    )
    .map_err(internal_error)?;
    let mut settings = read_settings(&state.cwd)?;
    let shell = shell_mut(object_mut(&mut settings));
    let extensions = object_mut(shell.entry("disabledExtensions").or_insert(Value::Null));
    let group = object_mut(extensions.entry(update.kind).or_insert(Value::Null));
    if update.enabled {
        group.remove(&update.name);
    } else {
        group.insert(update.name, Value::Bool(true));
    }
    write_settings(&state.cwd, &settings)?;
    Ok(StatusCode::NO_CONTENT)
}
