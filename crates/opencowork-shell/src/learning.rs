use super::*;
use opencowork_runtime::{write_json_atomic, ExclusiveLease};
use opencowork_tools::file_history;
fn root(cwd: &Path, home: &Path) -> PathBuf {
    project_memory_root(home, cwd).join(".skill-candidates")
}
fn read(p: &Path) -> Value {
    fs::read(p)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null)
}
pub(super) fn observations(transcript: &[Value]) -> Vec<Value> {
    transcript
        .iter()
        .filter_map(|row| {
            let id = row["id"].as_str()?;
            let tool = row["tool"].as_str()?;
            let output = row["text"].as_str()?;
            if row["kind"] != "result"
                || row["error"] == true
                || ["UpdatePlan", "write_file", "edit_file", "memory"].contains(&tool)
            {
                return None;
            }
            let result: Value = serde_json::from_str(output).unwrap_or(Value::Null);
            if result["exitCode"].as_i64().is_some_and(|code| code != 0)
                || result["timedOut"] == true
            {
                return None;
            }
            Some(serde_json::json!({"id":id,"tool":tool,
            "output":output.chars().take(1800).collect::<String>()}))
        })
        .collect()
}

pub(super) fn stage(
    cwd: &Path,
    home: &Path,
    session: Option<&str>,
    candidate: &Value,
    evidence: &[Value],
    tokens: u64,
) -> Result<(), String> {
    let dir = root(cwd, home);
    if opencowork_tools::agent_memory::sensitive(&candidate.to_string()) {
        return Ok(());
    }
    let ids = candidate["evidenceIds"].as_array();
    if !ids.is_some_and(|ids| {
        ids.iter()
            .filter_map(Value::as_str)
            .collect::<std::collections::BTreeSet<_>>()
            .len()
            >= 2
            && ids.iter().all(|id| evidence.iter().any(|e| &e["id"] == id))
    }) {
        write_json_atomic(
            &dir.join("last-run.json"),
            &serde_json::json!({"state":"skipped","tokens":tokens}),
        )
        .map_err(|e| e.to_string())?;
        return Ok(());
    }
    let title = candidate["title"].as_str().unwrap_or("");
    let steps = candidate["steps"].as_str().unwrap_or("");
    if title.trim().is_empty() || steps.trim().is_empty() {
        return Err("Candidate requires title and steps".into());
    }
    let slug = format!(
        "learned-{}",
        &file_history::version(title.trim().to_lowercase().as_bytes())[..16]
    );
    let markdown=format!("---\nname: {}\ndescription: {}\n---\n\n{}\n\n## Checks\n{}\n\n## Recovery\n{}\n\nSource session: {}\nEvidence: {}\n",quote_yaml(title),quote_yaml(candidate["description"].as_str().unwrap_or("")),steps,candidate["checks"].as_str().unwrap_or(""),candidate["fallback"].as_str().unwrap_or(""),session.unwrap_or("unknown"),candidate["evidenceIds"]);
    if markdown.len() > 20000 {
        return Err("Candidate exceeds size limit".into());
    }
    let id = format!(
        "{}-{}",
        slug,
        &file_history::version(markdown.as_bytes())[..16]
    );
    let path = dir.join(format!("{id}.json"));
    let target = cwd.join(".opencowork/skills").join(&slug).join("SKILL.md");
    let current = fs::read_to_string(&target).ok();
    let entry = serde_json::json!({"id":id,"slug":slug,"title":title,"markdown":markdown,"previous":current,"expectedVersion":current.as_deref().map(|s|file_history::version(s.as_bytes())).unwrap_or_else(||"missing".into()),"status":"pending","sessionId":session,"evidenceIds":candidate["evidenceIds"],"tokens":tokens});
    let config = ConfigLoader::new(cwd, home)
        .load()
        .map_err(|e| e.to_string())?;
    if config.merged().pointer("/learning/enabled") != Some(&Value::Bool(true)) {
        return Ok(());
    }
    if !path.exists() {
        write_json_atomic(&path, &entry).map_err(|e| e.to_string())?;
        if config.merged().pointer("/learning/autoAdopt") == Some(&Value::Bool(true)) {
            adopt(cwd, home, &id, "adopt")?;
        }
    }
    write_json_atomic(
        &dir.join("last-run.json"),
        &serde_json::json!({"state":"completed","candidateId":id,"tokens":tokens}),
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
fn adopt(cwd: &Path, home: &Path, id: &str, action: &str) -> Result<Value, String> {
    if !workflows::valid(id) {
        return Err("Invalid candidate ID".into());
    }
    let dir = root(cwd, home);
    let p = dir.join(format!("{id}.json"));
    let _lease = ExclusiveLease::acquire(&p.with_extension("lock")).map_err(|e| e.to_string())?;
    let mut v = read(&p);
    let slug = v["slug"].as_str().ok_or("Candidate not found")?;
    if !workflows::valid(slug) {
        return Err("Invalid skill slug".into());
    }
    let target = cwd.join(".opencowork/skills").join(slug).join("SKILL.md");
    opencowork_runtime::check_write_root(cwd, &target)?;
    match action {
        "adopt" => {
            if v["status"] != "pending" {
                return Err("Only pending candidates can be adopted".into());
            }
            file_history::write(
                &target,
                v["markdown"].as_str().ok_or("Missing markdown")?,
                v["expectedVersion"].as_str(),
            )?;
            v["status"] = "adopted".into();
        }
        "reject" => v["status"] = "rejected".into(),
        "disable" => {
            let current = fs::read(&target).map_err(|e| e.to_string())?;
            if file_history::version(&current)
                != file_history::version(v["markdown"].as_str().unwrap_or("").as_bytes())
            {
                return Err("Skill has newer edits; manage it in Skills settings".into());
            }
            let disabled = target.with_file_name(format!("{id}.disabled.md"));
            if disabled.exists() {
                return Err("Disabled copy already exists".into());
            }
            fs::rename(&target, disabled).map_err(|e| e.to_string())?;
            v["status"] = "disabled".into();
        }
        _ => return Err("Unknown candidate action".into()),
    }
    write_json_atomic(&p, &v).map_err(|e| e.to_string())?;
    Ok(v)
}
pub(super) async fn list(State(state): State<ShellState>) -> Result<Json<Value>, ApiError> {
    let dir = root(&state.cwd, &state.config_home);
    let items = fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            e.path().extension().is_some_and(|x| x == "json") && e.file_name() != "last-run.json"
        })
        .map(|e| read(&e.path()))
        .take(100)
        .collect::<Vec<_>>();
    Ok(Json(
        serde_json::json!({"candidates":items,"state":read(&dir.join("last-run.json"))}),
    ))
}
pub(super) async fn change(
    State(state): State<ShellState>,
    Json(v): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    adopt(
        &state.cwd,
        &state.config_home,
        v["id"].as_str().unwrap_or(""),
        v["action"].as_str().unwrap_or(""),
    )
    .map(Json)
    .map_err(ApiError::bad_request)
}
