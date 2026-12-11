//! [INPUT]: `serde_json::Value` from a caller or a stored column, and
//!   `super::is_valid_permission_mode`.
//! [OUTPUT]: `normalize_bot_profile`, `read_bot_profile`, `BOT_MUST_ASK`,
//!   `ALWAYS_MUST_ASK`.
//! [POS]: the bot profile's one parser (ADR bot-sessions-and-steward §1, ADR
//!   bot-home-items-waits §2.5). A profile is written by the desktop and read by
//!   the host, so this module is the only place that decides which fields exist,
//!   which are required, and what an unknown value degrades to. `sessions.rs`
//!   re-exports its public items so no caller had to move.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

use anyhow::{anyhow, Result};
use serde_json::Value;

use super::is_valid_permission_mode;

/// Behaviour classes a task card or a bot profile may ask to confirm. The
/// executing side always adds `deploy`, `delete` and `spend`.
pub const BOT_MUST_ASK: [&str; 6] = [
    "push",
    "merge",
    "deploy",
    "delete",
    "spend",
    "criteria-change",
];

/// Actions no card and no profile can switch off.
pub const ALWAYS_MUST_ASK: [&str; 3] = ["deploy", "delete", "spend"];

/// Derive the authoritative bot profile from what a caller supplied.
///
/// `observe` is required and defaults to true; a caller cannot enable a bot by
/// omitting the flag, and a profile without a `name` or a known
/// `permissionMode` is refused rather than stored half-formed. Unknown
/// `mustAsk` entries are dropped because they name no action the executing
/// side implements.
pub fn normalize_bot_profile(raw: &Value) -> Result<Value> {
    let Some(object) = raw.as_object() else {
        return Err(anyhow!("INVALID_ARGUMENT: botProfile must be an object"));
    };
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: botProfile.name required"))?;
    let permission_mode = object
        .get("permissionMode")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: botProfile.permissionMode required"))?;
    if !is_valid_permission_mode(permission_mode) {
        return Err(anyhow!(
            "INVALID_ARGUMENT: botProfile.permissionMode has unknown mode '{permission_mode}'"
        ));
    }
    let mut must_ask: Vec<String> = ALWAYS_MUST_ASK
        .iter()
        .map(|item| item.to_string())
        .collect();
    for item in object
        .get("mustAsk")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
    {
        let Some(action) = item.as_str() else {
            return Err(anyhow!(
                "INVALID_ARGUMENT: botProfile.mustAsk must be strings"
            ));
        };
        if !BOT_MUST_ASK.contains(&action) {
            return Err(anyhow!(
                "INVALID_ARGUMENT: botProfile.mustAsk has unknown action '{action}'"
            ));
        }
        if !must_ask.iter().any(|existing| existing == action) {
            must_ask.push(action.to_string());
        }
    }
    // Keep the canonical order so two profiles that differ only in the order
    // the person picked the same actions compare equal.
    let must_ask: Vec<&str> = BOT_MUST_ASK
        .iter()
        .copied()
        .filter(|action| must_ask.iter().any(|existing| existing == action))
        .collect();
    let mut profile = serde_json::Map::new();
    profile.insert("name".into(), Value::String(name.to_string()));
    // A definition name resolves against the delegate catalog, so it is a plain
    // id rather than free text (ADR bot-sessions-and-steward §2).
    for field in ["avatar", "duty", "homeHostId", "definition"] {
        if let Some(value) = object.get(field).and_then(Value::as_str) {
            profile.insert(field.into(), Value::String(value.to_string()));
        }
    }
    // A timestamp or nothing: a bot whose first run never visibly ended would
    // greet forever, so an unparsable value is dropped rather than repaired.
    if let Some(value) = object.get("firstRunAt").and_then(Value::as_str) {
        let trimmed = value.trim();
        if !trimmed.is_empty() && chrono::DateTime::parse_from_rfc3339(trimmed).is_ok() {
            profile.insert("firstRunAt".into(), Value::String(trimmed.to_string()));
        }
    }
    // Shell access in a Home Chat, off unless the profile says otherwise.
    if let Some(value) = object.get("allowShell").and_then(Value::as_bool) {
        profile.insert("allowShell".into(), Value::Bool(value));
    }
    profile.insert(
        "permissionMode".into(),
        Value::String(permission_mode.to_string()),
    );
    profile.insert("mustAsk".into(), serde_json::json!(must_ask));
    profile.insert(
        "observe".into(),
        Value::Bool(
            object
                .get("observe")
                .and_then(Value::as_bool)
                .unwrap_or(true),
        ),
    );
    Ok(Value::Object(profile))
}

/// Decode a stored profile the same way, so a value written by another build
/// cannot be trusted more than one written by this one.
pub(crate) fn read_bot_profile(raw: Option<&str>) -> Option<Value> {
    let raw = raw?;
    let value: Value = serde_json::from_str(raw).ok()?;
    normalize_bot_profile(&value).ok()
}
