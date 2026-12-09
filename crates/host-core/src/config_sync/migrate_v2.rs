//! Reading a v1 vault with a v2 build.
//!
//! A v1 revision is the same authenticated envelope with a different merge
//! model: an entity two devices both changed was published twice, as
//! `x:local` and `x:remote`, and the canonical `x` disappeared. A v2 build must
//! turn that back into one entity rather than carry the candidates forward, so
//! this module folds the pair and stamps every migrated entity with an epoch
//! clock.
//!
//! Folding keeps the side whose digest this device's own capture already has,
//! because that side is the one the local configuration agrees with; without a
//! match it keeps the `:local` side, which is the last writer's own record. The
//! other side goes to the resolution log, so a user who wanted it can restore
//! it. Nothing here deletes: an entity is only folded or stamped.
use super::clock::{EntityClock, EPOCH_HLC};
use super::domains::{PortableEntity, RevisionManifest};
use super::resolutions::{ResolutionEntry, ResolutionLog};
use super::*;
use serde::Deserialize;

/// A v1 revision's own shape.
///
/// A v2 build decodes one deliberately, instead of accepting it as a current
/// revision: the merge model differs, and pretending otherwise is what produced
/// the candidates in the first place.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct V1Manifest {
    pub format: String,
    pub version: u32,
    pub revision_id: String,
    #[serde(default)]
    pub parents: Vec<String>,
    #[serde(default)]
    pub created_at: String,
    pub entities: Vec<PortableEntity>,
    #[serde(default)]
    pub resource_ids: Vec<String>,
}

impl V1Manifest {
    pub(crate) fn into_manifest(self) -> RevisionManifest {
        RevisionManifest {
            format: self.format,
            version: self.version,
            revision_id: self.revision_id,
            parents: self.parents,
            created_at: self.created_at,
            entities: self.entities,
            resource_ids: self.resource_ids,
        }
    }
}

/// The canonical id a v1 candidate id stands for, and which side it is.
fn candidate_base(entity_id: &str) -> Option<(&str, bool)> {
    if let Some(base) = entity_id.strip_suffix(":local") {
        return Some((base, true));
    }
    entity_id.strip_suffix(":remote").map(|base| (base, false))
}

fn lost_entry(entity: &PortableEntity, at: &str, outcome: &str) -> ResolutionEntry {
    let mut loser = entity.clone();
    if let Some((base, _)) = candidate_base(&loser.entity_id) {
        loser.entity_id = base.to_string();
    }
    ResolutionEntry {
        id: format!("{}:{}:{}", loser.domain, loser.entity_id, at),
        at: at.to_string(),
        domain: loser.domain.clone(),
        entity_id: loser.entity_id.clone(),
        label: loser.label.clone(),
        outcome: outcome.to_string(),
        loser,
        resources: BTreeMap::new(),
    }
}

