//! [INPUT]: `super::files` for the write that snapshots and renames,
//!   `super::{MAX_MEMORY_BYTES, MAX_MEMORY_LINE_CHARS, MAX_MEMORY_LINES,
//!   MAX_TOPICS, MAX_TOPIC_BYTES}`, and `crate::memory::secrets` for the
//!   credential detector the learned-memory writers share.
//! [OUTPUT]: `add_line`, `forget_line`, `replace`, `write_topic`,
//!   `looks_like_credential`, `parse_dated_line`, `is_over_line_limit`, and the
//!   `AddOutcome` / `ForgetOutcome` results the RPC answers with.
//! [POS]: MEMORY.md's rules and the topic files' rules. Each line is one fact with
//!   a `YYYY-MM-DD ` prefix the host adds, so the model cannot backdate a memory
//!   and a forgotten line is found by its words rather than by an index the next
//!   write would shift. The file is an index: detail goes to `memory/<topic>.md`,
//!   which is why both files carry a byte ceiling and MEMORY.md also carries a
//!   line ceiling.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::{anyhow, Result};

use super::files;
use super::{HomeFile, HomePaths, MAX_MEMORY_LINES, MAX_MEMORY_LINE_CHARS, MAX_TOPICS};
use crate::memory::secrets;

/// A line as stored: the date the host stamped and the fact itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DatedLine {
    pub(crate) date_prefix: String,
    pub(crate) text: String,
}

/// What `botHome.memory.add` answers with: the line as written, and the file's
/// new hash so the caller can carry it forward.
pub(crate) struct AddOutcome {
    pub(crate) line: String,
    pub(crate) hash: String,
}

/// What `botHome.memory.forget` answers with.
pub(crate) struct ForgetOutcome {
    pub(crate) removed: usize,
    pub(crate) hash: String,
}

/// Whether a text looks like it carries a credential.
///
/// The detector is the learned-memory one, so a bot cannot store through its home
/// what `MemoryRemember` would refuse. The refused text never appears in a log or
/// a message: only the code does.
pub(crate) fn looks_like_credential(text: &str) -> bool {
    secrets::looks_like_credential(text)
}

fn refuse_credential(text: &str) -> Result<()> {
    if looks_like_credential(text) {
        return Err(anyhow!(
            "MEMORY_CREDENTIAL_DETECTED: the text looks like a credential"
        ));
    }
    Ok(())
}

/// Split a stored line into its date prefix and its words.
///
/// A line written before the host stamped dates, or edited by hand in a text
/// editor, may carry none: it is still a line, and `forget` matches on the words.
pub(crate) fn parse_dated_line(line: &str) -> DatedLine {
    let trimmed = line.trim_end();
    if let Some((prefix, rest)) = trimmed.split_once(' ') {
        if is_date(prefix) {
            return DatedLine {
                date_prefix: prefix.to_string(),
                text: rest.to_string(),
            };
        }
    }
    DatedLine {
        date_prefix: String::new(),
        text: trimmed.to_string(),
    }
}

/// `YYYY-MM-DD`, the one prefix form the host writes.
fn is_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
}

/// Today's date in the store's own time base, as the prefix the host writes.
fn today() -> String {
    crate::db::ms_to_ts(crate::db::now_ms())[..10].to_string()
}

/// Whether the text holds more non-empty lines than MEMORY.md allows.
pub(crate) fn is_over_line_limit(text: &str) -> bool {
    files::line_count(text) > MAX_MEMORY_LINES
}

/// Append one fact with today's date prefixed.
pub(crate) fn add_line(home: &HomePaths, line: &str) -> Result<AddOutcome> {
    let text = line.trim();
    if text.is_empty() {
        return Err(anyhow!("INVALID_ARGUMENT: line must not be empty"));
    }
    if text.contains('\n') {
        return Err(anyhow!("INVALID_ARGUMENT: line must be one line"));
    }
    let stamped = format!("{} {}", today(), text);
    if stamped.chars().count() > MAX_MEMORY_LINE_CHARS {
        return Err(anyhow!(
            "INVALID_ARGUMENT: a memory line must be at most {MAX_MEMORY_LINE_CHARS} characters"
        ));
    }
    refuse_credential(text)?;
    let current = files::read_optional(&home.path(&HomeFile::Memory))?.unwrap_or_default();
    let mut lines: Vec<String> = current
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_string)
        .collect();
    // Writing a line the file already holds would grow the index without adding
    // anything the bot could recall differently.
    if lines
        .iter()
        .any(|existing| parse_dated_line(existing).text == text)
    {
        return Err(anyhow!(
            "INVALID_ARGUMENT: that line is already in MEMORY.md"
        ));
    }
    lines.push(stamped.clone());
    if lines.len() > MAX_MEMORY_LINES {
        return Err(anyhow!(
            "INVALID_ARGUMENT: MEMORY.md may hold at most {MAX_MEMORY_LINES} lines; move detail into a topic file"
        ));
    }
    let next = lines.join("\n") + "\n";
    files::write_file(home, &HomeFile::Memory, &next)?;
    Ok(AddOutcome {
        line: stamped,
        hash: files::sha256_hex(&next),
    })
}

