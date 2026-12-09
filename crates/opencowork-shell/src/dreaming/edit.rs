use super::*;
use opencowork_runtime::{encode_memory_link, memory_links};
use opencowork_tools::agent_memory::{digest, metadata, sensitive, split_document};
use opencowork_tools::file_history::version;
use std::collections::BTreeSet;

pub(super) fn goals(template: &str) -> &'static str {
    if template == "personal" {
        "# 记忆目标 · 个人助理\n\n为使用这个工作区的人提供连续、准确的帮助。按人或关系组织已确认的偏好、约定和共同目标。给事实附上来源，及时修正变化。只留下未来有用的信息。\n"
    } else {
        "# 记忆目标 · 编程项目\n\n为这个项目的维护者和后续会话保存难以从代码重建的经验。按模块、故障和验证流程组织。保留决策依据、失败教训和确定的项目约定，详细证据通过链接查找。\n"
    }
}

pub(super) struct Snapshot {
    files: BTreeMap<String, String>,
    access: BTreeMap<String, u64>,
    pub(super) eligible: Vec<String>,
    wiki_bytes: usize,
    wiki_limit: usize,
    links: Vec<Value>,
    recall_hits: u64,
    recall_queries: u64,
}

impl Snapshot {
    pub(super) fn load(memory: &Memory) -> Result<Self, String> {
        let root = memory.root();
        let mut files = BTreeMap::new();
        let mut paths = vec![PathBuf::new()];
        while let Some(relative) = paths.pop() {
            for entry in fs::read_dir(root.join(&relative))
                .into_iter()
                .flatten()
                .flatten()
            {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with('.')
                    || name == "changes"
                    || name == "team"
                    || name == "session-memory"
                {
                    continue;
                }
                let sub = relative.join(name);
                let kind = entry.file_type().map_err(err)?;
                if kind.is_dir() {
                    paths.push(sub);
                } else if kind.is_file()
                    && sub.extension().is_some_and(|value| value == "md")
                    && entry.metadata().is_ok_and(|meta| meta.len() <= 128 * 1024)
                {
                    let key = sub.to_string_lossy().replace('\\', "/");
                    if let Ok(Some(text)) = memory.read(&key) {
                        files.insert(key, text);
                    }
                }
            }
        }
        let now = schedules::now();
        let mut access = BTreeMap::new();
        let mut recall_hits = 0;
        let mut recall_queries = 0;
        for log in [".access.previous.jsonl", ".access.jsonl"] {
            for line in fs::read_to_string(root.join(log))
                .unwrap_or_default()
                .lines()
            {
                if let Ok(row) = serde_json::from_str::<Value>(line) {
                    if now.saturating_sub(row["at"].as_u64().unwrap_or(0)) > 30 * 86400 {
                        continue;
                    }
                    match row["kind"].as_str() {
                        Some("recall" | "view") => {
                            if let Some(path) = row["path"].as_str() {
                                *access.entry(path.to_owned()).or_insert(0) += 1;
                            }
                        }
                        Some("hit") => {
                            recall_hits += 1;
                            recall_queries += 1;
                        }
                        Some("miss") => recall_queries += 1,
                        _ => {}
                    }
                }
            }
        }
        let mut eligible = files
            .iter()
            .filter(|(path, text)| is_note(path) && active_note(text) && !sensitive(text))
            .map(|(path, text)| {
                let verified = metadata(text, "verified_at")
                    .and_then(|value| value.parse::<u64>().ok())
                    .unwrap_or(0);
                let elapsed = now.saturating_sub(verified).clamp(3600, 90 * 86400);
                let priority = (access.get(path).copied().unwrap_or(0u64) + 1)
                    .saturating_mul(elapsed)
                    .saturating_mul(if metadata(text, "status") == Some("unverified") {
                        4
                    } else {
                        1
                    });
                (std::cmp::Reverse(priority), path.clone())
            })
            .collect::<Vec<_>>();
        eligible.sort();
        let eligible = eligible
            .into_iter()
            .take(MAX_NOTES)
            .map(|(_, path)| path)
            .collect();
        let wiki_bytes = files
            .iter()
            .filter(|(path, _)| is_wiki(path))
            .map(|(_, text)| text.len())
            .sum();
        let note_bytes: usize = files
            .iter()
            .filter(|(path, text)| is_note(path) && active_note(text))
            .map(|(_, text)| text.len())
            .sum();
        let materials = opencowork_tools::materials::Store::new(&memory.home, &memory.cwd);
        let material_bytes = materials
            .list()
            .unwrap_or_default()
            .iter()
            .filter(|item| item.status == "ready")
            .take(300)
            .filter_map(|item| materials.excerpt(&item.material.id, 1).ok())
            .map(|hit| hit.text.len().min(1200))
            .sum::<usize>();
        let wiki_limit = (note_bytes + material_bytes) * 2 / 5;
        let mut broken = Vec::new();
        for (path, text) in &files {
            for target in links(text) {
                if !files.contains_key(&target)
                    || files
                        .get(&target)
                        .is_some_and(|text| metadata(text, "alias_of").is_some())
                {
                    broken.push(json!({"path":path,"missing":target}));
                }
            }
        }
        broken.truncate(100);
        Ok(Self {
            files,
            eligible,
            access,
            wiki_bytes,
            wiki_limit,
            links: broken,
            recall_hits,
            recall_queries,
        })
    }

