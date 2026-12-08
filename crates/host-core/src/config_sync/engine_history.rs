//! History, restore, and the local recovery points behind them.
//!
//! A restore is destructive, so it does three things in order: it writes a
//! local recovery point, it applies the target capture as one local edit, and it
//! records the capture it replaced so the next run can publish the restore as an
//! ordinary revision. Nothing about a restore reaches the vault until that run,
//! and if the device changed in between, the run reconciles instead of
//! overwriting.
use super::apply::apply_merged_locked;
use super::*;

/// History is a bounded, authenticated index, not a recursive parent walk.
pub(super) async fn list_history(state: Arc<Mutex<AppState>>) -> Result<Value> {
    let (config, key) = {
        let st = state.lock().await;
        let config = load_config(&st)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: backup is not configured"))?;
        let key = local_vault_key(&st, &config)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: backup vault is locked"))?;
        (config, key)
    };
    let account = configured_account(&state, &config).await?;
    let transport = account_transport(&account).await?;
    let Some((head, _)) = read_remote_head(&transport, &config, &key).await? else {
        return Ok(json!([]));
    };
    let mut entries = Vec::new();
    for revision_id in &head.history {
        let manifest = read_remote_manifest(&transport, &config, &key, revision_id).await?;
        entries.push(PublicHistoryEntry {
            current: revision_id == &head.revision_id,
            revision_id: manifest.revision_id,
            created_at: manifest.created_at,
            parent_revision_ids: manifest.parents,
            entity_count: manifest.entities.len(),
            resource_count: manifest.resource_ids.len(),
        });
    }
    Ok(serde_json::to_value(entries)?)
}

