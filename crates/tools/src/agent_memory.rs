//! Project-scoped memory edits, review, and optimistic rollback.
use crate::file_history::version;
use opencowork_runtime::{
    check_write_root, memory_access, project_memory_root, search_project_memory, write_file_atomic,
    write_json_atomic, ConfigLoader, ExclusiveLease,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Component, Path, PathBuf};

pub const MAX_NOTE_BYTES: usize = 8192;
const MAX_HOME_BYTES: usize = 18 * 1024;
const MAX_HOME_LINES: usize = 150;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Policy {
    #[default]
    Autonomous,
    Balanced,
    Conservative,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub id: String,
    pub path: String,
    pub before: Option<String>,
    pub after: Option<String>,
    pub origin: String,
    pub session: String,
    pub turn: String,
    pub run: Option<String>,
    pub action: String,
    pub status: String,
    pub related: Option<String>,
    pub at: i64,
}

#[derive(Clone)]
pub struct Memory {
    pub home: PathBuf,
    pub cwd: PathBuf,
    pub session: String,
    pub turn: String,
    pub run: Option<String>,
}

impl Memory {
    pub fn new(home: &Path, cwd: &Path) -> Self {
        Self {
            home: home.to_owned(),
            cwd: cwd.to_owned(),
            session: String::new(),
            turn: String::new(),
            run: None,
        }
    }

    pub fn root(&self) -> PathBuf {
        project_memory_root(&self.home, &self.cwd)
    }

    pub fn for_turn(mut self, session: Option<&str>) -> Self {
        self.session = session.unwrap_or_default().into();
        self.turn = std::env::var("OPENCOWORK_ROOT_TURN_ID")
            .unwrap_or_else(|_| uuid::Uuid::new_v4().to_string());
        self
    }

    pub fn policy(&self) -> Result<Policy, String> {
        let config = ConfigLoader::new(&self.cwd, &self.home)
            .load()
            .map_err(error)?;
        Ok(serde_json::from_value(config.merged()["memory"]["policy"].clone()).unwrap_or_default())
    }

    pub fn path(&self, relative: &str) -> Result<PathBuf, String> {
        if relative.is_empty()
            || relative.contains(['\\', ':', '\0', '~', '*', '?', '<', '>', '|', '"'])
            || relative.chars().any(char::is_control)
            || relative
                .split('/')
                .any(|part| part.is_empty() || part.starts_with('.') || part.ends_with([' ', '.']))
            || Path::new(relative)
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
            || relative
                .split('/')
                .next()
                .is_some_and(|part| part.eq_ignore_ascii_case("changes"))
        {
            return Err("Invalid project memory path".into());
        }
        if ["MEMORY.md", "DREAM.md", "USER.md"]
            .iter()
            .any(|reserved| relative.eq_ignore_ascii_case(reserved) && relative != *reserved)
            || relative
                .split('/')
                .next()
                .is_some_and(|part| part.eq_ignore_ascii_case("team") && part != "team")
        {
            return Err("Use the canonical spelling of the memory path".into());
        }
        if relative.eq_ignore_ascii_case("USER.md") {
            return Err(
                "Use explicit personal memory settings or /remember --personal for USER.md".into(),
            );
        }
        let root = self.guard_root()?;
        let path = root.join(relative);
        if root.is_dir() {
            check_write_root(&root, &path)?;
        }
        // Windows aliases and filesystem links must not give access to internal memory files.
        for prefix in path.ancestors().take_while(|prefix| *prefix != root) {
            if fs::symlink_metadata(prefix).is_ok_and(|meta| is_link(&meta)) {
                return Err("Memory paths cannot follow links".into());
            }
        }
        Ok(path)
    }

    pub fn read(&self, relative: &str) -> Result<Option<String>, String> {
        read_optional(&self.path(relative)?)
    }

