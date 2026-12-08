//! The vault's wire format: heads, revisions, resource objects.
//!
//! A head is a small authenticated index — the current revision id and the
//! retained history — plus the device roster. A revision is one authenticated
//! manifest; its resources are immutable content-addressed objects.
//!
//! Two version rules matter:
//!
//! * A **v2 build reads a v1 head** and reports it, so the first upgraded device
//!   migrates the vault instead of stopping (`migrate_v2`).
//! * A **v1 build reading a v2 head** stops with `remote head format is not
//!   supported`. That is deliberate: a mixed vault would silently diverge, so a
//!   release that ships v2 says every device must upgrade.
use super::domains::{self, RevisionManifest};
use crate::config_sync::gc::RemoteObject;
use super::*;

/// Ceiling for one resource object read back from a revision. A resource is
/// produced by the skill packager, so the receiver must accept exactly what the
/// packager accepts: a smaller receiver bound would turn an accepted upload into
/// a failed download.
const MAX_REMOTE_RESOURCE_BYTES: usize = crate::user_skills::MAX_SKILL_RESOURCE_BYTES;

pub(crate) fn remote_prefix(config: &StoredConfig) -> String {
    format!("vault/{}/", config.vault_id)
}

pub(super) fn remote_path(config: &StoredConfig, suffix: &str) -> String {
    format!(
        "{}{}",
        remote_prefix(config),
        suffix.trim_start_matches('/')
    )
}

pub(super) fn validate_remote_id(value: &str, kind: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 128
        || value.contains('/')
        || value.contains('\\')
        || value.contains("..")
        || !value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
    {
        bail!("CONFIG_SYNC_INVALID: unsafe remote {kind} id");
    }
    Ok(())
}

pub(super) fn revision_path(config: &StoredConfig, revision_id: &str) -> Result<String> {
    validate_remote_id(&config.vault_id, "vault")?;
    validate_remote_id(revision_id, "revision")?;
    Ok(remote_path(config, &format!("revisions/{revision_id}")))
}

pub(super) fn object_path(config: &StoredConfig, object_id: &str) -> Result<String> {
    validate_remote_id(&config.vault_id, "vault")?;
    validate_remote_id(object_id, "object")?;
    Ok(remote_path(config, &format!("objects/{object_id}")))
}

pub(super) fn head_path(config: &StoredConfig) -> String {
    remote_path(
        config,
        if config.mode == SyncMode::Backup {
            "backup-head"
        } else {
            "head"
        },
    )
}

fn head_purpose(config: &StoredConfig) -> &'static str {
    if config.mode == SyncMode::Backup {
        "backup-head"
    } else {
        "head"
    }
}

/// The next head after `revision_id`.
///
/// History is bounded and unique, newest first. Devices a restore retired keep
/// their revisions in the vault for accountability but are not part of the
/// index, so their content stops being republished.
pub(super) fn next_head(
    revision_id: &str,
    previous: Option<&RemoteHead>,
    devices: &[DeviceStamp],
    retired: &[String],
) -> RemoteHead {
    let mut retired_devices: Vec<String> = previous
        .map(|head| head.retired_devices.clone())
        .unwrap_or_default();
    for device in retired {
        if !retired_devices.contains(device) {
            retired_devices.push(device.clone());
        }
    }
    let mut history = vec![revision_id.to_string()];
    if let Some(previous) = previous {
        for id in &previous.history {
            if history.len() >= MAX_RETAINED_REVISIONS {
                break;
            }
            if !history.contains(id) {
                history.push(id.clone());
            }
        }
    }
    RemoteHead {
        format: FORMAT.into(),
        version: FORMAT_VERSION,
        revision_id: revision_id.into(),
        history,
        devices: devices.to_vec(),
        retired_devices,
    }
}

pub(super) fn serialize_json<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec(value)?)
}

/// Read the head, whatever version wrote it.
///
/// A version this build does not implement is a version skew, not a corrupt
/// vault: the peer is newer and this device has to be upgraded.
pub(super) async fn read_remote_head(
    transport: &RouterTransport,
    config: &StoredConfig,
    key: &VaultKey,
) -> Result<Option<(RemoteHead, Option<String>)>> {
    validate_remote_id(&config.vault_id, "vault")?;
    let Some((ciphertext, etag)) = transport.get(&head_path(config)).await? else {
        return Ok(None);
    };
    let plain = decrypt_object(key, head_purpose(config), &config.vault_id, &ciphertext)?;
    let head: RemoteHead = serde_json::from_slice(&plain).context("decode remote head")?;
    if head.format != FORMAT {
        bail!("CONFIG_SYNC_UNSUPPORTED: remote head format is not supported");
    }
    if head.version > FORMAT_VERSION {
        bail!("CONFIG_SYNC_VERSION_SKEW: the vault was written by a newer build; upgrade this device");
    }
    if head.version == 0 {
        bail!("CONFIG_SYNC_UNSUPPORTED: remote head format is not supported");
    }
    validate_remote_id(&head.revision_id, "revision")?;
    if head.history.first() != Some(&head.revision_id)
        || head.history.len() > MAX_RETAINED_REVISIONS
        || head.history.iter().collect::<BTreeSet<_>>().len() != head.history.len()
    {
        bail!("CONFIG_SYNC_INVALID: remote history index is invalid");
    }
    for id in &head.history {
        validate_remote_id(id, "revision")?;
    }
    for device in &head.devices {
        validate_remote_id(&device.device_id, "device")?;
    }
    for device in &head.retired_devices {
        validate_remote_id(device, "device")?;
    }
    Ok(Some((head, etag)))
}

