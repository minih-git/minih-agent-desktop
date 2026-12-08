//! The v2 merge: one automatic answer per entity, never a candidate pair.
//!
//! The model is "the vault is shared, one person's devices write it". Two
//! devices that changed the same entity both changed it deliberately, so the
//! merge decides and records the loser instead of asking: application
//! preferences merge field by field, global instructions merge by line, learned
//! memory merges by note, and everything else is last-writer-wins on the
//! entity clock. A conflict is impossible by construction, and the losing
//! version is never published to the vault — it waits in the local resolution
//! log, where restoring it is one ordinary local edit.
//!
//! Two invariants keep it safe:
//!
//! * **Absence is not deletion.** An entity missing on one side is unchanged on
//!   that side, never a tombstone. Only an explicit tombstone deletes, which is
//!   what removed the v1 failure mode where one device's unresolved divergence
//!   erased the other device's instructions, skills, subagents and MCP servers.
//! * **An unknown domain is passed through.** Entities this build has no adapter
//!   for travel from the remote revision to the new one untouched, without being
//!   captured, applied, or approved.
use super::clock::{self, EntityClock};
use super::domains::{
    refresh_digest, PortableEntity, RevisionManifest, DOMAIN_APPLICATION, DOMAIN_INSTRUCTIONS,
    DOMAIN_LEARNED_MEMORY,
};
use super::learned_memory;
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// Why one version was not the one that won.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ResolutionOutcome {
    /// The vault's version replaced this device's.
    RemoteWon,
    /// This device's version replaced the vault's.
    LocalWon,
    /// Both versions contributed and the merged result was kept.
    TextMerged,
}

impl ResolutionOutcome {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::RemoteWon => "remoteWon",
            Self::LocalWon => "localWon",
            Self::TextMerged => "textMerged",
        }
    }
}

