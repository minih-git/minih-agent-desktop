//! [INPUT]: one `rusqlite::Connection`, the item a question belongs to, and the
//!   `asks` a `set` call carried; `super::store` for the rows, `super::rules` for
//!   the answer's text bounds.
//! [OUTPUT]: `ask`, `answer`, `supersede_for`, `reset_to_working_if_clear` and
//!   `settled_questions` — the four facts that make a question and its answer one
//!   transaction.
//! [POS]: `bot_items`' question half. A question is its own row with its own
//!   notification, so a surface can count "what am I waiting on" without parsing
//!   a comment, and an answer can settle exactly one row instead of overwriting
//!   the item's prose.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::Result;

use super::rules::{Actor, Limits, Status};
use super::store::{self, Question};

/// Put one set of questions on an item, replacing the ones still unanswered.
///
/// Two facts move together and must stay together: the older questions become
/// superseded, and the notifications that pointed at them become read. A card
/// left clickable after its question was replaced answers a decision the bot has
/// stopped waiting for.
pub(crate) fn ask(
    conn: &rusqlite::Connection,
    item_id: &str,
    asks: &[super::rules::NewQuestion],
) -> Result<Vec<String>> {
    let replaced = store::supersede_open_questions(conn, item_id)?;
    for question_id in &replaced {
        crate::notifications::mark_read_by_request(
            conn,
            &crate::bot_items::notification_request_id(question_id),
        )?;
    }
    let mut ids = Vec::with_capacity(asks.len());
    for ask in asks {
        let id = store::insert_question(conn, item_id, &ask.ask, &ask.options, ask.recommended)?;
        // The inbox line: `prompt.ask` with `Items` as the tool and the question
        // as the request id, so the panel, the notification centre and the
        // sidebar badge all read one number. A bot session is always present —
        // the item belongs to one — so `insert_for_prompt` can name it.
        crate::notifications::insert_for_prompt_on(
            conn,
            "prompt.ask",
            &item_bot_session(conn, item_id)?,
            &crate::bot_items::notification_request_id(&id),
            Some("Items"),
            None,
        )?;
        ids.push(id);
    }
    Ok(ids)
}

fn item_bot_session(conn: &rusqlite::Connection, item_id: &str) -> Result<String> {
    Ok(conn.query_row(
        "SELECT bot_session_id FROM bot_items WHERE id = ?1",
        rusqlite::params![item_id],
        |row| row.get(0),
    )?)
}

/// Record the person's answer to one question.
///
/// Three writes in one transaction, and each is the reason this is a function
/// rather than three calls at the entry point: the `answer` event is owed to the
/// bot, the question stops being open, and its inbox line becomes read. Then the
/// item may leave `needs_you` — see [`reset_to_working_if_clear`].
pub(crate) fn answer(
    conn: &rusqlite::Connection,
    question: &Question,
    text: &str,
    option_index: Option<usize>,
) -> Result<i64> {
    let text = super::rules::require_text(text, Limits::COMMENT_CHARS, "answer")?;
    super::rules::require_no_credential(&text)?;
    if question.superseded {
        return Err(anyhow::anyhow!(
            "CONFLICT: this question was replaced by a newer one"
        ));
    }
    if question.answered_at.is_some() {
        return Err(anyhow::anyhow!(
            "CONFLICT: this question was already answered"
        ));
    }
    if let Some(index) = option_index {
        if index >= question.options.len() {
            return Err(anyhow::anyhow!(
                "INVALID_ARGUMENT: optionIndex names no option"
            ));
        }
    }
    let event_id = store::answer_question(conn, question, &text, option_index)?;
    crate::notifications::mark_read_by_request(
        conn,
        &crate::bot_items::notification_request_id(&question.id),
    )?;
    Ok(event_id)
}

/// Leave `needs_you` once nothing is being asked any more.
///
/// Only `needs_you` moves, and only to `working`: the state existed because of
/// the question, so its answer ends it. Any other status is somebody's explicit
/// choice and is left alone. Returns the status the item holds afterwards.
pub(crate) fn reset_to_working_if_clear(
    conn: &rusqlite::Connection,
    item: &store::Item,
) -> Result<Option<String>> {
    if item.status != Status::NeedsYou.as_str() {
        return Ok(None);
    }
    if !store::open_questions(conn, &item.id)?.is_empty() {
        return Ok(None);
    }
    store::apply_status(conn, &item.id, Status::Working, None)?;
    store::write_event(
        conn,
        &item.id,
        "status",
        Actor::Host,
        &serde_json::json!({ "from": "needs_you", "to": "working", "reason": "answered" }),
        None,
        None,
    )?;
    Ok(Some(Status::Working.as_str().to_string()))
}

/// The questions one item answered, newest answer first, for the timeline's
/// answer lines to carry their own words.
pub(crate) fn settled_questions(
    conn: &rusqlite::Connection,
    item_id: &str,
) -> Result<Vec<Question>> {
    Ok(store::questions_of(conn, item_id)?
        .into_iter()
        .filter(|question| question.answered_at.is_some())
        .collect())
}