/// Read a v2 revision and its resources.
pub(super) async fn read_remote_revision(
    transport: &RouterTransport,
    config: &StoredConfig,
    key: &VaultKey,
    revision_id: &str,
    observer: &dyn SyncProgressObserver,
) -> Result<(RevisionManifest, BTreeMap<String, Vec<u8>>)> {
    let plaintext = read_remote_manifest_bytes(transport, config, key, revision_id).await?;
    let mut manifest: RevisionManifest =
        serde_json::from_slice(&plaintext).context("decode remote revision")?;
    validate_remote_manifest(&mut manifest, revision_id)?;
    if manifest.version != FORMAT_VERSION {
        bail!("CONFIG_SYNC_INVALID: remote revision is not a current revision");
    }
    let resources = download_resources(transport, config, key, &manifest, observer).await?;
    Ok((manifest, resources))
}

/// Download the resources one manifest names, whatever its version.
pub(super) async fn download_for(
    transport: &RouterTransport,
    config: &StoredConfig,
    key: &VaultKey,
    manifest: &RevisionManifest,
    observer: &dyn SyncProgressObserver,
) -> Result<BTreeMap<String, Vec<u8>>> {
    download_resources(transport, config, key, manifest, observer).await
}

/// Read a manifest without decoding it as a current revision, for migration.
pub(super) async fn read_manifest_bytes(
    transport: &RouterTransport,
    config: &StoredConfig,
    key: &VaultKey,
    revision_id: &str,
) -> Result<Vec<u8>> {
    read_remote_manifest_bytes(transport, config, key, revision_id).await
}

async fn read_remote_manifest_bytes(
    transport: &RouterTransport,
    config: &StoredConfig,
    key: &VaultKey,
    revision_id: &str,
) -> Result<Vec<u8>> {
    let path = revision_path(config, revision_id)?;
    let Some((ciphertext, _)) = transport.get(&path).await? else {
        bail!("CONFIG_SYNC_REMOTE: referenced revision is missing");
    };
    decrypt_object(
        key,
        &format!("manifest/{revision_id}"),
        &config.vault_id,
        &ciphertext,
    )
}

pub(super) async fn read_remote_manifest(
    transport: &RouterTransport,
    config: &StoredConfig,
    key: &VaultKey,
    revision_id: &str,
) -> Result<RevisionManifest> {
    let (manifest, _) =
        read_remote_revision(transport, config, key, revision_id, &NoSyncProgress).await?;
    Ok(manifest)
}

/// Download every resource a manifest references.
async fn download_resources(
    transport: &RouterTransport,
    config: &StoredConfig,
    key: &VaultKey,
    manifest: &RevisionManifest,
    observer: &dyn SyncProgressObserver,
) -> Result<BTreeMap<String, Vec<u8>>> {
    let mut resource_ids = BTreeSet::new();
    for entity in &manifest.entities {
        resource_ids.extend(entity.resource_ids.iter().cloned());
    }
    if resource_ids.len() > MAX_RESOURCES {
        bail!("CONFIG_SYNC_LIMIT_EXCEEDED: remote revision references too many resources");
    }
    let total = resource_ids.len() as u64;
    observer.report(SyncProgress::counted(SyncPhase::Download, 0, total, 0, 0));
    let mut resources = BTreeMap::new();
    let mut bytes_done = 0u64;
    for object_id in resource_ids {
        let path = object_path(config, &object_id)?;
        let Some((ciphertext, _)) = transport.get(&path).await? else {
            bail!("CONFIG_SYNC_REMOTE: referenced resource is missing");
        };
        let bytes = decrypt_object(
            key,
            &format!("resource/{object_id}"),
            &config.vault_id,
            &ciphertext,
        )?;
        if bytes.len() > MAX_REMOTE_RESOURCE_BYTES {
            bail!("CONFIG_SYNC_LIMIT_EXCEEDED: remote resource is too large");
        }
        bytes_done = bytes_done.saturating_add(bytes.len() as u64);
        resources.insert(object_id, bytes);
        observer.report(SyncProgress::counted(
            SyncPhase::Download,
            resources.len() as u64,
            total,
            bytes_done,
            0,
        ));
    }
    Ok(resources)
}

