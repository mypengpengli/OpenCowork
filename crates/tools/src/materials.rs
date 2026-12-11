//! Workspace-local originals and a rebuildable SQLite search index.
mod parse;
mod recall;
pub use recall::MaterialRecall;

use crate::file_history::version;
use opencowork_runtime::{
    project_memory_root, write_file_atomic, write_json_atomic, ExclusiveLease,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const MAX_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Material {
    pub id: String,
    pub document: String,
    pub name: String,
    pub hash: String,
    pub bytes: usize,
    pub imported_at: u64,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    log_origin: Option<PathBuf>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    #[serde(flatten)]
    pub material: Material,
    pub status: String,
    pub detail: String,
    pub snippets: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct Hit {
    pub id: String,
    pub name: String,
    pub location: String,
    pub text: String,
    pub citation: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Filters {
    pub version_id: Option<String>,
    pub kind: Option<String>,
    pub tool: Option<String>,
    pub from_ms: Option<i64>,
    pub until_ms: Option<i64>,
}

pub(super) struct Segment {
    pub(super) location: String,
    pub(super) text: String,
}

pub struct Store {
    root: PathBuf,
}

impl Store {
    pub fn new(home: &Path, cwd: &Path) -> Self {
        let project = project_memory_root(home, cwd);
        Self {
            root: project.with_file_name("materials"),
        }
    }

    fn db_path(&self) -> PathBuf {
        self.root.join("index.sqlite")
    }

    fn db(&self) -> Result<Connection, String> {
        fs::create_dir_all(&self.root).map_err(err)?;
        let connection = Connection::open(self.db_path()).map_err(err)?;
        connection
            .busy_timeout(Duration::from_secs(4))
            .map_err(err)?;
        connection.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE IF NOT EXISTS versions (
                id TEXT PRIMARY KEY, payload TEXT NOT NULL, document TEXT NOT NULL,
                status TEXT NOT NULL, detail TEXT NOT NULL, snippets INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS segments (
                key INTEGER PRIMARY KEY, id TEXT NOT NULL, seq INTEGER NOT NULL,
                location TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(id, seq)
             );
             CREATE VIRTUAL TABLE IF NOT EXISTS segment_search USING fts5(terms);
             CREATE INDEX IF NOT EXISTS versions_document ON versions(document);
             CREATE INDEX IF NOT EXISTS versions_current ON versions(document,status,json_extract(payload,'$.importedAt') DESC,id DESC);",
        ).map_err(err)?;
        Ok(connection)
    }

    pub fn import(&self, name: &str, bytes: &[u8]) -> Result<Item, String> {
        self.import_with_origin(name, bytes, None)
    }

    pub(crate) fn import_log(&self, name: &str, bytes: &[u8], path: &Path) -> Result<Item, String> {
        let local = path
            .strip_prefix(self.root.with_file_name("logs"))
            .map_err(err)?;
        self.import_with_origin(name, bytes, Some(local.to_owned()))
    }

    fn import_with_origin(
        &self,
        name: &str,
        bytes: &[u8],
        log_origin: Option<PathBuf>,
    ) -> Result<Item, String> {
        if name.is_empty()
            || name.len() > 255
            || name.contains(['/', '\\', ':'])
            || name.chars().any(char::is_control)
            || bytes.is_empty()
            || bytes.len() > MAX_BYTES
        {
            return Err("请选择有效的资料文件，大小不超过 32 MiB。".into());
        }
        let kind = name
            .rsplit_once('.')
            .map(|(_, extension)| extension.to_ascii_lowercase())
            .unwrap_or_default();
        match kind.as_str() {
            "txt" | "log" | "md" | "pdf" | "docx" | "jsonl" => {}
            "doc" => return Err("请用 Word 将 .doc 另存为 .docx 后重新导入。".into()),
            _ => return Err("支持 PDF、DOCX、TXT、MD、LOG 和 JSONL。".into()),
        }
        let _lease = ExclusiveLease::acquire(&self.root.join(".import.lock")).map_err(err)?;
        let document = version(name.to_lowercase().as_bytes())[..24].to_owned();
        let hash = version(bytes);
        let id = version(format!("{document}/{hash}").as_bytes())[..32].to_owned();
        let path = self.manifest_path(&id);
        let existing = path.is_file();
        let material = if existing {
            self.manifest(&id)?
        } else {
            Material {
                id,
                document,
                name: name.to_owned(),
                hash,
                bytes: bytes.len(),
                kind,
                log_origin,
                imported_at: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64,
            }
        };
        let mut restored = false;
        if material.log_origin.is_none() {
            let original = self.original_path(&material)?;
            restored = match fs::read(&original) {
                Ok(current) => current != bytes,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
                Err(error) => return Err(err(error)),
            };
            if restored {
                write_file_atomic(&original, bytes).map_err(err)?;
            }
        }
        if !existing {
            write_json_atomic(&path, &material).map_err(err)?;
        }
        let mut db = self.db()?;
        if !restored {
            if let Some(item) = lookup(&db, &material.id)?.filter(|item| item.status != "pending") {
                return Ok(item);
            }
        }
        self.index(&mut db, material)
    }

    fn manifest_path(&self, id: &str) -> PathBuf {
        self.root.join("versions").join(format!("{id}.json"))
    }

    fn manifest(&self, id: &str) -> Result<Material, String> {
        if !hex_id(id, 32) {
            return Err("资料编号无效。".into());
        }
        let material: Material =
            serde_json::from_slice(&fs::read(self.manifest_path(id)).map_err(err)?).map_err(err)?;
        if material.id != id || !hex_id(&material.document, 24) || !hex_id(&material.hash, 64) {
            return Err("资料登记损坏。".into());
        }
        Ok(material)
    }

    fn manifests(&self) -> Result<Vec<Material>, String> {
        let dir = self.root.join("versions");
        if !dir.is_dir() {
            return Ok(Vec::new());
        }
        let mut result = Vec::new();
        for entry in fs::read_dir(dir).map_err(err)? {
            let path = entry.map_err(err)?.path();
            if path.extension().is_some_and(|value| value == "json") {
                if let Some(id) = path.file_stem().and_then(|stem| stem.to_str()) {
                    result.push(self.manifest(id)?);
                }
            }
        }
        result.sort_by(|a, b| {
            b.imported_at
                .cmp(&a.imported_at)
                .then_with(|| a.name.cmp(&b.name))
        });
        Ok(result)
    }

    pub fn original(&self, id: &str) -> Result<(Material, PathBuf), String> {
        let material = self.manifest(id)?;
        let path = self.original_path(&material)?;
        Ok((material, path))
    }

    fn original_path(&self, material: &Material) -> Result<PathBuf, String> {
        let Some(relative) = &material.log_origin else {
            return Ok(self.root.join("objects").join(&material.hash));
        };
        if relative.components().count() != 3 || relative.components().any(|component|
            !matches!(component, std::path::Component::Normal(name) if !name.to_string_lossy().contains(':')))
            || relative.extension().is_none_or(|ext| ext != "jsonl")
        {
            return Err("日志路径无效。".into());
        }
        let root = self.root.with_file_name("logs");
        let path = root.join(relative);
        opencowork_runtime::check_write_root(&root, &path)?;
        Ok(path)
    }

    pub fn list(&self) -> Result<Vec<Item>, String> {
        let items = self.manifests()?;
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let db = self.db();
        items
            .into_iter()
            .map(|material| {
                if let Ok(db) = &db {
                    if let Ok(Some(item)) = lookup(db, &material.id) {
                        return Ok(item);
                    }
                }
                Ok(Item {
                    material,
                    status: "pending".into(),
                    detail: "原件已保存，可以重建索引。".into(),
                    snippets: 0,
                })
            })
            .collect()
    }

    pub fn rebuild(&self) -> Result<Vec<Item>, String> {
        let _lease = ExclusiveLease::acquire(&self.root.join(".import.lock")).map_err(err)?;
        let mut db = match self.db() {
            Ok(db) => db,
            Err(error) if error.contains("not a database") || error.contains("malformed") => {
                // An unreadable database is replaceable. Store the damaged file for diagnosis.
                let db_path = self.db_path();
                if !db_path.is_file() {
                    return Err(error);
                }
                fs::rename(
                    &db_path,
                    self.root
                        .join(format!("index-{}.damaged", uuid::Uuid::new_v4())),
                )
                .map_err(err)?;
                for sidecar in ["index.sqlite-wal", "index.sqlite-shm"] {
                    let path = self.root.join(sidecar);
                    if path.exists() {
                        fs::rename(
                            path,
                            self.root
                                .join(format!("{sidecar}-{}.damaged", uuid::Uuid::new_v4())),
                        )
                        .map_err(err)?;
                    }
                }
                self.db()?
            }
            Err(error) => return Err(error),
        };
        let manifests = self.manifests()?;
        for material in manifests {
            self.index(&mut db, material)?;
        }
        self.list()
    }

    fn index(&self, db: &mut Connection, material: Material) -> Result<Item, String> {
        let extracted = self
            .original_path(&material)
            .and_then(|path| fs::read(path).map_err(err))
            .and_then(|bytes| {
                if version(&bytes) != material.hash {
                    return Err("原件指纹已变化，请重新导入。".into());
                }
                parse::segments(&material.kind, &bytes)
            });
        let (status, detail, segments) = match extracted {
            Ok(segments) if segments.is_empty() && material.kind == "pdf" => (
                "needs_ocr",
                "未发现可以提取的文字。可打开原件，或对扫描件 OCR 后重新导入。".into(),
                segments,
            ),
            Ok(segments) if segments.is_empty() => {
                ("empty", "文件没有可索引的文字。".into(), segments)
            }
            Ok(segments) => ("ready", String::new(), segments),
            Err(error) => ("failed", error, Vec::new()),
        };
        let tx = db.transaction().map_err(err)?;
        delete_index(&tx, &material.id)?;
        {
            let mut inserts = tx
                .prepare("INSERT INTO segments(id,seq,location,body) VALUES (?1,?2,?3,?4)")
                .map_err(err)?;
            let mut index = tx
                .prepare("INSERT INTO segment_search(rowid,terms) VALUES (?1,?2)")
                .map_err(err)?;
            for (sequence, segment) in segments.iter().enumerate() {
                inserts
                    .execute(params![
                        material.id,
                        sequence + 1,
                        segment.location,
                        segment.text
                    ])
                    .map_err(err)?;
                index
                    .execute(params![
                        tx.last_insert_rowid(),
                        terms(&segment.text, 1600)
                            .into_iter()
                            .collect::<Vec<_>>()
                            .join(" ")
                    ])
                    .map_err(err)?;
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO versions VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                material.id,
                serde_json::to_string(&material).map_err(err)?,
                material.document,
                status,
                detail,
                segments.len()
            ],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(Item {
            material,
            status: status.into(),
            detail,
            snippets: segments.len(),
        })
    }

    pub fn search(
        &self,
        query: &str,
        version_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<Hit>, String> {
        self.search_filtered(
            query,
            &Filters {
                version_id: version_id.map(str::to_owned),
                ..Default::default()
            },
            limit,
        )
    }

    pub fn search_filtered(
        &self,
        query: &str,
        filters: &Filters,
        limit: usize,
    ) -> Result<Vec<Hit>, String> {
        self.search_terms(terms(query, 240), filters, limit, false)
    }

    fn search_terms(
        &self,
        words: BTreeSet<String>,
        filters: &Filters,
        limit: usize,
        spread_documents: bool,
    ) -> Result<Vec<Hit>, String> {
        if !self.db_path().exists() {
            return Ok(Vec::new());
        }
        if words.is_empty() && filters.version_id.is_none() {
            return Ok(Vec::new());
        }
        if let Some(id) = filters.version_id.as_deref() {
            self.manifest(id)?;
        }
        let db = self.db()?;
        let query_terms = words
            .into_iter()
            .map(|word| format!("\"{word}\""))
            .collect::<Vec<_>>()
            .join(" OR ");
        let limit = limit.clamp(1, 15);
        let (tables, filter, order) = if query_terms.is_empty() {
            (
                "segments s JOIN versions v ON v.id=s.id",
                "s.id=?2 AND ?1=''",
                "s.seq",
            )
        } else {
            (
            "segment_search f JOIN segments s ON s.key=f.rowid JOIN versions v ON v.id=s.id",
            "segment_search MATCH ?1 AND (s.id=?2 OR (?2 IS NULL AND v.id=(
                 SELECT current.id FROM versions current WHERE current.document=v.document AND current.status='ready'
                 ORDER BY json_extract(current.payload,'$.importedAt') DESC,current.id DESC LIMIT 1
             )))",
            "bm25(segment_search),s.key",
            )
        };
        let from = format!(
            "FROM {tables} WHERE {filter}
            AND (?4 IS NULL OR json_extract(v.payload,'$.importedAt') >= ?4)
            AND (?5 IS NULL OR json_extract(v.payload,'$.importedAt') < ?5)
            AND (?6 IS NULL OR json_extract(v.payload,'$.kind') = ?6
                OR (?6='log' AND json_extract(v.payload,'$.kind') = 'jsonl'))
            AND (?7 IS NULL OR (json_extract(v.payload,'$.logOrigin') IS NOT NULL
                 AND substr(json_extract(v.payload,'$.name'),1,length(?7)+1) = ?7 || '-'))"
        );
        // Take the best passage from each document before taking a second passage
        // from one document. Repeated text in one contract must not hide another.
        let sql = if spread_documents && !query_terms.is_empty() {
            format!("WITH matches AS MATERIALIZED (SELECT s.key,s.id,f.rank AS score {from}),
                ranked AS (SELECT key,score,row_number() OVER (PARTITION BY id ORDER BY score,key) AS position FROM matches),
                best AS (SELECT key,position,score FROM ranked ORDER BY position,score,key LIMIT ?3)
                SELECT s.id,v.payload,s.seq,s.location,s.body FROM best
                JOIN segments s ON s.key=best.key JOIN versions v ON v.id=s.id
                ORDER BY best.position,best.score,best.key")
        } else {
            format!(
                "SELECT s.id,v.payload,s.seq,s.location,s.body {from} ORDER BY {order} LIMIT ?3"
            )
        };
        let mut statement = db.prepare(&sql).map_err(err)?;
        let mut rows = statement
            .query(params![
                query_terms,
                filters.version_id,
                limit,
                filters.from_ms,
                filters.until_ms,
                filters.kind,
                filters.tool
            ])
            .map_err(err)?;
        let mut hits = Vec::new();
        while let Some(row) = rows.next().map_err(err)? {
            let payload: String = row.get(1).map_err(err)?;
            let material: Material = serde_json::from_str(&payload).map_err(err)?;
            let sequence: usize = row.get(2).map_err(err)?;
            hits.push(Hit {
                id: material.id.clone(),
                name: material.name,
                location: row.get(3).map_err(err)?,
                text: row.get(4).map_err(err)?,
                citation: format!("@material/{}#L{sequence}", material.id),
            });
        }
        Ok(hits)
    }

    pub fn recover_logs(home: &Path, cwd: &Path) {
        crate::tool_logs::recover(home, cwd);
        Self::expire_logs(home, cwd);
    }

    pub fn expire_logs(home: &Path, cwd: &Path) {
        let Ok(config) = opencowork_runtime::ConfigLoader::new(cwd, home).load() else {
            return;
        };
        let Some(days) = config.merged()["memory"]["logRetentionDays"]
            .as_u64()
            .filter(|days| (1..=3650).contains(days))
        else {
            return;
        };
        let store = Self::new(home, cwd);
        let Ok(manifests) = store.manifests() else {
            return;
        };
        for log in manifests
            .into_iter()
            .filter(|item| item.log_origin.is_some())
        {
            let Ok(path) = store.original_path(&log) else {
                continue;
            };
            let expired = fs::metadata(&path)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|modified| modified.elapsed().ok())
                .is_some_and(|age| age.as_secs() >= days * 86400);
            if !expired {
                continue;
            }
            let Ok(_lease) = ExclusiveLease::acquire(&path.with_extension("lock")) else {
                continue;
            };
            let _ = store.remove(&log.id);
        }
    }

    pub fn excerpt(&self, id: &str, seq: usize) -> Result<Hit, String> {
        let material = self.manifest(id)?;
        let db = self.db()?;
        let (location, text) = db
            .query_row(
                "SELECT location,body FROM segments WHERE id=?1 AND seq=?2",
                params![id, seq],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(err)?;
        Ok(Hit {
            id: id.into(),
            name: material.name,
            location,
            text,
            citation: format!("@material/{id}#L{seq}"),
        })
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let _lease = ExclusiveLease::acquire(&self.root.join(".import.lock")).map_err(err)?;
        let material = self.manifest(id)?;
        let mut db = self.db()?;
        let tx = db.transaction().map_err(err)?;
        delete_index(&tx, id)?;
        tx.commit().map_err(err)?;
        fs::remove_file(self.manifest_path(id)).map_err(err)?;
        let original = self.original_path(&material)?;
        if material.log_origin.is_some() {
            if original.is_file() {
                fs::remove_file(&original).map_err(err)?;
            }
        } else if !self
            .manifests()?
            .iter()
            .any(|other| other.log_origin.is_none() && other.hash == material.hash)
        {
            if original.is_file() {
                fs::remove_file(original).map_err(err)?;
            }
        }
        Ok(())
    }
}

fn delete_index(db: &Connection, id: &str) -> Result<(), String> {
    db.execute(
        "DELETE FROM segment_search WHERE rowid IN (SELECT key FROM segments WHERE id=?1)",
        [id],
    )
    .map_err(err)?;
    db.execute("DELETE FROM segments WHERE id=?1", [id])
        .map_err(err)?;
    db.execute("DELETE FROM versions WHERE id=?1", [id])
        .map_err(err)?;
    Ok(())
}

fn lookup(db: &Connection, id: &str) -> Result<Option<Item>, String> {
    let row: Option<(String, String, String, usize)> = db
        .query_row(
            "SELECT payload,status,detail,snippets FROM versions WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(err)?;
    row.map(|(payload, status, detail, snippets)| {
        Ok(Item {
            material: serde_json::from_str(&payload).map_err(err)?,
            status,
            detail,
            snippets,
        })
    })
    .transpose()
}

fn hex_id(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn terms(text: &str, limit: usize) -> BTreeSet<String> {
    let mut result = BTreeSet::new();
    let mut word = String::new();
    let mut previous = None;
    for ch in text
        .chars()
        .take(limit)
        .flat_map(char::to_lowercase)
        .chain(std::iter::once(' '))
    {
        if matches!(ch, '\u{3400}'..='\u{9fff}' | '\u{20000}'..='\u{323af}') {
            if !word.is_empty() {
                result.insert(std::mem::take(&mut word));
            }
            if let Some(last) = previous {
                let pair = String::from_iter([last, ch]);
                if !matches!(
                    pair.as_str(),
                    "什么" | "怎么" | "可以" | "请问" | "一下" | "关于" | "这个"
                ) {
                    result.insert(pair);
                }
            }
            previous = Some(ch);
        } else {
            previous = None;
            if ch.is_alphanumeric() {
                word.push(ch);
            } else if word.chars().count() >= 2
                || (!word.is_empty() && word.bytes().all(|byte| byte.is_ascii_digit()))
            {
                result.insert(std::mem::take(&mut word));
            } else {
                word.clear();
            }
        }
    }
    result
}

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}
