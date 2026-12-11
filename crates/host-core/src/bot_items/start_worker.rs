//! [INPUT]: `crate::state::AppState` for the database and the bot a call names;
//!   `crate::tasks::create_in` for the task and its session; `store` and
//!   `rules` for the item's rows and its status rule.
//! [OUTPUT]: `start_worker` — one transaction that validates the item's
//!   ownership, resolves the dispatch's permission, creates the worker's task and
//!   session, links it, moves the item and records the event.
//! [POS]: `bot_items`' dispatch path (ADR bot-home-items-waits §7). It is a host
//!   method rather than a Main procedure because the permission ceiling has to be
//!   computed where the bot's own mode and the task session are both readable:
//!   Main used to compute it from a map nothing filled, and `task.create` wrote
//!   `permission_mode: None`, so a worker fell back to the bot's own mode — which
//!   could be `auto`. The ceiling is now a value this function writes, not a
//!   value a caller promises.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::Result;
use serde_json::{json, Value};

use rusqlite::OptionalExtension;

use super::rules::{Actor, Status};
use super::{internal, number_param, refused, require_bot, store};
use crate::rpc::params::{optional_str, required_str};
use crate::rpc::{not_found, AppState, JsonRpcError};
use crate::tasks::{create_in, CreateRequest};

/// The widest mode a dispatch may run at, whatever it asked for.
///
/// A worker opened by a bot is never `auto`: the person never saw the request
/// that produced it, so nothing in it may run unattended. This is the ceiling the
/// whole path exists to enforce, and it is written into the task session rather
/// than checked at dispatch time, because a session created wider is already too
/// wide to correct.
const DISPATCH_CEILING: &str = "accept-edits";

/// `botItems.startWorker`: dispatch one item's work to a worker, atomically.
///
/// `definitions` is the list of role names Main can currently resolve. Main is
/// the only reader of the subagent documents (they are files in the project and
/// the user's settings), so the host cannot look a name up itself; it validates
/// the name against what Main says exists and refuses anything else. The limit is
/// stated rather than hidden: a name that existed when Main read the list and was
/// deleted a moment later resolves at launch time to the bot's own definition
/// instead of failing the turn (`bot-persona::resolveTaskPersona`).
pub(crate) fn start_worker(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let number = number_param(params)?;
    let project_path = required_str(params, "projectPath")?;
    let title = required_str(params, "title")?;
    let spec = required_str(params, "spec")?;
    let definition = optional_str(params, "definition")?;
    let requested = optional_str(params, "permission")?;
    if let Some(name) = definition {
        let exists = params
            .get("definitions")
            .and_then(Value::as_array)
            .is_some_and(|names| names.iter().any(|value| value.as_str() == Some(name)));
        if !exists {
            return Err(not_found(format!(
                "no role is named {name}: dispatch without a definition, or name one that exists"
            )));
        }
    }

    let tx = state
        .db
        .conn()
        .unchecked_transaction()
        .map_err(|error| crate::rpc::host_error("INTERNAL", error.to_string()))?;

    // Who typed the words that produced this turn, read from the host's own
    // record. A host-started turn (item mail, the greeting, a wake-up) pins the
    // dispatch to `ask`. A turn row with no origin, or a bot session with no
    // running turn, is read as `host`: a missing fact must narrow the dispatch,
    // never widen it.
    let origin = running_turn_origin(&tx, &bot)?;
    let item = store::get_by_number(&tx, &bot, number)
        .map_err(internal)?
        .ok_or_else(|| not_found(format!("no item {number} on this bot")))?;
    let status = super::stored_status(&item)?;
    if status == Status::Done || status == Status::Canceled {
        return Err(crate::rpc::host_error(
            "ITEM_CLOSED",
            format!("item {number} is already {}", status.as_str()),
        ));
    }
    let bot_mode: String = tx
        .query_row(
            "SELECT COALESCE(permission_mode, 'ask') FROM sessions WHERE id = ?1",
            rusqlite::params![bot],
            |row| row.get(0),
        )
        .map_err(|error| internal(error.into()))?;
    let permission = dispatch_permission(requested, &bot_mode, origin);

    let created = create_in(
        &state.db,
        &tx,
        CreateRequest {
            employee_session_id: &bot,
            title,
            // A dispatch is a task under the bot; `direct` is what the board
            // already records for work the bot started itself.
            origin: "direct",
            project_path: Some(project_path.to_owned()),
            branch: None,
            source_utterance: Some(spec.to_owned()),
            delivery_id: None,
            // The computed mode, never the caller's. This is the line the ceiling
            // depends on: `spawn_session` falls back to the parent's mode when it
            // is absent, and the parent may be `auto`.
            permission_mode: Some(permission.as_str()),
            relay_parent_task_id: None,
            relay_state: None,
            item_id: Some(&item.id),
            worker_definition: definition,
        },
    )
    .map_err(|error| match error.to_string().split(':').next() {
        Some("INVALID_ARGUMENT") | Some("LIMIT_EXCEEDED") | Some("NOT_FOUND") => refused(error),
        _ => internal(error),
    })?;

    store::add_link(&tx, &item.id, "task", &created.id).map_err(internal)?;
    store::apply_status(&tx, &item.id, Status::Working, None).map_err(internal)?;
    store::write_event(
        &tx,
        &item.id,
        "link",
        Actor::Host,
        &json!({
            "kind": "task",
            "reference": created.id,
            "taskTitle": created.title,
            "taskSessionId": created.session_id,
            "permissionMode": permission,
            "workerDefinition": definition,
        }),
        None,
        None,
    )
    .map_err(internal)?;
    store::touch(&tx, &item.id).map_err(internal)?;
    tx.commit()
        .map_err(|error| crate::rpc::host_error("INTERNAL", error.to_string()))?;

    Ok(json!({
        "task": created,
        "permissionMode": permission,
        // One item read after the write, so a caller that draws the row does not
        // have to ask again for a version it already paid for.
        "item": store::get_by_number(state.db.conn(), &bot, number)
            .map_err(internal)
            .and_then(|row| match row {
                Some(row) => store::summarise(state.db.conn(), row).map_err(internal),
                None => Err(crate::rpc::host_error("INTERNAL", "the item vanished")),
            })?,
    }))
}