    pub fn command(&self, input: &Value, can_write: bool) -> Result<String, String> {
        let command = field(input, "command")?;
        let relative = input["path"].as_str().unwrap_or("").trim_end_matches('/');
        match command {
            "view" => return self.view(relative, input),
            "search" => {
                let root = self.guard_root()?;
                return serde_json::to_string(
                    &search_project_memory(&root, field(input, "query")?, 12).map_err(error)?,
                )
                .map_err(error);
            }
            _ if !can_write => return Err("Memory writes require WorkspaceWrite permission".into()),
            _ => {}
        }
        let current = self.read(relative)?;
        let expected = digest(current.as_deref());
        if input["expectedVersion"]
            .as_str()
            .is_some_and(|value| Some(value) != expected.as_deref())
        {
            return Err("Memory changed since it was opened. Read it again before editing.".into());
        }
        let next = match command {
            "create" => {
                if current.is_some() {
                    return Err("This memory already exists".into());
                }
                let content = field(input, "content")?;
                let title = input["title"]
                    .as_str()
                    .unwrap_or_else(|| content.lines().next().unwrap_or("Memory"));
                Some(if matches!(relative, "MEMORY.md" | "DREAM.md") {
                    content.to_string()
                } else {
                    self.note(relative, title, content, "agent", "unverified", &[])
                })
            }
            "str_replace" | "insert" => {
                let text = current.as_deref().ok_or("Memory does not exist")?;
                let (head, body) = split_document(text);
                let next_body = if command == "str_replace" {
                    let old = field(input, "old_str")?;
                    if old.is_empty() || body.matches(old).count() != 1 {
                        return Err("old_str must occur exactly once in the body".into());
                    }
                    body.replacen(old, field(input, "new_str")?, 1)
                } else {
                    let at = input["insert_line"]
                        .as_u64()
                        .ok_or("insert_line is required")? as usize;
                    let mut lines = body.lines().collect::<Vec<_>>();
                    if at > lines.len() {
                        return Err("insert_line is past the end of the body".into());
                    }
                    lines.insert(at, field(input, "insert_text")?);
                    lines.join("\n") + "\n"
                };
                let mut content = format!("{head}{next_body}");
                if metadata(text, "status") == Some("verified") && body != next_body {
                    content = head
                        .lines()
                        .filter(|line| !line.starts_with("verified_at:"))
                        .map(|line| {
                            if line.starts_with("status:") {
                                "status: unverified"
                            } else {
                                line
                            }
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                        + "\n"
                        + &next_body;
                }
                Some(content)
            }
            "delete" if current.is_some() => None,
            "delete" => return Err("Memory does not exist".into()),
            _ => return Err("Unknown memory command".into()),
        };
        let result = self.edit(
            relative,
            expected.as_deref(),
            next.as_deref(),
            "agent",
            false,
        )?;
        serde_json::to_string(&result).map_err(error)
    }

    pub fn view(&self, relative: &str, input: &Value) -> Result<String, String> {
        let root = self.guard_root()?;
        let path = if relative.is_empty() {
            root
        } else {
            self.path(relative)?
        };
        if relative.is_empty() || path.is_dir() {
            let mut entries = fs::read_dir(path)
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|entry| entry.file_name().into_string().ok())
                .filter(|name| !name.starts_with('.') && !name.eq_ignore_ascii_case("changes"))
                .collect::<Vec<_>>();
            entries.sort();
            entries.truncate(100);
            return serde_json::to_string(&entries).map_err(error);
        }
        if path.extension().and_then(|ext| ext.to_str()) != Some("md") {
            return Err("Open a Markdown memory file".into());
        }
        let mut text = read_optional(&path)?.ok_or("Memory does not exist")?;
        let mut seen = std::collections::BTreeSet::from([relative.to_string()]);
        while let Some(target) =
            metadata(&text, "alias_of").filter(|target| target.starts_with("notes/"))
        {
            if seen.len() >= 8 || !seen.insert(target.to_owned()) {
                return Err("This memory alias no longer has a valid destination".into());
            }
            text = self
                .read(target)?
                .ok_or("Memory alias destination is missing")?;
        }
        let range = input["view_range"].as_array();
        let start = range
            .and_then(|r| r.first())
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .max(1);
        let end = range
            .and_then(|r| r.get(1))
            .and_then(Value::as_u64)
            .unwrap_or(u64::MAX);
        if start > end {
            return Err("view_range must be in ascending order".into());
        }
        memory_access(&self.root(), relative, "view");
        let content = text
            .lines()
            .enumerate()
            .filter(|(i, _)| (start..=end).contains(&(*i as u64 + 1)))
            .map(|(_, line)| line)
            .collect::<Vec<_>>()
            .join("\n")
            .chars()
            .take(8500)
            .collect::<String>();
        Ok(content)
    }

    pub fn note(
        &self,
        path: &str,
        title: &str,
        body: &str,
        origin: &str,
        status: &str,
        evidence: &[String],
    ) -> String {
        let id = Path::new(path)
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or("memory");
        let title = title.chars().take(120).collect::<String>();
        let evidence = json!(evidence);
        let created = chrono::Utc::now().timestamp();
        format!("---\nid: {}\ntitle: {}\nsource: {origin}\nsession: {}\nturn: {}\nsource_session: {}\nsource_turn: {}\ncreated: {created}\nstatus: {status}\nevidence: {evidence}\n---\n\n{}\n", json!(id), json!(title), json!(self.session), json!(self.turn), self.session, self.turn, body.trim())
    }

    pub fn edit(
        &self,
        relative: &str,
        expected: Option<&str>,
        next: Option<&str>,
        origin: &str,
        conflict: bool,
    ) -> Result<Option<Change>, String> {
        let _lease = self.lease()?;
        self.recover()?;
        let current = self.read(relative)?;
        if digest(current.as_deref()).as_deref() != expected {
            return Err("Memory changed since inspection. Newer edits were kept.".into());
        }
        if current.as_deref() == next {
            return Ok(None);
        }
        validate_edit(relative, current.as_deref(), next)?;
        let policy = self.policy()?;
        let maintained_index = origin == "dreaming"
            && relative == "wiki/index.md"
            && current.as_deref().zip(next).is_some_and(|(before, after)| {
                let manual = |text: &str| {
                    text.lines()
                        .filter(|line| !line.ends_with("<!-- dream:topic -->"))
                        .collect::<Vec<_>>()
                        .join("\n")
                };
                manual(before) == manual(after)
            });
        let protected = relative == "DREAM.md"
            || relative.starts_with("team/")
            || (relative != "MEMORY.md"
                && !maintained_index
                && current.as_deref().is_some_and(user_owned));
        let review = protected
            || conflict
            || policy == Policy::Conservative
            || (relative == "MEMORY.md" && policy == Policy::Balanced);
        if origin == "agent"
            && self
                .changes_unlocked()?
                .iter()
                .filter(|entry| {
                    entry.session == self.session
                        && entry.turn == self.turn
                        && entry.origin == "agent"
                        && matches!(entry.action.as_str(), "edit" | "propose")
                })
                .count()
                >= 5
        {
            return Err("This turn has used its five memory writes".into());
        }
        let change = self.change(
            relative,
            current.as_deref(),
            next,
            origin,
            if review { "propose" } else { "edit" },
            None,
        )?;
        Ok(Some(change))
    }

    pub fn changes(&self) -> Result<Vec<Change>, String> {
        let _lease = self.lease()?;
        self.recover()?;
        self.changes_unlocked()
    }

    pub fn initialize_goals(&self, content: &str) -> Result<(), String> {
        let _lease = self.lease()?;
        self.recover()?;
        if self.read("DREAM.md")?.is_none() {
            self.change("DREAM.md", None, Some(content), "system", "edit", None)?;
        }
        Ok(())
    }

    pub fn apply_reviewed(
        &self,
        _lease: &ExclusiveLease,
        path: &str,
        before: Option<&str>,
        after: &str,
    ) -> Result<Change, String> {
        self.recover()?;
        if self.read(path)?.as_deref() != before {
            return Err("The reviewed memory has changed. Reload before applying.".into());
        }
        validate_edit(path, before, Some(after))?;
        self.change(path, before, Some(after), "user", "approve", None)
    }

    pub fn review(&self, id: &str, approve: bool) -> Result<Change, String> {
        let _lease = self.lease()?;
        self.recover()?;
        let records = self.changes_unlocked()?;
        let proposal = records
            .iter()
            .find(|entry| entry.id == id && entry.action == "propose")
            .ok_or("Memory proposal not found")?;
        if let Some(result) = records
            .iter()
            .find(|entry| entry.related.as_deref() == Some(id))
        {
            return Ok(result.clone());
        }
        let current = self.read(&proposal.path)?;
        if !approve {
            return self.change(
                &proposal.path,
                current.as_deref(),
                current.as_deref(),
                "user",
                "dismiss",
                Some(id),
            );
        }
        if digest(current.as_deref()) != proposal.before {
            return Err(
                "Memory changed since the proposal. Inspect the current version first.".into(),
            );
        }
        let after = self.snapshot(&proposal.path, proposal.after.as_deref())?;
        validate_edit(&proposal.path, current.as_deref(), after.as_deref())?;
        let mut approved = self.clone();
        approved.run = proposal.run.clone();
        approved.session = proposal.session.clone();
        approved.turn = proposal.turn.clone();
        approved.change(
            &proposal.path,
            current.as_deref(),
            after.as_deref(),
            "user",
            "approve",
            Some(id),
        )
    }

    pub fn undo(&self, id: &str, whole_run: bool) -> Result<Value, String> {
        let _lease = self.lease()?;
        self.recover()?;
        let records = self.changes_unlocked()?;
        let mut undone = Vec::new();
        let mut skipped = Vec::new();
        for entry in records.iter().rev().filter(|entry| {
            entry.status == "applied"
                && matches!(entry.action.as_str(), "edit" | "approve")
                && if whole_run {
                    entry.run.as_deref() == Some(id)
                } else {
                    entry.id == id
                }
        }) {
            if records.iter().any(|change| {
                change.action == "undo" && change.related.as_deref() == Some(&entry.id)
            }) {
                continue;
            }
            let current = self.read(&entry.path)?;
            if digest(current.as_deref()) != entry.after {
                skipped.push(&entry.path);
                continue;
            }
            let before = self.snapshot(&entry.path, entry.before.as_deref())?;
            self.change(
                &entry.path,
                current.as_deref(),
                before.as_deref(),
                "user",
                "undo",
                Some(&entry.id),
            )?;
            undone.push(&entry.path);
        }
        Ok(json!({"undone": undone, "skipped": skipped}))
    }

    pub fn snapshot(&self, path: &str, revision: Option<&str>) -> Result<Option<String>, String> {
        let Some(revision) = revision else {
            return Ok(None);
        };
        if revision.len() != 64 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("Invalid memory revision".into());
        }
        let public = self.history(path).join(format!("{revision}.md"));
        let private = self.private_snapshot(path, revision);
        check_write_root(&self.root(), &public)?;
        check_write_root(&self.root(), &private)?;
        let text = match read_optional(&private)? {
            Some(text) => text,
            None => fs::read_to_string(public).map_err(error)?,
        };
        if digest(Some(&text)).as_deref() != Some(revision) {
            return Err("Memory snapshot failed its integrity check".into());
        }
        Ok(Some(text))
    }