    pub(super) fn context(
        &self,
        memory: &Memory,
        phase: &str,
        scope: &Scope,
        changed: usize,
    ) -> Result<Value, String> {
        let notes = self.eligible.iter().filter_map(|path| {
            let text = self.files.get(path)?;
            Some(json!({"path":path,"text":text.chars().take(1100).collect::<String>(),"recalls":self.access.get(path).copied().unwrap_or(0),"session":metadata(text,"source_session"),"turn":metadata(text,"source_turn")}))
        }).collect::<Vec<_>>();
        let wiki = self.files.iter().filter(|(path, text)| is_wiki(path) && !sensitive(text)).take(25)
            .map(|(path,text)| json!({"path":path,"summary":text.chars().take(440).collect::<String>()})).collect::<Vec<_>>();
        let latest = recent_sessions(memory, scope.since);
        let mut latest_ids = latest
            .iter()
            .take(16)
            .map(|id| json!({"sessionId":id}))
            .collect::<Vec<_>>();
        for id in notes
            .iter()
            .filter_map(|note| note["session"].as_str())
            .take(MAX_NOTES)
        {
            if !latest_ids.iter().any(|entry| entry["sessionId"] == id)
                && memory_evidence::scoped_session(&memory.home, &memory.cwd, id).is_ok()
            {
                latest_ids.push(json!({"sessionId":id}));
            }
        }
        let recall_count = self.access.values().sum::<u64>();
        let home = self.files.get("MEMORY.md").filter(|text| !sensitive(text));
        let goals = self
            .files
            .get("DREAM.md")
            .filter(|text| !sensitive(text))
            .cloned()
            .unwrap_or_default();
        Ok(
            json!({"phase":phase,"goals":goals,"scope":scope,"sessions":latest_ids,"notes":notes,"wiki":wiki,"brokenLinks":self.links,"memoryIndex":home,
            "statistics":{"recallsLast30Days":recall_count,"recallQueries":self.recall_queries,
            "recallHitRate":(self.recall_queries > 0).then(|| self.recall_hits as f64 / self.recall_queries as f64),
            "sessionsConsidered":latest.len(),"changesApplied":changed,"wikiBytes":self.wiki_bytes,"wikiBudgetBytes":self.wiki_limit}}),
        )
    }

    fn existing(&self, path: &str) -> Option<&str> {
        self.files.get(path).map(String::as_str)
    }
}

fn recent_sessions(memory: &Memory, since: u64) -> Vec<String> {
    let mut rows = Vec::new();
    memory_evidence::visit_sessions(&memory.home, &memory.cwd, |id, updated, session| {
        if !session.messages.is_empty() {
            rows.push((id, updated));
        }
    });
    rows.sort_by_key(|(_, updated)| {
        (
            std::cmp::Reverse(*updated > since),
            std::cmp::Reverse(*updated),
        )
    });
    rows.into_iter().take(60).map(|(id, _)| id).collect()
}

