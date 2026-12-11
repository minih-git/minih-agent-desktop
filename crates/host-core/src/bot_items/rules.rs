//! [INPUT]: `serde_json::Value` for the argument shapes a caller sends, and
//!   `crate::memory::secrets::looks_like_credential` for the one text rule every
//!   write shares with the bot's memory.
//! [OUTPUT]: `Status`, `Actor`, `LinkKind`, `Limits`, `clean_text`,
//!   `require_no_credential`, `check_transition`, `check_close`, and the
//!   `asks` parser — every rule an item write obeys.
//! [POS]: `bot_items`' rules half. `store` writes and `mod` answers; neither
//!   decides whether a write is legal, so the rules live here once and a second
//!   copy cannot disagree. Pure functions with no database handle, so each rule
//!   is a unit test rather than a call through the router.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::Result;
use serde_json::Value;

/// The six states an item may hold. The database carries the same set as a
/// CHECK, so a code path that skipped this enum would fail at the row instead of
/// storing a state nothing renders.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Status {
    Planned,
    Working,
    Waiting,
    NeedsYou,
    Done,
    Canceled,
}

impl Status {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Status::Planned => "planned",
            Status::Working => "working",
            Status::Waiting => "waiting",
            Status::NeedsYou => "needs_you",
            Status::Done => "done",
            Status::Canceled => "canceled",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<Status> {
        Some(match value {
            "planned" => Status::Planned,
            "working" => Status::Working,
            "waiting" => Status::Waiting,
            "needs_you" => Status::NeedsYou,
            "done" => Status::Done,
            "canceled" => Status::Canceled,
            _ => return None,
        })
    }

    /// Whether the item is over: read-only except for comments.
    pub(crate) fn is_closed(self) -> bool {
        matches!(self, Status::Done | Status::Canceled)
    }
}

/// Who wrote a row. The calling surface decides, never the model, so a bot
/// cannot claim a person answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Actor {
    Bot,
    Person,
    Host,
}

impl Actor {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Actor::Bot => "bot",
            Actor::Person => "person",
            Actor::Host => "host",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<Actor> {
        Some(match value {
            "bot" => Actor::Bot,
            "person" => Actor::Person,
            "host" => Actor::Host,
            _ => return None,
        })
    }
}

/// What a link points at. A `Task` link is written only by the dispatch path, so
/// a model naming one by hand cannot claim a task it did not start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LinkKind {
    Task,
    PullRequest,
    Url,
}

impl LinkKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            LinkKind::Task => "task",
            LinkKind::PullRequest => "pr",
            LinkKind::Url => "url",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<LinkKind> {
        Some(match value {
            "task" => LinkKind::Task,
            "pr" => LinkKind::PullRequest,
            "url" => LinkKind::Url,
            _ => return None,
        })
    }
}

/// The bounds every write applies, in one place so the schema comment, the
/// caller's message and the test cannot name three different numbers.
pub(crate) struct Limits;

impl Limits {
    pub(crate) const TITLE_CHARS: usize = 120;
    pub(crate) const DESCRIPTION_CHARS: usize = 4_000;
    pub(crate) const DONE_MEANS_CHARS: usize = 500;
    pub(crate) const WAITING_NOTE_CHARS: usize = 300;
    pub(crate) const COMMENT_CHARS: usize = 4_000;
    pub(crate) const CLOSE_NOTE_CHARS: usize = 500;
    pub(crate) const ASK_CHARS: usize = 140;
    pub(crate) const ASKS: usize = 4;
    pub(crate) const OPTION_CHARS: usize = 80;
    pub(crate) const OPTIONS: usize = 4;
    /// One page of `botItems.list`, and the timeline window of `botItems.get`.
    pub(crate) const PAGE: usize = 50;
    pub(crate) const TIMELINE: usize = 100;
    /// How long a closed item stays in the panel's "recently closed" group.
    pub(crate) const RECENT_CLOSED_MS: i64 = 7 * 24 * 60 * 60 * 1_000;
}

