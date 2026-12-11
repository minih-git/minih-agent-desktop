//! [INPUT]: `crate::bot_home`'s own operations — the same functions `botHome.*`
//!   answers with — plus the calling session's role, so only a bot may touch a
//!   home.
//! [OUTPUT]: `recognizes`, `BOT_HOME_TOOL_NAMES`, `execute`, `risk_for`.
//! [POS]: the tool half of the bot home (ADR bot-home-items-waits §3). A model
//!   calls `BotSoul` / `BotMemory`; the host resolves the calling session's home
//!   from the session id, never from an argument, so a tool call cannot name
//!   another bot's folder.
//!
//!   Every rule lives in `bot_home` and is reached through the same function the
//!   RPC surface calls: `soul::replace_checked` with `by_owner: false`,
//!   `memory::add_line`, `memory::forget_line`, `memory::topic_file`,
//!   `memory::write_topic`. This module therefore holds only the tool-shaped
//!   argument reading and the result it hands back — a second copy of a rule here
//!   would be a second set of rules.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::Result;
use serde_json::{json, Value};

use crate::bot_home::{files, memory, soul, HomeFile, HomePaths, MAX_MEMORY_LINES};
use crate::rpc::{host_error, AppState, JsonRpcError};
use crate::sessions;
use crate::tools::{ToolsExecuteParams, ToolsExecuteResult};

#[cfg(test)]
#[path = "bot_home_tools_tests.rs"]
mod tests;

pub(crate) const BOT_SOUL: &str = "BotSoul";
pub(crate) const BOT_MEMORY: &str = "BotMemory";

/// The two tools, in the order a definition lists them.
pub(crate) const BOT_HOME_TOOL_NAMES: [&str; 2] = [BOT_SOUL, BOT_MEMORY];

pub(crate) fn recognizes(name: &str) -> bool {
    name == BOT_SOUL || name == BOT_MEMORY
}

/// Whether one call needs a person to look at it.
///
/// **Reading** is a low-risk read, like every other inspection tool. **Writing**
/// is also low risk, and deliberately so: the write changes nothing outside the
/// bot's own folder, and the host already enforces the rules a person would be
/// asked about — the `## Never` section is untouchable, credential-shaped text is
/// refused, every bound is applied, and each write leaves a snapshot the memory
/// tab can undo. A card per greeting would teach the person to click through the
/// one card that matters, so the approval path is reserved for tools that change
/// something a bot does not own.
///
/// The name check is what keeps that narrowing local: this answer applies to the
/// two bot home tools and to nothing else, so no other tool's registered risk is
/// lowered by this module being loaded.
pub(crate) fn risk_for(tool_name: &str) -> Option<crate::permissions::Risk> {
    recognizes(tool_name).then_some(crate::permissions::Risk::Low)
}

/// The permission mode a Home Chat call actually runs under.
///
/// `Bash` is the one tool whose mode is not the session's: shell access here is
/// the owner's grant to their own machine, and the point of the switch is that
/// every command is visible. A bot whose profile says `auto` would otherwise run
/// anything silently, which is wider than the person who flipped the switch
/// meant. The narrowing is `ask`, so it can only ever add an approval, never
/// remove one; every other tool keeps the session's own mode untouched.
///
/// The reader answers `None` for a session that does not exist, which the caller
/// treats as "not a bot" and leaves alone: an unknown session is refused further
/// down by the arm that resolves it, not by a permission guess.
pub(crate) fn effective_mode_for(
    db: &crate::db::Database,
    session_id: &str,
    tool_name: &str,
    session_mode: &str,
) -> Result<String> {
    if tool_name != "Bash" {
        return Ok(session_mode.to_string());
    }
    if sessions::session_role(db, session_id)?.as_deref() == Some("bot") {
        return Ok("ask".to_string());
    }
    Ok(session_mode.to_string())
}

fn session_home(state: &AppState, session_id: &str) -> Result<HomePaths, JsonRpcError> {
    let role = sessions::session_role(&state.db, session_id)
        .map_err(|error| host_error("INTERNAL", error.to_string()))?;
    if role.as_deref() != Some("bot") {
        return Err(host_error(
            "TOOL_DENIED",
            "only a bot has a home folder; this session does not",
        ));
    }
    Ok(HomePaths::new(&state.data_dir, session_id))
}

fn arg<'a>(p: &'a ToolsExecuteParams, name: &str) -> Result<&'a str, JsonRpcError> {
    p.args
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| host_error("INVALID_ARGUMENT", format!("{name} is required")))
}

fn optional_arg<'a>(p: &'a ToolsExecuteParams, name: &str) -> Option<&'a str> {
    p.args.get(name).and_then(Value::as_str)
}

/// A refusal from a bot-home rule, keeping the code the model can act on:
/// `CONFLICT` means re-read and decide, never retry blind.
fn refusal(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    let code = message.split(':').next().unwrap_or("INTERNAL").trim();
    match code {
        "MEMORY_CREDENTIAL_DETECTED" => host_error(
            "MEMORY_CREDENTIAL_DETECTED",
            "the text looks like a credential; it was not saved",
        ),
        "INVALID_ARGUMENT" | "NOT_FOUND" | "CONFLICT" => host_error(code, &message),
        _ => host_error("INTERNAL", message),
    }
}