/// Fold one v1 revision into the v2 shape.
///
/// `local` is this device's capture, read only to decide which side of a
/// divergence this device already agrees with.
pub(crate) fn fold_v1_revision(
    revision: RevisionManifest,
    local: &RevisionManifest,
    resolutions: &mut ResolutionLog,
) -> RevisionManifest {
    let at = Utc::now().to_rfc3339();
    let local_map = manifest_map(Some(local));
    let mut canonical: Vec<PortableEntity> = Vec::new();
    let mut by_key: BTreeMap<(String, String), BTreeMap<bool, PortableEntity>> = BTreeMap::new();
    for entity in revision.entities {
        match candidate_base(&entity.entity_id) {
            Some((base, is_local_side)) => {
                by_key
                    .entry((entity.domain.clone(), base.to_string()))
                    .or_default()
                    .insert(is_local_side, entity);
            }
            None => canonical.push(entity),
        }
    }
    let present: BTreeSet<(String, String)> = canonical
        .iter()
        .map(|entity| (entity.domain.clone(), entity.entity_id.clone()))
        .collect();
    for (key, mut sides) in by_key {
        if present.contains(&key) {
            // The canonical entity is here too, so these are leftovers from an
            // earlier revision: record them and drop them.
            for (_, side) in sides {
                resolutions
                    .entries
                    .push(lost_entry(&side, &at, "remoteWon"));
            }
            continue;
        }
        if sides.len() != 2 {
            // One side alone has nothing to fold against. Keep it under its
            // canonical id rather than publish a suffix no build understands.
            if let Some((_, mut only)) = sides.pop_first() {
                only.entity_id = key.1.clone();
                canonical.push(only);
            }
            continue;
        }
        let local_side = sides.remove(&true).expect("both sides are present");
        let remote_side = sides.remove(&false).expect("both sides are present");
        // Keep the side this device already has, because that is the version the
        // local configuration still agrees with; with no match keep the `:local`
        // side, which is the last writer's own record. The other side is
        // recorded so it can be brought back.
        let agrees_with_local = local_map
            .get(&key)
            .is_some_and(|entity| entity.digest == local_side.digest);
        let agrees_with_remote = local_map
            .get(&key)
            .is_some_and(|entity| entity.digest == remote_side.digest);
        let (kept, lost) = if agrees_with_remote && !agrees_with_local {
            (remote_side, local_side)
        } else {
            (local_side, remote_side)
        };
        resolutions
            .entries
            .push(lost_entry(&lost, &at, "textMerged"));
        let mut kept = kept;
        kept.entity_id = key.1;
        canonical.push(kept);
    }
    for entity in &mut canonical {
        // A v1 vault has no clock. Every migrated entity starts at the epoch, so
        // any change a device makes after the migration wins over it.
        entity.clock = Some(EntityClock {
            hlc: EPOCH_HLC.into(),
            device: String::new(),
        });
        entity.field_clocks = None;
    }
    canonical.sort_by(|left, right| {
        left.domain
            .cmp(&right.domain)
            .then(left.entity_id.cmp(&right.entity_id))
    });
    let resource_ids = canonical
        .iter()
        .flat_map(|entity| entity.resource_ids.iter().cloned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    RevisionManifest {
        format: REVISION_FORMAT.into(),
        version: FORMAT_VERSION,
        resource_ids,
        entities: canonical,
        ..revision
    }
}

/// Seed this device's capture for a first join.
///
/// The device has no acknowledged baseline, so every entity the vault and this
/// device both hold would look like two independent edits and be ordered by
/// wall clock — the coin flip the join strategy exists to avoid:
///
/// * `merge` (and its compatibility alias `preferRemote`) keeps the vault's
///   version and records this device's difference in the resolution log, so it
///   can be restored.
/// * `preferLocal` stamps this device's entities now, so they win; a vault-only
///   entity still arrives.
///
/// Either way the join produces no conflict and no approval.
pub(crate) fn seed_join(
    local: &mut RevisionManifest,
    remote: &RevisionManifest,
    prefer_local: bool,
    resolutions: &mut ResolutionLog,
    clock: &mut HlcClock,
    device: &str,
) {
    let remote_map = manifest_map(Some(remote));
    let now = Utc::now().to_rfc3339();
    let stamp = clock.stamp();
    for entity in &mut local.entities {
        let key = (entity.domain.clone(), entity.entity_id.clone());
        let Some(remote_entity) = remote_map.get(&key) else {
            // Only this device has it: ordinary new content for the vault.
            entity.clock = Some(EntityClock::from_parts(stamp.clone(), device));
            continue;
        };
        if entity.deleted {
            continue;
        }
        if prefer_local {
            entity.clock = Some(EntityClock::from_parts(stamp.clone(), device));
            continue;
        }
        if entity.digest != remote_entity.digest {
            resolutions
                .entries
                .push(lost_entry(entity, &now, "remoteWon"));
        }
        *entity = remote_entity.clone();
    }
    for entity in remote.entities.iter().cloned() {
        let key = (entity.domain.clone(), entity.entity_id.clone());
        if local
            .entities
            .iter()
            .any(|existing| existing.domain == key.0 && existing.entity_id == key.1)
        {
            continue;
        }
        local.entities.push(entity);
    }
    local.entities.sort_by(|left, right| {
        left.domain
            .cmp(&right.domain)
            .then(left.entity_id.cmp(&right.entity_id))
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config_sync::domains::{entity, DOMAIN_INSTRUCTIONS, DOMAIN_MCP};

    fn manifest(version: u32, values: Vec<PortableEntity>) -> RevisionManifest {
        RevisionManifest {
            format: REVISION_FORMAT.into(),
            version,
            revision_id: "r".into(),
            parents: vec![],
            created_at: String::new(),
            entities: values,
            resource_ids: vec![],
        }
    }

    fn candidate(entity_id: &str, payload: Value) -> PortableEntity {
        entity(
            DOMAIN_INSTRUCTIONS,
            entity_id,
            entity_id,
            payload,
            false,
            false,
            false,
            Vec::new(),
        )
    }

    fn content(entity: &PortableEntity) -> String {
        entity.payload["content"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    }

    #[test]
    fn a_v1_pair_folds_into_one_stamped_entity_and_keeps_the_other_side_restorable() {
        let v1 = manifest(
            1,
            vec![
                candidate(
                    "instructions:global:local",
                    json!({"content":"this device"}),
                ),
                candidate("instructions:global:remote", json!({"content":"the vault"})),
            ],
        );
        let mut log = ResolutionLog::default();
        let folded = fold_v1_revision(v1, &manifest(2, vec![]), &mut log);
        assert_eq!(folded.version, FORMAT_VERSION);
        assert_eq!(folded.entities.len(), 1);
        assert_eq!(folded.entities[0].entity_id, "instructions:global");
        assert_eq!(content(&folded.entities[0]), "this device");
        assert_eq!(
            folded.entities[0]
                .clock
                .as_ref()
                .map(|clock| clock.hlc.as_str()),
            Some(EPOCH_HLC)
        );
        assert_eq!(log.entries.len(), 1);
        assert_eq!(content(&log.entries[0].loser), "the vault");
    }

    #[test]
    fn one_candidate_without_a_counterpart_keeps_its_canonical_id() {
        let v1 = manifest(1, vec![candidate("mcp:one:local", json!({"id":"one"}))]);
        let mut log = ResolutionLog::default();
        let folded = fold_v1_revision(v1, &manifest(2, vec![]), &mut log);
        assert_eq!(folded.entities.len(), 1);
        assert_eq!(folded.entities[0].entity_id, "mcp:one");
        assert!(log.entries.is_empty());
    }

    #[test]
    fn a_leftover_pair_beside_its_canonical_entity_is_recorded_and_dropped() {
        let v1 = manifest(
            1,
            vec![
                candidate("instructions:global", json!({"content":"canonical"})),
                candidate("instructions:global:local", json!({"content":"left"})),
                candidate("instructions:global:remote", json!({"content":"right"})),
            ],
        );
        let mut log = ResolutionLog::default();
        let folded = fold_v1_revision(v1, &manifest(2, vec![]), &mut log);
        assert_eq!(folded.entities.len(), 1);
        assert_eq!(content(&folded.entities[0]), "canonical");
        assert_eq!(log.entries.len(), 2);
    }

    #[test]
    fn a_first_join_keeps_the_vault_by_default_and_records_the_local_difference() {
        let local_entity = entity(
            DOMAIN_MCP,
            "mcp:one",
            "one",
            json!({"id":"one","label":"local"}),
            false,
            false,
            false,
            Vec::new(),
        );
        let vault_entity = entity(
            DOMAIN_MCP,
            "mcp:one",
            "one",
            json!({"id":"one","label":"vault"}),
            false,
            false,
            false,
            Vec::new(),
        );
        let vault_only = entity(
            DOMAIN_MCP,
            "mcp:two",
            "two",
            json!({"id":"two"}),
            false,
            false,
            false,
            Vec::new(),
        );
        let remote = manifest(2, vec![vault_entity.clone(), vault_only.clone()]);
        let mut local = manifest(2, vec![local_entity.clone()]);
        let mut log = ResolutionLog::default();
        seed_join(
            &mut local,
            &remote,
            false,
            &mut log,
            &mut HlcClock::default(),
            "device",
        );
        let merged = super::manifest_map(Some(&local));
        assert_eq!(
            merged[&(DOMAIN_MCP.to_string(), "mcp:one".to_string())].digest,
            vault_entity.digest
        );
        assert!(merged.contains_key(&(DOMAIN_MCP.to_string(), "mcp:two".to_string())));
        assert_eq!(log.entries.len(), 1);
        assert_eq!(log.entries[0].loser.payload["label"], "local");
    }

    #[test]
    fn preferring_local_keeps_this_devices_version_and_still_receives_the_vault() {
        let local_entity = entity(
            DOMAIN_MCP,
            "mcp:one",
            "one",
            json!({"id":"one","label":"local"}),
            false,
            false,
            false,
            Vec::new(),
        );
        let vault_entity = entity(
            DOMAIN_MCP,
            "mcp:one",
            "one",
            json!({"id":"one","label":"vault"}),
            false,
            false,
            false,
            Vec::new(),
        );
        let remote = manifest(2, vec![vault_entity]);
        let mut local = manifest(2, vec![local_entity]);
        let mut log = ResolutionLog::default();
        seed_join(
            &mut local,
            &remote,
            true,
            &mut log,
            &mut HlcClock::default(),
            "device",
        );
        assert_eq!(local.entities[0].payload["label"], "local");
        assert!(local.entities[0].clock.is_some());
        assert!(log.entries.is_empty());
    }
}
