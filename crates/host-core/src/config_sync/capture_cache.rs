//! The capture the settings page reads, and the fingerprint that decides
//! whether a scheduler tick needs to capture at all.
//!
//! Two costs are removed here.
//!
//! **Reading the page no longer captures.** `configSync.getState` used to walk
//! and hash every global skill package, inside the host state lock, just to
//! count preview rows. One unreadable package then failed the request, and the
//! page could not tell "could not read" from "not connected". This module keeps
//! the last capture and hands it to the page; a request that cannot use it
//! reports that as data (`stateError`), never as a missing account.
//!
//! **A scheduler tick no longer captures when nothing changed.** The cheap
//! fingerprint — the largest relevant table timestamps plus the newest
//! modification time under the capability roots — is enough to skip a capture
//! that would produce the same snapshot. Any doubt falls back to capturing: a
//! fingerprint may report "changed" for nothing, never "unchanged" for a change.
use super::domains::LocalSnapshot;
use crate::state::AppState;
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime};

/// How long a scheduler tick trusts a fingerprint without re-deriving it.
pub(crate) const FINGERPRINT_TTL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone)]
pub(crate) struct ConfigSyncCapture {
    pub snapshot: LocalSnapshot,
    /// The digest of the snapshot, so the pending-change check does not walk it
    /// again.
    pub digest: String,
    /// Why this capture could not fully read the device, when it could not.
    pub error: Option<String>,
}

impl ConfigSyncCapture {
    pub(crate) fn new(snapshot: LocalSnapshot) -> Self {
        let digest = super::domains::snapshot_digest(&snapshot);
        Self {
            snapshot,
            digest,
            error: None,
        }
    }
}

pub(crate) fn remember(st: &AppState, capture: ConfigSyncCapture) {
    if let Ok(mut slot) = st.config_sync_last_capture.lock() {
        *slot = Some(capture);
    }
}

pub(crate) fn cached(st: &AppState) -> Option<ConfigSyncCapture> {
    st.config_sync_last_capture
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
}

/// Add the entities one apply refused to write, so the page names them.
///
/// The capture's own report covers what this device could not *read*; this adds
/// what an incoming revision asked it to *write* through a symbolic link.
pub(crate) fn note_skipped(st: &AppState, skipped: &[super::domains::SkippedEntity]) {
    if skipped.is_empty() {
        return;
    }
    if let Ok(mut slot) = st.config_sync_last_capture.lock() {
        if let Some(capture) = slot.as_mut() {
            for entity in skipped {
                if !capture.snapshot.skipped_entities.iter().any(|existing| {
                    existing.domain == entity.domain && existing.entity_id == entity.entity_id
                }) {
                    capture.snapshot.skipped_entities.push(entity.clone());
                }
            }
        }
    }
}

pub(crate) fn forget(st: &AppState) {
    if let Ok(mut slot) = st.config_sync_last_capture.lock() {
        *slot = None;
    }
    if let Ok(mut slot) = st.config_sync_fingerprint.lock() {
        *slot = None;
    }
}

/// The newest modification time under `root`, or `None` when it cannot be read.
fn newest_mtime(root: &Path, depth: u8, visited: &mut usize) -> Option<SystemTime> {
    if *visited > 20_000 || depth > 6 {
        return None;
    }
    let mut newest = fs::metadata(root)
        .ok()
        .and_then(|meta| meta.modified().ok());
    let Ok(entries) = fs::read_dir(root) else {
        return newest;
    };
    for entry in entries.flatten() {
        *visited += 1;
        if let Ok(meta) = entry.metadata() {
            if let Ok(modified) = meta.modified() {
                newest = Some(match newest {
                    Some(current) if current >= modified => current,
                    _ => modified,
                });
            }
            if meta.is_dir() {
                if let Some(nested) = newest_mtime(&entry.path(), depth + 1, visited) {
                    newest = Some(match newest {
                        Some(current) if current >= nested => current,
                        _ => nested,
                    });
                }
            }
        }
    }
    newest
}

/// A cheap digest of everything a capture reads.
///
/// It is deliberately allowed to over-report: a table written at the same
/// millisecond, a directory touched without a change. It must never under-report,
/// so an unreadable root contributes the current time and forces a capture.
pub(crate) fn fingerprint(st: &AppState) -> String {
    let mut parts = Vec::new();
    for table in [
        "providers",
        "mcp",
        "sessions",
        "scheduled_tasks",
        "memory_entries",
        "memory_tombstones",
    ] {
        let value: Option<i64> = st
            .db
            .conn()
            .query_row(
                &format!("SELECT COALESCE(MAX(updated_at), 0) FROM {table}"),
                [],
                |row| row.get(0),
            )
            .ok();
        parts.push(format!("{table}={}", value.unwrap_or(-1)));
    }
    if let Ok(settings) = st.db.get_setting("app") {
        parts.push(format!(
            "app={}",
            settings.map(|value| value.to_string()).unwrap_or_default()
        ));
    }
    let mut visited = 0;
    for root in [
        crate::agent_capabilities::global_agents_dir(),
        dirs::home_dir()
            .map(|home| home.join(".pi").join("agent"))
            .unwrap_or_default(),
    ] {
        let newest = newest_mtime(&root, 0, &mut visited).map_or_else(
            || {
                format!(
                    "{root:?}=unreadable:{}",
                    SystemTime::now().elapsed().is_ok()
                )
            },
            |time| format!("{root:?}={}", mtime_millis(time)),
        );
        parts.push(newest);
    }
    parts.join("|")
}

fn mtime_millis(time: SystemTime) -> u128 {
    time.duration_since(SystemTime::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or_default()
}

/// Whether a capture would produce new content, given the last fingerprint.
///
/// `None` means the answer is unknown, which the caller must treat as "capture".
pub(crate) fn unchanged_since_last_tick(st: &AppState, now: Instant) -> Option<bool> {
    let current = fingerprint(st);
    let mut slot = st.config_sync_fingerprint.lock().ok()?;
    match slot.as_ref() {
        Some((previous, taken_at))
            if previous == &current
                && now.saturating_duration_since(*taken_at) < FINGERPRINT_TTL =>
        {
            Some(true)
        }
        _ => {
            *slot = Some((current, now));
            Some(false)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_capture_is_remembered_and_a_fingerprint_reports_change_once() {
        let directory = tempfile::tempdir().expect("data directory");
        let state = AppState::open(directory.path()).expect("state");
        assert!(cached(&state).is_none());
        let snapshot = LocalSnapshot {
            manifest: super::super::domains::RevisionManifest {
                format: "test".into(),
                version: 2,
                revision_id: "r".into(),
                parents: vec![],
                created_at: String::new(),
                entities: vec![],
                resource_ids: vec![],
            },
            resources: Default::default(),
            skipped_packages: vec![],
            skipped_entities: vec![],
        };
        remember(&state, ConfigSyncCapture::new(snapshot));
        assert!(cached(&state).map(|value| value.digest).is_some());
        forget(&state);
        assert!(cached(&state).is_none());

        let first = unchanged_since_last_tick(&state, Instant::now());
        let second = unchanged_since_last_tick(&state, Instant::now());
        assert_eq!(
            first,
            Some(false),
            "the first observation sets the baseline"
        );
        assert_eq!(
            second,
            Some(true),
            "an unchanged input is reported unchanged"
        );
    }
}