/// Execute one call, in the same result shape every built-in tool answers with,
/// so the dispatcher arm keeps one type and the model reads one format.
pub(crate) fn execute(state: &AppState, p: &ToolsExecuteParams) -> ToolsExecuteResult {
    let started = std::time::Instant::now();
    let (ok, content, error_code) = match execute_inner(state, p) {
        Ok(content) => (true, content, None),
        Err(error) => {
            let code = error
                .data
                .as_ref()
                .and_then(|data| data["errorCode"].as_str())
                .unwrap_or("INTERNAL")
                .to_string();
            // The code travels beside the message so a model can tell "re-read
            // and decide" (`CONFLICT`) from "you may not do this" (`TOOL_DENIED`).
            (
                false,
                json!({ "error": error.message, "code": code }),
                Some(code),
            )
        }
    };
    ToolsExecuteResult {
        tool_call_id: p.tool_call_id.clone(),
        ok,
        is_error: (!ok).then_some(true),
        content,
        duration_ms: started.elapsed().as_millis() as u64,
        denied: (!ok && error_code.as_deref() == Some("TOOL_DENIED")).then_some(true),
        error_code,
        command_shell_id: None,
    }
}

fn execute_inner(state: &AppState, p: &ToolsExecuteParams) -> Result<Value, JsonRpcError> {
    let home = session_home(state, &p.session_id)?;
    match p.tool_name.as_str() {
        BOT_SOUL => execute_soul(&home, p),
        BOT_MEMORY => execute_memory(&home, p),
        other => Err(host_error(
            "INVALID_ARGUMENT",
            format!("unknown bot home tool {other}"),
        )),
    }
}

fn log_write(code: &str, session_id: &str, bytes: usize) {
    tracing::info!(code, bot_session_id = session_id, bytes, "bot home write");
}

fn execute_soul(home: &HomePaths, p: &ToolsExecuteParams) -> Result<Value, JsonRpcError> {
    match arg(p, "action")? {
        "read" => {
            let text = files::read_optional(&home.path(&HomeFile::Soul))
                .map_err(refusal)?
                .unwrap_or_default();
            Ok(json!({
                "action": "read",
                "text": text,
                "hash": files::sha256_hex(&text),
            }))
        }
        "replace" => {
            // A tool call never sets `by_owner`: the `## Never` section is the
            // owner's floor, and this is the path a model reaches.
            let hash = arg(p, "expectedHash")?;
            let bytes =
                soul::replace_checked(home, arg(p, "text")?, hash, false).map_err(refusal)?;
            log_write("bot_home.soul.replace", &p.session_id, bytes as usize);
            Ok(json!({
                "action": "replace",
                "hash": files::sha256_hex(arg(p, "text")?),
                "bytes": bytes,
            }))
        }
        other => Err(host_error(
            "INVALID_ARGUMENT",
            format!("BotSoul action must be read or replace, not {other}"),
        )),
    }
}

fn execute_memory(home: &HomePaths, p: &ToolsExecuteParams) -> Result<Value, JsonRpcError> {
    match arg(p, "action")? {
        "view" => {
            let text = files::read_optional(&home.path(&HomeFile::Memory))
                .map_err(refusal)?
                .unwrap_or_default();
            Ok(json!({
                "action": "view",
                "text": text,
                "lines": files::line_count(&text),
                "limit": MAX_MEMORY_LINES,
                "hash": files::sha256_hex(&text),
                "topics": files::list_topics(home).map_err(refusal)?,
            }))
        }
        "add" => {
            let outcome = memory::add_line(home, arg(p, "line")?).map_err(refusal)?;
            log_write("bot_home.memory.add", &p.session_id, 1);
            Ok(json!({
                "action": "add",
                "line": outcome.line,
                "hash": outcome.hash,
            }))
        }
        "forget" => {
            let outcome = memory::forget_line(home, arg(p, "line")?).map_err(refusal)?;
            log_write("bot_home.memory.forget", &p.session_id, outcome.removed);
            Ok(json!({
                "action": "forget",
                "removed": outcome.removed,
                "hash": outcome.hash,
            }))
        }
        "topicRead" => {
            let file = memory::topic_file(arg(p, "name")?).map_err(refusal)?;
            let text = files::read_optional(&home.path(&file))
                .map_err(refusal)?
                .ok_or_else(|| {
                    host_error("NOT_FOUND", format!("{} does not exist", file.rel_path()))
                })?;
            Ok(json!({
                "action": "topicRead",
                "name": file.file_name(),
                "text": text,
                "hash": files::sha256_hex(&text),
            }))
        }
        "topicWrite" => {
            let name = arg(p, "name")?;
            let text = arg(p, "text")?;
            let bytes = memory::write_topic(home, name, text, optional_arg(p, "expectedHash"))
                .map_err(refusal)?;
            log_write("bot_home.topic.write", &p.session_id, bytes as usize);
            Ok(json!({
                "action": "topicWrite",
                "name": name,
                "hash": files::sha256_hex(text),
            }))
        }
        other => Err(host_error(
            "INVALID_ARGUMENT",
            format!(
                "BotMemory action must be view, add, forget, topicRead or topicWrite, not {other}"
            ),
        )),
    }
}
