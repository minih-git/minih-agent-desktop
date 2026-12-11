//! [INPUT]: the `botWaits.create` parameters, the clock, and the two item
//!   helpers that say whether a named item exists and is still open.
//! [OUTPUT]: `read_create` (the normalized row values), `parse_on` (the one
//!   event shape this release accepts), and the bounds as constants.
//! [POS]: `bot_waits`' rule layer: every bound a caller can trip lives here, so
//!   the RPC surface stays a thin translation and a test can state a rule once.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::{anyhow, Result};
use serde_json::{json, Value};

use crate::bot_items::rules::{clean_text, require_no_credential, Actor};

/// How many waits one bot may hold armed at once.
///
/// A wait is a promise, and a bot that has made fifty has not narrowed its
/// attention — it has stopped writing them down and started polling, which is
/// the behaviour the whole slice exists to replace.
pub(crate) const MAX_ARMED_PER_BOT: i64 = 50;

/// An event-only wait expires after this long, so every wait has a moment it is
/// due: silence is not a reason to stay armed forever.
pub(crate) const DEFAULT_LIFETIME_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// A deadline closer than this is a timer, not a wait.
pub(crate) const MIN_LEAD_MS: i64 = 60 * 1000;

/// A deadline further out than this is a yearly reminder, not a wait.
pub(crate) const MAX_LEAD_MS: i64 = 90 * 24 * 60 * 60 * 1000;

/// How long an item may sit in `waiting` with nothing watching it before the
/// host calls the bot back.
pub(crate) const CHECK_BACK_AFTER_MS: i64 = 3 * 24 * 60 * 60 * 1000;

/// The stages a wait may name. The same three an item's timeline announces.
pub(crate) const STAGES: [&str; 3] = ["person/accept", "failed", "blocked"];

/// The row `botWaits.create` writes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NewWait {
    pub title: String,
    pub prompt: String,
    /// The normalized event filter, or `None` for a plain timed reminder.
    pub on_json: Option<String>,
    /// The deadline in milliseconds, or `None` for an event-only wait.
    pub by_at: Option<i64>,
    /// `by_at`, or creation plus [`DEFAULT_LIFETIME_MS`].
    pub expires_at: i64,
    /// The item this wait watches, when it names one.
    pub item_id: Option<String>,
}

/// Validate one `botWaits.create` and return the row values it earns.
pub(crate) fn read_create(params: &Value, now: i64) -> Result<NewWait> {
    let title = super::require_text_param(params, "title", 120)?;
    let prompt = super::require_text_param(params, "prompt", 2000)?;
    require_no_credential(&title)?;
    require_no_credential(&prompt)?;
    let on_json = params
        .get("on")
        .filter(|value| !value.is_null())
        .map(parse_on)
        .transpose()?;
    let by_at = params
        .get("by")
        .filter(|value| !value.is_null())
        .map(|value| parse_by(value, now))
        .transpose()?;
    if on_json.is_none() && by_at.is_none() {
        return Err(anyhow!(
            "INVALID_ARGUMENT: a wait needs an event (`on`) or a deadline (`by`)"
        ));
    }
    let expires_at = by_at.unwrap_or(now + DEFAULT_LIFETIME_MS);
    Ok(NewWait {
        title,
        prompt,
        on_json,
        by_at,
        expires_at,
        item_id: None,
    })
}

/// The one event shape this release accepts, normalized to JSON text.
///
/// `{"taskStage": {"taskId": ..., "stages": [...]}}` is the whole of v2. The
/// `signal` shape is reserved for the release that has event sources; answering
/// `UNSUPPORTED` says "this build cannot do that yet" rather than "that is not
/// a wait", which is what a model needs to hear to stop trying.
pub(crate) fn parse_on(value: &Value) -> Result<String> {
    let object = value
        .as_object()
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: on must be an object"))?;
    if object.len() != 1 {
        return Err(anyhow!(
            "INVALID_ARGUMENT: on names exactly one kind of event"
        ));
    }
    if object.contains_key("signal") {
        return Err(anyhow!(
            "UNSUPPORTED: signal waits arrive in v2.1; use taskStage or a deadline"
        ));
    }
    let stage = object
        .get("taskStage")
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: on must be {{\"taskStage\": ...}}"))?;
    let stage = stage
        .as_object()
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: on.taskStage must be an object"))?;
    let task_id = stage
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty() && id.chars().count() <= 256)
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: on.taskStage.taskId is required"))?;
    let stages = stage
        .get("stages")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: on.taskStage.stages is required"))?;
    if stages.is_empty() {
        return Err(anyhow!(
            "INVALID_ARGUMENT: on.taskStage.stages names at least one stage"
        ));
    }
    let mut normalized = Vec::with_capacity(stages.len());
    for stage in stages {
        let named = stage
            .as_str()
            .filter(|name| STAGES.contains(name))
            .ok_or_else(|| anyhow!("INVALID_ARGUMENT: a stage is one of {}", STAGES.join(", ")))?;
        if !normalized.contains(&named) {
            normalized.push(named);
        }
    }
    Ok(json!({ "taskStage": { "taskId": task_id, "stages": normalized } }).to_string())
}

