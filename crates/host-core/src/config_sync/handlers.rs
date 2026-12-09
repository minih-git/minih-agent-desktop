//! The RPC-shaped entry points behind the Settings page.
//!
//! Each one takes the configuration-sync lock before it touches stored state, in
//! the same order a run does, so a handler can never interleave with a sync that
//! is already publishing.
use super::clock::EntityClock;
use super::domains::DOMAIN_APPLICATION;
use super::*;

pub(crate) async fn get_state(state: Arc<Mutex<AppState>>) -> Result<Value> {
    let mut st = state.lock().await;
    // The upgrade hides behind the first state read: a v1 pending bundle is
    // retired here, before anything can report "awaiting activation" for a
    // decision this build cannot even show.
    if let Some(mut config) = load_config(&st)? {
        retire_v1_pending(&mut st, &mut config)?;
    }
    public_state(&mut st)
}

pub(crate) async fn list_resolutions(state: Arc<Mutex<AppState>>) -> Result<Value> {
    let mut st = state.lock().await;
    public_resolutions_value(&mut st)
}

pub(crate) async fn list_history(state: Arc<Mutex<AppState>>) -> Result<Value> {
    history::list_history(state).await
}

pub(crate) async fn change_password(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value> {
    history::change_password(state, params).await
}

pub(crate) async fn restore(
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value> {
    history::restore(state, params, tx).await
}

pub(crate) async fn restore_resolution(
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value> {
    let sync_lock = state.lock().await.config_sync_lock.clone();
    let _sync_guard = sync_lock.lock().await;
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: a resolution id is required"))?
        .to_string();
    let (mut config, key) = {
        let st = state.lock().await;
        let config = load_config(&st)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
        let key = local_vault_key(&st, &config)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: backup vault is locked"))?;
        (config, key)
    };
    let mut log = {
        let st = state.lock().await;
        load_resolutions(&st, &key)?
    };
    let entry = log
        .take(&id)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: that version is no longer available"))?;
    if entry.domain == DOMAIN_APPLICATION
        && entry
            .loser
            .payload
            .as_object()
            .is_none_or(|object| object.is_empty())
    {
        // A device that had never set a preference records an empty application
        // entity when it first joins. Restoring that is not a preference: it
        // would remove every portable field this device has.
        {
            let st = state.lock().await;
            store_resolutions(&st, &key, &log)?;
        }
        bail!("CONFIG_SYNC_INVALID: that version holds no preferences to restore");
    }
    {
        let mut st = state.lock().await;
        let mut clock = clock_for_config(&config);
        let mut restored = entry.loser.clone();
        restored.entity_id = entry.entity_id.clone();
        restored.clock = Some(EntityClock::from_parts(clock.stamp(), &config.device_id));
        restored.field_clocks = None;
        toggle_application_fields(&mut restored, &entry.loser.payload);
        domains::refresh_digest(&mut restored);
        let mut resources = entry.resources.clone();
        restored
            .resource_ids
            .retain(|id| resources.contains_key(id));
        apply_entity(&mut st, &mut config, &resources, &restored)?;
        remember_clock(&mut config, &clock);
        store_resolutions(&st, &key, &log)?;
        save_config(&st, &config)?;
        resources.clear();
        send_state_notification(&tx, &mut st);
        public_state(&mut st)
    }
}

/// Give a restored application record fresh field clocks for every field it
/// writes, so the next run publishes it instead of treating it as unchanged.
fn toggle_application_fields(entity: &mut PortableEntity, payload: &Value) {
    if entity.domain != DOMAIN_APPLICATION {
        return;
    }
    let Some(object) = payload.as_object() else {
        return;
    };
    entity.field_clocks = Some(
        object
            .keys()
            .map(|key| (key.clone(), EntityClock::epoch()))
            .collect(),
    );
}

pub(crate) async fn test(state: Arc<Mutex<AppState>>, _params: Value) -> Result<Value> {
    let account = {
        let st = state.lock().await;
        resolve_account(&st)?
    };
    let transport = account_transport(&account).await?;
    let probe = transport.probe().await?;
    if !probe.conditional_writes {
        bail!("CONFIG_SYNC_UNSUPPORTED: Minih Router backup storage did not prove reliable conditional writes");
    }
    let vault_exists = transport.get("header").await?.is_some();
    // A device count needs the vault key, so it is only known after the user has
    // set the backup up on this device.
    let device_count = {
        let st = state.lock().await;
        match load_config(&st)? {
            Some(config) => match local_vault_key(&st, &config)? {
                Some(key) => read_remote_head(&transport, &config, &key)
                    .await
                    .ok()
                    .flatten()
                    .map(|(head, _)| head.devices.len()),
                None => None,
            },
            None => None,
        }
    };
    Ok(json!({
        "ok": true,
        "conditionalWrites": true,
        "vaultExists": vault_exists,
        "deviceCount": device_count,
        "usedBytes": probe.used_bytes,
        "quotaBytes": probe.quota_bytes,
    }))
}

pub(crate) async fn configure(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value> {
    let sync_lock = state.lock().await.config_sync_lock.clone();
    let _sync_guard = sync_lock.lock().await;
    let backup_password = match params.get("backupPassword") {
        None => "",
        Some(Value::String(value)) => value.as_str(),
        Some(_) => bail!("CONFIG_SYNC_INVALID: backup password must be text"),
    };
    if !backup_password.is_empty() && backup_password.len() < 8 {
        bail!("CONFIG_SYNC_INVALID: backup password must be at least 8 characters");
    }
    let account = {
        let st = state.lock().await;
        resolve_account(&st)?
    };
    let (mut config, mut key, previous) = {
        let st = state.lock().await;
        let existing = load_config(&st)?;
        let (header, key) = if let Some(saved) = existing.as_ref() {
            let key = if backup_password.is_empty() {
                local_vault_key(&st, saved)?
                    .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: backup vault is locked"))?
            } else {
                unlock_vault(&saved.vault_header, backup_password)?
            };
            (saved.vault_header.clone(), key)
        } else {
            if backup_password.is_empty() {
                bail!("CONFIG_SYNC_LOCKED: enter the vault password to set up backup");
            }
            create_vault(backup_password, &Uuid::new_v4().to_string())?
        };
        let config = config_from_input(existing.as_ref(), &params, header, &account.fingerprint)?;
        (config, key, existing)
    };
    let transport = account_transport(&account).await?;
    let probe = transport.probe().await?;
    if !probe.conditional_writes {
        bail!("CONFIG_SYNC_UNSUPPORTED: Minih Router backup storage did not prove reliable conditional writes");
    }
    if let Some(namespace) = probe.namespace_id.clone() {
        config.namespace_id = Some(namespace);
    }
    if let Some((bytes, _)) = transport.get("header").await? {
        let remote: VaultHeader =
            serde_json::from_slice(&bytes).context("decode remote vault header")?;
        if previous.is_some() && config.vault_id != remote.vault_id {
            bail!("CONFIG_SYNC_CONFLICT: this Minih Router account already holds another vault; disconnect first");
        }
        adopt_remote_vault(&mut key, &mut config, remote, backup_password)?;
    } else {
        if previous
            .as_ref()
            .is_some_and(|saved| saved.connection == config.connection)
        {
            bail!("CONFIG_SYNC_REMOTE: configured vault header is missing; refusing to reinitialize it");
        }
        if !transport
            .put_if_none("header", serde_json::to_vec(&config.vault_header)?)
            .await?
        {
            let Some((bytes, _)) = transport.get("header").await? else {
                bail!("CONFIG_SYNC_REMOTE: vault header disappeared during initialization");
            };
            let remote: VaultHeader =
                serde_json::from_slice(&bytes).context("decode remote vault header")?;
            adopt_remote_vault(&mut key, &mut config, remote, backup_password)?;
        }
    }
    config.app_version = Some(app_version());
    let mut st = state.lock().await;
    // The account token lives in the providers store; only the unlocked vault
    // key is persisted by config sync itself.
    st.secrets.set(
        &secret_ref_for_vault(&config.vault_id),
        &vault_key_b64(&key),
    )?;
    // A reconfigured destination has nothing acknowledged in it yet, and an
    // account the user just fixed clears the error that stopped the scheduler.
    if previous
        .as_ref()
        .is_none_or(|saved| saved.state_id != config.state_id)
    {
        config.last_local_digest = None;
        config.last_revision_id = None;
    }
    if matches!(
        config.last_error_code.as_deref(),
        Some("AUTH_REQUIRED" | "LOCKED")
    ) {
        clear_error(&mut config);
    }
    save_config(&st, &config)?;
    public_state(&mut st)
}

pub(crate) async fn pause(state: Arc<Mutex<AppState>>, paused: bool) -> Result<Value> {
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _sync_guard = sync_lock.lock().await;
    let mut st = state.lock().await;
    let mut config =
        load_config(&st)?.ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
    config.paused = paused;
    save_config(&st, &config)?;
    public_state(&mut st)
}

pub(crate) async fn unlock(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value> {
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _sync_guard = sync_lock.lock().await;
    let password = params
        .get("backupPassword")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: backup password is required"))?;
    let mut st = state.lock().await;
    let mut config =
        load_config(&st)?.ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
    let key = unlock_vault(&config.vault_header, password)?;
    st.secrets.set(
        &secret_ref_for_vault(&config.vault_id),
        &vault_key_b64(&key),
    )?;
    // Unlocking is the user's answer to a locked vault; the scheduler can run
    // again without waiting for the backoff that stop produced.
    if config.last_error_code.as_deref() == Some("LOCKED") {
        clear_error(&mut config);
        save_config(&st, &config)?;
    }
    public_state(&mut st)
}

/// Answer one held entity: accept it, or keep this device's value.
///
/// An acceptance applies that entity alone. Every other held entity keeps
/// waiting, and nothing about an answer is published: the merged revision the
/// entity came from is already the vault's current revision.
pub(crate) async fn approve(
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value> {
    resolve_approval(state, params, tx, true).await
}

pub(crate) async fn reject(
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value> {
    resolve_approval(state, params, tx, false).await
}

async fn resolve_approval(
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
    accepted: bool,
) -> Result<Value> {
    let sync_lock = state.lock().await.config_sync_lock.clone();
    let _sync_guard = sync_lock.lock().await;
    let approval_id = params
        .get("approvalId")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: approvalId is required"))?;
    let (mut config, key, mut pending) = {
        let st = state.lock().await;
        let config = load_config(&st)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
        let key = local_vault_key(&st, &config)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: backup vault is locked"))?;
        let pending = load_pending(&st, &key)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: approval is no longer pending"))?;
        (config, key, pending)
    };
    let Some(index) = pending
        .approvals
        .iter()
        .position(|item| approval_key(&item.entity) == approval_id)
    else {
        bail!("CONFIG_SYNC_INVALID: approval is not pending");
    };
    if let Some(expected) = params.get("digest").and_then(Value::as_str) {
        if pending.approvals[index].entity.digest != expected {
            // The entity changed after the page rendered it: this answer was
            // about different content, so it cannot be applied.
            bail!("CONFIG_SYNC_CONFLICT: approval digest is stale");
        }
    }
    let item = pending.approvals.remove(index);
    {
        let mut st = state.lock().await;
        if accepted {
            // The held entity carries its own resources, so accepting it works
            // even after the vault head moved past the revision it arrived in.
            let mut clock = clock_for_config(&config);
            let mut accepted_entity = item.entity.clone();
            accepted_entity.clock = Some(EntityClock::from_parts(clock.stamp(), &config.device_id));
            match apply_entity(&mut st, &mut config, &item.resources, &accepted_entity) {
                Ok(()) => {
                    remember_clock(&mut config, &clock);
                    // Acknowledge the entity that was just accepted. Without
                    // this the baseline never learns the new value, and the
                    // next run reads it as an unannounced change and asks again.
                    acknowledge_accepted(&st, &key, &accepted_entity)?;
                }
                Err(error) => {
                    // A dependency that is still missing is not an answer this
                    // device lost: the entity stays pending with that reason.
                    let reason = if error.to_string().starts_with("CONFIG_SYNC_DEPENDENCY") {
                        "dependency"
                    } else {
                        return Err(error);
                    };
                    pending.approvals.push(PendingApproval {
                        entity: item.entity.clone(),
                        reason: reason.to_string(),
                        resources: item.resources.clone(),
                    });
                }
            }
        }
        if pending.approvals.is_empty() {
            clear_pending(&st)?;
        } else {
            store_pending(&st, &key, &pending)?;
        }
        save_config(&st, &config)?;
        send_state_notification(&tx, &mut st);
        public_state(&mut st)
    }
}

pub(crate) async fn map_project(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value> {
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _sync_guard = sync_lock.lock().await;
    let logical_id = params
        .get("logicalId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 256)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: mapping logicalId is required"))?;
    if logical_id.contains('/') || logical_id.contains('\\') {
        bail!("CONFIG_SYNC_INVALID: mapping logicalId is unsafe");
    }
    let mut raw_paths = params
        .get("paths")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if raw_paths.is_empty() {
        if let Some(path) = params
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            raw_paths.push(path.to_string());
        }
    }
    if raw_paths.is_empty() || raw_paths.len() > 32 {
        bail!("CONFIG_SYNC_INVALID: one to thirty-two mapping paths are required");
    }
    let mut paths = Vec::with_capacity(raw_paths.len());
    for raw_path in raw_paths {
        if fs::symlink_metadata(&raw_path)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            bail!("CONFIG_SYNC_MAPPING_REQUIRED: symbolic links are not valid project mappings");
        }
        let path = fs::canonicalize(&raw_path)
            .context("CONFIG_SYNC_MAPPING_REQUIRED: mapped project folder is unavailable")?;
        if !path.is_dir() {
            bail!("CONFIG_SYNC_MAPPING_REQUIRED: mapped path is not a folder");
        }
        let normalized = crate::agent_capabilities::normalize_project_path(&path.to_string_lossy());
        if !paths.iter().any(|candidate| candidate == &normalized) {
            paths.push(normalized);
        }
    }
    if paths.is_empty() {
        bail!("CONFIG_SYNC_INVALID: mapping paths are empty");
    }
    let mut st = state.lock().await;
    let mut config =
        load_config(&st)?.ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
    if logical_id.starts_with("project-group:") || paths.len() > 1 {
        config.project_mappings.remove(logical_id);
        config
            .project_group_mappings
            .insert(logical_id.to_string(), paths);
    } else {
        config.project_group_mappings.remove(logical_id);
        config
            .project_mappings
            .insert(logical_id.to_string(), paths[0].clone());
    }
    save_config(&st, &config)?;
    public_state(&mut st)
}

/// Record one accepted entity in the baseline, as the apply path would.
fn acknowledge_accepted(st: &AppState, key: &VaultKey, entity: &PortableEntity) -> Result<()> {
    let Some(baseline) = load_base(st, key)? else {
        return Ok(());
    };
    let applied = BTreeSet::from([entity_key(entity)]);
    let merged = RevisionManifest {
        entities: vec![entity.clone()],
        ..baseline.shared.clone()
    };
    let shared = super::baseline::acknowledged(Some(&baseline.shared), &merged, &applied);
    let observed = super::baseline::acknowledged(Some(&baseline.observed), &merged, &applied);
    super::baseline::store(st, key, &shared, &observed, &baseline.devices)
}

/// Record what this device does with a skill folder that is larger than one
/// portable package: sync its document alone, or leave it out of the synced set.
pub(crate) async fn set_skill_choice(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value> {
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _sync_guard = sync_lock.lock().await;
    let requested = params
        .get("skillId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 256)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: a skill id is required"))?
        .to_string();
    let choice = params
        .get("choice")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: a skill package choice is required"))?;
    if !matches!(
        choice,
        crate::config_sync::domains::SKILL_PACKAGE_CHOICE_DOCUMENT
            | crate::config_sync::domains::SKILL_PACKAGE_CHOICE_SKIP
    ) {
        bail!("CONFIG_SYNC_INVALID: unsupported skill package choice");
    }
    let mut st = state.lock().await;
    // The page answers with the portable entity id it was given, and an older
    // one sends the skill's folder name. Both name the same skill, and the
    // stored choice stays keyed by the folder name so existing decisions and
    // older builds keep reading it.
    let skill_id = st
        .user_skills
        .list(crate::agent_capabilities::CapabilityLevel::Global, None)?
        .iter()
        .find(|record| record.id == requested || domains::skill_entity_id(&record.id) == requested)
        .map(|record| record.id.clone())
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: skill was not found"))?;
    let mut config =
        load_config(&st)?.ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
    config.oversized_skills.insert(skill_id, choice.to_string());
    save_config(&st, &config)?;
    public_state(&mut st)
}

pub(crate) async fn disconnect(state: Arc<Mutex<AppState>>) -> Result<Value> {
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _sync_guard = sync_lock.lock().await;
    let mut st = state.lock().await;
    if let Some(config) = load_config(&st)? {
        st.secrets.delete(&secret_ref_for_vault(&config.vault_id))?;
        for file in ["base.bin", "pending.bin", "resolutions.bin"] {
            let path = local_path(&st, file)?;
            if path.exists() {
                fs::remove_file(path)?;
            }
        }
        st.db.kv_delete(CONFIG_NS, CONFIG_KEY)?;
        capture_cache::forget(&st);
    }
    public_state(&mut st)
}

fn adopt_remote_vault(
    key: &mut VaultKey,
    config: &mut StoredConfig,
    remote: VaultHeader,
    password: &str,
) -> Result<()> {
    if password.is_empty() {
        if config.vault_id != remote.vault_id {
            bail!("CONFIG_SYNC_LOCKED: enter the vault password to open this backup");
        }
        config.vault_header = remote;
        return Ok(());
    }
    *key = unlock_vault(&remote, password)?;
    config.vault_id = remote.vault_id.clone();
    config.vault_header = remote;
    Ok(())
}
