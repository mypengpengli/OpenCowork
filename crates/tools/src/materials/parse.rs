use super::{err, Segment, MAX_BYTES};
use quick_xml::{events::Event, Reader};
use std::io::{Cursor, Read};

pub(super) fn segments(kind: &str, bytes: &[u8]) -> Result<Vec<Segment>, String> {
    match kind {
        "pdf" => pdf(bytes),
        "docx" => docx(bytes),
        "jsonl" => {
            let text = decode(bytes)?;
            let mut segments = Vec::new();
            for (index, line) in text.lines().enumerate() {
                let output = serde_json::from_str::<serde_json::Value>(line)
                    .ok()
                    .and_then(|record| record["text"].as_str().map(str::to_owned));
                push(
                    &mut segments,
                    format!("第 {} 行", index + 1),
                    output.as_deref().unwrap_or(line),
                );
            }
            Ok(segments)
        }
        _ => {
            let text = decode(bytes)?;
            let mut result = Vec::new();
            let mut buffer = String::new();
            let mut first = 1;
            let mut last = 0;
            for (index, line) in text.lines().enumerate() {
                let number = index + 1;
                if !buffer.is_empty() && (buffer.len() + line.len() > 2400 || number - first >= 16)
                {
                    push(&mut result, format!("第 {first}–{last} 行"), &buffer);
                    buffer.clear();
                    first = number;
                }
                buffer.push_str(line);
                buffer.push('\n');
                last = number;
            }
            push(&mut result, format!("第 {first}–{last} 行"), &buffer);
            Ok(result)
        }
    }
}

fn decode(bytes: &[u8]) -> Result<String, String> {
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        if bytes.len() % 2 != 0 {
            return Err("UTF-16 文本尾部不完整。".into());
        }
        let little_endian = bytes[0] == 0xff;
        let words = bytes[2..]
            .chunks_exact(2)
            .map(|pair| {
                if little_endian {
                    u16::from_le_bytes([pair[0], pair[1]])
                } else {
                    u16::from_be_bytes([pair[0], pair[1]])
                }
            })
            .collect::<Vec<_>>();
        return String::from_utf16(&words).map_err(err);
    }
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    String::from_utf8(bytes.to_vec())
        .map_err(|_| "请将文本另存为 UTF-8 或带 BOM 的 UTF-16 再导入。".into())
}

fn push(result: &mut Vec<Segment>, location: String, text: &str) {
    // Each search result remains a small excerpt regardless of original file size.
    let mut chunk = String::new();
    for ch in text.chars() {
        if chunk.len() + ch.len_utf8() > 2400 {
            push_chunk(result, &location, &chunk);
            chunk.clear();
        }
        chunk.push(ch);
    }
    push_chunk(result, &location, &chunk);
}

fn push_chunk(result: &mut Vec<Segment>, location: &str, text: &str) {
    let text = text.trim();
    if !text.is_empty() {
        result.push(Segment {
            location: location.into(),
            text: text.into(),
        });
    }
}

fn pdf(bytes: &[u8]) -> Result<Vec<Segment>, String> {
    let document =
        lopdf::Document::load_mem(bytes).map_err(|e| format!("PDF 无法解析，请核对原件：{e}"))?;
    if document.is_encrypted() {
        return Err("PDF 带有加密，请使用有权限的解密副本重新导入。".into());
    }
    let pages = document.get_pages();
    if pages.is_empty() {
        return Err("PDF 没有可读页面。".into());
    }
    let mut result = Vec::new();
    for page in pages.keys() {
        let text = document
            .extract_text(&[*page])
            .map_err(|e| format!("PDF 第 {page} 页无法提取文字：{e}"))?;
        push(&mut result, format!("第 {page} 页"), &text);
    }
    Ok(result)
}

fn docx(bytes: &[u8]) -> Result<Vec<Segment>, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Word 文档无法读取。请确认文件未损坏或加密：{e}"))?;
    let part = archive.by_name("word/document.xml").map_err(err)?;
    let mut xml = Vec::new();
    part.take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut xml)
        .map_err(err)?;
    if xml.len() > MAX_BYTES {
        return Err("Word 正文解压后超过 32 MiB，请拆分后导入。".into());
    }
    let mut reader = Reader::from_reader(xml.as_slice());
    let mut result = Vec::new();
    let mut paragraph = String::new();
    let mut heading = String::new();
    let mut is_heading = false;
    let mut in_text = false;
    let mut number = 0;
    let mut table = 0;
    let mut depth = 0;
    let mut row = 0;
    let mut column = 0;
    loop {
        match reader.read_event().map_err(err)? {
            Event::Start(element) => match element.local_name().as_ref() {
                b"tbl" => {
                    depth += 1;
                    if depth == 1 {
                        table += 1;
                        row = 0;
                    }
                }
                b"tr" if depth == 1 => {
                    row += 1;
                    column = 0;
                }
                b"tc" if depth == 1 => column += 1,
                b"p" => {
                    paragraph.clear();
                    is_heading = false;
                }
                b"t" => in_text = true,
                _ => {}
            },
            Event::Empty(element) => match element.local_name().as_ref() {
                b"pStyle" => {
                    is_heading |= element.attributes().flatten().any(|attribute| {
                        attribute.key.local_name().as_ref() == b"val"
                            && (attribute.value.starts_with(b"Heading")
                                || attribute.value.as_ref() == b"Title")
                    });
                }
                b"tab" | b"br" => paragraph.push(' '),
                _ => {}
            },
            Event::Text(text) if in_text => paragraph.push_str(&text.xml_content().map_err(err)?),
            Event::GeneralRef(reference) if in_text => {
                let mut escaped = String::from("&");
                escaped.push_str(&reference.decode().map_err(err)?);
                escaped.push(';');
                paragraph.push_str(&quick_xml::escape::unescape(&escaped).map_err(err)?);
            }
            Event::End(element) => match element.local_name().as_ref() {
                b"tbl" => depth = usize::saturating_sub(depth, 1),
                b"t" => in_text = false,
                b"p" => {
                    number += 1;
                    if is_heading && !paragraph.trim().is_empty() {
                        heading = paragraph.chars().take(100).collect();
                    }
                    let position = if depth > 0 {
                        format!("表格 {table} 第 {row} 行第 {column} 列 · 段落 {number}")
                    } else {
                        format!("段落 {number}")
                    };
                    let location = if heading.is_empty() {
                        position
                    } else {
                        format!("{heading} · {position}")
                    };
                    push(&mut result, location, &paragraph);
                }
                _ => {}
            },
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(result)
}
