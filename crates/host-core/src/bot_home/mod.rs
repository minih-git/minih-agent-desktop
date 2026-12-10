//! [INPUT]: `crate::state::AppState` for the data directory, the SQLite database
//!   that answers "is this session a bot", and the settings a profile carries;
//!   `files` for the atomic writes, snapshots and hashes; `soul` for the starter
//!   text and the `## Never` guard; `memory` for the MEMORY.md line rules and the
//!   `memory/<topic>.md` files.
//! [OUTPUT]: `handle` (the `botHome.*` RPC surface), `HomePaths` (one bot's
//!   folder), `soul_never_block`, `starter_soul`, and the limits every writer
//!   enforces.
//! [POS]: host-core's bot home: the folder a bot owns on this computer, which is
//!   `SOUL.md` (who it is), `MEMORY.md` (what it learned) and `memory/<topic>.md`
//!   (details). The RPC entry point is registered in `rpc::mod`; the desktop never
//!   touches these files directly, so every rule here is a host rule rather than a
//!   request in a prompt.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

pub(crate) mod files;
pub(crate) mod memory;
pub(crate) mod soul;

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

use std::path::{Path, PathBuf};

use anyhow::Result;
use serde_json::{json, Value};

use crate::rpc::{conflict, host_error, invalid_argument, not_found, AppState, JsonRpcError};
use crate::sessions;

/// Longest one MEMORY.md line may be, after the date prefix is added.
pub(crate) const MAX_MEMORY_LINE_CHARS: usize = 500;
/// Most lines MEMORY.md may hold. Past this the bot must move detail into a
/// topic file, which is the whole point of the index being an index.
pub(crate) const MAX_MEMORY_LINES: usize = 200;
/// Largest MEMORY.md this host writes.
pub(crate) const MAX_MEMORY_BYTES: usize = 64 * 1_024;
/// Largest one `memory/<topic>.md` this host writes.
pub(crate) const MAX_TOPIC_BYTES: usize = 64 * 1_024;
/// Most topic files one bot may keep.
pub(crate) const MAX_TOPICS: usize = 100;
/// Largest SOUL.md this host writes. Not a product rule: a bound so one write
/// cannot fill the disk, and so the preamble has a known ceiling.
pub(crate) const MAX_SOUL_BYTES: usize = 64 * 1_024;
/// Snapshots kept per file. Older ones are pruned on the next write.
pub(crate) const HISTORY_KEEP_PER_FILE: usize = 30;
/// Longest topic name, dialled from the design: `[a-z0-9-]{1,40}`.
const MAX_TOPIC_NAME_CHARS: usize = 40;

/// The three files one bot home can hold, by relative path.
///
/// A closed set, not a path built from a parameter: `topic` carries a name that
/// was validated against [`is_valid_topic_name`], so no caller can reach a file
/// this host did not mean to write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HomeFile {
    Soul,
    Memory,
    Topic(String),
}

impl HomeFile {
    /// The file name inside the home folder.
    pub(crate) fn file_name(&self) -> String {
        match self {
            HomeFile::Soul => "SOUL.md".into(),
            HomeFile::Memory => "MEMORY.md".into(),
            HomeFile::Topic(name) => format!("{name}.md"),
        }
    }

    /// The path relative to the home folder, with `/` separators.
    pub(crate) fn rel_path(&self) -> String {
        match self {
            HomeFile::Soul => "SOUL.md".into(),
            HomeFile::Memory => "MEMORY.md".into(),
            HomeFile::Topic(name) => format!("memory/{name}.md"),
        }
    }

    /// The snapshot name: the relative path flattened, so `.history` stays one
    /// folder and a snapshot id never carries a separator.
    ///
    /// Injective: a topic name is `[a-z0-9-]` only, so `memory/` can never be
    /// spelled by a topic called `memory` (`memory/memory.md` flattens to
    /// `memory-memory.md`, which no other file produces).
    fn snapshot_suffix(&self) -> String {
        self.rel_path().replace('/', "-")
    }
}

/// One bot's home folder: `<data dir>/bots/<botSessionId>/`.
#[derive(Debug, Clone)]
pub(crate) struct HomePaths {
    root: PathBuf,
}

impl HomePaths {
    pub(crate) fn new(data_dir: &Path, bot_session_id: &str) -> HomePaths {
        HomePaths {
            root: data_dir.join("bots").join(bot_session_id),
        }
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn path(&self, file: &HomeFile) -> PathBuf {
        self.root.join(file.rel_path())
    }

    pub(crate) fn memory_dir(&self) -> PathBuf {
        self.root.join("memory")
    }

    pub(crate) fn history_dir(&self) -> PathBuf {
        self.root.join(".history")
    }
}

/// Whether `name` is a topic file name this host accepts.
///
/// Deliberately narrow rather than escaped: a name that is not lowercase ASCII
/// letters, digits and `-` is refused, so `..`, `/`, `\`, a drive letter and a
/// hidden-file prefix cannot be expressed at all.
pub(crate) fn is_valid_topic_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= MAX_TOPIC_NAME_CHARS
        && name.chars().all(|character| {
            character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
        })
}

