//! Cloud garbage collection: stop a vault from filling its quota forever.
//!
//! Every run publishes an immutable revision and immutable resource objects; a
//! head keeps thirty revisions of names but nothing ever removed the objects
//! behind them. A vault that synced for a year of skill edits reached the
//! account quota, and sync stopped.
//!
//! Collection is conservative by construction:
//!
//! * It runs after a successful publication, at most once a day.
//! * The reference set is computed from the heads themselves — the retained
//!   revisions of the sync head, the backup head, and a v1 head if one is still
//!   there — and their manifests' resources.
//! * Anything not referenced is deleted only when it is older than a grace
//!   period, so a peer uploading right now is never collected out from under
//!   itself.
//! * A router that has no list or delete endpoint answers 404 or 405; that is
//!   not an error, it is a router this build cannot collect on.
use super::*;
use anyhow::Result;
use super::engine::remote::remote_prefix;
use chrono::{DateTime, Utc};
use std::collections::BTreeSet;

/// One day between collections.
const GC_INTERVAL_SECONDS: i64 = 24 * 60 * 60;
/// An unreferenced object younger than this may belong to a peer's in-flight
/// upload, so it is not deleted.
pub(crate) const GRACE_PERIOD_SECONDS: i64 = 7 * 24 * 60 * 60;
/// The list endpoint this build sends. It is one constant so the router's final
/// path can be adopted without hunting through the codebase.
pub(crate) const LIST_PATH: &str = "/api/client-backup/list";
const LIST_PAGE_LIMIT: usize = 200;

/// One object the router reports in a namespace listing.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RemoteObject {
    pub name: String,
    pub size: u64,
    pub updated_at_ms: i64,
}

/// What one collection did, for the log line and the tests.
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct GcOutcome {
    pub listed: usize,
    pub deleted: usize,
    pub skipped_unsupported: bool,
}

fn names_in(payload: &str, prefix: &str) -> BTreeSet<String> {
    // Reference material is the head's own history plus every manifest's
    // resource ids. Only names under our vault prefix are considered, so a
    // listing that also reports a neighbouring namespace cannot be damaged.
    let mut names = BTreeSet::new();
    let Ok(valued) = serde_json::from_str::<serde_json::Value>(payload) else {
        return names;
    };
    let mut stack = vec![valued];
    while let Some(value) = stack.pop() {
        match value {
            serde_json::Value::String(text) => {
                if text.contains('/') && text.starts_with(prefix) {
                    names.insert(text.to_string());
                }
            }
            serde_json::Value::Array(items) => stack.extend(items),
            serde_json::Value::Object(object) => stack.extend(object.into_values()),
            _ => {}
        }
    }
    names
}

/// The object names a vault still needs.
///
/// `heads` are the authenticated head payloads this device could read, and
/// `manifests` the plaintext of every revision those heads retain. The set is
/// deliberately an over-approximation: keeping one extra object costs a few
/// bytes, deleting a live one costs the vault.
pub(crate) fn referenced_objects(
    prefix: &str,
    heads: &[String],
    manifests: &[String],
) -> BTreeSet<String> {
    let mut keep = BTreeSet::new();
    for head in heads {
        for name in names_in(head, prefix) {
            keep.insert(name);
        }
    }
    for manifest in manifests {
        for name in names_in(manifest, prefix) {
            keep.insert(name);
        }
    }
    keep
}

/// Which listed objects are safe to delete.
pub(crate) fn collectable(
    prefix: &str,
    listed: &[RemoteObject],
    keep: &BTreeSet<String>,
    now_ms: i64,
) -> Vec<String> {
    let cutoff = now_ms.saturating_sub(GRACE_PERIOD_SECONDS * 1000);
    listed
        .iter()
        .filter(|object| object.name.starts_with(prefix))
        // The vault header and the router's own probe objects are never part of
        // a vault's collected set, whatever a listing reports.
        .filter(|object| object.name != "header" && !object.name.starts_with("__probe__/"))
        .filter(|object| object.updated_at_ms < cutoff)
        .filter(|object| {
            // A revision is referenced by its own name; its resources by id.
            !keep.iter().any(|referenced| {
                referenced == &object.name || referenced.ends_with(&object.name)
            })
        })
        .map(|object| object.name.clone())
        .collect()
}