pub(super) fn search_sessions(memory: &Memory, query: &str) -> Result<Vec<Value>, String> {
    let query = query.trim().to_lowercase();
    if query.is_empty() || query.len() > 512 {
        return Err("Search needs 1–512 bytes".into());
    }
    let mut hits = Vec::new();
    for id in recent_sessions(memory, 0) {
        let session = memory_evidence::scoped_session(&memory.home, &memory.cwd, &id)?;
        for (archived, messages) in [
            (false, &session.messages),
            (true, &session.context_collapse_archive),
        ] {
            for (index, message) in messages.iter().enumerate().rev() {
                for block in &message.blocks {
                    let (text, tool) = match block {
                        opencowork_runtime::ContentBlock::Text { text } => (text, None),
                        opencowork_runtime::ContentBlock::ToolResult {
                            output,
                            tool_use_id,
                            ..
                        } => (output, Some(tool_use_id)),
                        _ => continue,
                    };
                    if let Some(snippet) = super::super::history_search::excerpt(text, &query) {
                        if sensitive(text) {
                            continue;
                        }
                        hits.push(json!({"sessionId":id,"messageIndex":index,"archived":archived,"role":message.role,"snippet":snippet,"toolId":tool}));
                        if hits.len() >= 30 {
                            return Ok(hits);
                        }
                    }
                }
            }
        }
    }
    Ok(hits)
}

pub(super) fn apply(
    memory: &Memory,
    snapshot: &Snapshot,
    phase: &str,
    plan: &Value,
    tokens: u64,
) -> Result<(Vec<Change>, Vec<String>), String> {
    let mut editor = Editor {
        memory,
        snapshot,
        changes: Vec::new(),
        warnings: Vec::new(),
        wiki_bytes: snapshot.wiki_bytes,
        written: BTreeMap::new(),
    };
    match phase {
        "verify" => editor.verify(plan)?,
        "merge" => editor.merge(plan)?,
        "wiki" => editor.wiki(plan)?,
        "links" => {
            editor.wiki(plan)?;
            editor.repair(plan)?;
            editor.wiki_index()?;
        }
        "index" => editor.index(plan)?,
        "patterns" => editor.patterns(plan, tokens)?,
        "goals" => {
            if let Some(content) = plan["goals"]
                .as_str()
                .filter(|text| !text.trim().is_empty())
            {
                editor.save("DREAM.md", content.to_string())?;
            }
        }
        _ => return Err("Unknown dream stage".into()),
    }
    Ok((editor.changes, editor.warnings))
}

struct Editor<'a> {
    memory: &'a Memory,
    snapshot: &'a Snapshot,
    changes: Vec<Change>,
    warnings: Vec<String>,
    wiki_bytes: usize,
    written: BTreeMap<String, String>,
}

