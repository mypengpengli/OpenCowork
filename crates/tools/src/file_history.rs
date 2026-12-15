use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;
pub fn version(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn write(path: &Path, content: &str, expected: Option<&str>) -> Result<Value, String> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(path)
    };
    let home = opencowork_runtime::default_config_home().join("file-history");
    let key = version(absolute.to_string_lossy().as_bytes());
    let _lease = opencowork_runtime::ExclusiveLease::acquire(&home.join(format!("{key}.lock")))
        .map_err(|_| "File is being edited by another tool".to_string())?;
    let before = match std::fs::read_to_string(&absolute) {
        Ok(s) => Some(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    let old_version = before
        .as_deref()
        .map(|s| version(s.as_bytes()))
        .unwrap_or_else(|| "missing".into());
    if expected.is_some_and(|e| e != old_version) {
        return Err("stale_file: read the file again before editing".into());
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let id = format!("{}-{stamp}", std::process::id());
    let after_version = version(content.as_bytes());
    let entry = json!({"id":id,"path":absolute,"before":before,"beforeVersion":old_version,"afterVersion":after_version,"createdAt":stamp/1_000_000});
    opencowork_runtime::write_json_atomic(&home.join(format!("{id}.json")), &entry)
        .map_err(|e| e.to_string())?;
    if let Some(parent) = absolute.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    // The optimistic check also protects against changes made since read_file.
    let current = std::fs::read_to_string(&absolute).ok();
    if current != before {
        return Err("stale_file: concurrent modification detected".into());
    }
    let temp = absolute.with_extension(format!("cowork-{id}.tmp"));
    let result = std::fs::write(&temp, content).and_then(|_| std::fs::rename(&temp, &absolute));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result.map_err(|e| e.to_string())?;
    Ok(
        json!({"path":path,"written":true,"version":after_version,"snapshotId":id,
        "lineChanges":line_changes(before.as_deref().unwrap_or_default(),content)}),
    )
}

pub fn restore(cwd: &Path, id: &str) -> Result<Value, String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Err("Invalid snapshot ID".into());
    }
    let home = opencowork_runtime::default_config_home().join("file-history");
    let entry: Value = serde_json::from_slice(
        &std::fs::read(home.join(format!("{id}.json"))).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let path = Path::new(entry["path"].as_str().ok_or("Snapshot path missing")?);
    opencowork_runtime::check_write_root(cwd, path)?;
    if let Some(before) = entry["before"].as_str() {
        write(path, before, entry["afterVersion"].as_str())
    } else {
        let _lease = opencowork_runtime::ExclusiveLease::acquire(&home.join(format!(
            "{}.lock",
            version(path.to_string_lossy().as_bytes())
        )))
        .map_err(|e| e.to_string())?;
        if version(&std::fs::read(path).map_err(|e| e.to_string())?)
            != entry["afterVersion"].as_str().unwrap_or("")
        {
            return Err("stale_file: newer changes preserved".into());
        }
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
        Ok(json!({"restored":id}))
    }
}

// Count real line insertions and deletions at the time of this write, including
// untracked files. Bound the unmatched region so a rewrite cannot stall a turn.
fn line_changes(before: &str, after: &str) -> Option<Value> {
    if before == after {
        return Some(json!({"added":0,"removed":0}));
    }
    if before.is_empty() || after.is_empty() {
        return Some(json!({"added":after.lines().count(),"removed":before.lines().count()}));
    }
    if before.len().saturating_add(after.len()) > 8 * 1024 * 1024 {
        return None;
    }
    let old: Vec<_> = before.lines().collect();
    let new: Vec<_> = after.lines().collect();
    let head = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let tail = old[head..]
        .iter()
        .rev()
        .zip(new[head..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let old = &old[head..old.len() - tail];
    let new = &new[head..new.len() - tail];
    if old.len().saturating_mul(new.len()) > 4_000_000 {
        return None;
    }
    let mut row = vec![0usize; new.len() + 1];
    for a in old {
        let mut prev = 0;
        for (j, b) in new.iter().enumerate() {
            let next = if a == b {
                prev + 1
            } else {
                row[j].max(row[j + 1])
            };
            prev = row[j + 1];
            row[j + 1] = next;
        }
    }
    let common = row[new.len()];
    Some(json!({"added":new.len()-common,"removed":old.len()-common}))
}

#[test]
fn line_delta_handles_multiple_writes_and_limits() {
    assert_eq!(
        line_changes("a\nb\nc\nd", "a\nq\nc\nd\ne"),
        Some(json!({"added":2,"removed":1}))
    );
    assert_eq!(
        line_changes("", "a\r\nb\n"),
        Some(json!({"added":2,"removed":0}))
    );
    assert_eq!(
        line_changes("a\nb", "a"),
        Some(json!({"added":0,"removed":1}))
    );
    assert!(line_changes(&"a\n".repeat(3000), &"b\n".repeat(3000)).is_none());
}
