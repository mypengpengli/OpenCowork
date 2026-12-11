use super::{terms, Filters, Hit, Store};
use opencowork_runtime::MaterialFocus;
use regex::Regex;
use rusqlite::OptionalExtension;
use std::collections::BTreeSet;
use std::sync::LazyLock;

const PASSAGES: usize = 3;
static REFERENCE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"@material/([a-f0-9]{32})(?:#L([1-9][0-9]*))?").unwrap());

#[derive(Default)]
pub struct MaterialRecall {
    pub hits: Vec<Hit>,
    pub focus: Option<MaterialFocus>,
    pub missing: Vec<String>,
}

impl Store {
    pub fn recall(
        &self,
        query: &str,
        recent: Option<&MaterialFocus>,
        previous: Option<&str>,
    ) -> Result<MaterialRecall, String> {
        let mut scopes = Vec::new();
        for reference in REFERENCE.captures_iter(query) {
            let tail = &query[reference.get(0).unwrap().end()..];
            if tail.starts_with(|ch: char| ch.is_ascii_alphanumeric() || matches!(ch, '#' | '_')) {
                continue;
            }
            let line = reference.get(2).and_then(|m| m.as_str().parse().ok());
            let scope = (reference[1].to_owned(), line);
            if !scopes.contains(&scope) {
                scopes.push(scope);
            }
            if scopes.len() == PASSAGES {
                break;
            }
        }
        let explicit_version = !scopes.is_empty();
        let query = REFERENCE.replace_all(query, " ").to_lowercase();
        let query = query.trim();
        let inspect = is_document_question(query);
        let may_be_filename = query.chars().count() <= 128
            && previous.is_some_and(|text| is_document_question(&text.to_lowercase()));
        if scopes.is_empty()
            && ((!inspect && recent.is_none() && !may_be_filename) || !self.db_path().exists())
        {
            return Ok(MaterialRecall::default());
        }
        if scopes.is_empty() {
            scopes = self
                .named_versions(query)?
                .into_iter()
                .map(|id| (id, None))
                .collect();
        }
        let words = passage_terms(query);
        if !scopes.is_empty() {
            return self.recall_versions(&scopes, query, previous, explicit_version);
        }
        let refers_back = refers_to_document(query);
        if !requests_other_documents(query)
            && (inspect || refers_back || recent.is_some() && query.ends_with('呢'))
        {
            let from_history = if recent.is_none() {
                previous
                    .map(|text| self.mentioned_document(text))
                    .transpose()?
                    .flatten()
            } else {
                None
            };
            let focus = recent.or(from_history.as_ref());
            let id = match focus {
                Some(MaterialFocus::Version(id)) => Some(id.clone()),
                Some(MaterialFocus::Document(doc)) => self.db()?.query_row(
                    "SELECT id FROM versions WHERE document=?1 AND status='ready' ORDER BY json_extract(payload,'$.importedAt') DESC,id DESC LIMIT 1",
                    [doc], |row| row.get(0)).optional().map_err(super::err)?,
                None => None,
            };
            if let Some(material) = id.as_deref().and_then(|id| self.manifest(id).ok()) {
                let asks_for_logs = ["日志", "报错", "stack trace", "logs"]
                    .iter()
                    .any(|word| query.contains(word));
                let is_log = matches!(material.kind.as_str(), "log" | "jsonl");
                if !asks_for_logs || is_log {
                    let scoped = self.recall_versions(
                        &[(material.id, None)],
                        query,
                        previous,
                        matches!(focus, Some(MaterialFocus::Version(_))),
                    )?;
                    if refers_back
                        || matches!(focus, Some(MaterialFocus::Version(_)))
                        || !scoped.hits.is_empty()
                    {
                        return Ok(scoped);
                    }
                }
            } else if let Some(MaterialFocus::Version(id)) = focus {
                return Ok(MaterialRecall {
                    missing: vec![format!("@material/{id}")],
                    ..Default::default()
                });
            }
        }
        if !inspect || words.is_empty() {
            return Ok(MaterialRecall::default());
        }
        let hits = self.search_terms(words, &Filters::default(), PASSAGES, true)?;
        let focus = hits
            .first()
            .filter(|first| hits.iter().all(|hit| hit.id == first.id))
            .and_then(|hit| self.manifest(&hit.id).ok())
            .map(|material| MaterialFocus::Document(material.document));
        Ok(MaterialRecall {
            focus,
            hits,
            missing: Vec::new(),
        })
    }

    fn mentioned_document(&self, text: &str) -> Result<Option<MaterialFocus>, String> {
        let refs: BTreeSet<_> = REFERENCE
            .captures_iter(text)
            .map(|m| m[1].to_owned())
            .collect();
        if !refs.is_empty() {
            return Ok(if refs.len() == 1 {
                refs.into_iter().next().map(MaterialFocus::Version)
            } else {
                None
            });
        }
        let ids = self.named_versions(&text.to_lowercase())?;
        Ok(match ids.as_slice() {
            [id] => self
                .manifest(id)
                .ok()
                .map(|item| MaterialFocus::Document(item.document)),
            _ => None,
        })
    }