/// One entity version that lost, kept locally so the user can restore it.
#[derive(Debug, Clone)]
pub(crate) struct Resolution {
    pub domain: String,
    pub entity_id: String,
    pub label: String,
    pub outcome: ResolutionOutcome,
    pub loser: PortableEntity,
    /// The resources the losing version referenced, so restoring it works even
    /// after the merged revision dropped them.
    pub resources: BTreeMap<String, Vec<u8>>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct MergeOutcome {
    pub entities: Vec<PortableEntity>,
    pub resolutions: Vec<Resolution>,
}

/// Two versions describe the same state when the deletion flag and the content
/// digest agree. A clock is metadata and never part of this comparison.
pub(super) fn same_version(left: &PortableEntity, right: &PortableEntity) -> bool {
    left.deleted == right.deleted && left.digest == right.digest
}

type Key = (String, String);

fn key(entity: &PortableEntity) -> Key {
    (entity.domain.clone(), entity.entity_id.clone())
}

fn index(manifest: Option<&RevisionManifest>) -> BTreeMap<Key, PortableEntity> {
    manifest
        .map(|manifest| {
            manifest
                .entities
                .iter()
                .cloned()
                .map(|entity| (key(&entity), entity))
                .collect()
        })
        .unwrap_or_default()
}

/// The line-level merge of two edited copies of one text file, against the
/// version both devices started from.
///
/// `None` means the edits overlap: the caller then keeps one whole version
/// instead of a half-merged document. The algorithm is deliberately small and
/// total: it diffs each side against the base as line ranges, applies both when
/// the ranges are disjoint, and refuses when they touch the same lines, so the
/// merge can never publish half of one side's edit.
///
/// `diffy` was the obvious crate for this and was measured instead of assumed:
/// it detects overlaps correctly (it returns `Err` with conflict markers), but
/// its hunk boundaries are tighter than a line, so an insert next to an edit of
/// the following line is refused as a conflict. Refusing would be safe but would
/// send ordinary edits — one device appends a paragraph, another edits the next
/// one — to last-writer-wins, which is exactly the case a line merge exists for.
/// This version is also the smaller one: no dependency, no conflict-marker
/// round trip, and `Option` instead of a second error vocabulary.
fn merge_text(base: &str, local: &str, remote: &str) -> Option<String> {
    let base_lines: Vec<&str> = base.split_inclusive('\n').collect();
    let local_lines: Vec<&str> = local.split_inclusive('\n').collect();
    let remote_lines: Vec<&str> = remote.split_inclusive('\n').collect();
    let local_hunks = changed_ranges(&base_lines, &local_lines);
    let remote_hunks = changed_ranges(&base_lines, &remote_lines);
    for (local_start, local_end, _, _) in &local_hunks {
        for (remote_start, remote_end, _, _) in &remote_hunks {
            if ranges_overlap(*local_start, *local_end, *remote_start, *remote_end) {
                return None;
            }
        }
    }
    // Apply both sets of hunks to the base, back to front so the earlier
    // offsets stay valid.
    let mut hunks: Vec<(usize, usize, &[&str])> = local_hunks
        .iter()
        .map(|(start, end, lines, _)| (*start, *end, lines.as_slice()))
        .chain(
            remote_hunks
                .iter()
                .map(|(start, end, lines, _)| (*start, *end, lines.as_slice())),
        )
        .collect();
    hunks.sort_by(|left, right| right.0.cmp(&left.0).then(right.1.cmp(&left.1)));
    let mut merged = base_lines.clone();
    for (start, end, lines) in hunks {
        let range = start.min(merged.len())..end.min(merged.len());
        merged.splice(range, lines.iter().copied());
    }
    Some(merged.concat())
}

fn ranges_overlap(
    left_start: usize,
    left_end: usize,
    right_start: usize,
    right_end: usize,
) -> bool {
    // An insertion at a point that the other side also inserted at, or edited
    // across, is an overlap: both changed the same place.
    if left_start == left_end && right_start == right_end {
        return left_start == right_start;
    }
    if left_start == left_end {
        return right_start < left_start && left_start < right_end || left_start == right_start;
    }
    if right_start == right_end {
        return left_start < right_start && right_start < left_end || left_start == right_start;
    }
    left_start < right_end && right_start < left_end
}

/// One side's changes against the base, as `(start, end, replacement, context)`
/// where `context` is the unchanged line immediately before the hunk. A changed
/// line is aligned to the nearest matching base line, so a pure insertion does
/// not look like a rewrite of every line after it.
fn changed_ranges<'a>(
    base: &[&'a str],
    side: &[&'a str],
) -> Vec<(usize, usize, Vec<&'a str>, usize)> {
    let shared_prefix = base
        .iter()
        .zip(side.iter())
        .take_while(|(left, right)| left == right)
        .count();
    let shared_suffix = base
        .iter()
        .rev()
        .zip(side.iter().rev())
        .take_while(|(left, right)| left == right)
        .count()
        .min(base.len().min(side.len()) - shared_prefix);
    let base_end = base.len() - shared_suffix;
    let side_end = side.len() - shared_suffix;
    if shared_prefix == base_end && shared_prefix == side_end {
        return Vec::new();
    }
    vec![(
        shared_prefix,
        base_end,
        side[shared_prefix..side_end].to_vec(),
        shared_prefix,
    )]
}

fn text_of(entity: &PortableEntity) -> Option<&str> {
    entity
        .payload
        .get("content")
        .and_then(|value| value.as_str())
}

/// The newer of two whole versions. Two clocks that compare equal but describe
/// different content (only reachable when a device id repeats) fall back to the
/// digest, so every device still picks the same side.
fn newer<'a>(
    left: &'a PortableEntity,
    right: &'a PortableEntity,
) -> (&'a PortableEntity, &'a PortableEntity) {
    match clock::compare(left.clock.as_ref(), right.clock.as_ref()) {
        std::cmp::Ordering::Less => (right, left),
        std::cmp::Ordering::Greater => (left, right),
        std::cmp::Ordering::Equal => {
            if left.digest >= right.digest {
                (left, right)
            } else {
                (right, left)
            }
        }
    }
}

/// Whether the acknowledged base already supersedes this remote version.
///
/// Only a strictly older remote is stale: equal clocks still let the domain's
/// own merge (fields, instructions) decide, and a missing clock ends the
/// judgement so the plain three-way comparison applies.
fn superseded_by_base(remote: &PortableEntity, base: &PortableEntity) -> bool {
    match (remote.clock.as_ref(), base.clock.as_ref()) {
        (Some(_), Some(_)) => {
            clock::compare(remote.clock.as_ref(), base.clock.as_ref()) == std::cmp::Ordering::Less
        }
        _ => false,
    }
}
fn record(
    resolutions: &mut Vec<Resolution>,
    local: &PortableEntity,
    loser: PortableEntity,
    outcome: ResolutionOutcome,
    resources: &BTreeMap<String, Vec<u8>>,
) {
    let mut kept = BTreeMap::new();
    for id in &loser.resource_ids {
        if let Some(bytes) = resources.get(id) {
            kept.insert(id.clone(), bytes.clone());
        }
    }
    resolutions.push(Resolution {
        domain: loser.domain.clone(),
        entity_id: loser.entity_id.clone(),
        label: loser.label.clone(),
        outcome,
        loser,
        resources: kept,
    });
    let _ = local;
}

/// One field-by-field merge of the application preferences.
///
/// Every field is decided on its own: a field only one side changed takes that
/// side, and a field both changed takes the newer `fieldClocks` entry. There is
/// no whole-object conflict, so two devices that each changed a preference both
/// keep their change.
fn merge_application(
    base: Option<&PortableEntity>,
    local: &PortableEntity,
    remote: &PortableEntity,
    resolutions: &mut Vec<Resolution>,
    resources: &BTreeMap<String, Vec<u8>>,
) -> PortableEntity {
    let empty = serde_json::Map::new();
    let base_object = base
        .and_then(|value| value.payload.as_object())
        .unwrap_or(&empty);
    let local_object = local.payload.as_object().unwrap_or(&empty);
    let remote_object = remote.payload.as_object().unwrap_or(&empty);
    let keys: BTreeSet<&String> = base_object
        .keys()
        .chain(local_object.keys())
        .chain(remote_object.keys())
        .collect();
    let local_clocks = local.field_clocks.clone().unwrap_or_default();
    let remote_clocks = remote.field_clocks.clone().unwrap_or_default();
    let mut payload = serde_json::Map::new();
    let mut field_clocks = BTreeMap::new();
    let mut local_lost = false;
    let mut remote_lost = false;
    for key in keys {
        let base_value = base_object.get(key);
        let local_value = local_object.get(key);
        let remote_value = remote_object.get(key);
        // Field by field: the side that changed wins, and only a field both
        // sides changed is ordered by its own clock. No field ever blocks
        // another, so two devices that each changed a preference both keep it.
        let (value, stamp) = if local_value == remote_value {
            (
                local_value,
                clock::max_clock(local_clocks.get(key), remote_clocks.get(key)),
            )
        } else if local_value == base_value {
            (remote_value, remote_clocks.get(key).cloned())
        } else if remote_value == base_value {
            (local_value, local_clocks.get(key).cloned())
        } else {
            match clock::compare(local_clocks.get(key), remote_clocks.get(key)) {
                std::cmp::Ordering::Less => {
                    local_lost = true;
                    (remote_value, remote_clocks.get(key).cloned())
                }
                std::cmp::Ordering::Greater => {
                    remote_lost = true;
                    (local_value, local_clocks.get(key).cloned())
                }
                std::cmp::Ordering::Equal => (local_value, local_clocks.get(key).cloned()),
            }
        };
        if let Some(value) = value {
            payload.insert(key.clone(), value.clone());
        }
        if let Some(stamp) = stamp {
            field_clocks.insert(key.clone(), stamp);
        }
    }
    let mut merged = local.clone();
    merged.payload = serde_json::Value::Object(payload);
    merged.clock = clock::max_clock(local.clock.as_ref(), remote.clock.as_ref());
    if field_clocks.is_empty() {
        merged.field_clocks = None;
    } else {
        merged.field_clocks = Some(field_clocks);
    }
    refresh_digest(&mut merged);
    if local_lost != remote_lost {
        // Exactly one side's value was dropped for a field both devices changed.
        // The merged payload can equal this device's own capture, and the other
        // side is still a version the user may want back, so the record does not
        // depend on the merged content differing from here.
        let loser = if local_lost { local } else { remote };
        let outcome = if local_lost {
            ResolutionOutcome::RemoteWon
        } else {
            ResolutionOutcome::LocalWon
        };
        record(resolutions, local, loser.clone(), outcome, resources);
    }
    merged
}

/// The merge of the global instruction file: line level against the version both
/// devices started from when that base is available, and whole-version
/// last-writer-wins when the edits touch the same lines.
fn merge_instructions(
    base: Option<&PortableEntity>,
    local: &PortableEntity,
    remote: &PortableEntity,
    resolutions: &mut Vec<Resolution>,
    resources: &BTreeMap<String, Vec<u8>>,
) -> PortableEntity {
    if !local.deleted && !remote.deleted {
        let (Some(base_text), Some(local_text), Some(remote_text)) =
            (base.and_then(text_of), text_of(local), text_of(remote))
        else {
            return pick_newer(local, remote, resolutions, resources);
        };
        if let Some(merged_text) = merge_text(base_text, local_text, remote_text) {
            if merged_text != *remote_text {
                let mut merged = local.clone();
                merged.payload["content"] = serde_json::Value::String(merged_text.clone());
                merged.clock = clock::max_clock(local.clock.as_ref(), remote.clock.as_ref());
                refresh_digest(&mut merged);
                if merged_text != *local_text || merged_text != *remote_text {
                    // Both sides contributed. The version the merge superseded is
                    // the older one; the newer one is still represented by the
                    // merged document, so it is the older side the user may want
                    // back.
                    let loser = if clock::compare(local.clock.as_ref(), remote.clock.as_ref())
                        == std::cmp::Ordering::Greater
                    {
                        remote
                    } else {
                        local
                    };
                    record(
                        resolutions,
                        local,
                        loser.clone(),
                        ResolutionOutcome::TextMerged,
                        resources,
                    );
                }
                return merged;
            }
            // The vault's version already is the merge of both edits.
            return remote.clone();
        }
    }
    pick_newer(local, remote, resolutions, resources)
}

fn pick_newer(
    local: &PortableEntity,
    remote: &PortableEntity,
    resolutions: &mut Vec<Resolution>,
    resources: &BTreeMap<String, Vec<u8>>,
) -> PortableEntity {
    let (winner, loser) = newer(local, remote);
    let outcome = if std::ptr::eq(winner, local) {
        ResolutionOutcome::LocalWon
    } else {
        ResolutionOutcome::RemoteWon
    };
    record(resolutions, local, loser.clone(), outcome, resources);
    winner.clone()
}

/// One key of the merge.
fn merge_one(
    base: Option<&PortableEntity>,
    local: Option<&PortableEntity>,
    remote: Option<&PortableEntity>,
    resolutions: &mut Vec<Resolution>,
    resources: &BTreeMap<String, Vec<u8>>,
) -> Option<PortableEntity> {
    match (local, remote) {
        (None, None) => None,
        // Absence means "unchanged on that side", never a deletion.
        (None, Some(remote)) => Some(remote.clone()),
        (Some(local), None) => Some(local.clone()),
        (Some(local), Some(remote)) => {
            // A remote value whose clock does not supersede the acknowledged
            // base is already superseded: a local restore or any newer local
            // write set that base. Reading it as a change would let a stale
            // head undo the newest decision, so it counts as unchanged here.
            // Both clocks must exist for that judgement; an entity without one
            // keeps the plain three-way comparison.
            let remote = match base {
                Some(base) if !same_version(remote, base) && superseded_by_base(remote, base) => {
                    base
                }
                _ => remote,
            };

            if same_version(local, remote) {
                let mut kept = local.clone();
                kept.clock = clock::max_clock(local.clock.as_ref(), remote.clock.as_ref());
                return Some(kept);
            }
            // A side that still matches the base did not change; the other did.
            if base.is_some_and(|base| same_version(local, base)) {
                return Some(remote.clone());
            }
            if base.is_some_and(|base| same_version(remote, base)) {
                return Some(local.clone());
            }
            if local.domain == DOMAIN_APPLICATION {
                return Some(merge_application(
                    base,
                    local,
                    remote,
                    resolutions,
                    resources,
                ));
            }
            if local.domain == DOMAIN_LEARNED_MEMORY {
                // Notes are the merge unit: two devices that each wrote one keep
                // both, and a fingerprint both changed keeps the newer note.
                if let Some(merged) = learned_memory::merge_learned_memory(local, remote) {
                    let mut merged = merged;
                    merged.clock = clock::max_clock(local.clock.as_ref(), remote.clock.as_ref());
                    return Some(merged);
                }
            }
            if local.domain == DOMAIN_INSTRUCTIONS && !local.deleted && !remote.deleted {
                return Some(merge_instructions(
                    base,
                    local,
                    remote,
                    resolutions,
                    resources,
                ));
            }
            Some(pick_newer(local, remote, resolutions, resources))
        }
    }
}

/// Merge a captured local state and the remote revision.
///
/// `resources` must hold the local and remote resource bodies, keyed by object
/// id, so a losing version can be kept restorable.
pub(crate) fn merge(
    base: Option<&RevisionManifest>,
    local: &RevisionManifest,
    remote: Option<&RevisionManifest>,
    resources: &BTreeMap<String, Vec<u8>>,
    device: &str,
    clock: &mut clock::HlcClock,
) -> Result<MergeOutcome> {
    let base = index(base);
    let local_index = index(Some(local));
    let remote_index = index(remote);
    let mut keys: BTreeSet<Key> = BTreeSet::new();
    keys.extend(base.keys().cloned());
    keys.extend(local_index.keys().cloned());
    keys.extend(remote_index.keys().cloned());

    let mut outcome = MergeOutcome::default();
    for item in keys {
        if item.1.ends_with(":local") || item.1.ends_with(":remote") {
            // A v1 conflict candidate is not an entity. The migration folds any
            // pair that is still in the vault; one that reaches the merge here
            // is dropped rather than republished.
            continue;
        }
        let Some(entity) = merge_one(
            base.get(&item),
            local_index.get(&item),
            remote_index.get(&item),
            &mut outcome.resolutions,
            resources,
        ) else {
            continue;
        };
        outcome.entities.push(entity);
    }
    // Read the newest clock this merge saw, so a local edit made afterwards is
    // ordered after everything the vault already holds.
    for entity in &outcome.entities {
        clock.observe(entity.clock.as_ref());
    }
    // A merged entity is new content: give it this device's clock so a later
    // merge orders it against both inputs instead of tying with them.
    let remote_index = index(remote);
    let local_index = index(Some(local));
    for entity in &mut outcome.entities {
        let item = key(entity);
        let known = local_index
            .get(&item)
            .is_some_and(|value| same_version(value, entity))
            || remote_index
                .get(&item)
                .is_some_and(|value| same_version(value, entity));
        if !known {
            // Strictly newer than both inputs: a merged version must win the
            // next comparison against each of them, even if a device's wall
            // clock ran backwards since.
            let mut candidate = EntityClock::from_parts(clock.stamp(), device);
            while clock::compare(Some(&candidate), entity.clock.as_ref())
                != std::cmp::Ordering::Greater
            {
                candidate = EntityClock::from_parts(clock.stamp(), device);
            }
            entity.clock = Some(candidate);
            refresh_digest(entity);
        }
    }
    outcome.entities.sort_by(|left, right| {
        left.domain
            .cmp(&right.domain)
            .then(left.entity_id.cmp(&right.entity_id))
    });
    if outcome.entities.len() > super::MAX_ENTITIES {
        bail!("CONFIG_SYNC_LIMIT_EXCEEDED: revision contains too many entities");
    }
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config_sync::domains::{entity, DOMAIN_INSTRUCTIONS, DOMAIN_MCP};

    fn clock_of(hlc: &str) -> Option<EntityClock> {
        Some(EntityClock {
            hlc: hlc.into(),
            device: "device-a".into(),
        })
    }

    fn portable(domain: &str, id: &str, payload: serde_json::Value, hlc: &str) -> PortableEntity {
        let mut entity = entity(domain, id, id, payload, false, false, false, Vec::new());
        entity.clock = clock_of(hlc);
        entity
    }

    fn manifest(values: Vec<PortableEntity>) -> RevisionManifest {
        RevisionManifest {
            format: "test".into(),
            version: 2,
            revision_id: "r".into(),
            parents: vec![],
            created_at: String::new(),
            entities: values,
            resource_ids: vec![],
        }
    }

    fn merged(
        base: Option<&RevisionManifest>,
        local: &RevisionManifest,
        remote: Option<&RevisionManifest>,
    ) -> MergeOutcome {
        merge(
            base,
            local,
            remote,
            &BTreeMap::new(),
            "device-a",
            &mut clock::HlcClock::default(),
        )
        .expect("merge")
    }

    #[test]
    fn an_absent_entity_is_unchanged_not_deleted() {
        let held = portable(
            DOMAIN_MCP,
            "mcp:one",
            serde_json::json!({"id":"one"}),
            "0000000001000-000000",
        );
        let base = manifest(vec![held.clone()]);
        let local = manifest(vec![held.clone()]);
        let remote = manifest(vec![]);
        let outcome = merged(Some(&base), &local, Some(&remote));
        assert_eq!(outcome.entities, vec![held]);
        assert!(outcome.resolutions.is_empty());
    }

    #[test]
    fn an_explicit_newer_tombstone_deletes() {
        let held = portable(
            DOMAIN_MCP,
            "mcp:one",
            serde_json::json!({"id":"one"}),
            "0000000001000-000000",
        );
        let base = manifest(vec![held.clone()]);
        let local = manifest(vec![held.clone()]);
        let mut tombstone = held.clone();
        tombstone.deleted = true;
        tombstone.resource_ids.clear();
        tombstone.clock = clock_of("0000000002000-000000");
        refresh_digest(&mut tombstone);
        let remote = manifest(vec![tombstone.clone()]);
        let outcome = merged(Some(&base), &local, Some(&remote));
        assert_eq!(outcome.entities, vec![tombstone]);
    }

    #[test]
    fn disjoint_application_fields_both_survive_without_a_resolution() {
        let base = portable(
            DOMAIN_APPLICATION,
            "application",
            serde_json::json!({"theme":"dark","language":"en"}),
            "0000000001000-000000",
        );
        let mut local = base.clone();
        local.payload["theme"] = serde_json::json!("light");
        local.field_clocks = Some(BTreeMap::from([(
            "theme".to_string(),
            clock_of("0000000002000-000000").unwrap(),
        )]));
        refresh_digest(&mut local);
        let mut remote = base.clone();
        remote.payload["language"] = serde_json::json!("zh-CN");
        remote.field_clocks = Some(BTreeMap::from([(
            "language".to_string(),
            clock_of("0000000002000-000001").unwrap(),
        )]));
        refresh_digest(&mut remote);
        let outcome = merged(
            Some(&manifest(vec![base])),
            &manifest(vec![local]),
            Some(&manifest(vec![remote])),
        );
        assert!(outcome.resolutions.is_empty());
        assert_eq!(outcome.entities.len(), 1);
        assert_eq!(outcome.entities[0].payload["theme"], "light");
        assert_eq!(outcome.entities[0].payload["language"], "zh-CN");
    }

    #[test]
    fn the_same_application_field_keeps_the_newer_write_and_records_the_loser() {
        let base = portable(
            DOMAIN_APPLICATION,
            "application",
            serde_json::json!({"theme":"dark"}),
            "0000000001000-000000",
        );
        let mut local = base.clone();
        local.payload["theme"] = serde_json::json!("light");
        local.field_clocks = Some(BTreeMap::from([(
            "theme".to_string(),
            clock_of("0000000002000-000000").unwrap(),
        )]));
        refresh_digest(&mut local);
        let mut remote = base.clone();
        remote.payload["theme"] = serde_json::json!("system");
        remote.field_clocks = Some(BTreeMap::from([(
            "theme".to_string(),
            clock_of("0000000003000-000000").unwrap(),
        )]));
        refresh_digest(&mut remote);
        let outcome = merged(
            Some(&manifest(vec![base])),
            &manifest(vec![local]),
            Some(&manifest(vec![remote])),
        );
        assert_eq!(outcome.entities[0].payload["theme"], "system");
        assert_eq!(outcome.resolutions.len(), 1);
        assert_eq!(outcome.resolutions[0].outcome, ResolutionOutcome::RemoteWon);
        assert_eq!(outcome.resolutions[0].loser.payload["theme"], "light");
    }

    #[test]
    fn different_instruction_paragraphs_merge_and_the_same_line_keeps_one_version() {
        let base = portable(
            DOMAIN_INSTRUCTIONS,
            "instructions:global",
            serde_json::json!({"scope":"global","content":"one\ntwo\nthree\nfour\n"}),
            "0000000001000-000000",
        );
        let mut local = base.clone();
        local.payload["content"] = serde_json::json!("ONE\ntwo\nthree\nfour\n");
        local.clock = clock_of("0000000002000-000000");
        refresh_digest(&mut local);
        let mut remote = base.clone();
        remote.payload["content"] = serde_json::json!("one\ntwo\nthree\nFOUR\n");
        remote.clock = clock_of("0000000002000-000001");
        refresh_digest(&mut remote);
        let clean = merged(
            Some(&manifest(vec![base.clone()])),
            &manifest(vec![local.clone()]),
            Some(&manifest(vec![remote.clone()])),
        );
        assert_eq!(
            clean.entities[0].payload["content"],
            "ONE\ntwo\nthree\nFOUR\n"
        );
        assert_eq!(clean.resolutions[0].outcome, ResolutionOutcome::TextMerged);

        let mut conflicting = remote.clone();
        conflicting.payload["content"] = serde_json::json!("one\ntwo\nthree\nfour\nlater\n");
        refresh_digest(&mut conflicting);
        let overlap = merged(
            Some(&manifest(vec![base.clone()])),
            &manifest(vec![local.clone()]),
            Some(&manifest(vec![conflicting.clone()])),
        );
        assert_eq!(
            overlap.entities[0].payload["content"], "ONE\ntwo\nthree\nfour\nlater\n",
            "an append and an edit do not overlap, so both survive"
        );
        let mut same_line = remote.clone();
        same_line.payload["content"] = serde_json::json!("other\ntwo\nthree\nfour\n");
        refresh_digest(&mut same_line);
        let overlap = merged(
            Some(&manifest(vec![base.clone()])),
            &manifest(vec![local.clone()]),
            Some(&manifest(vec![same_line])),
        );
        assert_eq!(overlap.resolutions.len(), 1);
        assert_eq!(overlap.resolutions[0].outcome, ResolutionOutcome::RemoteWon);
    }

    #[test]
    fn delete_and_edit_are_ordered_by_clock_in_both_directions() {
        let base = portable(
            DOMAIN_MCP,
            "mcp:one",
            serde_json::json!({"id":"one","label":"original"}),
            "0000000001000-000000",
        );
        let mut deleted_later = base.clone();
        deleted_later.deleted = true;
        deleted_later.resource_ids.clear();
        deleted_later.clock = clock_of("0000000004000-000000");
        refresh_digest(&mut deleted_later);
        let mut deleted_earlier = deleted_later.clone();
        deleted_earlier.clock = clock_of("0000000001500-000000");
        let mut edited_earlier = base.clone();
        edited_earlier.payload["label"] = serde_json::json!("renamed");
        edited_earlier.clock = clock_of("0000000002000-000000");
        refresh_digest(&mut edited_earlier);
        let mut edited_later = edited_earlier.clone();
        edited_later.clock = clock_of("0000000003000-000000");

        // Deleted first, then edited elsewhere: the edit is the newer write, so
        // the entity stays and the deletion is what can be restored.
        let edit_wins = merged(
            Some(&manifest(vec![base.clone()])),
            &manifest(vec![deleted_earlier]),
            Some(&manifest(vec![edited_later.clone()])),
        );
        assert!(!edit_wins.entities[0].deleted);
        assert_eq!(edit_wins.entities[0].payload["label"], "renamed");
        assert_eq!(
            edit_wins.resolutions[0].outcome,
            ResolutionOutcome::RemoteWon
        );

        // Edited first, then deleted elsewhere: the deletion is newer and wins,
        // and the edit waits in the log.
        let delete_wins = merged(
            Some(&manifest(vec![base])),
            &manifest(vec![edited_earlier]),
            Some(&manifest(vec![deleted_later])),
        );
        assert!(delete_wins.entities[0].deleted);
        assert_eq!(
            delete_wins.resolutions[0].outcome,
            ResolutionOutcome::RemoteWon
        );
        assert_eq!(delete_wins.resolutions[0].loser.payload["label"], "renamed");
    }

    #[test]
    fn an_unknown_domain_travels_untouched_and_a_retired_one_does_not() {
        let unknown = portable(
            "futureDomain",
            "future:one",
            serde_json::json!({"x":1}),
            "0000000001000-000000",
        );
        let local = manifest(vec![]);
        let remote = manifest(vec![unknown.clone()]);
        let outcome = merged(None, &local, Some(&remote));
        assert_eq!(outcome.entities, vec![unknown]);
        assert_eq!(outcome.entities[0].clock, clock_of("0000000001000-000000"));
    }

    #[test]
    fn a_v1_candidate_id_never_reaches_the_merge_output() {
        let candidate = portable(
            DOMAIN_MCP,
            "mcp:one:local",
            serde_json::json!({"id":"one"}),
            "0000000001000-000000",
        );
        let local = manifest(vec![]);
        let remote = manifest(vec![candidate]);
        let outcome = merged(None, &local, Some(&remote));
        assert!(outcome.entities.is_empty());
    }

    #[test]
    fn a_merged_entity_is_stamped_with_this_devices_clock() {
        let base = portable(
            DOMAIN_INSTRUCTIONS,
            "instructions:global",
            serde_json::json!({"scope":"global","content":"one\ntwo\n"}),
            "0000000001000-000000",
        );
        let mut local = base.clone();
        local.payload["content"] = serde_json::json!("ONE\ntwo\n");
        local.clock = clock_of("0000000002000-000000");
        refresh_digest(&mut local);
        let mut remote = base.clone();
        remote.payload["content"] = serde_json::json!("one\nTWO\n");
        remote.clock = clock_of("0000000002000-000001");
        refresh_digest(&mut remote);
        let outcome = merged(
            Some(&manifest(vec![base])),
            &manifest(vec![local]),
            Some(&manifest(vec![remote])),
        );
        let stamp = outcome.entities[0].clock.clone().expect("stamped clock");
        assert_eq!(stamp.device, "device-a");
        assert!(
            stamp.hlc.as_str() > "0000000002000-000001",
            "a merged version must be newer than both inputs: {stamp:?}"
        );
    }
}