pub(super) async fn change_password(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value> {
    let sync_lock = state.lock().await.config_sync_lock.clone();
    let _sync_guard = sync_lock.lock().await;
    let current_password = params
        .get("currentPassword")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: current backup password is required"))?;
    let new_password = params
        .get("newPassword")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: new backup password is required"))?;
    if new_password.len() < 8 {
        bail!("CONFIG_SYNC_INVALID: new backup password must be at least 8 characters");
    }
    let (mut config, key) = {
        let st = state.lock().await;
        let config = load_config(&st)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: backup is not configured"))?;
        let key = unlock_vault(&config.vault_header, current_password)?;
        (config, key)
    };
    let account = configured_account(&state, &config).await?;
    let transport = account_transport(&account).await?;
    let Some((bytes, etag)) = transport.get("header").await? else {
        bail!("CONFIG_SYNC_REMOTE: remote vault header is missing");
    };
    let remote: VaultHeader =
        serde_json::from_slice(&bytes).context("decode remote vault header")?;
    if remote.vault_id != config.vault_id {
        bail!("CONFIG_SYNC_CONFLICT: this Minih Router account holds another vault");
    }
    let remote_key = unlock_vault(&remote, current_password)?;
    if remote_key.as_bytes() != key.as_bytes() {
        bail!("CONFIG_SYNC_CONFLICT: local and remote vault keys do not match");
    }
    let next_header = rewrap_vault(&remote, &key, new_password)?;
    let etag =
        etag.ok_or_else(|| anyhow!("CONFIG_SYNC_UNSUPPORTED: vault header needs a strong ETag"))?;
    if !transport
        .put_if_match("header", &etag, serde_json::to_vec(&next_header)?)
        .await?
    {
        bail!("CONFIG_SYNC_CONFLICT: remote vault header changed while changing password");
    }
    let Some((stored, _)) = transport.get("header").await? else {
        bail!("CONFIG_SYNC_REMOTE: remote vault header disappeared after password change");
    };
    let stored: VaultHeader = serde_json::from_slice(&stored)?;
    if stored.vault_id != config.vault_id
        || unlock_vault(&stored, new_password)?.as_bytes() != key.as_bytes()
    {
        bail!("CONFIG_SYNC_CONFLICT: remote vault changed while changing password");
    }
    config.vault_header = next_header;
    let mut st = state.lock().await;
    save_config(&st, &config)?;
    public_state(&mut st)
}

/// Restore one revision locally, and publish the restore on the next run.
///
/// In `sync` mode the restored capture is what every device should converge on,
/// so this device applies it now and records the capture it replaced in a
/// restore intent. The next run publishes the restored capture only while this
/// device still looks exactly as it does now; otherwise the ordinary merge
/// reconciles whatever the user edited in between.
pub(super) async fn restore(
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value> {
    let revision_id = params
        .get("revisionId")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: revisionId is required"))?;
    validate_remote_id(revision_id, "revision")?;
    let sync_lock = state.lock().await.config_sync_lock.clone();
    let _sync_guard = sync_lock.lock().await;
    let (mut config, key, base, local) = {
        let mut st = state.lock().await;
        let mut config = load_config(&st)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: backup is not configured"))?;
        if config.mode == SyncMode::Sync
            && !params
                .get("acknowledgePropagation")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        {
            bail!("CONFIG_SYNC_INVALID: restore propagation warning must be acknowledged");
        }
        let key = local_vault_key(&st, &config)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: backup vault is locked"))?;
        let mut clock = clock_for_config(&config);
        let mut local = domains::capture(
            &mut st,
            &key,
            &selection(&config),
            config.include_secrets,
            &config.plugin_intents,
            &config.oversized_skills,
        )?;
        let skipped = domains::skipped_keys(&local);
        let baseline = load_base(&st, &key)?;
        clock::prepare_local_input(
            &mut local,
            baseline.as_ref(),
            &selection(&config),
            config.include_secrets,
            &skipped,
            &mut clock,
            &config.device_id,
        );
        remember_clock(&mut config, &clock);
        let base = load_base(&st, &key)?;
        (config, key, base, local)
    };
    let account = configured_account(&state, &config).await?;
    let transport = account_transport(&account).await?;
    let Some((current_head, _)) = read_remote_head(&transport, &config, &key).await? else {
        bail!("CONFIG_SYNC_REMOTE: cannot restore from an empty vault");
    };
    let (target, resources) =
        read_remote_revision(&transport, &config, &key, revision_id, &NoSyncProgress).await?;
    {
        let st = state.lock().await;
        create_recovery_point(
            &st,
            &mut config,
            &key,
            base.as_ref().map(|b| b.shared.clone()),
            local.clone(),
        )?;
        save_config(&st, &config)?;
    }
    let candidate = LocalSnapshot {
        manifest: RevisionManifest {
            format: REVISION_FORMAT.into(),
            version: FORMAT_VERSION,
            revision_id: Uuid::new_v4().to_string(),
            parents: vec![current_head.revision_id.clone()],
            created_at: Utc::now().to_rfc3339(),
            entities: target.entities.clone(),
            resource_ids: resources.keys().cloned().collect(),
        },
        resources,
        skipped_packages: Vec::new(),
        skipped_entities: Vec::new(),
    };
    {
        let mut st = state.lock().await;
        let mut clock = clock_for_config(&config);
        let mut restored = candidate.manifest.clone();
        for entity in &mut restored.entities {
            entity.clock = Some(clock::EntityClock::from_parts(
                clock.stamp(),
                &config.device_id,
            ));
        }
        let approvals = candidate
            .manifest
            .entities
            .iter()
            .filter_map(|entity| {
                approval_reason(
                    entity,
                    manifest_map(base.as_ref().map(|b| &b.shared)).get(&entity_key(entity)),
                )
                .map(|reason| {
                    let mut kept = BTreeMap::new();
                    for id in &entity.resource_ids {
                        if let Some(bytes) = candidate.resources.get(id) {
                            kept.insert(id.clone(), bytes.clone());
                        }
                    }
                    PendingApproval {
                        entity: entity.clone(),
                        reason: reason.to_string(),
                        resources: kept,
                    }
                })
            })
            .collect::<Vec<_>>();
        let held_keys: BTreeSet<(String, String)> = approvals
            .iter()
            .map(|item| entity_key(&item.entity))
            .collect();
        let outcome = apply_merged_locked(
            &mut st,
            &mut config,
            &key,
            base.as_ref(),
            &local.manifest,
            &restored,
            &candidate.resources,
            &current_head.devices,
            &mut clock,
            approvals,
        )?;
        config.restore_intent = Some(RestoreIntent {
            // The restored content published by the next run must carry the
            // clocks this device just wrote, not the studied revision's old
            // ones: a restore is this device's newest decision, so it has to win
            // the merge instead of losing to a peer's earlier value.
            target: restored.clone(),
            local_before: local.manifest.clone(),
            acknowledged: baseline::acknowledged(
                base.as_ref().map(|b| &b.shared),
                &restored,
                &outcome.applied,
            ),
            resources: candidate.resources.clone(),
            devices: current_head.devices.clone(),
        });
        capture_cache::note_skipped(&st, &outcome.skipped);
        if held_keys.is_empty() {
            clear_pending(&st)?;
        } else {
            store_pending(
                &st,
                &key,
                &PendingBundle {
                    approvals: outcome.held.clone(),
                },
            )?;
        }
        remember_clock(&mut config, &clock);
        config.last_local_digest = Some(domains::snapshot_digest(&candidate));
        config.last_success_at = Some(Utc::now().to_rfc3339());
        clear_error(&mut config);
        save_config(&st, &config)?;
        send_state_notification(&tx, &mut st);
        public_state(&mut st)
    }
}
