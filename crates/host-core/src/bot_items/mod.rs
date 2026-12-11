//! [INPUT]: `crate::state::AppState` for the database and the bot session a call
//!   names; `store` for every row, `rules` for every decision, `questions` for a
//!   question and its answer, `mail` for the delivery composition, and the three
//!   files beside this one for the writes and views that are their own subject.
//! [OUTPUT]: `handle` (the `botItems.*` RPC surface), `notification_request_id`,
//!   and `is_renderer_only` — the one method a model may not reach.
//! [POS]: host-core's item ledger: the promises a bot makes. `tasks` stayed a
//!   work record and gained `item_id`, so an item is the delivery or the
//!   decision and a task is one attempt at it. Every rule is enforced here and
//!   in `rules`, never in a prompt, because the model reaches this surface
//!   through the `Items` tool and the person reaches it through IPC.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

pub(crate) mod detail;
pub(crate) mod hooks;
pub(crate) mod mail;
pub(crate) mod needs_you;
pub(crate) mod questions;
pub(crate) mod rules;
pub(crate) mod set;
pub(crate) mod start_worker;
pub(crate) mod store;

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

use serde_json::{json, Value};

use crate::rpc::params::{optional_str, required_str};
use crate::rpc::{conflict, host_error, invalid_argument, not_found, AppState, JsonRpcError};
use crate::sessions;
use rules::{Actor, Limits, LinkKind, Status};

/// The `request_id` of a question's inbox line.
///
/// The kind stays `prompt.ask` — the schema's CHECK would need a table rebuild to
/// learn a fourth one, and a rebuild of the notifications table is not worth an
/// Item question — so the request id is what says which surface it came from.
pub(crate) fn notification_request_id(question_id: &str) -> String {
    format!("item-question:{question_id}")
}

