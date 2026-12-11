//! [INPUT]: `super::{HomeFile, HomePaths}` for the folder layout and `super::soul`
//!   for the two starting files; the `MAX_*` bounds live in `super` too.
//! [OUTPUT]: `ensure_home`, `read_content`, `read_home`, `read_optional`,
//!   `write_file`, `snapshot_of`, `list_snapshots`, `restore_snapshot`,
//!   `sha256_hex`, `line_count`, and the read structures `HomeContent`,
//!   `HomeSnapshot`, `TopicEntry`, `SnapshotEntry`, `Restored`.
//! [POS]: the one place a bot home touches the disk. Every write snapshots the
//!   previous bytes and then replaces the file through a temp file plus rename, so
//!   a crash mid-write leaves the old file whole and the person always has one
//!   step back. Domain rules — the `## Never` guard, MEMORY's line rules — live in
//!   `soul` and `memory`, never here.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::SystemTime;

use anyhow::{anyhow, Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::soul::{starter_soul, STARTER_MEMORY};
use super::{
    is_valid_topic_name, HomeFile, HomePaths, HISTORY_KEEP_PER_FILE, MAX_MEMORY_BYTES,
    MAX_SOUL_BYTES, MAX_TOPICS, MAX_TOPIC_BYTES,
};

/// The text of one file, or `None` when it is absent. An unreadable file is an
/// error rather than an absence: reporting it as absent would let a caller
/// overwrite what it could not read.
pub(crate) fn read_optional(path: &Path) -> Result<Option<String>> {
    match fs::read(path) {
        Ok(bytes) => {
            Ok(Some(String::from_utf8(bytes).with_context(|| {
                format!("{} is not valid UTF-8", path.display())
            })?))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("read {}", path.display())),
    }
}

/// One `memory/<topic>.md` as the panel lists it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TopicEntry {
    /// The file's name without `.md`.
    pub(crate) name: String,
    pub(crate) lines: usize,
    /// RFC3339, UTC.
    pub(crate) modified_at: String,
}

/// Everything `botHome.read` answers with.
#[derive(Debug, Clone)]
pub(crate) struct HomeSnapshot {
    pub(crate) soul: String,
    pub(crate) memory: String,
    pub(crate) soul_hash: String,
    pub(crate) memory_hash: String,
    pub(crate) topics: Vec<TopicEntry>,
}

/// SOUL.md and MEMORY.md as the preamble builder wants them.
pub(crate) struct HomeContent {
    pub(crate) soul: String,
    pub(crate) memory: String,
}

/// One snapshot as the panel's undo list shows it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotEntry {
    /// The file name inside `.history`, which is also the restore argument.
    pub(crate) id: String,
    /// The file it restores, relative to the home folder.
    pub(crate) file: String,
    /// RFC3339, UTC.
    pub(crate) at: String,
    pub(crate) bytes: usize,
}

/// What a restore put back.
pub(crate) struct Restored {
    pub(crate) file: String,
    pub(crate) text: String,
    pub(crate) bytes: usize,
}

/// Write through `<parent>/.<name>.tmp` and rename over the target.
///
/// A crash leaves either the old file or the new one, never a half-written
/// mixture. The temp name is derived from the target, so one file has one temp
/// and a leftover is always replaced rather than accumulating.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("{} has no parent folder", path.display()))?;
    fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let temporary = parent.join(format!(".{name}.tmp"));
    let mut file =
        fs::File::create(&temporary).with_context(|| format!("create {}", temporary.display()))?;
    file.write_all(bytes)
        .with_context(|| format!("write {}", temporary.display()))?;
    file.sync_all()
        .with_context(|| format!("flush {}", temporary.display()))?;
    drop(file);
    fs::rename(&temporary, path).with_context(|| format!("replace {}", path.display()))?;
    Ok(())
}

/// The byte bound one file obeys, so a refusal names the number the check used.
fn limit_of(file: &HomeFile) -> usize {
    match file {
        HomeFile::Soul => MAX_SOUL_BYTES,
        HomeFile::Memory => MAX_MEMORY_BYTES,
        HomeFile::Topic(_) => MAX_TOPIC_BYTES,
    }
}

/// An RFC3339 timestamp for a file time, falling back to now.
fn stamp_of(time: Option<SystemTime>) -> String {
    match time {
        Some(time) => time
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|elapsed| crate::db::ms_to_ts(elapsed.as_millis() as i64))
            .unwrap_or_else(|_| crate::db::ms_to_ts(crate::db::now_ms())),
        None => crate::db::ms_to_ts(crate::db::now_ms()),
    }
}

/// Create the folder and whichever starting file is missing.
///
/// Only a missing file is written: a second call after the bot wrote its own
/// SOUL.md must not replace it, so the starter text is a starting point rather
/// than a template this host keeps re-applying.
pub(crate) fn ensure_home(home: &HomePaths, purpose: Option<&str>) -> Result<()> {
    for dir in [home.memory_dir(), home.history_dir()] {
        fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
    }
    let soul = home.path(&HomeFile::Soul);
    if !soul.exists() {
        write_atomic(&soul, starter_soul(purpose).as_bytes())?;
    }
    let memory = home.path(&HomeFile::Memory);
    if !memory.exists() {
        write_atomic(&memory, STARTER_MEMORY.as_bytes())?;
    }
    Ok(())
}