    fn lease(&self) -> Result<ExclusiveLease, String> {
        fs::create_dir_all(&self.home).map_err(error)?;
        let root = self.guard_root()?;
        let lock = root.join(".write.lock");
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(400);
        loop {
            match ExclusiveLease::acquire(&lock) {
                Ok(lease) => return Ok(lease),
                Err(_) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(20))
                }
                Err(error) => return Err(format!("memory_busy: {error}")),
            }
        }
    }

    fn guard_root(&self) -> Result<PathBuf, String> {
        let root = self.root();
        if self.home.is_dir() {
            check_write_root(&self.home, &root)?;
        }
        if root
            .ancestors()
            .take_while(|path| *path != self.home)
            .any(|path| fs::symlink_metadata(path).is_ok_and(|meta| is_link(&meta)))
        {
            return Err("The project memory directory cannot follow a filesystem link".into());
        }
        Ok(root)
    }

    fn history(&self, path: &str) -> PathBuf {
        self.root()
            .join(".history")
            .join(version(format!("project/{path}").as_bytes()))
    }

    fn private_snapshot(&self, path: &str, revision: &str) -> PathBuf {
        let key = version(format!("{path}\0{revision}").as_bytes());
        self.root()
            .join(".history/.changes")
            .join(format!("{key}.md"))
    }

    fn change(
        &self,
        path: &str,
        before: Option<&str>,
        after: Option<&str>,
        origin: &str,
        action: &str,
        related: Option<&str>,
    ) -> Result<Change, String> {
        let archive_previous = !matches!(action, "propose" | "dismiss");
        for (archive, content) in [(archive_previous, before), (false, after)] {
            let Some(content) = content else { continue };
            let revision = version(content.as_bytes());
            let file = if archive {
                self.history(path).join(format!("{revision}.md"))
            } else {
                self.private_snapshot(path, &revision)
            };
            check_write_root(&self.root(), &file)?;
            if !file.is_file() {
                write_file_atomic(&file, content.as_bytes()).map_err(error)?;
            }
        }
        let change = Change {
            id: version(uuid::Uuid::new_v4().as_bytes()),
            path: path.into(),
            before: digest(before),
            after: digest(after),
            origin: origin.into(),
            session: self.session.clone(),
            turn: self.turn.clone(),
            run: self.run.clone(),
            action: action.into(),
            status: match action {
                "propose" => "pending",
                "dismiss" => "dismissed",
                _ => "applied",
            }
            .into(),
            related: related.map(str::to_owned),
            at: chrono::Utc::now().timestamp_millis(),
        };
        if matches!(action, "propose" | "dismiss") {
            self.append(&change)?;
        } else {
            let journal = self.root().join(".pending-change.json");
            write_json_atomic(&journal, &change).map_err(error)?;
            self.recover()?;
        }
        Ok(change)
    }

    fn recover(&self) -> Result<(), String> {
        let journal = self.root().join(".pending-change.json");
        let Some(raw) = read_optional(&journal)? else {
            return Ok(());
        };
        let entry: Change = serde_json::from_str(&raw).map_err(error)?;
        let current = digest(self.read(&entry.path)?.as_deref());
        if current != entry.after {
            if current != entry.before {
                let mut interrupted = entry;
                interrupted.status = "conflict".into();
                self.append(&interrupted)?;
                return fs::remove_file(journal).map_err(error);
            }
            let target = self.path(&entry.path)?;
            match self.snapshot(&entry.path, entry.after.as_deref())? {
                Some(text) => write_file_atomic(&target, text.as_bytes()).map_err(error)?,
                None => fs::remove_file(&target).map_err(error)?,
            }
        }
        self.append(&entry)?;
        fs::remove_file(journal).map_err(error)
    }

    fn append(&self, change: &Change) -> Result<(), String> {
        let date = chrono::DateTime::from_timestamp_millis(change.at)
            .ok_or("Invalid memory change date")?;
        let path = self
            .root()
            .join("changes")
            .join(format!("{}.jsonl", date.format("%Y-%m-%d")));
        check_write_root(&self.root(), &path)?;
        let mut log = read_optional(&path)?.unwrap_or_default();
        if log.lines().any(|line| {
            serde_json::from_str::<Change>(line).is_ok_and(|entry| entry.id == change.id)
        }) {
            return Ok(());
        }
        log.push_str(&serde_json::to_string(change).map_err(error)?);
        log.push('\n');
        write_file_atomic(&path, log.as_bytes()).map_err(error)
    }

    fn changes_unlocked(&self) -> Result<Vec<Change>, String> {
        let root = self.root().join("changes");
        check_write_root(&self.root(), &root)?;
        let mut entries = Vec::new();
        for file in fs::read_dir(root).into_iter().flatten().flatten() {
            if file.path().extension().is_some_and(|ext| ext == "jsonl")
                && file.file_type().is_ok_and(|kind| kind.is_file())
            {
                for line in fs::read_to_string(file.path()).map_err(error)?.lines() {
                    entries.push(serde_json::from_str::<Change>(line).map_err(error)?);
                }
            }
        }
        // Preserve append order when multiple changes share the same millisecond.
        entries.sort_by_key(|entry| entry.at);
        Ok(entries)
    }
}