/// The deadline, as milliseconds since the epoch.
fn parse_by(value: &Value, now: i64) -> Result<i64> {
    let at = match value {
        Value::Number(number) => number
            .as_i64()
            .ok_or_else(|| anyhow!("INVALID_ARGUMENT: by must be a time"))?,
        Value::String(text) => chrono::DateTime::parse_from_rfc3339(text.trim())
            .map_err(|_| {
                anyhow!("INVALID_ARGUMENT: by must be an ISO-8601 time with an offset, e.g. 2026-12-12T15:00:00+08:00")
            })?
            .timestamp_millis(),
        _ => return Err(anyhow!("INVALID_ARGUMENT: by must be a time")),
    };
    if at < now + MIN_LEAD_MS {
        return Err(anyhow!(
            "INVALID_ARGUMENT: by must be at least a minute from now"
        ));
    }
    if at > now + MAX_LEAD_MS {
        return Err(anyhow!("INVALID_ARGUMENT: by must be within 90 days"));
    }
    Ok(at)
}

/// The stages one stored `on_json` names, if it names any.
pub(crate) fn stages_of(on_json: &str) -> Option<(String, Vec<String>)> {
    let value: Value = serde_json::from_str(on_json).ok()?;
    let stage = value.get("taskStage")?;
    let task_id = stage.get("taskId")?.as_str()?.to_owned();
    let stages = stage
        .get("stages")?
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    Some((task_id, stages))
}

/// Trim a required, non-empty, bounded text.
pub(crate) fn text(text: &str, limit: usize, field: &str) -> Result<String> {
    clean_text(text, limit)?.ok_or_else(|| anyhow!("INVALID_ARGUMENT: {field} required"))
}

/// Which actor a `check_back` event is written as.
pub(crate) const CHECK_BACK_ACTOR: Actor = Actor::Host;

#[cfg(test)]
mod tests {
    use super::*;

    fn create(extra: Value) -> Result<NewWait> {
        let mut params = json!({ "title": "PR #336 CI", "prompt": "report the result" });
        for (key, value) in extra.as_object().unwrap() {
            params[key] = value.clone();
        }
        read_create(&params, 1_000_000)
    }

    #[test]
    fn a_wait_needs_an_event_or_a_deadline() {
        let refused = create(json!({})).unwrap_err().to_string();
        assert!(refused.contains("INVALID_ARGUMENT"), "{refused}");
    }

    #[test]
    fn an_event_only_wait_expires_in_a_week() {
        let wait =
            create(json!({ "on": { "taskStage": { "taskId": "t-1", "stages": ["failed"] } } }))
                .unwrap();
        assert_eq!(wait.expires_at, 1_000_000 + DEFAULT_LIFETIME_MS);
        assert_eq!(wait.by_at, None);
        // The shape is what matters, not the key order serde happens to keep.
        let stored: Value = serde_json::from_str(wait.on_json.as_deref().unwrap()).unwrap();
        assert_eq!(
            stored,
            json!({ "taskStage": { "taskId": "t-1", "stages": ["failed"] } })
        );
    }

    #[test]
    fn a_deadline_becomes_the_expiry_and_must_be_near_enough_to_matter() {
        let at = 1_000_000 + 60_000;
        let wait = create(json!({ "by": at })).unwrap();
        assert_eq!(wait.expires_at, at);
        let early = create(json!({ "by": 1_000_000 })).unwrap_err().to_string();
        assert!(early.contains("at least a minute"), "{early}");
        let far = create(json!({ "by": 1_000_000 + MAX_LEAD_MS + 1 }))
            .unwrap_err()
            .to_string();
        assert!(far.contains("within 90 days"), "{far}");
    }

    #[test]
    fn an_iso_deadline_is_read_with_its_offset() {
        // 15:00 at +08:00 is 07:00 UTC: eight hours before the same wall clock
        // written at +00:00. A reader that dropped the offset would answer zero.
        // Read against a clock one day earlier, or both dates are past the
        // ninety-day bound and the reader never runs.
        let clock = chrono::DateTime::parse_from_rfc3339("2026-12-11T00:00:00+00:00")
            .unwrap()
            .timestamp_millis();
        let create_at = |by: &str| {
            read_create(
                &json!({ "title": "PR #336 CI", "prompt": "report", "by": by }),
                clock,
            )
        };
        let shifted = create_at("2026-12-12T15:00:00+08:00").unwrap();
        let utc = create_at("2026-12-12T15:00:00+00:00").unwrap();
        assert_eq!(
            shifted.by_at.unwrap() + 8 * 60 * 60 * 1000,
            utc.by_at.unwrap()
        );
    }

    #[test]
    fn a_signal_wait_is_not_supported_yet_and_says_so() {
        let refused = create(json!({ "on": { "signal": { "from": "mail" } } }))
            .unwrap_err()
            .to_string();
        assert!(refused.starts_with("UNSUPPORTED"), "{refused}");
    }

    #[test]
    fn only_the_three_announced_stages_are_accepted_and_duplicates_collapse() {
        let wait = create(json!({ "on": { "taskStage": {
            "taskId": "t-1",
            "stages": ["failed", "blocked", "failed"],
        } } }))
        .unwrap();
        let (task, stages) = stages_of(wait.on_json.as_deref().unwrap()).unwrap();
        assert_eq!(task, "t-1");
        assert_eq!(stages, ["failed", "blocked"]);

        let refused =
            create(json!({ "on": { "taskStage": { "taskId": "t-1", "stages": ["running"] } } }))
                .unwrap_err()
                .to_string();
        assert!(refused.contains("a stage is one of"), "{refused}");
    }

    #[test]
    fn a_credential_in_a_title_or_prompt_is_refused() {
        let refused = read_create(
            &json!({
                "title": "deploy",
                "prompt": "use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
                "by": 1_060_000,
            }),
            1_000_000,
        )
        .unwrap_err()
        .to_string();
        assert!(
            refused.starts_with("MEMORY_CREDENTIAL_DETECTED"),
            "{refused}"
        );
    }
}