/// The two files the preamble is built from. An absent file reads as empty: a
/// home deleted underneath a running bot is not something to fail every turn
/// over, and the preamble's `(empty)` placeholder says what the model needs.
pub(crate) fn read_content(home: &HomePaths) -> Result<HomeContent> {
    Ok(HomeContent {
        soul: read_optional(&home.path(&HomeFile::Soul))?.unwrap_or_default(),
        memory: read_optional(&home.path(&HomeFile::Memory))?.unwrap_or_default(),
    })
}

/// Everything `botHome.read` answers with, including the topic listing.
pub(crate) fn read_home(home: &HomePaths) -> Result<HomeSnapshot> {
    let content = read_content(home)?;
    Ok(HomeSnapshot {
        soul_hash: sha256_hex(&content.soul),
        memory_hash: sha256_hex(&content.memory),
        soul: content.soul,
        memory: content.memory,
        topics: list_topics(home)?,
    })
}

/// The `memory/<topic>.md` files this host recognizes, in name order.
pub(crate) fn list_topics(home: &HomePaths) -> Result<Vec<TopicEntry>> {
    let dir = home.memory_dir();
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error).with_context(|| format!("list {}", dir.display())),
    };
    let mut topics = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(stem) = name.strip_suffix(".md") else {
            continue;
        };
        // A file this host would refuse to write is not listed either: the panel
        // shows a name the RPC would then refuse to open.
        if !is_valid_topic_name(stem) {
            continue;
        }
        let text = read_optional(&entry.path())?.unwrap_or_default();
        topics.push(TopicEntry {
            name: stem.to_string(),
            lines: line_count(&text),
            modified_at: stamp_of(entry.metadata().and_then(|item| item.modified()).ok()),
        });
    }
    topics.sort_by(|left, right| left.name.cmp(&right.name));
    topics.truncate(MAX_TOPICS);
    Ok(topics)
}

/// Non-empty lines in a text: the same rule MEMORY.md's own bound counts with, so
/// the panel's `N / 60` matches what the host enforces.
pub(crate) fn line_count(text: &str) -> usize {
    text.lines().filter(|line| !line.trim().is_empty()).count()
}

pub(crate) fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex::encode(hasher.finalize())
}

/// Write one home file whole, after snapshotting what was there.
///
/// Returns the bytes written, which is what the caller logs: a count, never the
/// content.
pub(crate) fn write_file(home: &HomePaths, file: &HomeFile, text: &str) -> Result<usize> {
    let limit = limit_of(file);
    if text.len() > limit {
        return Err(anyhow!(
            "INVALID_ARGUMENT: {} must be at most {limit} bytes",
            file.rel_path()
        ));
    }
    snapshot_of(home, file)?;
    write_atomic(&home.path(file), text.as_bytes())?;
    prune_history(home, file)?;
    Ok(text.len())
}

/// Keep the current bytes of `file` in `.history`, when there is a file to keep.
pub(crate) fn snapshot_of(home: &HomePaths, file: &HomeFile) -> Result<Option<String>> {
    let Some(current) = read_optional(&home.path(file))? else {
        return Ok(None);
    };
    let id = next_snapshot_id(home, file);
    write_atomic(&home.history_dir().join(&id), current.as_bytes())?;
    Ok(Some(id))
}

/// `<timestamp>_<flattened relative path>`; a trailing `-n` keeps two writes
/// inside one millisecond from overwriting each other.
pub(crate) fn next_snapshot_id(home: &HomePaths, file: &HomeFile) -> String {
    let stamp: String = crate::db::ms_to_ts(crate::db::now_ms())
        .chars()
        .map(|character| match character {
            ':' | '.' => '-',
            'Z' => '_',
            other => other,
        })
        .collect();
    // `<stamp>_<file>`, and `<stamp>_<file>-<n>` when a second write lands in the
    // same millisecond. The counter trails the whole name so `<file>` stays the
    // readable part of the id in a directory listing; `snapshot_file_of` strips
    // it back off. Anything else would make one of the two readers guess.
    let base = format!("{stamp}_{}", file.snapshot_suffix());
    let dir = home.history_dir();
    if !dir.join(&base).exists() {
        return base;
    }
    for index in 1..1000 {
        let candidate = format!("{base}-{index}");
        if !dir.join(&candidate).exists() {
            return candidate;
        }
    }
    base
}

fn prune_history(home: &HomePaths, file: &HomeFile) -> Result<()> {
    let snapshots = snapshots_of(home, file)?;
    if snapshots.len() <= HISTORY_KEEP_PER_FILE {
        return Ok(());
    }
    for entry in &snapshots[..snapshots.len() - HISTORY_KEEP_PER_FILE] {
        let _ = fs::remove_file(home.history_dir().join(&entry.id));
    }
    Ok(())
}