impl Editor<'_> {
    fn current(&self, path: &str) -> Option<&str> {
        self.written
            .get(path)
            .map(String::as_str)
            .or_else(|| self.snapshot.existing(path))
    }

    fn save(&mut self, path: &str, text: String) -> Result<bool, String> {
        if self.current(path) == Some(text.as_str()) {
            return Ok(true);
        }
        if sensitive(&text)
            || text.contains('\0')
            || (path != "MEMORY.md" && text.len() > agent_memory::MAX_NOTE_BYTES)
        {
            return Ok(false);
        }
        let expected = digest(self.current(path));
        let new_size = self.wiki_bytes.saturating_sub(if is_wiki(path) {
            self.current(path).map_or(0, str::len)
        } else {
            0
        }) + if is_wiki(path) { text.len() } else { 0 };
        if is_wiki(path) && new_size > self.snapshot.wiki_limit && new_size > self.wiki_bytes {
            return Ok(false);
        }
        match self
            .memory
            .edit(path, expected.as_deref(), Some(&text), "dreaming", false)
        {
            Ok(Some(change)) => {
                let applied = change.status == "applied";
                if applied {
                    self.written.insert(path.into(), text);
                    self.wiki_bytes = new_size;
                }
                self.changes.push(change);
                Ok(applied)
            }
            Ok(None) => Ok(true),
            Err(error)
                if error.starts_with("Memory changed since inspection")
                    || error.starts_with("memory_busy:")
                    || error.starts_with("Invalid project memory path") =>
            {
                Ok(false)
            }
            Err(error) => Err(error),
        }
    }

    fn verify(&mut self, plan: &Value) -> Result<(), String> {
        for item in array(plan, "corrections").take(MAX_NOTES) {
            let Some(path) = item["path"]
                .as_str()
                .filter(|path| self.snapshot.eligible.iter().any(|entry| entry == path))
            else {
                continue;
            };
            let Some(current) = self.current(path) else {
                continue;
            };
            let status = item["status"].as_str().unwrap_or_default();
            if !matches!(status, "verified" | "refuted" | "outdated") {
                continue;
            }
            let evidence = validated_evidence(self.memory, &item["evidence"]);
            if evidence.is_empty() {
                continue;
            }
            let body = item["content"]
                .as_str()
                .filter(|value| !value.trim().is_empty());
            let status = if status == "refuted" && body.is_some() {
                "verified"
            } else {
                status
            };
            let timestamp = schedules::now().to_string();
            let sources = json!(evidence).to_string();
            let content = with_fields(
                current,
                body,
                &[
                    ("status", status),
                    ("verified_at", &timestamp),
                    ("verification_evidence", &sources),
                ],
            );
            self.save(path, content)?;
        }
        Ok(())
    }

    fn merge(&mut self, plan: &Value) -> Result<(), String> {
        for group in array(plan, "merges").take(MAX_NOTES) {
            let Some(target) = group["target"]
                .as_str()
                .filter(|path| self.snapshot.eligible.iter().any(|entry| entry == path))
            else {
                continue;
            };
            let Some(current) = self.current(target).filter(|text| active_note(text)) else {
                continue;
            };
            let duplicates = array(group, "duplicates")
                .filter_map(Value::as_str)
                .filter(|path| {
                    *path != target && self.snapshot.eligible.iter().any(|entry| entry == path)
                })
                .filter_map(|path| {
                    Some((
                        path,
                        self.current(path)
                            .filter(|text| active_note(text))?
                            .to_owned(),
                    ))
                })
                .take(12)
                .collect::<Vec<_>>();
            if duplicates.is_empty() {
                continue;
            }
            let sources = duplicates.iter().map(|(path,text)| json!({"path":path,"title":metadata(text,"title"),"session":metadata(text,"source_session"),"turn":metadata(text,"source_turn"),"verification":metadata(text,"verification_evidence"),"prior":metadata(text,"merged_sources")})).collect::<Vec<_>>();
            let sources =
                json!({"previous":metadata(current,"merged_sources"),"merged":sources}).to_string();
            let aliases = std::iter::once(current)
                .chain(duplicates.iter().map(|(_, text)| text.as_str()))
                .filter_map(|text| metadata(text, "tags"))
                .flat_map(|tags| {
                    tags.trim_matches(['[', ']'])
                        .split(|ch: char| ch == ',' || ch.is_whitespace())
                })
                .map(|tag| tag.trim_matches(['\'', '"']))
                .filter(|tag| !tag.is_empty())
                .chain(
                    duplicates
                        .iter()
                        .filter_map(|(_, text)| metadata(text, "title")),
                )
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect::<Vec<_>>()
                .join(", ");
            let consolidated = with_fields(
                current,
                group["content"].as_str(),
                &[("merged_sources", &sources), ("tags", &aliases)],
            );
            if self.save(target, consolidated)? {
                for (path, original) in duplicates {
                    let alias = with_fields(
                        &original,
                        Some(&format!(
                            "[Open the consolidated note](@memory/{})",
                            encode_memory_link(target)
                        )),
                        &[("status", "superseded"), ("alias_of", target)],
                    );
                    if !self.save(path, alias)? {
                        self.warnings
                            .push(format!("Merge alias pending: {path} → {target}"));
                    }
                }
            }
        }
        Ok(())
    }

    fn wiki(&mut self, plan: &Value) -> Result<(), String> {
        let materials =
            opencowork_tools::materials::Store::new(&self.memory.home, &self.memory.cwd);
        for topic in array(plan, "topics").take(20) {
            let Some(path) = topic["path"].as_str().filter(|path| {
                is_wiki(path) && *path != "wiki/index.md" && self.memory.path(path).is_ok()
            }) else {
                continue;
            };
            let title = plain(topic["title"].as_str().unwrap_or(""), 100);
            let summary = plain(topic["summary"].as_str().unwrap_or(""), 600);
            if title.is_empty() || summary.is_empty() {
                continue;
            }
            let mut body = format!("# {title}\n\n{summary}\n\n## 要点\n");
            let mut points = 0;
            for point in array(topic, "points").take(12) {
                let source = point["source"].as_str().unwrap_or("");
                let target = if let Some(material) = source.strip_prefix("@material/") {
                    let Some((id, seq)) = material
                        .split_once("#L")
                        .and_then(|(id, line)| Some((id, line.parse().ok()?)))
                    else {
                        continue;
                    };
                    if materials.excerpt(id, seq).is_err() {
                        continue;
                    }
                    source.to_owned()
                } else if self.current(source).is_some_and(active_note) && is_note(source) {
                    format!("@memory/{}", encode_memory_link(source))
                } else {
                    continue;
                };
                let text = plain(point["text"].as_str().unwrap_or(""), 190);
                if !text.is_empty() {
                    body.push_str(&format!("- [{text}]({target})\n"));
                    points += 1;
                }
            }
            if points == 0 {
                continue;
            }
            let related = array(topic, "related")
                .filter_map(Value::as_str)
                .filter(|other| *other != path && is_wiki(other) && self.current(other).is_some())
                .take(8)
                .collect::<Vec<_>>();
            if !related.is_empty() {
                body.push_str("\n## 相关主题\n");
                for other in related {
                    body.push_str(&format!(
                        "- [{}](@memory/{})\n",
                        plain(leaf(other), 100),
                        encode_memory_link(other)
                    ));
                }
            }
            let text = if let Some(existing) = self.current(path) {
                with_fields(existing, Some(&body), &[])
            } else {
                self.memory
                    .note(path, &title, &body, "dreaming", "verified", &[])
            };
            self.save(path, text)?;
        }
        Ok(())
    }

    fn repair(&mut self, plan: &Value) -> Result<(), String> {
        let mut repairs = self
            .snapshot
            .links
            .iter()
            .filter_map(|link| {
                let path = link["path"].as_str()?;
                let missing = link["missing"].as_str()?;
                let target = self
                    .current(missing)
                    .and_then(|text| metadata(text, "alias_of"))?;
                Some(json!({"path":path,"missing":missing,"target":target}))
            })
            .collect::<Vec<_>>();
        repairs.extend(array(plan, "repairs").cloned().take(60));
        for repair in repairs {
            let Some((path, missing, target)) = repair["path"]
                .as_str()
                .zip(repair["missing"].as_str())
                .zip(repair["target"].as_str())
                .map(|((p, m), t)| (p, m, t))
            else {
                continue;
            };
            if !is_wiki(path)
                || self.memory.path(target).is_err()
                || !self.current(target).is_some_and(active_note)
                || self.current(missing).is_some_and(active_note)
            {
                continue;
            }
            let Some(text) = self.current(path) else {
                continue;
            };
            let mut content = text.to_owned();
            for (raw, _) in memory_links(text).filter(|(_, path)| path == missing) {
                content = content.replace(
                    &format!("](@memory/{raw})"),
                    &format!("](@memory/{})", encode_memory_link(target)),
                );
            }
            self.save(path, content)?;
        }
        Ok(())
    }

    fn wiki_index(&mut self) -> Result<(), String> {
        let index = "wiki/index.md";
        let current = self.current(index).unwrap_or("# 项目 Wiki\n");
        let mut body = current
            .lines()
            .filter(|line| !line.ends_with("<!-- dream:topic -->"))
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let paths = self
            .snapshot
            .files
            .keys()
            .chain(self.written.keys())
            .filter(|path| is_wiki(path) && path.as_str() != index)
            .collect::<BTreeSet<_>>();
        if paths.is_empty() {
            return Ok(());
        }
        for path in paths {
            if links(&body).iter().any(|link| link == path) {
                continue;
            }
            let label = self
                .current(path)
                .and_then(|text| metadata(text, "title"))
                .unwrap_or_else(|| leaf(path));
            body.push_str(&format!(
                "- [{}](@memory/{}) <!-- dream:topic -->\n",
                plain(label, 100),
                encode_memory_link(path)
            ));
        }
        let body = if self.current(index).is_some() {
            body
        } else {
            self.memory
                .note(index, "项目 Wiki", &body, "dreaming", "verified", &[])
        };
        self.save(index, body)?;
        Ok(())
    }

    fn index(&mut self, plan: &Value) -> Result<(), String> {
        let current = self.current("MEMORY.md").unwrap_or("# Project memory\n");
        let manual = current
            .lines()
            .filter(|line| {
                !line.ends_with("<!-- pinned:agent -->") || line.contains("<!-- pinned:user -->")
            })
            .collect::<Vec<_>>()
            .join("\n");
        let mut links_by_frequency = BTreeMap::new();
        let demote = array(plan, "demote")
            .filter_map(Value::as_str)
            .collect::<BTreeSet<_>>();
        let pinned = links(current);
        let manual_links = links(&manual);
        for path in pinned.iter().cloned().chain(
            array(plan, "promote")
                .filter_map(Value::as_str)
                .map(str::to_owned),
        ) {
            let uses = self.snapshot.access.get(&path).copied().unwrap_or(0);
            let source_count = self.current(&path).map_or(0, distinct_sources);
            let keep = self
                .current(&path)
                .is_some_and(|text| match metadata(text, "status") {
                    Some("verified") => uses > 0 || source_count >= 2,
                    Some("unverified") => {
                        pinned.contains(&path)
                            && (uses > 0
                                || metadata(text, "created")
                                    .and_then(|value| value.parse::<u64>().ok())
                                    .is_some_and(|when| {
                                        schedules::now().saturating_sub(when) <= 7 * 86400
                                    }))
                    }
                    _ => false,
                });
            if keep
                && !demote.contains(path.as_str())
                && is_note(&path)
                && !manual_links.contains(&path)
            {
                links_by_frequency.insert(
                    (
                        std::cmp::Reverse(uses.saturating_add(source_count as u64)),
                        path,
                    ),
                    (),
                );
            }
        }
        let mut content = manual.trim_end().to_string() + "\n";
        if self.current("wiki/index.md").is_some()
            && !manual_links.iter().any(|link| link == "wiki/index.md")
        {
            content.push_str("- [项目 Wiki](@memory/wiki/index.md) <!-- pinned:agent -->\n");
        }
        let config = ConfigLoader::new(&self.memory.cwd, &self.memory.home)
            .load()
            .map_err(err)?;
        for ((_, path), ()) in links_by_frequency {
            let title = self
                .current(&path)
                .and_then(|text| metadata(text, "title"))
                .unwrap_or_else(|| leaf(&path));
            let line = format!(
                "- [{}](@memory/{}) <!-- pinned:agent -->\n",
                plain(title, 88),
                encode_memory_link(&path)
            );
            let candidate = format!("{content}{line}");
            if candidate.len() <= 18 * 1024
                && candidate.lines().count() <= 150
                && opencowork_runtime::fixed_memory_fits(
                    &candidate,
                    config.context().max_instruction_tokens(),
                    false,
                )
            {
                content = candidate;
            }
        }
        if content.lines().count() <= 150
            && content.len() <= 18 * 1024
            && (self.current("MEMORY.md").is_some() || content.contains("<!-- pinned:agent -->"))
        {
            self.save("MEMORY.md", content)?;
        }
        Ok(())
    }

    fn patterns(&mut self, plan: &Value, tokens: u64) -> Result<(), String> {
        for item in array(plan, "patterns").take(12) {
            let title = plain(item["title"].as_str().unwrap_or(""), 120);
            let fact = item["fact"].as_str().unwrap_or("").trim();
            let trap = item["trap"].as_str().unwrap_or("");
            if title.is_empty() || fact.is_empty() {
                continue;
            }
            let evidence = validated_evidence(self.memory, &item["evidence"]);
            let different = evidence
                .iter()
                .filter_map(|row| row["sessionId"].as_str())
                .collect::<BTreeSet<_>>()
                .len();
            if different < 2 {
                continue;
            }
            let path = format!(
                "notes/pattern-{}.md",
                &version(memory_evidence::normalize(&title).as_bytes())[..20]
            );
            let body = format!("{fact}\n\n## 陷阱提醒\n\n{trap}\n");
            if self
                .current(&path)
                .is_some_and(|text| split_document(text).1.trim() == body.trim())
            {
                continue;
            }
            let sources = evidence.iter().map(Value::to_string).collect::<Vec<_>>();
            let text = self
                .memory
                .note(&path, &title, &body, "dreaming", "verified", &sources);
            self.save(&path, text)?;
        }
        if plan["procedure"].is_object() {
            let config = ConfigLoader::new(&self.memory.cwd, &self.memory.home)
                .load()
                .map_err(err)?;
            if config.merged()["learning"]["enabled"] == true {
                let proof = validated_evidence(self.memory, &plan["procedure"]["evidence"]);
                let different = proof
                    .iter()
                    .filter_map(|row| row["sessionId"].as_str())
                    .collect::<BTreeSet<_>>()
                    .len();
                if different >= 2 {
                    let observations = super::super::learning::observations(&proof);
                    super::super::learning::stage(
                        &self.memory.cwd,
                        &self.memory.home,
                        proof.first().and_then(|row| row["sessionId"].as_str()),
                        &plan["procedure"],
                        &observations,
                        tokens,
                    )?;
                }
            }
        }
        Ok(())
    }
}