pub fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(error(err)),
    }
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        return metadata.file_attributes() & 0x400 != 0;
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}

pub fn digest(text: Option<&str>) -> Option<String> {
    text.map(|text| version(text.as_bytes()))
}

pub fn split_document(text: &str) -> (&str, &str) {
    for (open, close) in [("---\n", "\n---\n"), ("---\r\n", "\r\n---\r\n")] {
        if let Some(end) = text.strip_prefix(open).and_then(|rest| rest.find(close)) {
            return text.split_at(open.len() + end + close.len());
        }
    }
    ("", text)
}

pub fn metadata<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    split_document(text)
        .0
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| *name == key)
        .map(|(_, value)| value.trim().trim_matches('"'))
}

pub fn user_owned(text: &str) -> bool {
    metadata(text, "edited_by") == Some("user")
        || !matches!(
            metadata(text, "source"),
            Some("agent" | "background" | "dreaming")
        )
}

pub fn preserve_user_edit(text: String) -> String {
    if user_owned(&text) {
        return text;
    }
    let (header, body) = split_document(&text);
    let mut lines = header
        .lines()
        .filter(|line| !line.starts_with("edited_by:"))
        .collect::<Vec<_>>();
    lines.insert(lines.len() - 1, "edited_by: user");
    lines.join("\n") + "\n" + body
}