/// The bot session a `botHome.*` call names, or the refusal it earns.
///
/// A home belongs to a bot, never to an ordinary conversation or a task: the
/// folder would otherwise outlive its purpose and the preamble could read an
/// identity nothing owns.
fn require_bot_session(state: &AppState, params: &Value) -> Result<String, JsonRpcError> {
    let session_id = params
        .get("botSessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid_argument("botSessionId required"))?;
    if session_id.chars().count() > 256 {
        return Err(invalid_argument("botSessionId must be 1 to 256 characters"));
    }
    let role = sessions::session_role(&state.db, session_id)
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    if role.as_deref() != Some("bot") {
        return Err(not_found(format!("no bot on session {session_id}")));
    }
    Ok(session_id.to_string())
}

fn text_param<'a>(params: &'a Value, name: &str) -> Result<&'a str, JsonRpcError> {
    params
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_argument(format!("{name} must be a string")))
}

fn optional_text_param<'a>(params: &'a Value, name: &str) -> Result<Option<&'a str>, JsonRpcError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(invalid_argument(format!("{name} must be a string"))),
    }
}

fn topic_file(params: &Value, name_key: &str) -> Result<HomeFile, JsonRpcError> {
    let name = params
        .get(name_key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_argument(format!("{name_key} must be a string")))?;
    if !is_valid_topic_name(name) {
        return Err(invalid_argument(
            "name must be 1 to 40 characters of a-z, 0-9 and -",
        ));
    }
    Ok(HomeFile::Topic(name.to_string()))
}

/// One log line per write: the code and a count, never the text that was written.
///
/// The count is what an operator needs to see whether writes happen at all and of
/// what size; the content belongs to the person and stays out of the log.
fn log_write(code: &str, session_id: &str, bytes: usize) {
    tracing::info!(code, bot_session_id = session_id, bytes, "bot home write");
}

/// The `botHome.*` surface. Every method answers the shape the desktop reads and
/// refuses with a documented error code.
pub(crate) fn handle(
    state: &AppState,
    method: &str,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "botHome.ensure" => ensure(state, params),
        "botHome.read" => read(state, params),
        "botHome.soul.replace" => soul_replace(state, params),
        "botHome.memory.add" => memory_add(state, params),
        "botHome.memory.forget" => memory_forget(state, params),
        "botHome.memory.replace" => memory_replace(state, params),
        "botHome.topic.read" => topic_read(state, params),
        "botHome.topic.write" => topic_write(state, params),
        "botHome.history.list" => history_list(state, params),
        "botHome.history.restore" => history_restore(state, params),
        _ => Err(host_error(
            "METHOD_NOT_FOUND",
            format!("unknown method {method}"),
        )),
    }
}

/// Create the folder and the starting files if they are absent; change nothing
/// if they exist.
///
/// This is the only creator, and it is idempotent on purpose: the desktop calls
/// it on every launch of a bot, and a second call must never overwrite what the
/// person or the bot already wrote.
fn ensure(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = require_bot_session(state, params)?;
    let home = HomePaths::new(&state.data_dir, &session_id);
    let profile = sessions::session_bot_profile(&state.db, &session_id)
        .map_err(|error| host_error("INTERNAL", error.to_string()))?
        .unwrap_or(Value::Null);
    let duty = profile
        .get("duty")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|duty| !duty.is_empty());
    files::ensure_home(&home, duty).map_err(internal_error)?;
    Ok(json!({
        "path": home.root().to_string_lossy(),
        "soul": home.path(&HomeFile::Soul).to_string_lossy(),
        "memory": home.path(&HomeFile::Memory).to_string_lossy(),
    }))
}

fn read(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = require_bot_session(state, params)?;
    let home = HomePaths::new(&state.data_dir, &session_id);
    let snapshot = files::read_home(&home).map_err(internal_error)?;
    Ok(json!({
        "path": home.root().to_string_lossy(),
        "soul": snapshot.soul,
        "memory": snapshot.memory,
        "soulHash": snapshot.soul_hash,
        "memoryHash": snapshot.memory_hash,
        "topics": snapshot.topics,
    }))
}

/// An unexpected filesystem failure is the host's, not the caller's, so it never
/// reaches the model as a code it could reason about.
fn internal_error(error: anyhow::Error) -> JsonRpcError {
    host_error("INTERNAL", error.to_string())
}

/// A refusal that belongs to the text the caller sent (a credential, a bound).
fn refused(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    let code = message.split(':').next().unwrap_or("INTERNAL").trim();
    match code {
        "MEMORY_CREDENTIAL_DETECTED" => host_error(
            "MEMORY_CREDENTIAL_DETECTED",
            "the text looks like a credential",
        ),
        "INVALID_ARGUMENT" => invalid_argument(message),
        "NOT_FOUND" => not_found(message),
        "CONFLICT" => conflict(&message),
        _ => internal_error(error),
    }
}

