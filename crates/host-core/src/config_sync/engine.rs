//! The sync engine: what this device publishes, what it applies, and the state
//! both are derived from.
//!
//! One run is a single pass: capture this device (`domains::capture`, which
//! reports what it could not read instead of failing), read the vault head and
//! revision, merge them on entity clocks (`merge_v2`), publish the merged
//! revision under a conditional write, then apply it locally. Nothing about a
//! divergent peer is ever published as a candidate, and only an explicit
//! tombstone deletes anything.
//!
//! What still needs the user is one narrow thing: a change to an execution
//! surface (an MCP server's command, arguments, transport, address, working
//! directory, or env/header key set), a credential write, or a plugin
//! installation. Those entities keep this device's current value until the user
//! answers, and every other entity in the same run still applies: approvals do
//! not block each other.
use super::clock::{self, HlcClock};
use super::domains::{
    self, CategorySelection, LocalSnapshot, PortableEntity, RevisionManifest, SkippedEntity,
    DOMAIN_MCP, DOMAIN_PLUGINS, DOMAIN_PROVIDERS,
};
use super::merge_v2;
use baseline::Baseline;
#[path = "migrate_v2.rs"]
pub(super) mod migrate_v2;
use super::resolutions::{self, ResolutionLog};
use super::{
    approval_reason_is_asked, create_vault, decrypt_object, encrypt_object, is_conflict_candidate,
    rewrap_vault, unlock_vault, vault_key_b64, vault_key_from_b64, RouterConfig, RouterTransport,
    VaultHeader, VaultKey, FORMAT, FORMAT_VERSION, MAX_DEVICES, MAX_ENTITIES, MAX_RESOURCES,
    MAX_RETAINED_REVISIONS, REVISION_FORMAT,
};
use crate::agent_capabilities::CapabilityLevel;
use crate::config_sync::capture_cache;
use crate::mcp_servers::McpServerInput;
use crate::providers;
use crate::state::AppState;
use anyhow::{anyhow, bail, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::sync::{mpsc, Mutex};
use uuid::Uuid;

#[path = "apply.rs"]
mod apply;
#[path = "baseline.rs"]
pub(super) mod baseline;
#[path = "connection.rs"]
pub(super) mod connection;
use connection::configured_account as configured_account_check;
use connection::{account_transport, config_from_input, resolve_account, RouterConnection};
#[cfg(test)]
#[path = "engine_behavior_tests.rs"]
mod behavior_tests;
#[path = "coordinator.rs"]
pub(super) mod coordinator;
#[cfg(test)]
#[path = "engine_credential_key_tests.rs"]
mod credential_key_tests;
#[cfg(test)]
#[path = "engine_test_support.rs"]
pub(crate) mod engine_test_support;
#[path = "handlers.rs"]
mod handlers;
#[path = "engine_history.rs"]
mod history;
#[cfg(test)]
#[path = "engine_link_refusal_tests.rs"]
mod link_refusal_tests;
#[path = "progress.rs"]
mod progress;
#[path = "engine_remote.rs"]
pub(super) mod remote;
#[cfg(test)]
#[path = "engine_state_tests.rs"]
mod state_tests;
#[cfg(test)]
#[path = "engine_v2_tests.rs"]
mod v2_tests;
pub(crate) use apply::{apply_entity, mapped_project_paths};
pub(crate) use coordinator::{sync_if_enabled, sync_now};
pub(crate) use handlers::{
    approve, change_password, configure, disconnect, get_state, list_history, list_resolutions,
    map_project, pause, reject, restore, restore_resolution, set_skill_choice, test, unlock,
};
use progress::{NoSyncProgress, ProgressNotifier, SyncPhase, SyncProgress, SyncProgressObserver};
use remote::{
    next_head, publish_head, read_manifest_bytes, read_remote_head, read_remote_manifest,
    read_remote_revision, upload_snapshot, validate_remote_id,
};

const CONFIG_NS: &str = "configSyncRouter";
const CONFIG_KEY: &str = "config";
const MAX_RETRIES: usize = 3;
/// A version-skewed or unsupported vault is retried slowly rather than stopped:
/// the peer that has to upgrade may never touch this device again.
const VERSION_RETRY_SECONDS: i64 = 30 * 60;
/// Network failures back off here; an ordinary error is retried on the next tick.
const MAX_BACKOFF_SECONDS: i64 = 300;
const LOCAL_DEBOUNCE_SECONDS: i64 = 30;
const REMOTE_POLL_SECONDS: i64 = 300;

/// The error code that means "the vault was written by a newer build".
pub(crate) const VERSION_SKEW_CODE: &str = "VERSION_SKEW";

/// What a device joining an existing vault does with its own configuration.
///
/// A new device has no acknowledged baseline, so without an answer the vault and
/// the device would look like two simultaneous independent edits. The strategy is
/// the answer:
///
/// * `merge` keeps the vault's version and records this device's differences in
///   the resolution log, so they can be restored.
/// * `preferRemote` is a compatibility alias for `merge`, kept so an older
///   draft or an older renderer cannot fail to configure. The interface no
///   longer offers it: two names for one outcome made the user choose between
///   two labels for a single decision.
/// * `preferLocal` keeps this device's version, and a vault-only item still
///   arrives.
///
/// It is read only while this device has no baseline: once a device has synced,
/// the ordinary clock order applies.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum JoinStrategy {
    #[default]
    Merge,
    PreferRemote,
    PreferLocal,
}

