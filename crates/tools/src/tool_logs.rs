use crate::materials::Store;
use opencowork_runtime::{default_config_home, project_memory_root, ConfigLoader, ExclusiveLease};
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: usize = 16 * 1024 * 1024;

pub(super) struct Log {
    path: PathBuf,
    file: File,
    bytes: usize,
    seq: usize,
    truncated: bool,
    _lease: ExclusiveLease,
}

pub(super) type SharedLog = Arc<Mutex<Log>>;

fn safe(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn roots(home: &Path, cwd: &Path) -> PathBuf {
    project_memory_root(home, cwd).with_file_name("logs")
}

pub(super) fn start() -> Option<SharedLog> {
    let home = default_config_home();
    let cwd = std::env::current_dir().ok()?;
    let config = ConfigLoader::new(cwd.clone(), home.clone()).load().ok()?;
    if config.merged()["memory"]["keepToolLogs"].as_bool() != Some(true) {
        return None;
    }
    let session = std::env::var("OPENCOWORK_SESSION_ID").ok()?;
    let turn = std::env::var("OPENCOWORK_ROOT_TURN_ID").ok()?;
    if !safe(&session) || !safe(&turn) {
        return None;
    }
    let dir = roots(&home, &cwd).join(session).join(turn);
    fs::create_dir_all(&dir).ok()?;
    let path = dir.join(format!("{}.jsonl", uuid::Uuid::new_v4()));
    let lease = ExclusiveLease::acquire(&path.with_extension("lock")).ok()?;
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .ok()?;
    Some(Arc::new(Mutex::new(Log {
        path,
        file,
        bytes: 0,
        seq: 0,
        truncated: false,
        _lease: lease,
    })))
}

impl Log {
    fn append(&mut self, mut event: Value, bounded: bool) -> io::Result<()> {
        self.seq += 1;
        event["seq"] = self.seq.into();
        event["atUnixMs"] = (SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64)
            .into();
        let mut bytes = serde_json::to_vec(&event)?;
        bytes.push(b'\n');
        if bounded && self.bytes + bytes.len() > MAX_LOG_BYTES {
            self.truncated = true;
            return Ok(());
        }
        self.file.write_all(&bytes)?;
        self.bytes += bytes.len();
        Ok(())
    }

    pub(super) fn output(log: Option<&SharedLog>, stream: &str, output: &[u8]) {
        let Some(mut log) = log.and_then(|handle| handle.lock().ok()) else {
            return;
        };
        if log
            .append(
                json!({"kind":"output","stream":stream,"text":String::from_utf8_lossy(output)}),
                true,
            )
            .is_err()
        {
            log.truncated = true;
        }
    }

    pub(super) fn finish(log: SharedLog, result: &io::Result<Value>) -> Option<String> {
        let mut log = log.lock().ok()?;
        let status = match result {
            Ok(output) if output["timed_out"] == true => "interrupted",
            Ok(output) if output["success"] == true => "completed",
            Ok(_) => "failed",
            Err(_) => "interrupted",
        };
        let truncated = log.truncated;
        log.append(
            json!({"kind":"finished","status":status,
            "exit_code":result.as_ref().ok().and_then(|value| value["exit_code"].as_i64()),
            "truncated":truncated}),
            false,
        )
        .ok()?;
        log.file.sync_all().ok()?;
        let cwd = std::env::current_dir().ok()?;
        let home = default_config_home();
        let material = register(&home, &cwd, &log.path).ok()?;
        Some(material)
    }
}

fn register(home: &Path, cwd: &Path, path: &Path) -> Result<String, String> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Invalid log file")?;
    let text = fs::read(path).map_err(|e| e.to_string())?;
    let name = if name.starts_with("process-") {
        name.to_string()
    } else {
        format!("bash-{name}")
    };
    let item = Store::new(home, cwd).import_log(&name, &text, path)?;
    fs::write(path.with_extension("indexed"), &item.material.id).map_err(|e| e.to_string())?;
    Ok(item.material.id)
}

pub fn recover(home: &Path, cwd: &Path) {
    let processes = opencowork_runtime::process_sessions::ProcessStore::new(home);
    for process in processes
        .list()
        .into_iter()
        .filter(|process| process.cwd == cwd && process.keep_log)
    {
        let _ = retain_process(home, &process);
    }
    let root = roots(home, cwd);
    if !root.is_dir() {
        return;
    }
    for entry in walkdir::WalkDir::new(root)
        .min_depth(3)
        .max_depth(3)
        .into_iter()
        .filter_map(Result::ok)
    {
        let path = entry.path();
        if !entry.file_type().is_file()
            || path.extension().is_none_or(|ext| ext != "jsonl")
            || path.with_extension("indexed").is_file()
        {
            continue;
        }
        let Ok(_lease) = ExclusiveLease::acquire(&path.with_extension("lock")) else {
            continue;
        };
        let Ok(text) = fs::read_to_string(path) else {
            continue;
        };
        let finished = text
            .lines()
            .next_back()
            .and_then(|line| serde_json::from_str::<Value>(line).ok())
            .is_some_and(|value| value["kind"] == "finished");
        if !finished {
            let Ok(mut file) = OpenOptions::new().append(true).open(path) else {
                continue;
            };
            if file
                .write_all(b"\n{\"kind\":\"finished\",\"status\":\"interrupted\"}\n")
                .is_err()
            {
                continue;
            }
        }
        let _ = register(home, cwd, path);
    }
}

pub(super) fn retain_process(
    home: &Path,
    process: &opencowork_runtime::process_sessions::ProcessSession,
) -> Option<String> {
    if !process.keep_log
        || process.finished_at.is_none()
        || !safe(&process.session)
        || !safe(&process.turn)
        || !safe(&process.id)
    {
        return None;
    }
    let path = roots(home, &process.cwd)
        .join(&process.session)
        .join(&process.turn)
        .join(format!("{}.jsonl", process.id));
    if path.with_extension("indexed").is_file() {
        return fs::read_to_string(path.with_extension("indexed")).ok();
    }
    let _lease = ExclusiveLease::acquire(&path.with_extension("lock")).ok()?;
    let raw = fs::read(
        home.join("process-sessions/logs")
            .join(format!("{}.log", process.id)),
    )
    .unwrap_or_default();
    let text = String::from_utf8_lossy(&raw);
    let mut output = Vec::new();
    let mut truncated = process.truncated;
    let timestamp = process.finished_at?;
    for (index, line) in text.lines().enumerate() {
        let mut record = serde_json::to_vec(&json!({"seq": index+1,"atUnixMs":timestamp,"kind":"output","stream":"terminal","text":line})).ok()?;
        record.push(b'\n');
        if record.len() + output.len() >= MAX_LOG_BYTES {
            truncated = true;
            break;
        }
        output.extend(record);
    }
    output.extend(serde_json::to_vec(&json!({"kind":"finished","atUnixMs":timestamp,"status":process.status,"exit_code":process.exit_code,"truncated":truncated})).ok()?);
    output.push(b'\n');
    opencowork_runtime::write_file_atomic(&path, &output).ok()?;
    register(home, &process.cwd, &path).ok()
}