fn soul_replace(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = require_bot_session(state, params)?;
    let home = HomePaths::new(&state.data_dir, &session_id);
    let text = text_param(params, "text")?;
    let expected_hash = optional_text_param(params, "expectedHash")?;
    let by_owner = params
        .get("byOwner")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if text.len() > MAX_SOUL_BYTES {
        return Err(invalid_argument(format!(
            "SOUL.md must be at most {MAX_SOUL_BYTES} bytes"
        )));
    }
    let current = files::read_optional(&home.path(&HomeFile::Soul)).map_err(internal_error)?;
    let current_hash = files::sha256_hex(current.as_deref().unwrap_or(""));
    // An absent `expectedHash` means "the caller read it and is not guarding":
    // the SOUL tool always sends one, so this is the owner's editor.
    if let Some(expected) = expected_hash {
        if expected.trim() != current_hash {
            return Err(conflict("SOUL.md changed since it was read; read it again"));
        }
    }
    if !by_owner {
        let before = soul::never_block(current.as_deref().unwrap_or(""));
        let after = soul::never_block(text);
        if before != after {
            return Err(invalid_argument(
                "the ## Never section may not be changed by the bot (add `byOwner` to override)",
            ));
        }
    }
    if memory::looks_like_credential(text) {
        return Err(host_error(
            "MEMORY_CREDENTIAL_DETECTED",
            "the text looks like a credential",
        ));
    }
    let written = files::write_file(&home, &HomeFile::Soul, text).map_err(refused)?;
    log_write("bot_home.soul.replace", &session_id, written);
    Ok(json!({ "soulHash": files::sha256_hex(text) }))
}

fn memory_add(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = require_bot_session(state, params)?;
    let home = HomePaths::new(&state.data_dir, &session_id);
    let line = text_param(params, "line")?;
    let result = memory::add_line(&home, line).map_err(refused)?;
    log_write("bot_home.memory.add", &session_id, 1);
    Ok(json!({ "line": result.line, "memoryHash": result.hash }))
}

fn memory_forget(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = require_bot_session(state, params)?;
    let home = HomePaths::new(&state.data_dir, &session_id);
    let line = text_param(params, "line")?;
    let result = memory::forget_line(&home, line).map_err(refused)?;
    log_write("bot_home.memory.forget", &session_id, result.removed);
    Ok(json!({ "removed": result.removed, "memoryHash": result.hash }))
}

fn memory_replace(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = require_bot_session(state, params)?;
    let home = HomePaths::new(&state.data_dir, &session_id);
    let text = text_param(params, "text")?;
    let expected_hash = optional_text_param(params, "expectedHash")?;
    let written = memory::replace(&home, text, expected_hash).map_err(refused)?;
    log_write("bot_home.memory.replace", &session_id, written);
    Ok(json!({ "memoryHash": files::sha256_hex(text) }))
}

fn topic_read(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = require_bot_session(state, params)?;
    let home = HomePaths::new(&state.data_dir, &session_id);
    let file = topic_file(params, "name")?;
    let text = files::read_optional(&home.path(&file)).map_err(internal_error)?;
    let Some(text) = text else {
        return Err(not_found(format!("{} does not exist", file.rel_path())));
    };
    Ok(json!({
        "name": file.file_name(),
        "text": text,
        "hash": files::sha256_hex(&text),
    }))
}

fn topic_write(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = require_bot_session(state, params)?;
    let home = HomePaths::new(&state.data_dir, &session_id);
    let file = topic_file(params, "name")?;
    let text = text_param(params, "text")?;
    let expected_hash = optional_text_param(params, "expectedHash")?;
    let written = memory::write_topic(&home, &file, text, expected_hash).map_err(refused)?;
    log_write("bot_home.topic.write", &session_id, written);
    Ok(json!({ "hash": files::sha256_hex(text) }))
}

fn history_list(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = require_bot_session(state, params)?;
    let home = HomePaths::new(&state.data_dir, &session_id);
    let snapshots = files::list_snapshots(&home).map_err(internal_error)?;
    Ok(json!({ "snapshots": snapshots }))
}

/// Put one snapshot back. The current content is snapshotted first, so an undo
/// is itself undoable and no click can destroy the only copy.
fn history_restore(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = require_bot_session(state, params)?;
    let home = HomePaths::new(&state.data_dir, &session_id);
    let snapshot_id = params
        .get("snapshotId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid_argument("snapshotId required"))?;
    let restored = files::restore_snapshot(&home, snapshot_id).map_err(|error| {
        let message = error.to_string();
        if message.starts_with("NOT_FOUND") || message.starts_with("INVALID_ARGUMENT") {
            refused(error)
        } else {
            internal_error(error)
        }
    })?;
    log_write("bot_home.history.restore", &session_id, restored.bytes);
    Ok(json!({
        "file": restored.file,
        "text": restored.text,
        "hash": files::sha256_hex(&restored.text),
    }))
}
