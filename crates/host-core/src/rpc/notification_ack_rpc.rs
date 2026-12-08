//! Version-aware acknowledgement of durable notifications.
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{internal, invalid_params, AppState, JsonRpcError};
use crate::{db::NOTIFICATION_KEEP, notifications};

fn timestamp(value: &Value, field: &str) -> Result<i64, JsonRpcError> {
    value
        .as_str()
        .and_then(|raw| chrono::DateTime::parse_from_rfc3339(raw).ok())
        .map(|stamp| stamp.timestamp_millis())
        .ok_or_else(|| invalid_params(format!("{field} must be an RFC3339 timestamp")))
}

pub(super) async fn mark_read(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| invalid_params("id required"))?;
    let expected = match params.get("expectedCreatedAt") {
        None | Some(Value::Null) => None,
        Some(value) => Some(timestamp(value, "expectedCreatedAt")?),
    };
    let st = state.lock().await;
    let ok = notifications::mark_read_versioned(&st.db, id, expected)
        .map_err(|error| internal(error.to_string()))?;
    Ok(json!({ "ok": ok }))
}

pub(super) async fn mark_all_read(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let versions = match params.get("pluginRows") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let rows = value
                .as_array()
                .ok_or_else(|| invalid_params("pluginRows must be an array"))?;
            if rows.len() > NOTIFICATION_KEEP as usize {
                return Err(invalid_params("pluginRows exceeds the inbox limit"));
            }
            let mut versions = Vec::with_capacity(rows.len());
            for row in rows {
                let id = row
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.trim().is_empty())
                    .ok_or_else(|| invalid_params("pluginRows entries need an id"))?;
                let created_at = timestamp(
                    row.get("createdAt").unwrap_or(&Value::Null),
                    "pluginRows createdAt",
                )?;
                versions.push((id.to_string(), created_at));
            }
            Some(versions)
        }
    };
    let st = state.lock().await;
    notifications::mark_all_read_versioned(&st.db, versions.as_deref())
        .map_err(|error| internal(error.to_string()))?;
    Ok(json!({ "ok": true }))
}