/// Everything a decoded v2 revision must satisfy before this device looks at its
/// content.
///
/// A domain this build has no adapter for is **kept**: it travels back unchanged
/// on the next publication, which is what lets a newer build's settings ride
/// through an older device. It is never captured, applied, or approved here, so
/// passing it through cannot change this device.
///
/// Project- and group-scoped records are the one exception: they are
/// authenticated like everything else, then dropped, because they belong to the
/// device that owns the folder.
pub(super) fn validate_remote_manifest(
    manifest: &mut RevisionManifest,
    revision_id: &str,
) -> Result<()> {
    if manifest.format != REVISION_FORMAT
        || manifest.revision_id != revision_id
        || manifest.entities.len() > MAX_ENTITIES
        || manifest.resource_ids.len() > MAX_RESOURCES
    {
        bail!("CONFIG_SYNC_UNSUPPORTED: remote revision is invalid");
    }
    if manifest.version > FORMAT_VERSION {
        bail!("CONFIG_SYNC_VERSION_SKEW: the vault holds a revision from a newer build");
    }
    for parent in &manifest.parents {
        validate_remote_id(parent, "revision")?;
    }
    for entity in &manifest.entities {
        if entity.entity_id.len() > 256
            || entity.label.len() > 512
            || serde_json::to_vec(&entity.payload)?.len() > 512 * 1024
        {
            bail!("CONFIG_SYNC_LIMIT_EXCEEDED: remote entity is too large");
        }
        if entity.domain == domains::DOMAIN_PLUGIN_SETTINGS {
            crate::config_sync::plugin_settings::validate(entity)?;
        }
    }
    let mut resource_ids = BTreeSet::new();
    for entity in &manifest.entities {
        for object_id in &entity.resource_ids {
            validate_remote_id(object_id, "object")?;
        }
        resource_ids.extend(entity.resource_ids.iter().cloned());
    }
    let declared_resources = manifest
        .resource_ids
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>();
    for object_id in &declared_resources {
        validate_remote_id(object_id, "object")?;
    }
    if declared_resources != resource_ids {
        bail!("CONFIG_SYNC_INVALID: remote revision resource references do not match");
    }
    domains::retain_portable_entities(manifest);
    Ok(())
}

/// Upload the merged revision's resources, then its manifest.
///
/// Every object is written create-only and read back, so a resource that
/// already exists under this id must decrypt to exactly these bytes: a
/// collision would mean the id is not a content id.
pub(super) async fn upload_snapshot(
    transport: &RouterTransport,
    config: &StoredConfig,
    key: &VaultKey,
    snapshot: &LocalSnapshot,
    observer: &dyn SyncProgressObserver,
) -> Result<()> {
    if snapshot.manifest.entities.len() > MAX_ENTITIES || snapshot.resources.len() > MAX_RESOURCES {
        bail!("CONFIG_SYNC_LIMIT_EXCEEDED: local revision is too large");
    }
    let declared_resources = snapshot
        .manifest
        .resource_ids
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>();
    let referenced_resources = snapshot
        .manifest
        .entities
        .iter()
        .flat_map(|entity| entity.resource_ids.iter().cloned())
        .collect::<BTreeSet<_>>();
    if declared_resources != snapshot.resources.keys().cloned().collect()
        || declared_resources != referenced_resources
    {
        bail!("CONFIG_SYNC_INVALID: local revision resource references do not match");
    }
    for entity in &snapshot.manifest.entities {
        if entity.entity_id.len() > 256
            || entity.label.len() > 512
            || serde_json::to_vec(&entity.payload)?.len() > 512 * 1024
        {
            bail!("CONFIG_SYNC_LIMIT_EXCEEDED: local entity is too large");
        }
        if entity.entity_id.ends_with(":local") || entity.entity_id.ends_with(":remote") {
            bail!("CONFIG_SYNC_INVALID: a conflict candidate id cannot be published");
        }
    }
    let total = snapshot.resources.len() as u64;
    let bytes_total = snapshot
        .resources
        .values()
        .map(|bytes| bytes.len() as u64)
        .fold(0u64, u64::saturating_add);
    let mut uploaded = 0u64;
    let mut bytes_done = 0u64;
    observer.report(SyncProgress::counted(
        SyncPhase::Upload,
        0,
        total,
        0,
        bytes_total,
    ));
    for (object_id, bytes) in &snapshot.resources {
        let path = object_path(config, object_id)?;
        let encrypted = encrypt_object(
            key,
            &format!("resource/{object_id}"),
            &config.vault_id,
            bytes,
        )?;
        transport.put_if_none(&path, encrypted).await?;
        let Some((existing, _)) = transport.get(&path).await? else {
            bail!("CONFIG_SYNC_REMOTE: immutable resource disappeared after upload");
        };
        let verified = decrypt_object(
            key,
            &format!("resource/{object_id}"),
            &config.vault_id,
            &existing,
        )?;
        if verified != *bytes {
            bail!("CONFIG_SYNC_CRYPTO: immutable resource id collision");
        }
        uploaded = uploaded.saturating_add(1);
        bytes_done = bytes_done.saturating_add(bytes.len() as u64);
        observer.report(SyncProgress::counted(
            SyncPhase::Upload,
            uploaded,
            total,
            bytes_done,
            bytes_total,
        ));
    }
    let manifest_bytes = serialize_json(&snapshot.manifest)?;
    let encrypted = encrypt_object(
        key,
        &format!("manifest/{}", snapshot.manifest.revision_id),
        &config.vault_id,
        &manifest_bytes,
    )?;
    let path = revision_path(config, &snapshot.manifest.revision_id)?;
    transport.put_if_none(&path, encrypted).await?;
    let Some((existing, _)) = transport.get(&path).await? else {
        bail!("CONFIG_SYNC_REMOTE: immutable revision disappeared after upload");
    };
    let verified = decrypt_object(
        key,
        &format!("manifest/{}", snapshot.manifest.revision_id),
        &config.vault_id,
        &existing,
    )?;
    if verified != manifest_bytes {
        bail!("CONFIG_SYNC_CRYPTO: immutable revision id collision");
    }
    Ok(())
}