    fn recall_versions(
        &self,
        scopes: &[(String, Option<usize>)],
        query: &str,
        previous: Option<&str>,
        exact_version: bool,
    ) -> Result<MaterialRecall, String> {
        let mut result = MaterialRecall::default();
        let mut passages = Vec::new();
        for (id, line) in scopes {
            let Ok(material) = self.manifest(id) else {
                result.missing.push(format!("@material/{id}"));
                continue;
            };
            if scopes.iter().all(|(other, _)| other == id) {
                result.focus = Some(if exact_version {
                    MaterialFocus::Version(id.clone())
                } else {
                    MaterialFocus::Document(material.document.clone())
                });
            }
            let hits = if let Some(seq) = line {
                self.excerpt(id, *seq).into_iter().collect()
            } else {
                let filters = Filters {
                    version_id: Some(id.clone()),
                    ..Default::default()
                };
                let name = material.name.to_lowercase();
                let stem = name
                    .rsplit_once('.')
                    .map_or(name.as_str(), |(stem, _)| stem);
                let remainder = query.replace(&name, "").replace(stem, "");
                let just_selected = matches!(
                    remainder.trim_matches(|ch: char| !ch.is_alphanumeric()),
                    "" | "用"
                        | "选"
                        | "选用"
                        | "就这份"
                        | "这份"
                        | "用这份"
                        | "use"
                        | "use the"
                        | "the"
                );
                let question = if just_selected {
                    previous.unwrap_or("")
                } else {
                    &remainder
                };
                let mut hits =
                    self.search_terms(passage_terms(question), &filters, PASSAGES, false)?;
                if hits.is_empty() && is_overview(query) {
                    hits = self.search("", Some(id), PASSAGES)?;
                }
                hits
            };
            if hits.is_empty() {
                result.missing.push(material.name);
            }
            passages.push(hits.into_iter());
        }
        for _ in 0..PASSAGES {
            for hits in &mut passages {
                if let Some(hit) = hits.next() {
                    if !result.hits.iter().any(|seen| seen.citation == hit.citation) {
                        result.hits.push(hit);
                    }
                }
                if result.hits.len() == PASSAGES {
                    return Ok(result);
                }
            }
        }
        Ok(result)
    }

    // A user can answer a clarification by typing the filename or its stem.
    // Only the latest indexed version of a named document is implicit.
    fn named_versions(&self, query: &str) -> Result<Vec<String>, String> {
        let db = self.db()?;
        let mut stmt = db.prepare("WITH names AS (
              SELECT id, document, lower(json_extract(payload,'$.name')) AS name,
                     length(json_extract(payload,'$.kind')) + 1 AS suffix
              FROM versions WHERE status='ready' AND json_extract(payload,'$.logOrigin') IS NULL
            ), stems AS (SELECT *, substr(name,1,length(name)-suffix) AS stem FROM names)
            SELECT id FROM stems n WHERE (
                instr(?1,name)>0 OR (length(stem)>=2 AND stem NOT IN ('合同','资料','文档','日志','contract','document','log') AND instr(?1,stem)>0)
            ) AND n.id=(SELECT v.id FROM versions v WHERE v.document=n.document AND v.status='ready'
                ORDER BY json_extract(v.payload,'$.importedAt') DESC,v.id DESC LIMIT 1)
            ORDER BY instr(?1,name)>0 DESC,length(name) DESC,name LIMIT ?2").map_err(super::err)?;
        let rows = stmt
            .query_map(rusqlite::params![query, PASSAGES], |row| row.get(0))
            .map_err(super::err)?;
        rows.collect::<Result<_, _>>().map_err(super::err)
    }
}

fn refers_to_document(query: &str) -> bool {
    [
        "这份",
        "这篇",
        "那份",
        "刚才的",
        "其中",
        "里面",
        "它的",
        "这条",
        "that file",
        "this file",
        "in it",
        "its ",
        "this one",
    ]
    .iter()
    .any(|word| query.contains(word))
}

fn requests_other_documents(query: &str) -> bool {
    [
        "另一份",
        "另外一份",
        "其他",
        "所有",
        "全部",
        "各份",
        "两份",
        "对比",
        "比较",
        "another",
        "other file",
        "all documents",
        "both",
        "compare",
    ]
    .iter()
    .any(|word| query.contains(word))
}

fn is_overview(query: &str) -> bool {
    [
        "总结",
        "概括",
        "概述",
        "讲了什么",
        "主要内容",
        "翻译",
        "translate",
        "summar",
        "overview",
    ]
    .iter()
    .any(|word| query.contains(word))
}

fn is_document_question(query: &str) -> bool {
    query.contains(['?', '？'])
        || refers_to_document(query)
        || is_overview(query)
        || [
            "资料",
            "文档",
            "合同",
            "协议",
            "日志",
            "报错",
            "错误",
            "条款",
            "付款",
            "尾款",
            "验收",
            "期限",
            "金额",
            "是什么",
            "哪里",
            "何时",
            "多少",
            "多久",
            "几天",
            "什么时候",
            "哪份",
            ".pdf",
            ".docx",
            ".txt",
            ".md",
            ".log",
            "pdf",
            "docx",
            "document",
            "contract",
            "payment",
            "payable",
            "stack trace",
            "error",
            "log ",
            "logs",
            "how many",
            "how long",
            "when ",
            "what ",
            "which ",
        ]
        .iter()
        .any(|word| query.contains(word))
}

fn passage_terms(query: &str) -> BTreeSet<String> {
    let mut words = terms(query, 240);
    words.retain(|word| {
        !matches!(
            word.as_str(),
            "多少"
                | "少天"
                | "几天"
                | "多久"
                | "么时"
                | "时候"
                | "什么"
                | "是什"
                | "这份"
                | "那份"
                | "里面"
                | "how"
                | "many"
                | "long"
                | "when"
                | "what"
                | "the"
                | "does"
                | "this"
                | "that"
                | "are"
                | "is"
                | "it"
                | "of"
                | "to"
                | "in"
                | "for"
        )
    });
    for family in [
        &["付款", "支付", "尾款", "付清", "payment", "payable", "pay"][..],
        &["保修", "质保", "warranty"][..],
    ] {
        if family.iter().any(|term| words.contains(*term)) {
            words.extend(family.iter().map(|s| (*s).to_owned()));
        }
    }
    words
}
