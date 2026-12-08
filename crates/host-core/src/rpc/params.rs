//! Reading one typed parameter out of an RPC `params` object.
//!
//! [INPUT]: `serde_json::Value` for the request's `params`; `super::errors` for
//!   the `INVALID_PARAMS` answer every refusal uses.
//! [OUTPUT]: `required_str`, `required_text`, `optional_str`, `optional_text` (bounded),
//!   `optional_i64`, `optional_bool`, `integer_array`, `string_array`.
//! [POS]: the RPC boundary's only parameter reader. Three surfaces used to carry
//!   their own copies with three different trims and three different messages;
//!   `crates/host-core/src/rpc/params_tests.rs` pins the behaviour, and the
//!   `rpc-param-reader` canonical guard forbids a fourth copy.
//! [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
use serde_json::Value;

use super::errors::invalid_params;
use super::JsonRpcError;

/// Trim the whitespace a caller adds by accident, and refuse a value that is
/// nothing but whitespace.
///
/// A leading or trailing space is not a different identifier: a caller that pastes
/// an id, a session name, or a model key with stray whitespace means the value
/// without it. Returning the untrimmed text instead would look that value up and
/// miss, which reads to the user as "not found" for an entity that exists.
fn trimmed<'a>(name: &str, value: &'a str) -> Result<&'a str, JsonRpcError> {
    let value = value.trim();
    if value.is_empty() {
        return Err(invalid_params(format!("{name} is required")));
    }
    Ok(value)
}

/// A required non-empty string. `name` is the parameter's JSON key.
pub(crate) fn required_str<'a>(params: &'a Value, name: &str) -> Result<&'a str, JsonRpcError> {
    let value = params
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params(format!("{name} is required")))?;
    trimmed(name, value)
}

/// A required non-empty string no longer than `max_chars` code points.
///
/// The bound is a parameter rather than a second function: a surface with its own
/// ceiling passes that ceiling, and the refusal names it so the caller learns the
/// limit instead of guessing.
pub(crate) fn required_text<'a>(
    params: &'a Value,
    name: &str,
    max_chars: usize,
) -> Result<&'a str, JsonRpcError> {
    let value = required_str(params, name)?;
    if value.chars().count() > max_chars {
        return Err(invalid_params(format!(
            "{name} must be 1 to {max_chars} characters"
        )));
    }
    Ok(value)
}

/// An optional string: absent and `null` both mean "not given".
///
/// The value is returned as sent. An absent field and an empty one mean different
/// things to a caller that uses `Some("")` to clear a stored value, so folding
/// them together here would silently change what an update does.
pub(crate) fn optional_str<'a>(
    params: &'a Value,
    name: &str,
) -> Result<Option<&'a str>, JsonRpcError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(invalid_params(format!("{name} must be a string"))),
    }
}

/// An optional identifier: present means non-empty after trimming and no longer
/// than `max_chars`, because a blank identifier is never what the caller meant and
/// an unbounded one is a caller mistake rather than a value to store.
pub(crate) fn optional_text<'a>(
    params: &'a Value,
    name: &str,
    max_chars: usize,
) -> Result<Option<&'a str>, JsonRpcError> {
    let value = match params.get(name) {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(value)) => value.as_str(),
        Some(_) => return Err(invalid_params(format!("{name} must be a string"))),
    };
    let value = trimmed(name, value)?;
    if value.chars().count() > max_chars {
        return Err(invalid_params(format!(
            "{name} must be 1 to {max_chars} characters"
        )));
    }
    Ok(Some(value))
}

/// An optional integer.
pub(crate) fn optional_i64(params: &Value, name: &str) -> Result<Option<i64>, JsonRpcError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_i64()
            .map(Some)
            .ok_or_else(|| invalid_params(format!("{name} must be an integer"))),
    }
}

/// An optional boolean. A flag that is present must be a real boolean: `"true"`
/// and `1` are caller mistakes, not flags.
pub(crate) fn optional_bool(params: &Value, name: &str) -> Result<Option<bool>, JsonRpcError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_bool()
            .map(Some)
            .ok_or_else(|| invalid_params(format!("{name} must be a boolean"))),
    }
}

/// An optional array of integers. Absent means empty.
pub(crate) fn integer_array(params: &Value, name: &str) -> Result<Vec<i64>, JsonRpcError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_i64()
                    .ok_or_else(|| invalid_params(format!("{name} must contain integers")))
            })
            .collect(),
        Some(_) => Err(invalid_params(format!("{name} must be an array"))),
    }
}

/// An optional array of strings. Absent means empty.
pub(crate) fn string_array(params: &Value, name: &str) -> Result<Vec<String>, JsonRpcError> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| invalid_params(format!("{name} must contain strings")))
            })
            .collect(),
        Some(_) => Err(invalid_params(format!("{name} must be an array"))),
    }
}