/// The bot session a `botItems.*` call names, or the refusal it earns.
fn require_bot(state: &AppState, params: &Value) -> Result<String, JsonRpcError> {
    let session_id = params
        .get("botSessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid_argument("botSessionId required"))?;
    require_bot_id(state, session_id)
}

pub(crate) fn require_bot_id(state: &AppState, session_id: &str) -> Result<String, JsonRpcError> {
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

fn number_param(params: &Value) -> Result<i64, JsonRpcError> {
    params
        .get("number")
        .and_then(Value::as_i64)
        .filter(|number| *number >= 1)
        .ok_or_else(|| invalid_argument("number must be a positive integer"))
}

/// One refusal from the rules layer, keeping the code the caller can act on.
fn refused(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    let code = message
        .split(':')
        .next()
        .unwrap_or("INTERNAL")
        .trim()
        .to_owned();
    match code.as_str() {
        "INVALID_ARGUMENT" => invalid_argument(message),
        "NOT_FOUND" => not_found(message),
        "CONFLICT" => conflict(message),
        "ITEM_HAS_LIVE_WORK" | "ITEM_CLOSED" => host_error(&code, message),
        "MEMORY_CREDENTIAL_DETECTED" => host_error(
            "MEMORY_CREDENTIAL_DETECTED",
            "the text looks like a credential; it was not saved",
        ),
        "LIMIT_EXCEEDED" => host_error("LIMIT_EXCEEDED", message),
        _ => host_error("INTERNAL", message),
    }
}

fn internal(error: anyhow::Error) -> JsonRpcError {
    host_error("INTERNAL", error.to_string())
}

/// The `botItems.*` surface.
pub(crate) fn handle(
    state: &AppState,
    method: &str,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "botItems.list" => list(state, params),
        "botItems.get" => get(state, params),
        "botItems.add" => add(state, params),
        "botItems.set" => set::set(state, params),
        "botItems.comment" => comment(state, params),
        "botItems.answer" => set::answer(state, params),
        "botItems.link" => link(state, params),
        "botItems.close" => set::close(state, params),
        "botItems.mail.owed" => mail_owed(state, params),
        "botItems.mail.sent" => mail_sent(state, params),
        "botItems.needsYou" => needs_you::view(state, params),
        // The dispatch half: one transaction that validates the item, computes the
        // worker's permission from the bot's own mode and this turn's origin, and
        // creates the task at that computed mode. A failure leaves neither an
        // orphan task nor an orphan link.
        "botItems.startWorker" => start_worker::start_worker(state, params),
        _ => Err(host_error(
            "METHOD_NOT_FOUND",
            format!("unknown method {method}"),
        )),
    }
}

fn list(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let include_closed = params
        .get("includeClosed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let after = params.get("cursor").and_then(Value::as_i64);
    let conn = state.db.conn();
    let items = store::ordered_page(&conn, &bot, include_closed, after).map_err(internal)?;
    let cursor = items.last().map(|item| item.number);
    let mut rows = Vec::with_capacity(items.len());
    for item in items {
        rows.push(store::summarise(&conn, item).map_err(internal)?);
    }
    Ok(json!({ "items": rows, "cursor": cursor }))
}

fn get(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let number = number_param(params)?;
    let conn = state.db.conn();
    let item = store::get_by_number(&conn, &bot, number)
        .map_err(internal)?
        .ok_or_else(|| not_found(format!("no item {number} on this bot")))?;
    detail::detail_of(&conn, &item).map_err(internal)
}

fn add(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let title = rules::require_text(required_str(params, "title")?, Limits::TITLE_CHARS, "title")
        .map_err(refused)?;
    rules::require_no_credential(&title).map_err(refused)?;
    // An absent description and an empty one mean the same thing here: there is
    // nothing to store, so the field stays NULL rather than becoming "".
    let description = match optional_str(params, "description")? {
        Some(text) => rules::clean_text(text, Limits::DESCRIPTION_CHARS).map_err(refused)?,
        None => None,
    };
    let done_means = match optional_str(params, "doneMeans")? {
        Some(text) => rules::clean_text(text, Limits::DONE_MEANS_CHARS).map_err(refused)?,
        None => None,
    };
    for text in [description.as_deref(), done_means.as_deref()]
        .into_iter()
        .flatten()
    {
        rules::require_no_credential(text).map_err(refused)?;
    }
    let origin = optional_str(params, "originSessionId")?
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let conn = state.db.conn();
    let item = store::insert_item(
        &conn,
        &bot,
        origin,
        &title,
        description.as_deref(),
        done_means.as_deref(),
    )
    .map_err(internal)?;
    Ok(json!({ "item": item }))
}

fn comment(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let number = number_param(params)?;
    let text = rules::require_text(required_str(params, "text")?, Limits::COMMENT_CHARS, "text")
        .map_err(refused)?;
    rules::require_no_credential(&text).map_err(refused)?;
    // The host trusts the calling surface for this field, and says so rather than
    // implying more: whatever `actor` the route forwards is what gets written.
    // The route itself is what makes that safe — the `Items` tool never forwards
    // an `actor`, so a model that puts `actor: "person"` in its arguments still
    // writes `bot` (pinned by `bot-items-tools.test.mjs`), and the only caller
    // that sends `person` is the renderer's IPC handler, which is the person.
    let actor = params
        .get("actor")
        .and_then(Value::as_str)
        .and_then(Actor::parse)
        .unwrap_or(Actor::Bot);
    let conn = state.db.conn();
    let item = store::get_by_number(&conn, &bot, number)
        .map_err(internal)?
        .ok_or_else(|| not_found(format!("no item {number} on this bot")))?;
    let event = store::write_event(
        &conn,
        &item.id,
        "comment",
        actor,
        &json!({ "text": text }),
        // A person's comment wakes the bot, whoever reads the timeline. A bot's
        // own comment is already in its transcript.
        (actor == Actor::Person).then_some("owed"),
        None,
    )
    .map_err(internal)?;
    store::touch(&conn, &item.id).map_err(internal)?;
    Ok(json!({ "eventId": event }))
}

fn link(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let bot = require_bot(state, params)?;
    let number = number_param(params)?;
    let kind = LinkKind::parse(required_str(params, "kind")?)
        .ok_or_else(|| invalid_argument("kind must be task, pr or url"))?;
    if kind == LinkKind::Task {
        return Err(invalid_argument(
            "a task link is written by the dispatch that starts the worker, not by hand",
        ));
    }
    let reference =
        rules::require_text(required_str(params, "ref")?, 2_048, "ref").map_err(refused)?;
    // A link the panel opens is a URL, so a bare path would be a row that does
    // nothing when clicked.
    if !reference.starts_with("http") {
        return Err(invalid_argument("a link must be a full URL"));
    }
    rules::require_no_credential(&reference).map_err(refused)?;
    let conn = state.db.conn();
    let item = store::get_by_number(&conn, &bot, number)
        .map_err(internal)?
        .ok_or_else(|| not_found(format!("no item {number} on this bot")))?;
    let added = store::add_link(&conn, &item.id, kind.as_str(), &reference).map_err(internal)?;
    if added {
        store::write_event(
            &conn,
            &item.id,
            "link",
            Actor::Bot,
            &json!({ "kind": kind.as_str(), "reference": reference }),
            None,
            None,
        )
        .map_err(internal)?;
        store::touch(&conn, &item.id).map_err(internal)?;
    }
    let links = store::links_of(&conn, &item.id).map_err(internal)?;
    Ok(json!({ "added": added, "links": links }))
}

fn mail_owed(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let limit = params
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(200)
        .clamp(1, 500) as usize;
    let conn = state.db.conn();
    let events = store::owed_events(&conn, limit).map_err(internal)?;
    let batches = mail::compose(&events);
    Ok(json!({ "batches": batches }))
}

fn mail_sent(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let ids: Vec<i64> = params
        .get("eventIds")
        .and_then(Value::as_array)
        .map(|values| values.iter().filter_map(Value::as_i64).collect())
        .ok_or_else(|| invalid_argument("eventIds must be an array"))?;
    let conn = state.db.conn();
    let settled = store::mark_sent(&conn, &ids).map_err(internal)?;
    Ok(json!({ "settled": settled }))
}

/// The status a stored row holds, as the enum, or the host's own failure.
pub(crate) fn stored_status(item: &store::Item) -> Result<Status, JsonRpcError> {
    Status::parse(&item.status)
        .ok_or_else(|| host_error("INTERNAL", "stored item status is not one of the six"))
}