pub fn sensitive(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("private key-----")
        || lower.contains("bearer ")
        || lower
            .split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'))
            .any(|token| {
                token.len() >= 22
                    && [
                        "sk-",
                        "pk-",
                        "ghp_",
                        "gho_",
                        "ghs_",
                        "github_pat_",
                        "akia",
                        "xoxb-",
                        "aiza",
                    ]
                    .iter()
                    .any(|prefix| token.starts_with(prefix))
            })
        || lower.lines().any(|line| {
            [
                "api key",
                "api_key",
                "apikey",
                "access_token",
                "secret_key",
                "password",
                "密钥",
                "密码",
            ]
            .iter()
            .any(|term| {
                line.split_once(['=', ':', '：'])
                    .is_some_and(|(name, value)| name.contains(term) && value.trim().len() >= 6)
            })
        })
}

fn validate_edit(path: &str, before: Option<&str>, after: Option<&str>) -> Result<(), String> {
    if !path.ends_with(".md")
        || !(matches!(path, "MEMORY.md" | "DREAM.md")
            || path.starts_with("notes/")
            || path.starts_with("wiki/")
            || path.starts_with("team/")
            || before.is_some())
    {
        return Err("Create project notes under notes/ or wiki/".into());
    }
    if matches!(path, "MEMORY.md" | "DREAM.md") && after.is_none() {
        return Err("The memory index and goals cannot be deleted".into());
    }
    if let Some(text) = after {
        let limit = if path == "MEMORY.md" {
            MAX_HOME_BYTES
        } else {
            MAX_NOTE_BYTES
        };
        if text.len() > limit
            || text.contains('\0')
            || sensitive(text)
            || (path == "MEMORY.md" && text.lines().count() > MAX_HOME_LINES)
        {
            return Err("Memory contains credentials or exceeds its size budget".into());
        }
        if path == "MEMORY.md"
            && before.is_some_and(|original| protected_lines(original) != protected_lines(text))
        {
            return Err("Keep manual index lines as written. Add managed entries with <!-- pinned:agent -->.".into());
        }
    }
    Ok(())
}