impl JoinStrategy {
    fn parse(value: Option<&Value>) -> Result<Self> {
        match value.and_then(Value::as_str) {
            None | Some("merge") => Ok(Self::Merge),
            Some("preferRemote") => Ok(Self::PreferRemote),
            Some("preferLocal") => Ok(Self::PreferLocal),
            Some(_) => bail!("CONFIG_SYNC_INVALID: unsupported join strategy"),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SyncMode {
    #[default]
    Sync,
    Backup,
}

fn new_device_id() -> String {
    Uuid::new_v4().to_string()
}

/// The stored configuration, version 2.
///
/// Version 1 of this record carried `resolved_conflicts`, `dismissed` and the
/// project mappings. Those are decoded for compatibility and then cleared: v2
/// keeps no conflict choices because it never produces a conflict, and the
/// project mappings fed a workflow that no longer exists. Everything a device
/// needs to keep syncing — its vault identity, categories, mode, oversized-skill
/// answers, plugin intents — is preserved.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredConfig {
    pub format: String,
    pub version: u32,
    #[serde(flatten)]
    pub connection: RouterConnection,
    pub mode: SyncMode,
    pub state_id: String,
    pub device_label: String,
    pub device_id: String,
    pub categories: BTreeMap<String, bool>,
    pub include_secrets: bool,
    pub include_memory: bool,
    pub automatic_sync: bool,
    pub enabled: bool,
    pub paused: bool,
    pub vault_id: String,
    pub vault_header: VaultHeader,
    #[serde(default)]
    pub last_run_at: Option<String>,
    #[serde(default)]
    pub last_success_at: Option<String>,
    #[serde(default)]
    pub last_revision_id: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub last_error_code: Option<String>,
    #[serde(default)]
    pub last_local_digest: Option<String>,
    #[serde(default)]
    pub local_change_seen_at: Option<String>,
    #[serde(default)]
    pub retry_count: u32,
    #[serde(default)]
    pub next_retry_at: Option<String>,
    #[serde(default)]
    pub project_mappings: BTreeMap<String, String>,
    #[serde(default)]
    pub project_group_mappings: BTreeMap<String, Vec<String>>,
    /// The v1 conflict dismissals. Decoded and cleared on migration.
    #[serde(default)]
    pub dismissed: BTreeMap<String, String>,
    /// The v1 conflict choices. Decoded and cleared on migration.
    #[serde(default)]
    pub resolved_conflicts: Vec<Value>,
    /// Approved plugin installation intent without plugin bytes or grants.
    #[serde(default)]
    pub plugin_intents: BTreeMap<String, Value>,
    #[serde(default)]
    pub recovery_points: Vec<String>,
    /// The user's answer for a skill folder larger than one package: `document`
    /// publishes its `SKILL.md` alone, `skip` keeps it out of the synced set.
    /// An absent skill is still an open question and syncs nothing (ADR 0303
    /// amendment 2).
    #[serde(default)]
    pub oversized_skills: BTreeMap<String, String>,
    /// The vault namespace the router derived for this account, when the router
    /// reports one. It is what lets a rotated AccessKey keep the same vault.
    #[serde(default)]
    pub namespace_id: Option<String>,
    /// The last stamp this device wrote, so a restart continues the clock.
    #[serde(default)]
    pub hlc: Option<String>,
    /// A local capture retired by a destructive restore, published on the next
    /// run only if this device still looks unchanged.
    #[serde(default)]
    pub restore_intent: Option<RestoreIntent>,
    /// The app version this build reported to the vault, so an upgrade can
    /// clear a version-skew stop.
    #[serde(default)]
    pub app_version: Option<String>,
    /// When the last cloud garbage collection ran.
    #[serde(default)]
    pub last_gc_at: Option<String>,
    /// What this device does the first time it joins an existing vault.
    #[serde(default)]
    pub join_strategy: JoinStrategy,
    /// Whether the version 1 pending bundle was retired. v1 staged a whole
    /// revision; v2 keeps no such journal, so the file is finished and removed
    /// once and this flag keeps it retired.
    #[serde(default)]
    pub v1_pending_retired: bool,
}

/// One device's presence in the vault roster.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeviceStamp {
    pub device_id: String,
    pub label: String,
    pub last_seen_at: String,
    #[serde(default)]
    pub app_version: String,
}

/// A capture this device retired so a restore could apply, waiting to be
/// published as the next revision.
///
/// Restoring an older revision is destructive: the capture at that moment is
/// this device's own work, and it must not be lost. It is written here, applied
/// locally, and only published when this device still looks exactly as it did,
/// so the restore reaches the other devices as one ordinary revision.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreIntent {
    /// The capture the user asked to restore.
    pub target: RevisionManifest,
    /// What this device held when it accepted the restore.
    pub local_before: RevisionManifest,
    /// The restore's own `shared` projection.
    pub acknowledged: RevisionManifest,
    #[serde(default)]
    pub resources: BTreeMap<String, Vec<u8>>,
    #[serde(default)]
    pub devices: Vec<DeviceStamp>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHead {
    pub format: String,
    pub version: u32,
    pub revision_id: String,
    pub history: Vec<String>,
    /// The vault's device roster. Absent in a v1 head.
    #[serde(default)]
    pub devices: Vec<DeviceStamp>,
    /// Device ids removed through a history restore. Their revisions stay in
    /// the vault for accountability, but their content is not part of it.
    #[serde(default)]
    pub retired_devices: Vec<String>,
}

/// What this device decided for one remote entity before writing it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingApproval {
    pub entity: PortableEntity,
    pub reason: String,
    /// The resource bodies the accepted entity needs. They travel with the held
    /// entity so an acceptance does not have to re-read the vault, whose head
    /// may already have moved on.
    #[serde(default)]
    pub resources: BTreeMap<String, Vec<u8>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingBundle {
    pub approvals: Vec<PendingApproval>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicPendingApproval {
    id: String,
    domain: String,
    entity_id: String,
    label: String,
    reason: String,
    digest: String,
    created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    mapping_key: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicProjectMapping {
    logical_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    paths: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicHistoryEntry {
    revision_id: String,
    created_at: String,
    parent_revision_ids: Vec<String>,
    entity_count: usize,
    resource_count: usize,
    current: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicDevice {
    device_id: String,
    label: String,
    last_seen_at: String,
    app_version: String,
    this_device: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicResolution {
    id: String,
    at: String,
    domain: String,
    entity_id: String,
    label: String,
    outcome: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicStorage {
    used_bytes: u64,
    quota_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryPoint {
    format: String,
    version: u32,
    created_at: String,
    base: Option<RevisionManifest>,
    snapshot: LocalSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicState {
    configured: bool,
    enabled: bool,
    paused: bool,
    locked: bool,
    status: String,
    /// Whether a Minih Router account row with a token exists right now.
    account_connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    account_endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_label: Option<String>,
    mode: SyncMode,
    categories: BTreeMap<String, bool>,
    include_secrets: bool,
    include_memory: bool,
    automatic_sync: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_success_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_revision_id: Option<String>,
    pending_approvals: Vec<PublicPendingApproval>,
    mappings: Vec<PublicProjectMapping>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<domains::PreviewCounts>,
    /// Skills whose package is too large for one revision. The interface names
    /// them so a partial sync is never mistaken for a complete one.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    skipped_packages: Vec<domains::SkippedSkillPackage>,
    /// Every entity this device could not read, whatever the reason.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    skipped_entities: Vec<SkippedEntity>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    devices: Vec<PublicDevice>,
    #[serde(skip_serializing_if = "is_zero")]
    recent_resolution_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolutions: Option<Vec<PublicResolution>>,
    /// Why the last capture could not be read, when it could not be. The page
    /// shows this instead of guessing that the account is disconnected.
    #[serde(skip_serializing_if = "Option::is_none")]
    state_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    storage: Option<PublicStorage>,
}

fn is_zero(value: &usize) -> bool {
    *value == 0
}

impl StoredConfig {
    /// Whether this device's first join should keep its own configuration.
    pub(crate) fn join_strategy_prefers_local(&self) -> bool {
        self.join_strategy == JoinStrategy::PreferLocal
    }
}

fn default_categories() -> BTreeMap<String, bool> {
    CategorySelection::all_selected().0
}

fn selection(config: &StoredConfig) -> CategorySelection {
    let mut values = default_categories();
    values.extend(
        config
            .categories
            .iter()
            .filter(|(domain, _)| {
                domains::ALL_DOMAINS.contains(&domain.as_str()) || domain.as_str() == "credentials"
            })
            .map(|(domain, selected)| (domain.clone(), *selected)),
    );
    values.insert("credentials".to_string(), config.include_secrets);
    values.insert(domains::DOMAIN_MEMORY.to_string(), config.include_memory);
    // Learned memory is not a second user-facing switch: it follows the memory
    // opt-in the user already made (ADR agent-long-term-memory §7).
    values.insert(
        domains::DOMAIN_LEARNED_MEMORY.to_string(),
        config.include_memory,
    );
    CategorySelection(values)
}

fn config_dir(st: &AppState) -> Result<PathBuf> {
    let config =
        load_config(st)?.ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: sync is not configured"))?;
    Uuid::parse_str(&config.state_id)
        .map_err(|_| anyhow!("CONFIG_SYNC_INVALID: invalid local sync state identity"))?;
    Ok(st
        .data_dir
        .join("config-sync")
        .join("router")
        .join(config.state_id))
}

fn local_path(st: &AppState, name: &str) -> Result<PathBuf> {
    Ok(config_dir(st)?.join(name))
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("config sync path has no parent"))?;
    fs::create_dir_all(parent)?;
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "state".into());
    let temporary = parent.join(format!(".{name}.{}.tmp", Uuid::new_v4()));
    fs::write(&temporary, bytes).with_context(|| format!("write {}", temporary.display()))?;
    fs::rename(&temporary, path).with_context(|| format!("replace {}", path.display()))?;
    Ok(())
}

pub(crate) fn persist_encrypted<T: Serialize>(
    st: &AppState,
    key: &VaultKey,
    purpose: &str,
    path: &Path,
    value: &T,
) -> Result<()> {
    let plain = serde_json::to_vec(value)?;
    let encrypted = encrypt_object(key, purpose, &keyed_vault_id(st)?, &plain)?;
    atomic_write(path, &encrypted)
}

pub(crate) fn load_encrypted<T: for<'de> Deserialize<'de>>(
    st: &AppState,
    key: &VaultKey,
    purpose: &str,
    path: &Path,
) -> Result<Option<T>> {
    if !path.exists() {
        return Ok(None);
    }
    let bytes = fs::read(path).with_context(|| format!("read {}", path.display()))?;
    if bytes.len() > 64 * 1024 * 1024 {
        bail!("CONFIG_SYNC_LIMIT_EXCEEDED: local sync state is too large");
    }
    let plain = decrypt_object(key, purpose, &keyed_vault_id(st)?, &bytes)?;
    Ok(Some(
        serde_json::from_slice(&plain).context("decode local sync state")?,
    ))
}

fn keyed_vault_id(st: &AppState) -> Result<String> {
    let config =
        load_config(st)?.ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: sync is not configured"))?;
    Ok(config.vault_id)
}

/// Load the stored configuration, migrating a v1 record in place.
///
/// Version 1 kept conflict choices, dismissals and project mappings. They are
/// cleared here rather than anywhere else, so every later code path only ever
/// sees a v2 configuration.
fn load_config(st: &AppState) -> Result<Option<StoredConfig>> {
    let Some(value) = st.db.kv_get(CONFIG_NS, CONFIG_KEY)? else {
        return Ok(None);
    };
    let mut config: StoredConfig =
        serde_json::from_value(value).context("decode config sync settings")?;
    if config.format != FORMAT {
        bail!("CONFIG_SYNC_UNSUPPORTED: unsupported local sync settings");
    }
    if config.version < FORMAT_VERSION {
        config.version = FORMAT_VERSION;
        config.resolved_conflicts.clear();
        config.dismissed.clear();
        config.project_mappings.clear();
        config.project_group_mappings.clear();
        save_config(st, &config)?;
    } else if config.version > FORMAT_VERSION {
        bail!("CONFIG_SYNC_VERSION_SKEW: local sync settings are from a newer build");
    }
    config.categories.retain(|domain, _| {
        domains::ALL_DOMAINS.contains(&domain.as_str()) || domain == "credentials"
    });
    Ok(Some(config))
}

/// Whether a decoded pending bundle is the v1 shape.
///
/// v1 staged a whole revision (`manifest`, `journalState`, a conflict list); v2
/// keeps only the approvals it is waiting on. The check reads the raw object so
/// a v2 bundle is never mistaken for the old one and deleted.
fn is_v1_pending(value: &Value) -> bool {
    value.get("journalState").is_some() || value.get("manifest").is_some()
}

/// Retire the v1 pending bundle, once.
///
/// v1 staged a whole revision in `pending.bin`, and a run that died mid-apply
/// left `journalState: "applying"`. v2 keeps no such journal: a revision is
/// applied in one pass, so the interrupted run's remaining records are left to
/// the next sync, which reconciles whatever it finds. The file is dropped and
/// the marker is stored in the same call, so this work happens once.
pub(crate) fn retire_v1_pending(st: &mut AppState, config: &mut StoredConfig) -> Result<()> {
    if config.v1_pending_retired {
        return Ok(());
    }
    let Some(key) = local_vault_key(st, config)? else {
        // Locked: the bundle cannot be read yet, and the marker must not claim
        // it was retired.
        return Ok(());
    };
    let path = local_path(st, "pending.bin")?;
    if path.exists() {
        let decoded: Option<Value> =
            load_encrypted(st, &key, "local-pending", &path).unwrap_or(None);
        if let Some(value) = decoded.filter(is_v1_pending) {
            if value.get("journalState").and_then(Value::as_str) == Some("applying") {
                tracing::info!(
                    "dropping an interrupted version 1 import; the next sync reconciles it"
                );
            }
            fs::remove_file(&path).with_context(|| {
                format!("retire the version 1 pending bundle at {}", path.display())
            })?;
        }
    }
    config.v1_pending_retired = true;
    save_config(st, config)?;
    Ok(())
}

fn save_config(st: &AppState, config: &StoredConfig) -> Result<()> {
    st.db
        .kv_set(CONFIG_NS, CONFIG_KEY, &serde_json::to_value(config)?)
}

/// Take the configuration-sync lock and then the host state lock, in the one
/// order `sync_once` uses.
///
/// A handler that edits configuration sync state while a sync may be running
/// (the plugin-uninstall path) must use this: a sync captures the configuration
/// before it awaits the remote and saves it afterwards, so a later intent edit
/// that did not hold the sync lock could be overwritten by that stale save.
pub(crate) async fn sync_locked_state<'a>(
    state: &'a Arc<Mutex<AppState>>,
) -> (
    tokio::sync::OwnedMutexGuard<()>,
    tokio::sync::MutexGuard<'a, AppState>,
) {
    let lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let guard = lock.lock_owned().await;
    let st = state.lock().await;
    (guard, st)
}

/// Drop a retained plugin installation intent after the user uninstalls that
/// plugin.
///
/// The intent is what makes this account's other devices install a plugin from
/// the cloud copy. Clearing it lets the next ordinary sync publish a deletion
/// tombstone from the existing baseline instead of re-advertising a plugin the
/// user removed here. Disabling a plugin is not uninstalling it and never
/// reaches this path.
pub(crate) fn forget_plugin_intent(st: &AppState, plugin_id: &str) -> Result<bool> {
    let Some(mut config) = load_config(st)? else {
        return Ok(false);
    };
    if config.plugin_intents.remove(plugin_id).is_none() {
        return Ok(false);
    }
    save_config(st, &config)?;
    Ok(true)
}

fn secret_ref_for_vault(vault_id: &str) -> String {
    format!("secret:config-sync:{vault_id}:vault-key")
}

fn local_vault_key(st: &AppState, config: &StoredConfig) -> Result<Option<VaultKey>> {
    let Some(encoded) = st.secrets.get(&secret_ref_for_vault(&config.vault_id))? else {
        return Ok(None);
    };
    Ok(Some(vault_key_from_b64(&encoded)?))
}

/// The configured account, accepting a rotated AccessKey for the same vault.
///
/// The account row lives in this process's own state, so it is read under the
/// lock and the lock is released before any request. When the fingerprint no
/// longer matches, the router's namespace id decides: the same namespace means
/// the same vault under a new key, and the stored fingerprint is updated; a
/// different one (or a router that reports none) still asks the user to set the
/// backup up again.
pub(crate) async fn configured_account(
    state: &Arc<Mutex<AppState>>,
    config: &StoredConfig,
) -> Result<connection::ResolvedAccount> {
    let account = {
        let st = state.lock().await;
        configured_account_check(&st, config).or_else(|_| resolve_account(&st))?
    };
    if account.fingerprint == config.connection.account {
        return Ok(account);
    }
    let Some(configured) = config.namespace_id.clone() else {
        bail!(
            "CONFIG_SYNC_AUTH: the connected Minih Router account changed; set the backup up again"
        );
    };
    let transport = account_transport(&account).await?;
    let namespace = transport
        .probe()
        .await
        .ok()
        .and_then(|probe| probe.namespace_id);
    if namespace.as_deref() != Some(configured.as_str()) {
        bail!(
            "CONFIG_SYNC_AUTH: the connected Minih Router account changed; set the backup up again"
        );
    }
    tracing::info!("configuration sync accepted a rotated Minih Router AccessKey");
    let st = state.lock().await;
    if let Some(mut saved) = load_config(&st)? {
        if saved.vault_id == config.vault_id {
            saved.connection.account = account.fingerprint.clone();
            save_config(&st, &saved)?;
        }
    }
    Ok(account)
}

pub(crate) fn entity_key(entity: &PortableEntity) -> (String, String) {
    (entity.domain.clone(), entity.entity_id.clone())
}

pub(crate) fn approval_key(entity: &PortableEntity) -> String {
    format!("{}:{}", entity.domain, entity.entity_id)
}

pub(crate) fn manifest_map(
    manifest: Option<&RevisionManifest>,
) -> BTreeMap<(String, String), PortableEntity> {
    manifest
        .map(|value| {
            value
                .entities
                .iter()
                .cloned()
                .map(|entity| (entity_key(&entity), entity))
                .collect()
        })
        .unwrap_or_default()
}

/// A logical snapshot digest: entity ids and content, plus the resource ids.
/// Clocks never enter it, so an unchanged configuration keeps one digest on
/// every device.
/// The device roster after this run: this device touched, the rest kept, the
/// oldest dropped beyond the bound. `retired` devices are never re-added by this
/// device because their removal came from an explicit restore.
fn next_devices(
    previous: &[DeviceStamp],
    device_id: &str,
    label: &str,
    app_version: &str,
    retired: &BTreeSet<String>,
) -> Vec<DeviceStamp> {
    let now = Utc::now().to_rfc3339();
    let mut devices: Vec<DeviceStamp> = previous
        .iter()
        .filter(|device| device.device_id != device_id && !retired.contains(&device.device_id))
        .cloned()
        .collect();
    if !retired.contains(device_id) {
        devices.push(DeviceStamp {
            device_id: device_id.to_string(),
            label: label.to_string(),
            last_seen_at: now,
            app_version: app_version.to_string(),
        });
    }
    devices.sort_by(|left, right| right.last_seen_at.cmp(&left.last_seen_at));
    devices.truncate(MAX_DEVICES);
    devices
}

fn public_devices(devices: &[DeviceStamp], device_id: &str) -> Vec<PublicDevice> {
    devices
        .iter()
        .map(|device| PublicDevice {
            device_id: device.device_id.clone(),
            label: device.label.clone(),
            last_seen_at: device.last_seen_at.clone(),
            app_version: device.app_version.clone(),
            this_device: device.device_id == device_id,
        })
        .collect()
}

/// Why an incoming entity still needs this device's answer.
///
/// Three surfaces only, because they are the ones that can run something or
/// write a secret: an MCP execution surface (new server, or a changed command,
/// arguments, transport, address, working directory, or env/header key set), a
/// portable credential, and a plugin installation. Everything else — label
/// changes, enablement, skills, subagents, instructions, application
/// preferences, automations, learned memory — applies automatically.
pub(crate) fn approval_reason(
    incoming: &PortableEntity,
    baseline: Option<&PortableEntity>,
) -> Option<&'static str> {
    if incoming.deleted {
        return None;
    }
    match incoming.domain.as_str() {
        DOMAIN_MCP => {
            let Some(baseline) = baseline.filter(|value| !value.deleted) else {
                return Some("securityChange");
            };
            let before = baseline.payload.as_object();
            let after = incoming.payload.as_object();
            let changed = |key: &str| {
                before.and_then(|object| object.get(key))
                    != after.and_then(|object| object.get(key))
            };
            if changed("command")
                || changed("args")
                || changed("transport")
                || changed("url")
                || changed("cwd")
            {
                return Some("securityChange");
            }
            let declared = |value: &Value, value_key: &str| value.get(value_key).is_some();
            for (value_key, keys_key) in [("env", "envKeys"), ("headers", "headerKeys")] {
                // A credential-excluded capture carries only the key set, so the
                // approval reads the same set from either projection.
                if clock::mcp_key_set(&baseline.payload, value_key, keys_key)
                    != clock::mcp_key_set(&incoming.payload, value_key, keys_key)
                {
                    return Some("securityChange");
                }
                if !declared(&baseline.payload, value_key) && declared(&incoming.payload, value_key)
                {
                    // A device that now subscribes to credentials sends the
                    // values for a key set both sides already agreed on: the
                    // credential itself is a write this device has to accept.
                    return Some("credential");
                }
            }
            None
        }
        DOMAIN_PROVIDERS => {
            let secret_changed = incoming
                .payload
                .get("portableApiKey")
                .and_then(Value::as_str)
                .is_some_and(|value| {
                    baseline
                        .and_then(|before| before.payload.get("portableApiKey"))
                        .and_then(Value::as_str)
                        != Some(value)
                });
            if secret_changed {
                return Some("credential");
            }
            // An MCP-style destination change is a transport change; a model
            // provider's base URL is the same surface.
            let destination_changed = baseline.is_some_and(|before| {
                before.payload.get("baseUrl") != incoming.payload.get("baseUrl")
            });
            if destination_changed && incoming.secret_bearing {
                return Some("securityChange");
            }
            None
        }
        DOMAIN_PLUGINS => {
            let installed = baseline.is_some_and(|before| !before.deleted);
            if installed {
                None
            } else {
                Some("pluginInstall")
            }
        }
        _ => None,
    }
}

fn public_pending(bundle: Option<&PendingBundle>) -> Vec<PublicPendingApproval> {
    let now = Utc::now().to_rfc3339();
    bundle
        .map(|bundle| {
            bundle
                .approvals
                .iter()
                .map(|item| PublicPendingApproval {
                    id: approval_key(&item.entity),
                    domain: item.entity.domain.clone(),
                    entity_id: item.entity.entity_id.clone(),
                    label: item.entity.label.clone(),
                    reason: item.reason.clone(),
                    digest: item.entity.digest.clone(),
                    created_at: now.clone(),
                    mapping_key: None,
                })
                .collect()
        })
        .unwrap_or_default()
}

fn public_mappings(config: &StoredConfig) -> Vec<PublicProjectMapping> {
    let mut mappings = config
        .project_mappings
        .iter()
        .map(|(logical_id, path)| {
            (
                logical_id.clone(),
                PublicProjectMapping {
                    logical_id: logical_id.clone(),
                    path: Some(path.clone()),
                    paths: None,
                },
            )
        })
        .collect::<BTreeMap<_, _>>();
    for (logical_id, paths) in &config.project_group_mappings {
        mappings.insert(
            logical_id.clone(),
            PublicProjectMapping {
                logical_id: logical_id.clone(),
                path: (paths.len() == 1).then(|| paths[0].clone()),
                paths: (paths.len() > 1).then(|| paths.clone()),
            },
        );
    }
    mappings.into_values().collect()
}

fn status(
    config: Option<&StoredConfig>,
    key: Option<&VaultKey>,
    pending: Option<&PendingBundle>,
    syncing: bool,
    local_changes_pending: bool,
) -> String {
    let Some(config) = config else {
        return "notConfigured".into();
    };
    if config.paused {
        return "paused".into();
    }
    if key.is_none() {
        return "locked".into();
    }
    if syncing {
        return "syncing".into();
    }
    // A vault this build cannot read is not "waiting for you to approve": the
    // upgrade is the only thing that unblocks it, so it is reported first.
    match config.last_error_code.as_deref() {
        Some("VERSION_SKEW") => return "versionSkew".into(),
        Some("UNSUPPORTED_SERVER") => return "unsupportedServer".into(),
        _ => {}
    }
    // Only a reason the interface can show may hold the device in
    // "awaiting activation"; otherwise the page waits for an answer it never
    // asks, and the real error underneath is hidden.
    if pending.is_some_and(|value| {
        value
            .approvals
            .iter()
            .any(|item| approval_reason_is_asked(&item.reason))
    }) {
        return "awaitingActivation".into();
    }
    if config.last_error_code.as_deref() == Some("OFFLINE") {
        return "offline".into();
    }
    if config.last_error.is_some() {
        return "error".into();
    }
    if local_changes_pending {
        return "localChangesPending".into();
    }
    if config.last_success_at.is_some() {
        "upToDate".into()
    } else {
        "localChangesPending".into()
    }
}

fn mark_error(config: &mut StoredConfig, error: &anyhow::Error) {
    let message = error.to_string();
    config.last_error_code = if message.starts_with("CONFIG_SYNC_VERSION_SKEW") {
        Some("VERSION_SKEW".into())
    } else if message.starts_with("CONFIG_SYNC_UNSUPPORTED")
        || message.starts_with("CONFIG_SYNC_REDIRECT")
    {
        Some("UNSUPPORTED_SERVER".into())
    } else if message.starts_with("CONFIG_SYNC_AUTH")
        || message.starts_with("CONFIG_SYNC_PERMISSION")
        || message.starts_with("CONFIG_SYNC_CRYPTO")
        || message.contains("401 Unauthorized")
        || message.contains("403 Forbidden")
        || message.contains("authentication")
    {
        Some("AUTH_REQUIRED".into())
    } else if super::remote_error_is_offline(error) {
        Some("OFFLINE".into())
    } else if message.starts_with("CONFIG_SYNC_LOCKED") {
        Some("LOCKED".into())
    } else {
        Some("ERROR".into())
    };
    config.last_error = Some(message.chars().take(500).collect());
}

fn clear_error(config: &mut StoredConfig) {
    config.last_error = None;
    config.last_error_code = None;
    config.retry_count = 0;
    config.next_retry_at = None;
}

fn retry_deadline(config: &StoredConfig) -> Option<chrono::DateTime<Utc>> {
    config
        .next_retry_at
        .as_deref()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.with_timezone(&Utc))
}

fn load_base(st: &AppState, key: &VaultKey) -> Result<Option<Baseline>> {
    baseline::load(st, key)
}

fn load_pending(st: &AppState, key: &VaultKey) -> Result<Option<PendingBundle>> {
    let pending: Option<PendingBundle> =
        load_encrypted(st, key, "local-pending", &local_path(st, "pending.bin")?)?;
    Ok(pending.map(|mut bundle| {
        // An approval staged by an older build must not keep waiting: v1 staged
        // conflict pairs and new-device imports, none of which this build can
        // apply or show. Only a reason this build asks about survives, and a
        // conflict candidate (`x:local`/`x:remote`) is not an entity at all.
        bundle.approvals.retain(|item| {
            approval_reason_is_asked(&item.reason)
                && !is_conflict_candidate(&item.entity.entity_id)
                && domains::adapter_for(&item.entity.domain).is_some()
                && !domains::is_project_scoped(&item.entity)
        });
        bundle
    }))
}

fn store_pending(st: &AppState, key: &VaultKey, pending: &PendingBundle) -> Result<()> {
    persist_encrypted(
        st,
        key,
        "local-pending",
        &local_path(st, "pending.bin")?,
        pending,
    )
}

fn clear_pending(st: &AppState) -> Result<()> {
    let path = local_path(st, "pending.bin")?;
    if path.exists() {
        fs::remove_file(path)?;
    }
    Ok(())
}

fn load_resolutions(st: &AppState, key: &VaultKey) -> Result<ResolutionLog> {
    resolutions::load(st, key, &local_path(st, "resolutions.bin")?)
}

fn store_resolutions(st: &AppState, key: &VaultKey, log: &ResolutionLog) -> Result<()> {
    resolutions::store(st, key, &local_path(st, "resolutions.bin")?, log)
}

fn recovery_path(st: &AppState, filename: &str) -> Result<PathBuf> {
    if !filename.starts_with("recovery-")
        || !filename.ends_with(".bin")
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
    {
        bail!("CONFIG_SYNC_INVALID: local recovery filename is unsafe");
    }
    local_path(st, filename)
}

fn create_recovery_point(
    st: &AppState,
    config: &mut StoredConfig,
    key: &VaultKey,
    base: Option<RevisionManifest>,
    snapshot: LocalSnapshot,
) -> Result<()> {
    let filename = format!("recovery-{}.bin", Uuid::new_v4());
    let point = RecoveryPoint {
        format: "minih-agent-desktop-config-recovery".into(),
        version: FORMAT_VERSION,
        created_at: Utc::now().to_rfc3339(),
        base,
        snapshot,
    };
    persist_encrypted(
        st,
        key,
        "local-recovery",
        &recovery_path(st, &filename)?,
        &point,
    )?;
    config.recovery_points.push(filename);
    while config.recovery_points.len() > MAX_RETAINED_REVISIONS {
        let old = config.recovery_points.remove(0);
        if let Ok(path) = recovery_path(st, &old) {
            if path.exists() {
                fs::remove_file(path)?;
            }
        }
    }
    Ok(())
}

fn send_state_notification(tx: &mpsc::UnboundedSender<String>, st: &mut AppState) {
    if let Ok(value) = public_state(st) {
        let note = json!({ "jsonrpc": "2.0", "method": "configSync.changed", "params": value });
        if let Ok(raw) = serde_json::to_string(&note) {
            let _ = tx.send(format!("{raw}\n"));
        }
    }
}

/// Reconcile a persisted resolution entry into a local edit.
///
/// Resolving is an ordinary local write: the entity becomes this device's
/// current value with a fresh clock, so the next run publishes it and every
/// other device converges on it without learning that a decision happened.
fn clock_for_config(config: &StoredConfig) -> HlcClock {
    HlcClock::from_stamp(config.hlc.as_deref())
}

fn remember_clock(config: &mut StoredConfig, clock: &HlcClock) {
    config.hlc = Some(clock.last_stamp());
}

/// The settings page's view of one resolution log.
fn public_resolutions(log: &ResolutionLog) -> Vec<PublicResolution> {
    log.entries
        .iter()
        .rev()
        .map(|entry| PublicResolution {
            id: entry.id.clone(),
            at: entry.at.clone(),
            domain: entry.domain.clone(),
            entity_id: entry.entity_id.clone(),
            label: entry.label.clone(),
            outcome: entry.outcome.clone(),
        })
        .collect()
}

/// What the settings page is told.
///
/// Rendering state is cheap and cannot fail: it reads the last capture instead
/// of taking a new one, so opening the page never walks every skill package. A
/// capture that could not read something is reported as `skippedEntities` and
/// `stateError`, never as an error and never as "not connected". No secret
/// crosses this boundary.
pub fn public_state(st: &mut AppState) -> Result<Value> {
    let config = load_config(st)?;
    let (account_connected, account_endpoint) = connection::account_status(st);
    let Some(config) = config else {
        return Ok(serde_json::to_value(PublicState {
            configured: false,
            enabled: false,
            paused: false,
            locked: false,
            status: "notConfigured".into(),
            account_connected,
            account_endpoint,
            device_label: None,
            mode: SyncMode::Sync,
            categories: default_categories(),
            include_secrets: false,
            include_memory: false,
            automatic_sync: false,
            last_run_at: None,
            last_success_at: None,
            last_error: None,
            last_revision_id: None,
            pending_approvals: vec![],
            mappings: vec![],
            preview: None,
            skipped_packages: vec![],
            skipped_entities: vec![],
            devices: vec![],
            recent_resolution_count: 0,
            resolutions: None,
            state_error: None,
            storage: None,
        })?);
    };

    let key = local_vault_key(st, &config)?;
    let mut state_error: Option<String> = None;
    let mut pending = None;
    let mut baseline = None;
    let mut resolutions = ResolutionLog::default();
    if let Some(key) = key.as_ref() {
        match load_pending(st, key) {
            Ok(value) => pending = value,
            Err(error) => state_error = Some(error.to_string()),
        }
        match load_base(st, key) {
            Ok(value) => baseline = value,
            Err(error) => state_error = state_error.or_else(|| Some(error.to_string())),
        }
        match load_resolutions(st, key) {
            Ok(value) => resolutions = value,
            Err(error) => state_error = state_error.or_else(|| Some(error.to_string())),
        }
    }

    let syncing = st.config_sync_in_progress.load(Ordering::Relaxed);
    let capture = capture_cache::cached(st);
    let selection_now = selection(&config);
    let preview = capture
        .as_ref()
        .map(|capture| domains::preview(&capture.snapshot, &selection_now));
    let skipped_packages = capture
        .as_ref()
        .map(|capture| capture.snapshot.skipped_packages.clone())
        .unwrap_or_default();
    let skipped_entities = capture
        .as_ref()
        .map(|capture| capture.snapshot.skipped_entities.clone())
        .unwrap_or_default();
    let state_error =
        state_error.or_else(|| capture.as_ref().and_then(|value| value.error.clone()));
    let local_changes_pending = if syncing {
        false
    } else {
        match (capture.as_ref(), config.last_local_digest.as_deref()) {
            (Some(capture), Some(expected)) => capture.digest != expected,
            _ => false,
        }
    };
    let devices = baseline
        .as_ref()
        .map(|baseline| public_devices(&baseline.devices, &config.device_id))
        .unwrap_or_default();
    let recent_resolution_count = resolutions.entries.len();

    Ok(serde_json::to_value(PublicState {
        configured: true,
        enabled: config.enabled,
        paused: config.paused,
        locked: key.is_none(),
        status: status(
            Some(&config),
            key.as_ref(),
            pending.as_ref(),
            syncing,
            local_changes_pending,
        ),
        account_connected,
        account_endpoint,
        device_label: Some(config.device_label.clone()),
        mode: config.mode,
        categories: config.categories.clone(),
        include_secrets: config.include_secrets,
        include_memory: config.include_memory,
        automatic_sync: config.automatic_sync,
        last_run_at: config.last_run_at.clone(),
        last_success_at: config.last_success_at.clone(),
        last_error: config.last_error.clone(),
        last_revision_id: config.last_revision_id.clone(),
        pending_approvals: public_pending(pending.as_ref()),
        mappings: public_mappings(&config),
        preview,
        skipped_packages,
        skipped_entities,
        devices,
        recent_resolution_count,
        resolutions: None,
        state_error,
        storage: None,
    })?)
}

/// The settings page's resolution list, on demand: the log can carry a skill
/// package per entry, so it is not part of every state projection.
pub(super) fn public_resolutions_value(st: &mut AppState) -> Result<Value> {
    let config =
        load_config(st)?.ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
    let Some(key) = local_vault_key(st, &config)? else {
        return Ok(json!([]));
    };
    let log = load_resolutions(st, &key)?;
    Ok(serde_json::to_value(public_resolutions(&log))?)
}

fn app_version() -> String {
    option_env!("CARGO_PKG_VERSION")
        .unwrap_or("unknown")
        .to_string()
}