/// The origin recorded for the bot session's running turn (ADR
/// bot-home-items-waits §7).
///
/// `turns.origin` is the host's own fact, written by the one route that opens a
/// turn. Reading it here is what makes the ceiling independent of what a caller
/// claims: a tool call carries the durable turn id, and that row is what this
/// looks up. A bot session with no running turn, or a row written before v48
/// (NULL), answers `host` — the narrow side.
fn running_turn_origin(
    tx: &rusqlite::Transaction<'_>,
    bot_session_id: &str,
) -> Result<&'static str, JsonRpcError> {
    let origin: Option<Option<String>> = tx
        .query_row(
            "SELECT origin FROM turns WHERE session_id = ?1 AND status = 'running'",
            rusqlite::params![bot_session_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| internal(error.into()))?;
    Ok(match origin {
        Some(Some(found)) if found == "owner" => "owner",
        _ => "host",
    })
}

/// The mode a dispatched worker runs at.
///
/// Two ceilings, and the stricter wins: what the model asked for, and what the
/// bot itself holds; then `accept-edits` whatever they were. A host-started turn
/// is pinned to `ask` no matter what either says, because the person did not type
/// the words that produced the dispatch and so approved nothing in it.
///
/// An unrecognized request is treated as `ask` rather than as absent: a typo in a
/// permission name must narrow the dispatch, never leave it at the bot's mode.
pub(crate) fn dispatch_permission(requested: Option<&str>, bot_mode: &str, origin: &str) -> String {
    const ORDER: [&str; 3] = ["ask", "accept-edits", "auto"];
    fn rank(mode: &str) -> usize {
        ORDER.iter().position(|known| *known == mode).unwrap_or(0)
    }
    if origin == "host" {
        return "ask".to_string();
    }
    let wanted = match requested {
        Some(mode) => rank(mode),
        None => ORDER.len(),
    };
    let own = rank(bot_mode);
    let ceiling = rank(DISPATCH_CEILING);
    ORDER[wanted.min(own).min(ceiling)].to_string()
}