fn protected_lines(text: &str) -> Vec<&str> {
    text.lines()
        .filter(|line| {
            !line.trim().is_empty()
                && (!line.ends_with("<!-- pinned:agent -->")
                    || line.contains("<!-- pinned:user -->"))
        })
        .collect()
}

fn field<'a>(input: &'a Value, name: &str) -> Result<&'a str, String> {
    input[name]
        .as_str()
        .ok_or_else(|| format!("{name} must be a string"))
}

fn error(err: impl std::fmt::Display) -> String {
    err.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Memory {
        let home =
            std::env::temp_dir().join(format!("cowork-agent-memory-{}", uuid::Uuid::new_v4()));
        let cwd = home.join("project");
        fs::create_dir_all(&cwd).unwrap();
        Memory::new(&home, &cwd).for_turn(Some("session-fixture"))
    }

    #[test]
    fn journals_and_restores_individual_changes_without_overwriting_user_edits() {
        let memory = store();
        let path = "notes/example.md";
        let original = memory.note(
            path,
            "First",
            "Original observation",
            "agent",
            "unverified",
            &[],
        );
        let first = memory
            .edit(path, None, Some(&original), "agent", false)
            .unwrap()
            .unwrap();
        let changed = original.replace("Original observation", "New observation");
        let second = memory
            .edit(path, first.after.as_deref(), Some(&changed), "agent", false)
            .unwrap()
            .unwrap();
        assert_eq!(
            memory.undo(&first.id, false).unwrap()["skipped"],
            json!([path])
        );
        assert_eq!(
            memory.undo(&second.id, false).unwrap()["undone"],
            json!([path])
        );
        assert_eq!(
            memory.read(path).unwrap().as_deref(),
            Some(original.as_str())
        );
        assert_eq!(
            memory.undo(&first.id, false).unwrap()["undone"],
            json!([path])
        );
        assert!(memory.read(path).unwrap().is_none());
        assert!(!memory.root().join(".pending-change.json").exists());
    }

    #[test]
    fn guards_workspace_paths_and_reviews_user_content() {
        let memory = store();
        for path in [
            "../notes/x.md",
            ".history/a.md",
            "changes/2026-12-03.jsonl",
            "notes/../DREAM.md",
            "tEaM/a.md",
            "memory.md",
        ] {
            assert!(memory.path(path).is_err(), "{path}");
        }
        let path = "notes/user.md";
        let text = "---\nsource: user\n---\n\nUser observation.\n";
        write_file_atomic(&memory.root().join(path), text.as_bytes()).unwrap();
        let next = text.replace("User observation", "Corrected observation");
        let proposal = memory
            .edit(
                path,
                digest(Some(text)).as_deref(),
                Some(&next),
                "agent",
                false,
            )
            .unwrap()
            .unwrap();
        assert_eq!(proposal.status, "pending");
        assert_eq!(memory.read(path).unwrap().as_deref(), Some(text));
        let approval = memory.review(&proposal.id, true).unwrap();
        assert_eq!(approval.status, "applied");
        assert_eq!(memory.read(path).unwrap().as_deref(), Some(next.as_str()));
        assert_eq!(memory.review(&proposal.id, true).unwrap().id, approval.id);
    }

    #[test]
    fn recovers_a_pending_edit_and_counts_writes_across_registry_restarts() {
        let memory = store();
        let path = "notes/recovered.md";
        let text = memory.note(
            path,
            "Recoverable",
            "An observation",
            "agent",
            "unverified",
            &[],
        );
        let before = None;
        let after = digest(Some(&text));
        write_file_atomic(
            &memory
                .history(path)
                .join(format!("{}.md", after.as_deref().unwrap())),
            text.as_bytes(),
        )
        .unwrap();
        let record = Change {
            id: version(b"recovery"),
            path: path.into(),
            before,
            after,
            origin: "agent".into(),
            session: memory.session.clone(),
            turn: memory.turn.clone(),
            run: None,
            action: "edit".into(),
            status: "applied".into(),
            related: None,
            at: chrono::Utc::now().timestamp_millis(),
        };
        write_json_atomic(&memory.root().join(".pending-change.json"), &record).unwrap();
        let cloned = memory.clone();
        assert_eq!(cloned.changes().unwrap().len(), 1);
        assert_eq!(memory.read(path).unwrap().as_deref(), Some(text.as_str()));
        for i in 0..4 {
            assert!(cloned.command(&json!({"command":"create","path":format!("notes/new-{i}.md"),"content":"Scoped observation"}), true).is_ok());
        }
        assert!(cloned.command(&json!({"command":"create","path":"notes/sixth.md","content":"Another observation"}), true).is_err());
    }
}
