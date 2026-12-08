//! A cloud acknowledgement and its local projection are one atomic record.
//!
//! `shared` is the last revision this device merged; `observed` is what this
//! device looked like right after it applied that revision. Comparing a new
//! capture against `observed` says whether the user changed anything here;
//! comparing it against `shared` says what the vault already knows. Credential
//! opt-outs and device-local overlays must not manufacture local edits, and an
//! unacknowledged local edit must not be absorbed because another entity was
//! written.

use super::*;

#[derive(Serialize, Deserialize)]
pub(crate) struct Baseline {
    pub shared: RevisionManifest,
    pub observed: RevisionManifest,
    /// The vault's device roster as of this acknowledgement, so a local run
    /// republishes it without another read.
    #[serde(default)]
    pub devices: Vec<DeviceStamp>,
}

pub(super) fn load(st: &AppState, key: &VaultKey) -> Result<Option<Baseline>> {
    let baseline: Option<Baseline> =
        load_encrypted(st, key, "local-base", &local_path(st, "base.bin")?)?;
    Ok(baseline.map(|mut baseline| {
        domains::retain_portable_entities(&mut baseline.shared);
        domains::retain_portable_entities(&mut baseline.observed);
        baseline
    }))
}

pub(super) fn store(
    st: &AppState,
    key: &VaultKey,
    shared: &RevisionManifest,
    observed: &RevisionManifest,
    devices: &[DeviceStamp],
) -> Result<()> {
    persist_encrypted(
        st,
        key,
        "local-base",
        &local_path(st, "base.bin")?,
        &Baseline {
            shared: shared.clone(),
            observed: observed.clone(),
            devices: devices.to_vec(),
        },
    )
}

/// One device's `shared` projection after an apply: every entity the apply
/// acknowledged, and nothing else changed.
pub(super) fn acknowledged(
    previous: Option<&RevisionManifest>,
    merged: &RevisionManifest,
    applied: &BTreeSet<(String, String)>,
) -> RevisionManifest {
    let mut values = manifest_map(previous);
    for entity in &merged.entities {
        if !applied.contains(&entity_key(entity)) {
            continue;
        }
        values.insert(entity_key(entity), entity.clone());
    }
    let mut entities: Vec<_> = values.into_values().collect();
    entities.sort_by_key(entity_key);
    RevisionManifest {
        entities,
        ..merged.clone()
    }
}

/// What one device did with the merged revision: which entities changed, and
/// whether the local application is complete.
#[derive(Debug, Default)]
pub(super) struct ApplyReport {
    pub applied: BTreeSet<(String, String)>,
    pub skipped: BTreeSet<(String, String)>,
}

impl ApplyReport {
    pub(super) fn is_complete(&self) -> bool {
        self.skipped.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::merge_v2::same_version;
    use super::*;

    fn entity(id: &str, digest: &str) -> PortableEntity {
        let mut value = super::domains::entity(
            domains::DOMAIN_APPLICATION,
            id,
            id,
            json!({"theme": digest}),
            false,
            false,
            false,
            Vec::new(),
        );
        value.digest = digest.into();
        value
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

    #[test]
    fn acknowledging_one_entity_keeps_the_others_as_they_were() {
        let previous = manifest(vec![entity("a", "1"), entity("b", "1")]);
        let merged = manifest(vec![entity("a", "2"), entity("b", "1")]);
        let applied = BTreeSet::from([("application".to_string(), "a".to_string())]);
        let next = acknowledged(Some(&previous), &merged, &applied);
        assert_eq!(next.entities[0].digest, "2");
        // An unacknowledged entity keeps the previous acknowledgement, so the
        // next run still sees it as pending instead of as an already-merged one.
        assert_eq!(next.entities[1].digest, "1");
    }

    #[test]
    fn an_unacknowledged_local_edit_is_not_hidden_by_the_baseline() {
        let base = entity("a", "1");
        let before = manifest(vec![base.clone()]);
        let mut current = manifest(vec![entity("a", "2")]);
        current.entities[0].digest = "2".into();
        let observed = manifest(vec![base]);
        let acknowledged_now = acknowledged(Some(&before), &current, &BTreeSet::new());
        assert_eq!(acknowledged_now.entities, before.entities);
        assert!(!same_version(
            &current.entities[0],
            &observed.entities[0]
        ));
    }
}