/// Trim `text`, bound it in characters, and refuse an embedded NUL.
///
/// The bound is applied rather than refused so a bot writing one long sentence
/// does not lose the whole write, and empty becomes `None`: the difference
/// between "no completion standard" and "an empty one" is what the panel draws.
pub(crate) fn clean_text(text: &str, limit: usize) -> Result<Option<String>> {
    if text.contains('\0') {
        return Err(anyhow::anyhow!(
            "INVALID_ARGUMENT: text must not contain a NUL character"
        ));
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= limit {
        return Ok(Some(trimmed.to_owned()));
    }
    Err(anyhow::anyhow!(
        "LIMIT_EXCEEDED: text is {} characters, the bound is {limit}",
        chars.len()
    ))
}

/// A required, non-empty, bounded text.
pub(crate) fn require_text(text: &str, limit: usize, field: &str) -> Result<String> {
    match clean_text(text, limit)? {
        Some(value) => Ok(value),
        None => Err(anyhow::anyhow!("INVALID_ARGUMENT: {field} required")),
    }
}

/// Every write goes through the same credential detector as the bot's memory.
///
/// An item's text reaches a model as mail, so a key pasted into a comment would
/// be copied into a transcript and outlive the conversation. Refusing is the
/// only answer that keeps the text out of the database.
pub(crate) fn require_no_credential(text: &str) -> Result<()> {
    if crate::memory::secrets::looks_like_credential(text) {
        return Err(anyhow::anyhow!("MEMORY_CREDENTIAL_DETECTED"));
    }
    Ok(())
}

/// Whether one status may follow another.
///
/// Two rules carry the weight:
///
/// - `done` and `canceled` are reachable only through `close`, so an ordinary
///   `set` can never end an item and the close guard cannot be routed around;
/// - a closed item moves nowhere. Everything else is allowed, because the person
///   and the bot disagree about "in progress" often enough that a transition
///   matrix would be a guess dressed as a rule.
pub(crate) fn check_transition(from: Status, to: Status) -> Result<()> {
    if from.is_closed() {
        return Err(anyhow::anyhow!(
            "ITEM_CLOSED: this item is closed and can only be commented on"
        ));
    }
    if to.is_closed() {
        return Err(anyhow::anyhow!(
            "INVALID_ARGUMENT: use close to finish or cancel an item"
        ));
    }
    Ok(())
}

/// The close guard: an item with live work cannot be finished.
///
/// `force` is the one escape, and it requires a reason, because "I know this task
/// is still running and I am closing anyway" is a decision somebody made and the
/// timeline has to say so.
pub(crate) fn check_close(live_tasks: &[String], force: bool, reason: Option<&str>) -> Result<()> {
    if live_tasks.is_empty() {
        return Ok(());
    }
    if force {
        return match reason.map(str::trim) {
            Some(reason) if !reason.is_empty() => Ok(()),
            _ => Err(anyhow::anyhow!(
                "INVALID_ARGUMENT: forcing a close needs a reason"
            )),
        };
    }
    Err(anyhow::anyhow!(
        "ITEM_HAS_LIVE_WORK: {} task(s) are still open: {}",
        live_tasks.len(),
        live_tasks.join(", ")
    ))
}

/// One question a bot wants answered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NewQuestion {
    pub ask: String,
    pub options: Vec<String>,
    pub recommended: Option<usize>,
}

/// Parse the `asks` array of a `set` call.
///
/// Either a bare string (a question with no options) or an object with `ask`,
/// optional `options` and an optional `recommended` index. A recommended index
/// that does not name an option is refused rather than dropped: a card that
/// highlights nothing is not what the caller asked for.
pub(crate) fn parse_asks(value: Option<&Value>) -> Result<Vec<NewQuestion>> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err(anyhow::anyhow!("INVALID_ARGUMENT: asks must be an array"));
    };
    if items.len() > Limits::ASKS {
        return Err(anyhow::anyhow!(
            "LIMIT_EXCEEDED: at most {} questions per call",
            Limits::ASKS
        ));
    }
    let mut questions = Vec::with_capacity(items.len());
    for item in items {
        let (ask, options, recommended) = match item {
            Value::String(text) => (text.as_str(), Vec::new(), None),
            Value::Object(_) => {
                let ask = item
                    .get("ask")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT: ask required"))?;
                let mut options = Vec::new();
                if let Some(list) = item.get("options").and_then(Value::as_array) {
                    if list.len() > Limits::OPTIONS {
                        return Err(anyhow::anyhow!(
                            "LIMIT_EXCEEDED: at most {} options per question",
                            Limits::OPTIONS
                        ));
                    }
                    for option in list {
                        let label = option.as_str().ok_or_else(|| {
                            anyhow::anyhow!("INVALID_ARGUMENT: option must be text")
                        })?;
                        options.push(require_text(label, Limits::OPTION_CHARS, "option")?);
                    }
                }
                let recommended = match item.get("recommended") {
                    None | Some(Value::Null) => None,
                    Some(other) => {
                        let index = other.as_u64().ok_or_else(|| {
                            anyhow::anyhow!("INVALID_ARGUMENT: recommended must be an index")
                        })? as usize;
                        if index >= options.len() {
                            return Err(anyhow::anyhow!(
                                "INVALID_ARGUMENT: recommended names no option"
                            ));
                        }
                        Some(index)
                    }
                };
                (ask, options, recommended)
            }
            _ => {
                return Err(anyhow::anyhow!(
                    "INVALID_ARGUMENT: each ask must be text or an object"
                ))
            }
        };
        let ask = require_text(ask, Limits::ASK_CHARS, "ask")?;
        crate::bot_items::rules::require_no_credential(&ask)?;
        for option in &options {
            crate::bot_items::rules::require_no_credential(option)?;
        }
        questions.push(NewQuestion {
            ask,
            options,
            recommended,
        });
    }
    Ok(questions)
}

/// A versioned write's precondition: the number the caller last read.
pub(crate) fn require_version(params: &Value) -> Result<i64> {
    params
        .get("expectedVersion")
        .and_then(Value::as_i64)
        .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT: expectedVersion required"))
}