/// The file a snapshot id restores, as the id spells it.
///
/// An id is `<stamp>_<file>`: the stamp ends with `_` (the ISO `Z` flattened to
/// it) and `<file>` is `SOUL.md`, `MEMORY.md` or `memory-<topic>.md`.
/// `next_snapshot_id` appends `-<n>` when two writes land inside one
/// millisecond, so a trailing `-<digits>` is that collision counter and is not
/// part of the name — an id carrying it still names the file it snapshots.
pub(crate) fn snapshot_file_of(file_name: &str) -> Option<&str> {
    let after_stamp = &file_name[file_name.rfind('_')? + 1..];
    if let Some(suffix) = known_snapshot_file(after_stamp) {
        return Some(suffix);
    }
    // The counter trails the name, so it is stripped from the end: the file is
    // whatever remains once the `-<digits>` is gone. A name that only becomes
    // known after that strip is a collided snapshot, not a different file.
    let (name, counter) = after_stamp.rsplit_once('-')?;
    if counter.is_empty() || !counter.chars().all(|character| character.is_ascii_digit()) {
        return None;
    }
    known_snapshot_file(name)
}

/// The snapshot name itself, without any collision counter.
fn known_snapshot_file(name: &str) -> Option<&str> {
    let known = name == "SOUL.md"
        || name == "MEMORY.md"
        || name
            .strip_prefix("memory-")
            .and_then(|rest| rest.strip_suffix(".md"))
            .is_some_and(is_valid_topic_name);
    known.then_some(name)
}

/// The snapshots of one file, oldest first.
fn snapshots_of(home: &HomePaths, file: &HomeFile) -> Result<Vec<SnapshotEntry>> {
    let dir = home.history_dir();
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error).with_context(|| format!("list {}", dir.display())),
    };
    let wanted = file.snapshot_suffix();
    let mut snapshots = Vec::new();
    for entry in entries {
        let entry = entry?;
        let id = entry.file_name().to_string_lossy().into_owned();
        if snapshot_file_of(&id) != Some(wanted.as_str()) {
            continue;
        }
        let metadata = entry.metadata()?;
        snapshots.push(SnapshotEntry {
            id,
            file: file.rel_path(),
            at: stamp_of(metadata.modified().ok()),
            bytes: metadata.len() as usize,
        });
    }
    // Ids open with a sortable timestamp, so name order is time order.
    snapshots.sort_by(|left, right| left.id.cmp(&right.id));
    Ok(snapshots)
}

/// Every snapshot in the home, oldest first, across all three file kinds.
pub(crate) fn list_snapshots(home: &HomePaths) -> Result<Vec<SnapshotEntry>> {
    let mut all = snapshots_of(home, &HomeFile::Soul)?;
    all.extend(snapshots_of(home, &HomeFile::Memory)?);
    for topic in list_topics(home)? {
        all.extend(snapshots_of(home, &HomeFile::Topic(topic.name))?);
    }
    // One list across files is ordered by the timestamp the id opens with, which
    // is the write time; the id breaks a tie so the order is total.
    all.sort_by(|left, right| left.id.cmp(&right.id));
    Ok(all)
}

/// The file a snapshot id restores.
///
/// The id is a file name inside `.history` and nothing else: a separator, `..`
/// or an absolute path is refused before the filesystem is asked, so a crafted id
/// cannot reach a file outside the home.
fn file_of_snapshot(file_name: &str) -> Result<HomeFile> {
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err(anyhow!(
            "INVALID_ARGUMENT: snapshotId must be a snapshot name"
        ));
    }
    let suffix = snapshot_file_of(file_name)
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: snapshotId is not a bot home snapshot"))?;
    match suffix {
        "SOUL.md" => Ok(HomeFile::Soul),
        "MEMORY.md" => Ok(HomeFile::Memory),
        topic => {
            let name = topic
                .strip_prefix("memory-")
                .and_then(|rest| rest.strip_suffix(".md"))
                .filter(|name| is_valid_topic_name(name))
                .ok_or_else(|| {
                    anyhow!("INVALID_ARGUMENT: snapshotId is not a bot home snapshot")
                })?;
            Ok(HomeFile::Topic(name.to_string()))
        }
    }
}

/// Put one snapshot's bytes back into its file, snapshotting the current bytes
/// first so an undo is itself undoable.
pub(crate) fn restore_snapshot(home: &HomePaths, snapshot_id: &str) -> Result<Restored> {
    let file = file_of_snapshot(snapshot_id)?;
    let text = read_optional(&home.history_dir().join(snapshot_id))?
        .ok_or_else(|| anyhow!("NOT_FOUND: no snapshot {snapshot_id}"))?;
    let bytes = write_file(home, &file, &text)?;
    Ok(Restored {
        file: file.rel_path(),
        text,
        bytes,
    })
}
