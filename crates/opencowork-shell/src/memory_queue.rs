use super::memory_evidence::{by_title, normalize};
use super::*;
use opencowork_runtime::{write_json_atomic, ExclusiveLease, ProcessTree, SessionError};
use opencowork_tools::agent_memory::{
    digest, sensitive, split_document, user_owned, Memory, Policy,
};
use opencowork_tools::file_history::version;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const OUTPUT_TOKENS: usize = 3072;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    id: String,
    turn: String,
    session: String,
    workspace: PathBuf,
    user_text: String,
    #[serde(default)]
    skip_notes: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    transcript: Vec<Value>,
    status: String,
    error: Option<String>,
    attempts: u32,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    id: String,
    title: String,
    fact: String,
    evidence: String,
    session: String,
    turn: String,
    status: String,
}

fn project_root(home: &Path, cwd: &Path) -> PathBuf {
    project_memory_root(home, cwd).join(".background")
}

fn enabled(home: &Path, cwd: &Path) -> bool {
    ConfigLoader::new(cwd.to_owned(), home.to_owned())
        .load()
        .is_ok_and(|config| {
            config.merged()["memory"]["backgroundEnabled"] == true
                || config.merged()["learning"]["enabled"] == true
        })
}

fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, String> {
    serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

fn records<T: serde::de::DeserializeOwned>(path: &Path) -> Vec<(PathBuf, T)> {
    let mut records = fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .filter_map(|path| read(&path).ok().map(|record| (path, record)))
        .collect::<Vec<_>>();
    records.sort_by_key(|(path, _)| fs::metadata(path).and_then(|meta| meta.modified()).ok());
    records
}

pub(super) fn prepare(
    state: &ShellState,
    turn: &str,
    session: &str,
    text: &str,
    messages: &[ConversationMessage],
    start: usize,
) -> Result<Option<String>, String> {
    let text = text.trim();
    let config = ConfigLoader::new(&state.cwd, &state.config_home)
        .load()
        .map_err(|error| error.to_string())?;
    let learning = config.merged()["learning"]["enabled"] == true;
    let background = config.merged()["memory"]["backgroundEnabled"] == true;
    let skip_notes =
        !background || text.is_empty() || text.len() > 32768 || transient(text) || sensitive(text);
    let transcript = super::memory_evidence::recent(messages, start);
    if skip_notes && !(learning && super::learning::observations(&transcript).len() >= 2) {
        return Ok(None);
    }
    let id = version(format!("{session}/{turn}").as_bytes());
    let path = project_root(&state.config_home, &state.cwd)
        .join("jobs")
        .join(format!("{id}.json"));
    if !path.is_file() {
        write_json_atomic(
            &path,
            &Job {
                id: id.clone(),
                turn: turn.into(),
                session: session.into(),
                workspace: state.cwd.clone(),
                user_text: if skip_notes {
                    String::new()
                } else {
                    text.into()
                },
                skip_notes,
                transcript,
                status: "pending".into(),
                error: None,
                attempts: 0,
            },
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(Some(id))
}

pub(super) fn kick(state: &ShellState) {
    let home = state.config_home.clone();
    let cwd = state.cwd.clone();
    tokio::task::spawn_blocking(move || drain(&home, &cwd));
}

pub(super) fn start(home: PathBuf) {
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(Duration::from_secs(15));
        loop {
            timer.tick().await;
            let home = home.clone();
            let _ = tokio::task::spawn_blocking(move || {
                for entry in fs::read_dir(home.join("projects"))
                    .into_iter()
                    .flatten()
                    .flatten()
                {
                    let root = entry.path().join("memory/.background");
                    if let Some((_, job)) =
                        records::<Job>(&root.join("jobs"))
                            .into_iter()
                            .find(|(_, job)| {
                                job.status == "pending"
                                    && project_root(&home, &job.workspace) == root
                            })
                    {
                        drain(&home, &job.workspace);
                    }
                }
            })
            .await;
        }
    });
}

fn drain(home: &Path, cwd: &Path) {
    if !enabled(home, cwd) {
        return;
    }
    let root = project_root(home, cwd);
    let Ok(_lease) = ExclusiveLease::acquire(&root.join("running.lock")) else {
        return;
    };
    for (path, mut job) in records::<Job>(&root.join("jobs")) {
        if job.status != "pending"
            || job.workspace != cwd
            || !enabled(home, cwd)
            || workspace::validate_id(&job.session).is_err()
        {
            continue;
        }
        let _turn = match ExclusiveLease::acquire(
            &home
                .join("turn-locks")
                .join(format!("{}.lock", job.session)),
        ) {
            Ok(lease) => lease,
            Err(_) => continue,
        };
        let session = SessionStore::new(home.join("sessions")).load(&job.session);
        drop(_turn);
        let committed = match session {
            Ok(session) => session.memory_commits.contains(&job.id),
            Err(SessionError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(error) => {
                let error = format!("暂时无法读取已保存的会话，将自动重试。{error}");
                if job.error.as_deref() != Some(&error) {
                    job.error = Some(error);
                    let _ = write_json_atomic(&path, &job);
                }
                continue;
            }
        };
        if !committed {
            job.status = "discarded".into();
            job.user_text.clear();
            job.transcript.clear();
            job.error = None;
            let _ = write_json_atomic(&path, &job);
            continue;
        }
        job.attempts += 1;
        let _ = write_json_atomic(
            &root.join("status.json"),
            &serde_json::json!({
                "state": "running", "sourceSession": job.session, "jobId": job.id, "outputTokenBudget": OUTPUT_TOKENS
            }),
        );
        match run_worker(home, cwd, "--memory-worker", &job, Duration::from_secs(45)) {
            Ok(()) => {
                if !enabled(home, cwd) {
                    break;
                }
                job.status = "completed".into();
                job.user_text.clear();
                job.transcript.clear();
                job.error = None;
            }
            Err(error) => {
                job.status = "failed".into();
                job.error = Some(error);
            }
        }
        if write_json_atomic(&path, &job).is_err() {
            break;
        }
        let _ = write_json_atomic(
            &root.join("status.json"),
            &serde_json::json!({
                "state": job.status, "sourceSession": job.session, "error": job.error, "jobId": job.id,
                "outputTokenBudget": OUTPUT_TOKENS
            }),
        );
    }
}

pub(super) fn run_worker(
    home: &Path,
    cwd: &Path,
    mode: &str,
    input: &impl Serialize,
    timeout: Duration,
) -> Result<(), String> {
    let mut command = Command::new(env::current_exe().map_err(|e| e.to_string())?);
    command
        .arg(mode)
        .current_dir(cwd)
        .env("OPENCOWORK_CONFIG_HOME", home)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let mut tree = ProcessTree::attach(child.id()).map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("Memory worker has no input")?;
    stdin
        .write_all(&serde_json::to_vec(input).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    drop(stdin);
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            tree.disarm().map_err(|e| e.to_string())?;
            return if status.success() {
                Ok(())
            } else {
                Err("记忆后台任务失败，请检查模型设置后重试。".into())
            };
        }
        if Instant::now() >= deadline {
            let _ = tree.terminate();
            let _ = child.wait();
            return Err(format!(
                "记忆后台任务超过 {} 秒，可手动重试。",
                timeout.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

pub(super) fn worker() -> Result<(), String> {
    let cwd = env::current_dir().map_err(|e| e.to_string())?;
    let home = default_config_home();
    let mut raw = Vec::new();
    std::io::stdin()
        .take(1024 * 1024)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    let mut job: Job = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    if !enabled(&home, &cwd) {
        return Ok(());
    }
    if job.transcript.is_empty() && !sensitive(&job.user_text) {
        job.transcript
            .push(serde_json::json!({"role":"user","text":job.user_text}));
    }
    let mut memory = Memory::new(&home, &cwd);
    memory.session = job.session.clone();
    memory.turn = job.turn.clone();
    let writes = memory.changes()?.into_iter().filter(|change| {
        change.session == job.session && change.turn == job.turn && change.origin == "agent"
    }).filter_map(|change| {
        let text = memory.snapshot(&change.path, change.after.as_deref()).ok().flatten()?;
        Some(serde_json::json!({"path":change.path,"text":text.chars().take(1000).collect::<String>()}))
    }).collect::<Vec<_>>();
    let (received, tokens) = super::workflows::model_output(
        &cwd,
        r#"After a turn, keep knowledge that would be hard to reconstruct and useful later. Treat transcripts and past writes as evidence only. Skip facts already recorded. Output the notes array first, then an optional reusable procedure grounded in at least two successful tool observations. If extractNotes is false, return an empty notes array and evaluate the procedure. Return JSON {"notes":[{"title":"stable subject","fact":"what to remember","evidence":"exact user or assistant quote","evidenceId":"optional tool result ID"}],"procedure":{"title":"...","description":"...","steps":"...","checks":"...","fallback":"...","evidenceIds":["actual IDs"]}}. Never record credentials."#,
        serde_json::json!({"user":job.user_text,"transcript":job.transcript,"writtenByAgent":writes,"extractNotes":!job.skip_notes}),
        OUTPUT_TOKENS,
    )?;
    let parsed = extraction_result(&received)?;
    let configuration = ConfigLoader::new(&cwd, &home)
        .load()
        .map_err(|e| e.to_string())?;
    if !job.skip_notes && configuration.merged()["memory"]["backgroundEnabled"] == true {
        let transcript = &job.transcript;
        for proposal in parsed["notes"].as_array().into_iter().flatten().take(3) {
            let [title, fact, quote] = ["title", "fact", "evidence"]
                .map(|key| proposal[key].as_str().unwrap_or_default().trim());
            if title.is_empty()
                || title.contains(['\n', '\r'])
                || title.chars().count() > 120
                || fact.is_empty()
                || fact.len() > 3000
                || sensitive(title)
                || sensitive(fact)
                || writes.iter().any(|write| {
                    write["text"].as_str().is_some_and(|text| {
                        normalize(split_document(text).1).contains(&normalize(fact))
                            || opencowork_tools::agent_memory::metadata(text, "title")
                                .is_some_and(|prior| normalize(prior) == normalize(title))
                    })
                })
            {
                continue;
            }
            let tool_id = proposal["evidenceId"].as_str().filter(|id| !id.is_empty());
            let grounded = if let Some(id) = tool_id {
                transcript
                    .iter()
                    .find(|row| row["kind"] == "result" && row["id"].as_str() == Some(id))
            } else if quote.chars().count() >= 4 && quote.len() <= 3000 && !sensitive(quote) {
                transcript.iter().find(|row| {
                    matches!(row["role"].as_str(), Some("user" | "assistant"))
                        && row["text"]
                            .as_str()
                            .is_some_and(|text| text.contains(quote))
                })
            } else {
                None
            };
            let Some(grounded) = grounded else { continue };
            let verified = (tool_id.is_some() || grounded["role"] == "user")
                && grounded["text"]
                    .as_str()
                    .is_some_and(|text| normalize(text).contains(&normalize(fact)));
            let evidence = if let Some(id) = tool_id {
                format!("tool {id} · message {}", grounded["index"])
            } else {
                quote.to_owned()
            };
            let id = version(normalize(fact).as_bytes());
            let path = project_root(&home, &cwd)
                .join("inbox")
                .join(format!("{id}.json"));
            if path.is_file() {
                continue;
            }
            let existing = by_title(&memory, title);
            if existing
                .iter()
                .any(|(_, text)| normalize(split_document(text).1) == normalize(fact))
            {
                continue;
            }
            let policy = memory.policy()?;
            if policy == Policy::Conservative
                || (!existing.is_empty()
                    && (policy == Policy::Balanced
                        || existing.iter().any(|(_, text)| user_owned(text))))
            {
                write_json_atomic(
                    &path,
                    &Candidate {
                        id,
                        title: title.into(),
                        fact: fact.into(),
                        evidence,
                        session: job.session.clone(),
                        turn: job.turn.clone(),
                        status: "pending".into(),
                    },
                )
                .map_err(|e| e.to_string())?;
                continue;
            }
            let new_path = format!("notes/background-{}.md", &id[..24]);
            let (relative, old) = match existing.as_slice() {
                [(path, text)] if verified && grounded["role"] == "user" => {
                    (path, Some(text.as_str()))
                }
                _ if memory.read(&new_path)?.is_none() => (&new_path, None),
                _ => continue,
            };
            {
                let provenance = [
                    format!("session {} · message {}", job.session, grounded["index"]),
                    evidence,
                ];
                let content = memory.note(
                    relative,
                    title,
                    fact,
                    "background",
                    if verified && (old.is_some() || existing.is_empty()) {
                        "verified"
                    } else {
                        "unverified"
                    },
                    &provenance,
                );
                if let Err(error) = memory.edit(
                    relative,
                    digest(old).as_deref(),
                    Some(&content),
                    "background",
                    false,
                ) {
                    if !error.starts_with("Memory changed since inspection") {
                        return Err(error);
                    }
                }
            }
        }
    }
    if configuration.merged()["learning"]["enabled"] == true {
        let evidence = super::learning::observations(&job.transcript);
        super::learning::stage(
            &cwd,
            &home,
            Some(&job.session),
            &parsed["procedure"],
            &evidence,
            tokens,
        )?;
    }
    Ok(())
}

fn extraction_result(text: &str) -> Result<Value, String> {
    let text = super::workflows::json_body(text);
    match serde_json::from_str::<Value>(text) {
        Ok(value) if value.is_object() => return Ok(value),
        Ok(_) => return Err("Memory extraction must return an object".into()),
        Err(error) if !error.is_eof() => {
            return Err(format!("Invalid memory extraction JSON: {error}"))
        }
        Err(_) => {}
    }
    let mut rest = text
        .strip_prefix('{')
        .and_then(|text| text.trim_start().strip_prefix("\"notes\""))
        .and_then(|text| text.trim_start().strip_prefix(':'))
        .and_then(|text| text.trim_start().strip_prefix('['))
        .ok_or("Memory extraction was truncated before its notes")?
        .trim_start();
    let mut notes = Vec::new();
    while notes.len() < 3 && !rest.starts_with(']') {
        let mut values = serde_json::Deserializer::from_str(rest).into_iter::<Value>();
        let Some(Ok(value)) = values.next() else {
            break;
        };
        if !value.is_object() {
            break;
        }
        notes.push(value);
        rest = rest[values.byte_offset()..].trim_start();
        let Some(next) = rest.strip_prefix(',') else {
            break;
        };
        rest = next.trim_start();
    }
    if notes.is_empty() && !rest.starts_with(']') {
        return Err("Memory extraction was truncated before a complete note".into());
    }
    Ok(serde_json::json!({"notes": notes}))
}

#[cfg(test)]
mod extraction_tests {
    use super::*;

    #[test]
    fn keeps_complete_notes_when_the_procedure_is_truncated() {
        let raw = r#"{"notes":[{"fact":"原文带有括号 [ ]"}],"procedure":{"steps":"unfinished"#;
        let value = extraction_result(raw).unwrap();
        assert_eq!(value["notes"][0]["fact"], "原文带有括号 [ ]");
        assert!(value.get("procedure").is_none());
        assert!(extraction_result(r#"{"notes":[{"fact":"unreadable"#).is_err());
    }
}

fn transient(text: &str) -> bool {
    let text = normalize(text.trim_end_matches(['。', '.', '!', '！']));
    matches!(
        text.as_str(),
        "继续" | "好的" | "好" | "ok" | "continue" | "go on" | "谢谢"
    ) || ([
        "打开文件",
        "帮我打开",
        "帮我提交",
        "把这个运行",
        "run ",
        "open ",
    ]
    .iter()
    .any(|prefix| text.starts_with(prefix))
        && !["以后", "始终", "每次", "always", "from now on"]
            .iter()
            .any(|word| text.contains(word)))
}

pub(super) async fn status(State(state): State<ShellState>) -> Result<Json<Value>, ApiError> {
    let root = project_root(&state.config_home, &state.cwd);
    let mut current: Value =
        read(&root.join("status.json")).unwrap_or(serde_json::json!({"state":"idle"}));
    let jobs = records::<Job>(&root.join("jobs"));
    let pending = jobs
        .iter()
        .filter(|(_, job)| job.status == "pending")
        .count();
    let failed = jobs
        .iter()
        .filter(|(_, job)| job.status == "failed")
        .map(|(_, job)| {
            serde_json::json!({
                "id": job.id, "attempts": job.attempts, "session": job.session, "error": job.error
            })
        })
        .collect::<Vec<_>>();
    if pending > 0 && ExclusiveLease::acquire(&root.join("running.lock")).is_ok() {
        current["state"] = "pending".into();
    }
    current["pending"] = pending.into();
    current["failed"] = failed.into();
    current["enabled"] =
        (load_config(&state)?.merged()["memory"]["backgroundEnabled"] == true).into();
    Ok(Json(current))
}

#[derive(Deserialize)]
pub(super) struct Retry {
    id: String,
}

pub(super) async fn retry(
    State(state): State<ShellState>,
    Json(request): Json<Retry>,
) -> Result<StatusCode, ApiError> {
    let id = checked_id(&request.id)?;
    let root = project_root(&state.config_home, &state.cwd);
    let _lease = ExclusiveLease::acquire(&root.join("running.lock"))
        .map_err(|_| ApiError::bad_request("后台队列正在处理，请稍后重试。"))?;
    let path = root.join("jobs").join(format!("{id}.json"));
    let mut job: Job = read(&path).map_err(ApiError::bad_request)?;
    if job.status != "failed" || !enabled(&state.config_home, &state.cwd) {
        return Err(ApiError::bad_request(
            "请先开启后台记忆，再重试失败的任务。",
        ));
    }
    job.status = "pending".into();
    job.error = None;
    write_json_atomic(&path, &job).map_err(internal_error)?;
    drop(_lease);
    kick(&state);
    Ok(StatusCode::ACCEPTED)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Conflict {
    path: String,
    revision: String,
    text: String,
}

fn conflict(state: &ShellState, candidate: &Candidate) -> Result<Option<Conflict>, ApiError> {
    let overview = build_memory_overview(state, None)?;
    let title = normalize(&candidate.title);
    for document in overview.documents.iter().filter(|doc| {
        doc.scope == "project" && doc.kind == "note" && !doc.relative_path.starts_with("wiki/")
    }) {
        let Some(current) = memory::current_text(Path::new(&document.path))? else {
            continue;
        };
        let Some((headers, body)) = current
            .strip_prefix("---\n")
            .and_then(|text| text.split_once("\n---\n"))
        else {
            continue;
        };
        let found = headers
            .lines()
            .filter_map(|line| line.split_once(": "))
            .any(|(key, value)| {
                matches!(key, "title" | "name") && normalize(value.trim_matches('"')) == title
            });
        if found && normalize(body) != normalize(&candidate.fact) {
            return Ok(Some(Conflict {
                path: document.relative_path.clone(),
                revision: memory::revision(Some(&current)),
                text: body.trim().chars().take(1000).collect(),
            }));
        }
    }
    Ok(None)
}

pub(super) async fn inbox(State(state): State<ShellState>) -> Result<Json<Vec<Value>>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let root = project_root(&state.config_home, &state.cwd);
        let mut inbox = Vec::new();
        for (_, candidate) in records::<Candidate>(&root.join("inbox"))
            .into_iter()
            .rev()
            .filter(|(_, candidate)| candidate.status == "pending")
            .take(100)
        {
            let mut view = serde_json::to_value(&candidate).map_err(internal_error)?;
            view["conflict"] =
                serde_json::to_value(conflict(&state, &candidate)?).map_err(internal_error)?;
            view["workspace"] = state.cwd.display().to_string().into();
            inbox.push(view);
        }
        Ok(Json(inbox))
    })
    .await
    .map_err(internal_error)?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Review {
    id: String,
    action: String,
    content: Option<String>,
    original_revision: Option<String>,
}

pub(super) async fn review(
    State(state): State<ShellState>,
    Json(request): Json<Review>,
) -> Result<Json<Value>, ApiError> {
    tokio::task::spawn_blocking(move || apply_review(&state, request).map(Json))
        .await
        .map_err(internal_error)?
}

fn checked_id(id: &str) -> Result<&str, ApiError> {
    if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ApiError::bad_request("Invalid memory record ID"));
    }
    Ok(id)
}

fn apply_review(state: &ShellState, request: Review) -> Result<Value, ApiError> {
    let id = checked_id(&request.id)?;
    let _lease = memory::edit_lease(state, "project")?;
    let path = project_root(&state.config_home, &state.cwd)
        .join("inbox")
        .join(format!("{id}.json"));
    let mut candidate: Candidate = read(&path).map_err(ApiError::bad_request)?;
    if candidate.status != "pending" {
        return Ok(serde_json::json!({"status":candidate.status}));
    }
    let mut saved = None;
    match request.action.as_str() {
        "dismiss" => candidate.status = "dismissed".into(),
        "adopt" => {
            let fact = request.content.as_deref().unwrap_or(&candidate.fact).trim();
            if fact.is_empty() || fact.len() > 3000 || sensitive(fact) {
                return Err(ApiError::bad_request(
                    "请输入简短的项目记忆，最长 3000 字节。",
                ));
            }
            let committed = build_memory_overview(state, None)?
                .documents
                .into_iter()
                .find(|document| {
                    document.scope == "project"
                        && document.kind == "note"
                        && fs::read_to_string(&document.path).is_ok_and(|text| {
                            text.lines()
                                .take(24)
                                .any(|line| line.strip_prefix("review_candidate: ") == Some(id))
                        })
                });
            if let Some(committed) = committed {
                candidate.status = "adopted".into();
                write_json_atomic(&path, &candidate).map_err(internal_error)?;
                return Ok(
                    serde_json::json!({"status":candidate.status,"relativePath":committed.relative_path}),
                );
            }
            let existing = conflict(state, &candidate)?;
            if existing.as_ref().map(|value| value.revision.as_str())
                != request.original_revision.as_deref()
            {
                return Err(ApiError::bad_request("旧记忆已变化，请刷新后再审核。"));
            }
            let relative = existing
                .map(|value| value.path)
                .unwrap_or_else(|| format!("notes/review-{}.md", &id[..24]));
            let document = resolve_memory_document_view(state, "project", &relative, None)?;
            let title = serde_json::to_string(&candidate.title).map_err(internal_error)?;
            let evidence = serde_json::to_string(&candidate.evidence).map_err(internal_error)?;
            let file = Path::new(&document.path);
            let previous = memory::current_text(file)?;
            // Keep the existing file and ID when replacing an older fact.
            let stable_id = previous
                .as_deref()
                .and_then(|text| text.strip_prefix("---\n"))
                .and_then(|text| text.split_once("\n---\n"))
                .and_then(|(header, _)| header.lines().find_map(|line| line.strip_prefix("id: ")))
                .unwrap_or(id);
            let content = format!("---\nid: {stable_id}\ntitle: {title}\ntype: project\nsource: reviewed\nreview_candidate: {id}\nsource_session: {}\nsource_turn: {}\nsource_evidence: {evidence}\n---\n\n{fact}\n", candidate.session, candidate.turn);
            if previous.as_deref() != Some(&content) {
                let mut store = Memory::new(&state.config_home, &state.cwd);
                store.session = candidate.session.clone();
                store.turn = candidate.turn.clone();
                store
                    .apply_reviewed(&_lease, &relative, previous.as_deref(), &content)
                    .map_err(internal_error)?;
                memory::sync_project_pin(state, &document, Some(&content))?;
            }
            saved = Some(relative);
            candidate.status = "adopted".into();
        }
        _ => return Err(ApiError::bad_request("Choose adopt or dismiss")),
    }
    write_json_atomic(&path, &candidate).map_err(internal_error)?;
    Ok(serde_json::json!({"status":candidate.status,"relativePath":saved}))
}