fn validated_evidence(memory: &Memory, items: &Value) -> Vec<Value> {
    items
        .as_array()
        .into_iter()
        .flatten()
        .take(16)
        .filter_map(|evidence| {
            let id = evidence["sessionId"].as_str()?;
            let index = usize::try_from(evidence["messageIndex"].as_u64()?).ok()?;
            let quote = evidence["quote"].as_str()?.trim();
            if quote.chars().count() < 4 || quote.len() > 1500 || sensitive(quote) {
                return None;
            }
            let session = memory_evidence::scoped_session(&memory.home, &memory.cwd, id).ok()?;
            let archived = evidence["archived"] == true;
            let messages = if archived {
                &session.context_collapse_archive
            } else {
                &session.messages
            };
            let mut actual =
                memory_evidence::slice(messages, index, index.saturating_add(1), archived)
                    .into_iter()
                    .find(|row| {
                        let identity = if let Some(tool) = evidence["toolId"].as_str() {
                            row["kind"] == "result" && row["id"] == tool
                        } else {
                            row["role"] == "user" && row["id"].is_null()
                        };
                        identity
                            && row["text"]
                                .as_str()
                                .is_some_and(|text| text.contains(quote))
                    })?;
            if let Some(text) = actual["text"].as_str() {
                if let Ok(result) = serde_json::from_str::<Value>(text) {
                    if result["exitCode"].as_i64().is_some_and(|code| code != 0)
                        || result["timedOut"] == true
                    {
                        actual["error"] = true.into();
                    }
                }
            }
            actual["sessionId"] = id.into();
            actual["text"] = quote.into();
            Some(actual)
        })
        .collect()
}