fn is_unsupported(error: &anyhow::Error) -> bool {
    let text = error.to_string();
    text.starts_with("CONFIG_SYNC_NOT_FOUND:") || text.contains("405")
}

/// Collect one vault's garbage, if the router supports it.
///
/// `Ok(None)` means this router has no listing or delete endpoint: nothing was
/// attempted and nothing failed.
pub(crate) async fn collect(
    transport: &RouterTransport,
    config: &StoredConfig,
    head_payloads: Vec<String>,
    manifest_payloads: Vec<String>,
    now: DateTime<Utc>,
) -> Result<Option<GcOutcome>> {
    let prefix = remote_prefix(config);
    let keep = referenced_objects(&prefix, &head_payloads, &manifest_payloads);
    let mut outcome = GcOutcome::default();
    let mut cursor: Option<String> = None;
    let mut listed = Vec::new();
    loop {
        match transport
            .list_objects(&prefix, cursor.as_deref(), LIST_PAGE_LIMIT)
            .await?
        {
            Some((page, next)) => {
                listed.extend(page);
                cursor = next;
            }
            None => return Ok(None),
        }
        if cursor.is_none() || listed.len() > 100_000 {
            break;
        }
    }
    outcome.listed = listed.len();
    let now_ms = now.timestamp_millis();
    for name in collectable(&prefix, &listed, &keep, now_ms) {
        match transport.delete(&name).await? {
            Some(true) => outcome.deleted += 1,
            Some(false) => {}
            None => return Ok(None),
        }
    }
    Ok(Some(outcome))
}

pub(crate) fn due(config: &StoredConfig, now: DateTime<Utc>) -> bool {
    config.last_gc_at.as_deref().is_none_or(|value| {
        DateTime::parse_from_rfc3339(value)
            .map(|last| {
                now.signed_duration_since(last.with_timezone(&Utc)).num_seconds()
                    >= GC_INTERVAL_SECONDS
            })
            .unwrap_or(true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn object(name: &str, updated_at_ms: i64) -> RemoteObject {
        RemoteObject {
            name: name.into(),
            size: 10,
            updated_at_ms,
        }
    }

    #[test]
    fn only_unreferenced_objects_past_the_grace_period_are_collected() {
        let prefix = "vault/v1/";
        let now = 1_800_000_000_000i64;
        let old = now - (GRACE_PERIOD_SECONDS + 60) * 1000;
        let fresh = now - 60 * 1000;
        let listed = vec![
            object("vault/v1/revisions/keep", old),
            object("vault/v1/objects/live-resource", old),
            object("vault/v1/revisions/dead", old),
            object("vault/v1/objects/dead-resource", old),
            object("vault/v1/revisions/in-flight", fresh),
            object("vault/other/revisions/foreign", old),
            object("header", old),
            object("__probe__/probe", old),
        ];
        let heads = vec![format!(
            "{{\"revisionId\":\"keep\",\"history\":[\"{prefix}revisions/keep\"]}}"
        )];
        let manifests = vec![format!(
            "{{\"resourceIds\":[\"{prefix}objects/live-resource\"]}}"
        )];
        let keep = referenced_objects(prefix, &heads, &manifests);
        let mut collected = collectable(prefix, &listed, &keep, now);
        collected.sort();
        assert_eq!(
            collected,
            vec![
                "vault/v1/objects/dead-resource".to_string(),
                "vault/v1/revisions/dead".to_string()
            ],
            "only unreferenced objects past the grace period are collected"
        );
    }

    #[test]
    fn collection_runs_at_most_once_a_day() {
        let (header, _) = create_vault("backup-password", "vault").expect("vault");
        let mut config =
            crate::config_sync::engine::connection::tests::test_config(header, "account-fingerprint", "sync").expect("config");
        let now = Utc::now();
        assert!(due(&config, now));
        config.last_gc_at = Some(now.to_rfc3339());
        assert!(!due(&config, now));
        config.last_gc_at = Some((now - chrono::Duration::hours(25)).to_rfc3339());
        assert!(due(&config, now));
    }
}