/// Delete one line by its words, with or without the stored date prefix.
///
/// Matching is exact on the words after the prefix is dropped, so a partial or
/// approximate phrase never removes a line the caller did not name.
pub(crate) fn forget_line(home: &HomePaths, line: &str) -> Result<ForgetOutcome> {
    let wanted = parse_dated_line(line.trim()).text;
    if wanted.is_empty() {
        return Err(anyhow!("INVALID_ARGUMENT: line must not be empty"));
    }
    let current = files::read_optional(&home.path(&HomeFile::Memory))?.unwrap_or_default();
    let mut kept: Vec<String> = Vec::new();
    let mut removed = 0usize;
    for existing in current.lines().filter(|line| !line.trim().is_empty()) {
        if parse_dated_line(existing).text == wanted {
            removed += 1;
        } else {
            kept.push(existing.to_string());
        }
    }
    if removed == 0 {
        return Err(anyhow!("NOT_FOUND: no memory line matches"));
    }
    let next = if kept.is_empty() {
        String::new()
    } else {
        kept.join("\n") + "\n"
    };
    files::write_file(home, &HomeFile::Memory, &next)?;
    Ok(ForgetOutcome {
        removed,
        hash: files::sha256_hex(&next),
    })
}

/// Replace MEMORY.md whole, as the panel's editor or a text editor does.
///
/// `expected_hash` is required for the same reason as SOUL.md's: a whole-file
/// write that did not read the file first would silently discard a change made in
/// between, and the panel always reads before it opens its editor.
pub(crate) fn replace(home: &HomePaths, text: &str, expected_hash: &str) -> Result<u64> {
    let current = files::read_optional(&home.path(&HomeFile::Memory))?.unwrap_or_default();
    if expected_hash.trim() != files::sha256_hex(&current) {
        return Err(anyhow!(
            "CONFLICT: MEMORY.md changed since it was read; read it again"
        ));
    }
    let normalized = if text.trim().is_empty() {
        String::new()
    } else {
        let mut next = text.trim_end().to_string();
        next.push('\n');
        next
    };
    if is_over_line_limit(&normalized) {
        return Err(anyhow!(
            "INVALID_ARGUMENT: MEMORY.md may hold at most {MAX_MEMORY_LINES} lines"
        ));
    }
    if normalized
        .lines()
        .any(|line| line.chars().count() > MAX_MEMORY_LINE_CHARS)
    {
        return Err(anyhow!(
            "INVALID_ARGUMENT: a memory line must be at most {MAX_MEMORY_LINE_CHARS} characters"
        ));
    }
    refuse_credential(&normalized)?;
    files::write_file(home, &HomeFile::Memory, &normalized).map(|bytes| bytes as u64)
}

/// The topic file a name means, or the refusal that name earns.
///
/// The **only** place a topic name becomes a path. `[a-z0-9-]{1,40}` is refused
/// rather than escaped, so `..`, `/`, `\`, a drive letter and a hidden prefix
/// cannot be expressed at all — and the RPC surface and `BotMemory` therefore
/// cannot disagree about which names are legal.
pub(crate) fn topic_file(name: &str) -> Result<HomeFile> {
    if !super::is_valid_topic_name(name) {
        return Err(anyhow!(
            "INVALID_ARGUMENT: topic name must be 1 to 40 characters of a-z, 0-9 and -"
        ));
    }
    Ok(HomeFile::Topic(name.to_string()))
}

/// Write one topic file under the rules that govern it.
///
/// A **new** file needs no hash: there is nothing to overwrite, and the count
/// bound is checked instead. An **existing** one does, because replacing it blind
/// would discard whatever it said.
pub(crate) fn write_topic(
    home: &HomePaths,
    name: &str,
    text: &str,
    expected_hash: Option<&str>,
) -> Result<u64> {
    let file = topic_file(name)?;
    let current = files::read_optional(&home.path(&file))?;
    match (current.as_deref(), expected_hash) {
        (Some(existing), Some(expected)) => {
            if expected.trim() != files::sha256_hex(existing) {
                return Err(anyhow!(
                    "CONFLICT: {} changed since it was read; read it again",
                    file.rel_path()
                ));
            }
        }
        (Some(_), None) => {
            return Err(anyhow!(
                "INVALID_ARGUMENT: expectedHash is required to overwrite {}; read it first",
                file.rel_path()
            ));
        }
        (None, _) => {
            let existing = files::list_topics(home)?;
            if existing.len() >= MAX_TOPICS {
                return Err(anyhow!(
                    "INVALID_ARGUMENT: a bot may keep at most {MAX_TOPICS} topic files"
                ));
            }
        }
    }
    refuse_credential(text)?;
    files::write_file(home, &file, text).map(|bytes| bytes as u64)
}