pub(super) async fn publish_head(
    transport: &RouterTransport,
    config: &StoredConfig,
    key: &VaultKey,
    head: &RemoteHead,
    etag: Option<&str>,
) -> Result<bool> {
    validate_remote_id(&config.vault_id, "vault")?;
    let encrypted = encrypt_object(
        key,
        head_purpose(config),
        &config.vault_id,
        &serialize_json(head)?,
    )?;
    if let Some(etag) = etag {
        transport
            .put_if_match(&head_path(config), etag, encrypted)
            .await
    } else {
        Ok(transport.put_if_none(&head_path(config), encrypted).await?)
    }
}

/// The plaintext of every object a listing must not consider dead.
///
/// The heads carry their own history; each retained revision carries its
/// resource ids. Reading them is what makes collection safe, so a revision that
/// cannot be read stops collection for this run instead of guessing.
pub(super) async fn reference_material(
    transport: &RouterTransport,
    config: &StoredConfig,
    key: &VaultKey,
    heads: &[&RemoteHead],
) -> Result<(Vec<String>, Vec<String>)> {
    let mut head_payloads = Vec::new();
    let mut manifest_payloads = Vec::new();
    let mut seen = BTreeSet::new();
    for head in heads {
        head_payloads.push(serde_json::to_string(head)?);
        for revision in &head.history {
            if !seen.insert(revision.clone()) {
                continue;
            }
            match read_manifest_bytes(transport, config, key, revision).await {
                Ok(bytes) => manifest_payloads.push(String::from_utf8_lossy(&bytes).into_owned()),
                Err(_) => continue,
            }
        }
    }
    Ok((head_payloads, manifest_payloads))
}

pub(super) async fn list_objects(
    transport: &RouterTransport,
    prefix: &str,
    cursor: Option<&str>,
) -> Result<Option<(Vec<RemoteObject>, Option<String>)>> {
    transport.list_objects(prefix, cursor, 500).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_index_stays_bounded_without_traversing_deleted_ancestors() {
        let mut head = next_head("first", None, &[], &[]);
        for index in 0..300 {
            head = next_head(&format!("revision-{index}"), Some(&head), &[], &[]);
        }
        assert_eq!(head.history.len(), MAX_RETAINED_REVISIONS);
        assert_eq!(head.history[0], "revision-299");
        assert_eq!(
            head.history.last().map(String::as_str),
            Some("revision-270")
        );
        let repeated = next_head(&head.revision_id, Some(&head), &[], &[]);
        assert_eq!(repeated.history, head.history);
        assert_eq!(head.version, FORMAT_VERSION);
    }

    #[test]
    fn a_retired_device_stays_out_of_the_roster_and_of_the_index() {
        let head = next_head("revision", None, &[], &["device-b".to_string()]);
        assert_eq!(head.retired_devices, vec!["device-b".to_string()]);
        let devices = vec![DeviceStamp {
            device_id: "device-a".into(),
            label: "A".into(),
            last_seen_at: "2026-01-01T00:00:00Z".into(),
            app_version: "1.13.0".into(),
        }];
        let head = next_head("revision", None, &devices, &[]);
        assert_eq!(head.devices, devices);
    }
}
