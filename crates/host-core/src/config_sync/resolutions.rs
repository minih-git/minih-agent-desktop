//! Versions that lost a merge, kept where the user can restore them.
//!
//! A v2 merge never asks and never publishes a conflict: it decides, and the
//! version that did not win waits here. Restoring one is an ordinary local edit
//! — the entity comes back with a fresh clock and the next run publishes it, so
//! the other devices converge on the restored value without learning that a
//! decision existed.
//!
//! The log is local and encrypted beside the baseline. It is bounded in both
//! entries and bytes: a resolved version can carry a skill package, so an
//! unbounded log would grow into the user's data directory without limit.
use super::domains::PortableEntity;
use super::engine::{load_encrypted, persist_encrypted};
use super::merge_v2::Resolution;
#[cfg(test)]
use super::merge_v2::ResolutionOutcome;
use super::VaultKey;
use super::FORMAT_VERSION;
use crate::state::AppState;
use anyhow::Result;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

/// Most recent automatic resolutions kept on this device.
pub(crate) const MAX_RESOLUTIONS: usize = 50;
/// Ceiling for every resource body the log keeps, across all entries.
pub(crate) const MAX_RESOLUTION_BYTES: usize = 32 * 1024 * 1024;
const LOG_FORMAT: &str = "minih-agent-desktop-config-resolutions";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResolutionEntry {
    /// Stable id: the entity key plus the moment it lost, so restoring is a
    /// lookup rather than a position in a list that shifts.
    pub id: String,
    pub at: String,
    pub domain: String,
    pub entity_id: String,
    pub label: String,
    pub outcome: String,
    pub loser: PortableEntity,
    #[serde(default)]
    pub resources: BTreeMap<String, Vec<u8>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResolutionLog {
    pub format: String,
    pub version: u32,
    #[serde(default)]
    pub entries: Vec<ResolutionEntry>,
}

impl Default for ResolutionLog {
    fn default() -> Self {
        Self {
            format: LOG_FORMAT.into(),
            version: FORMAT_VERSION,
            entries: Vec::new(),
        }
    }
}

fn kept_bytes(entry: &ResolutionEntry) -> usize {
    entry
        .resources
        .values()
        .map(Vec::len)
        .fold(0usize, usize::saturating_add)
}

impl ResolutionLog {
    /// Record one lost version, then drop the oldest entries until both bounds
    /// hold. The newest entry is always kept, even when it is the only one over
    /// the byte bound: dropping it would silently lose the thing the user was
    /// told could be restored.
    pub(crate) fn push(&mut self, resolution: Resolution, clock_stamp: &str) {
        let entry = ResolutionEntry {
            id: format!(
                "{}:{}:{}",
                resolution.domain, resolution.entity_id, clock_stamp
            ),
            at: Utc::now().to_rfc3339(),
            domain: resolution.domain.clone(),
            entity_id: resolution.entity_id.clone(),
            label: resolution.label.clone(),
            outcome: resolution.outcome.as_str().to_string(),
            loser: resolution.loser,
            resources: resolution.resources,
        };
        // The same entity losing twice replaces its earlier entry: the newest
        // losing version is the one a restore should offer.
        self.entries.retain(|existing| {
            existing.domain != entry.domain || existing.entity_id != entry.entity_id
        });
        self.entries.push(entry);
        while self.entries.len() > MAX_RESOLUTIONS {
            self.entries.remove(0);
        }
        while self.entries.len() > 1
            && self.entries.iter().map(kept_bytes).sum::<usize>() > MAX_RESOLUTION_BYTES
        {
            self.entries.remove(0);
        }
    }

    pub(crate) fn take(&mut self, id: &str) -> Option<ResolutionEntry> {
        let index = self.entries.iter().position(|entry| entry.id == id)?;
        Some(self.entries.remove(index))
    }
}

pub(crate) fn load(st: &AppState, key: &VaultKey, path: &Path) -> Result<ResolutionLog> {
    let log: Option<ResolutionLog> = load_encrypted(st, key, "local-resolutions", path)?;
    Ok(log.map_or_else(ResolutionLog::default, |mut log| {
        if log.format != LOG_FORMAT {
            return ResolutionLog::default();
        }
        // A log written by a newer build keeps nothing this build can restore.
        if log.version > FORMAT_VERSION {
            return ResolutionLog::default();
        }
        log.entries
            .retain(|entry| !entry.loser.deleted || entry.loser.domain.len() <= 64);
        while log.entries.len() > MAX_RESOLUTIONS {
            log.entries.remove(0);
        }
        log
    }))
}

pub(crate) fn store(st: &AppState, key: &VaultKey, path: &Path, log: &ResolutionLog) -> Result<()> {
    if log.entries.is_empty() {
        if path.exists() {
            fs::remove_file(path)?;
        }
        return Ok(());
    }
    persist_encrypted(st, key, "local-resolutions", path, log)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config_sync::domains::DOMAIN_MCP;

    fn resolution(entity_id: &str) -> Resolution {
        let loser = crate::config_sync::domains::entity(
            DOMAIN_MCP,
            entity_id,
            entity_id,
            serde_json::json!({"id": entity_id}),
            false,
            false,
            false,
            Vec::new(),
        );
        Resolution {
            domain: DOMAIN_MCP.into(),
            entity_id: entity_id.into(),
            label: entity_id.into(),
            outcome: ResolutionOutcome::RemoteWon,
            loser,
            resources: BTreeMap::new(),
        }
    }

    #[test]
    fn the_log_keeps_the_newest_entries_and_one_entry_per_entity() {
        let mut log = ResolutionLog::default();
        for index in 0..(MAX_RESOLUTIONS + 5) {
            log.push(
                resolution(&format!("mcp:{index}")),
                &format!("{index:013}-000000"),
            );
        }
        assert_eq!(log.entries.len(), MAX_RESOLUTIONS);
        assert_eq!(
            log.entries.last().unwrap().entity_id,
            format!("mcp:{}", MAX_RESOLUTIONS + 4)
        );
        log.push(resolution("mcp:7"), "0000000009999-000000");
        assert_eq!(
            log.entries
                .iter()
                .filter(|entry| entry.entity_id == "mcp:7")
                .count(),
            1
        );
        // A restore is a take-once: the entry cannot be restored twice.
        let id = log.entries.last().unwrap().id.clone();
        assert!(log.take(&id).is_some());
        assert!(log.take(&id).is_none());
    }

    #[test]
    fn one_oversized_entry_is_still_kept_for_restore() {
        let mut log = ResolutionLog::default();
        let mut entry = resolution("mcp:big");
        entry
            .resources
            .insert("resource".into(), vec![b'x'; MAX_RESOLUTION_BYTES + 1]);
        log.push(entry, "0000000001000-000000");
        assert_eq!(log.entries.len(), 1);
    }
}