fn distinct_sources(text: &str) -> usize {
    let mut sessions = metadata(text, "source_session")
        .into_iter()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect::<BTreeSet<_>>();
    if let Some(rows) = metadata(text, "verification_evidence")
        .and_then(|body| serde_json::from_str::<Vec<Value>>(body).ok())
    {
        sessions.extend(
            rows.iter()
                .filter_map(|row| row["sessionId"].as_str())
                .map(str::to_owned),
        );
    }
    if let Some(value) =
        metadata(text, "merged_sources").and_then(|body| serde_json::from_str::<Value>(body).ok())
    {
        sessions.extend(
            array(&value, "merged")
                .filter_map(|row| row["session"].as_str())
                .filter(|id| !id.is_empty())
                .map(str::to_owned),
        );
    }
    sessions.len()
}

fn with_fields(original: &str, text: Option<&str>, fields: &[(&str, &str)]) -> String {
    let (header, body) = split_document(original);
    let mut filtered = header
        .lines()
        .filter(|line| {
            *line != "---"
                && !fields
                    .iter()
                    .any(|(key, _)| line.split_once(':').is_some_and(|(name, _)| name == *key))
        })
        .map(str::to_owned)
        .collect::<Vec<_>>();
    filtered.extend(
        fields
            .iter()
            .map(|(key, value)| format!("{key}: {}", value.replace(['\r', '\n'], " "))),
    );
    if filtered.is_empty() {
        return text.unwrap_or(body).to_string();
    }
    format!(
        "---\n{}\n---\n\n{}\n",
        filtered.join("\n"),
        text.unwrap_or(body).trim()
    )
}

fn links(text: &str) -> Vec<String> {
    memory_links(text).map(|(_, path)| path).collect()
}

fn is_note(path: &str) -> bool {
    path.ends_with(".md") && path != "MEMORY.md" && path != "DREAM.md" && !is_wiki(path)
}
fn is_wiki(path: &str) -> bool {
    path.starts_with("wiki/") && path.ends_with(".md")
}
fn active_note(text: &str) -> bool {
    !matches!(
        metadata(text, "status"),
        Some("deleted" | "refuted" | "superseded" | "outdated" | "expired" | "withdrawn")
    )
}
fn leaf(path: &str) -> &str {
    path.rsplit('/')
        .next()
        .unwrap_or(path)
        .trim_end_matches(".md")
}
fn plain(text: &str, limit: usize) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace(['[', ']', '(', ')', '<', '>'], "")
        .chars()
        .take(limit)
        .collect()
}
fn array<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value[key].as_array().into_iter().flatten()
}
