//! One sync run, and the scheduler that decides when to start one.
//!
//! The run is sequential on purpose: capture, read the vault, merge, publish,
//! apply. Each step is observable through [`SyncProgressObserver`], and the
//! publish is a conditional write, so a concurrent peer wins the race and this
//! device retries with the newer head rather than overwriting it.
//!
//! Two policies live here rather than in the engine:
//!
//! * **The scheduler never walks the filesystem to decide "nothing changed".**
//!   A cheap fingerprint answers that, and only a real change starts a capture.
//! * **A failure is retried at a rate proportional to what it means.** A locked
//!   vault or a rotated account waits for the user; a network failure backs off;
//!   a version skew is retried slowly, because the peer that has to upgrade may
//!   never touch this device again.
use super::apply::{apply_merged_locked, record_run};
use super::baseline::{self, Baseline};
use super::capture_cache::{self, ConfigSyncCapture};
use super::clock::{EntityClock, HlcClock};
use super::merge_v2;
use super::migrate_v2;
use super::*;
use crate::config_sync::gc;
use std::time::Instant;

/// Keeps "a sync is running" true for as long as the run lives, and clears it
/// however the run ends, so an early return cannot leave the flag set.
struct SyncRunGuard(Arc<AtomicBool>);

impl SyncRunGuard {
    fn start(flag: Arc<AtomicBool>) -> Self {
        flag.store(true, Ordering::Relaxed);
        Self(flag)
    }
}

impl Drop for SyncRunGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Relaxed);
    }
}

/// The vault revision a restore target was read from, recorded as the restore
/// intent's only parent.
fn intent_remote_revision(intent: &RestoreIntent, config: &StoredConfig) -> String {
    let _ = config;
    intent
        .target
        .parents
        .first()
        .cloned()
        .unwrap_or_else(|| intent.target.revision_id.clone())
}

/// Stamp this device's whole capture so it wins over a vault it has never read.
fn seed_local_join(manifest: &mut RevisionManifest, clock: &mut HlcClock, device: &str) {
    for entity in &mut manifest.entities {
        entity.clock = Some(EntityClock::from_parts(clock.stamp(), device));
    }
}

/// Every entity the merge decided to hold for this device's answer.
///
/// An entity this device introduced is not a question: the user created it
/// here. A peer's new entity still asks, and nothing that already had an
/// acknowledged baseline entry is skipped. Holding a locally created entity
/// would also keep it out of the baseline forever, so a credential or plugin
/// installed here could never publish its later deletion.
fn pending_approvals(
    merged: &RevisionManifest,
    baseline: Option<&Baseline>,
    device: &str,
    resources: &BTreeMap<String, Vec<u8>>,
) -> Vec<PendingApproval> {
    let base_map = manifest_map(baseline.map(|value| &value.shared));
    let mut approvals = Vec::new();
    for entity in &merged.entities {
        let key = entity_key(entity);
        let introduced_here = !base_map.contains_key(&key)
            && entity
                .clock
                .as_ref()
                .is_some_and(|clock| clock.device == device);
        if introduced_here {
            continue;
        }
        let Some(reason) = approval_reason(entity, base_map.get(&key)) else {
            continue;
        };

        let mut kept = BTreeMap::new();
        for id in &entity.resource_ids {
            if let Some(bytes) = resources.get(id) {
                kept.insert(id.clone(), bytes.clone());
            }
        }
        approvals.push(PendingApproval {
            entity: entity.clone(),
            reason: reason.to_string(),
            resources: kept,
        });
    }
    approvals
}

/// Whether two manifests describe the same content.
///
/// Clocks are metadata that every run restamps, so a manifest comparison that
/// includes them never matches; only the identity, the deletion flag and the
/// payload digest decide whether this device still looks as it did.
fn same_content(left: &RevisionManifest, right: &RevisionManifest) -> bool {
    let index = |manifest: &RevisionManifest| {
        manifest
            .entities
            .iter()
            .map(|entity| (entity_key(entity), (entity.deleted, entity.digest.clone())))
            .collect::<BTreeMap<_, _>>()
    };
    index(left) == index(right)
}

pub(super) async fn sync_once(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    observer: &dyn SyncProgressObserver,
) -> Result<()> {
    let lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _guard = lock.lock().await;
    let progress = {
        let st = state.lock().await;
        SyncRunGuard::start(st.config_sync_in_progress.clone())
    };
    let _progress = progress;
    {
        let mut st = state.lock().await;
        send_state_notification(tx, &mut st);
    }
    for _attempt in 0..MAX_RETRIES {
        let prepared = {
            let mut st = state.lock().await;
            let mut config = load_config(&st)?
                .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
            if config.paused {
                return Ok(());
            }
            let key = local_vault_key(&st, &config)?
                .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: backup vault is locked"))?;
            let baseline = load_base(&st, &key)?;
            let explicit_local_join =
                baseline.is_none() && config.join_strategy == JoinStrategy::PreferLocal;
            let mut clock = clock_for_config(&config);
            observer.report(SyncProgress::started(SyncPhase::Capture));
            let mut capture = domains::capture(
                &mut st,
                &key,
                &selection(&config),
                config.include_secrets,
                &config.plugin_intents,
                &config.oversized_skills,
            )?;
            let skipped = domains::skipped_keys(&capture);
            clock::prepare_local_input(
                &mut capture,
                baseline.as_ref(),
                &selection(&config),
                config.include_secrets,
                &skipped,
                &mut clock,
                &config.device_id,
            );
            if explicit_local_join {
                // A device that chose "this device wins" states that once, so
                // its join does not depend on which wall clock ran first.
                seed_local_join(&mut capture.manifest, &mut clock, &config.device_id);
            }
            let digest = domains::snapshot_digest(&capture);
            observer.report(SyncProgress::counted(
                SyncPhase::Capture,
                capture.manifest.entities.len() as u64,
                capture.manifest.entities.len() as u64,
                0,
                0,
            ));
            capture_cache::remember(&st, ConfigSyncCapture::new(capture.clone()));
            config.last_run_at = Some(Utc::now().to_rfc3339());
            save_config(&st, &config)?;
            (config, key, baseline, capture, digest, clock)
        };
        let (mut config, key, baseline, capture, digest, mut clock) = prepared;
        let account = configured_account(state, &config).await?;
        let transport = account_transport(&account).await?;
        let remote_head = read_remote_head(&transport, &config, &key).await?;
        // A restore recorded by the previous run publishes the restored capture
        // as this run's content, while this device still looks like it did.
        if let Some(intent) = config.restore_intent.clone() {
            let publishable = remote_head.as_ref().is_none_or(|(head, _)| {
                head.revision_id == intent_remote_revision(&intent, &config)
            });
            let local_unchanged = same_content(&intent.local_before, &capture.manifest);
            if publishable && local_unchanged {
                let restored_capture = LocalSnapshot {
                    manifest: intent.target.clone(),
                    resources: intent.resources.clone(),
                    skipped_packages: Vec::new(),
                    skipped_entities: Vec::new(),
                };
                let devices = next_devices(
                    remote_head
                        .as_ref()
                        .map(|(head, _)| head.devices.as_slice())
                        .unwrap_or(&intent.devices),
                    &config.device_id,
                    &config.device_label,
                    &app_version(),
                    &BTreeSet::new(),
                );
                observer.report(SyncProgress::started(SyncPhase::Upload));
                upload_snapshot(&transport, &config, &key, &restored_capture, observer).await?;
                let head = next_head(
                    &restored_capture.manifest.revision_id,
                    remote_head.as_ref().map(|(head, _)| head),
                    &devices,
                    remote_head
                        .as_ref()
                        .map(|(head, _)| head.retired_devices.as_slice())
                        .unwrap_or(&[]),
                );
                if publish_head(
                    &transport,
                    &config,
                    &key,
                    &head,
                    remote_head.as_ref().and_then(|(_, etag)| etag.as_deref()),
                )
                .await?
                {
                    let mut st = state.lock().await;
                    let mut next = config.clone();
                    next.restore_intent = None;
                    record_run(
                        &mut next,
                        &domains::snapshot_digest(&restored_capture),
                        &restored_capture.manifest.revision_id,
                    );
                    save_config(&st, &next)?;
                    send_state_notification(tx, &mut st);
                    return Ok(());
                }
                backoff_tick(_attempt).await;
                continue;
            }
            // The device changed after the restore, so the restore is no longer
            // what this device holds: the ordinary merge reconciles it.
            let st = state.lock().await;
            let mut next = config.clone();
            next.restore_intent = None;
            save_config(&st, &next)?;
            config = next;
        }
        if remote_head.is_none() && config.last_revision_id.is_some() {
            bail!(
                "CONFIG_SYNC_REMOTE: configured remote head is missing; refusing to overwrite recovery history"
            );
        }
        if config.mode == SyncMode::Backup {
            let resources = capture.resources.clone();
            let candidate = LocalSnapshot {
                manifest: RevisionManifest {
                    format: REVISION_FORMAT.into(),
                    version: FORMAT_VERSION,
                    revision_id: Uuid::new_v4().to_string(),
                    parents: remote_head
                        .as_ref()
                        .map(|(head, _)| vec![head.revision_id.clone()])
                        .unwrap_or_default(),
                    created_at: Utc::now().to_rfc3339(),
                    entities: capture.manifest.entities.clone(),
                    resource_ids: resources.keys().cloned().collect(),
                },
                resources,
                skipped_packages: capture.skipped_packages.clone(),
                skipped_entities: capture.skipped_entities.clone(),
            };
            if remote_head.is_some() && config.last_local_digest.as_deref() == Some(&digest) {
                let mut st = state.lock().await;
                let mut next = config.clone();
                record_run(
                    &mut next,
                    &digest,
                    config.last_revision_id.as_deref().unwrap_or(""),
                );
                save_config(&st, &next)?;
                send_state_notification(tx, &mut st);
                return Ok(());
            }
            observer.report(SyncProgress::started(SyncPhase::Upload));
            upload_snapshot(&transport, &config, &key, &candidate, observer).await?;
            let devices = next_devices(
                baseline
                    .as_ref()
                    .map(|value| value.devices.as_slice())
                    .unwrap_or(&[]),
                &config.device_id,
                &config.device_label,
                &app_version(),
                &BTreeSet::new(),
            );
            let head = next_head(
                &candidate.manifest.revision_id,
                remote_head.as_ref().map(|(head, _)| head),
                &devices,
                remote_head
                    .as_ref()
                    .map(|(head, _)| head.retired_devices.as_slice())
                    .unwrap_or(&[]),
            );
            let published = publish_head(
                &transport,
                &config,
                &key,
                &head,
                remote_head.as_ref().and_then(|(_, etag)| etag.as_deref()),
            )
            .await?;
            if !published {
                backoff_tick(_attempt).await;
                continue;
            }
            let mut st = state.lock().await;
            baseline::store(&st, &key, &candidate.manifest, &capture.manifest, &devices)?;
            let mut next = config.clone();
            record_run(&mut next, &digest, &candidate.manifest.revision_id);
            save_config(&st, &next)?;
            send_state_notification(tx, &mut st);
            return Ok(());
        }

        // Read the vault, folding a v1 revision on the way through so the rest
        // of this function only ever sees the v2 model.
        let (mut remote, remote_resources) = match remote_head.as_ref() {
            Some((head, _)) => {
                let bytes =
                    read_manifest_bytes(&transport, &config, &key, &head.revision_id).await?;
                let probe: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                if probe.get("version").and_then(Value::as_u64) == Some(u64::from(FORMAT_VERSION)) {
                    let (manifest, resources) = read_remote_revision(
                        &transport,
                        &config,
                        &key,
                        &head.revision_id,
                        observer,
                    )
                    .await?;
                    (Some(manifest), resources)
                } else {
                    // A revision from an earlier model is migrated below, and
                    // its resources are read the same way as any other.
                    let decoded: migrate_v2::V1Manifest =
                        serde_json::from_slice(&bytes).context("decode v1 remote revision")?;
                    let manifest = decoded.into_manifest();
                    let resources =
                        remote::download_for(&transport, &config, &key, &manifest, observer)
                            .await?;
                    (Some(manifest), resources)
                }
            }
            None => (None, BTreeMap::new()),
        };
        let mut resolutions_log = {
            let st = state.lock().await;
            load_resolutions(&st, &key)?
        };
        let mut migrated = false;
        let carries_candidates = remote.as_ref().is_some_and(|manifest| {
            manifest.entities.iter().any(|entity| {
                entity.entity_id.ends_with(":local") || entity.entity_id.ends_with(":remote")
            })
        });
        if let (Some((head, _)), Some(remote_manifest)) = (remote_head.as_ref(), remote.as_ref()) {
            if remote_manifest.version < FORMAT_VERSION || carries_candidates {
                let bytes =
                    read_manifest_bytes(&transport, &config, &key, &head.revision_id).await?;
                let decoded: migrate_v2::V1Manifest =
                    serde_json::from_slice(&bytes).context("decode v1 remote revision")?;
                let folded = migrate_v2::fold_v1_revision(
                    decoded.into_manifest(),
                    &capture.manifest,
                    &mut resolutions_log,
                );
                remote = Some(folded);
                migrated = true;
            }
        }
        let base_manifest = baseline.as_ref().map(|value| value.shared.clone());
        let first_join = baseline.is_none() && !config.join_strategy_prefers_local();
        let mut resources = capture.resources.clone();
        resources.extend(remote_resources);
        let mut merged = if first_join && remote.is_some() {
            // A device joining an existing vault states which side wins instead
            // of letting wall-clock order decide it.
            let mut local_manifest = capture.manifest.clone();
            let Some(joining_remote) = remote.as_ref() else {
                unreachable!("a join only runs with a remote revision");
            };
            migrate_v2::seed_join(
                &mut local_manifest,
                joining_remote,
                false,
                &mut resolutions_log,
                &mut clock,
                &config.device_id,
            );
            merge_v2::merge(
                None,
                &local_manifest,
                remote.as_ref(),
                &resources,
                &config.device_id,
                &mut clock,
            )?
        } else {
            merge_v2::merge(
                base_manifest.as_ref(),
                &capture.manifest,
                remote.as_ref(),
                &resources,
                &config.device_id,
                &mut clock,
            )?
        };
        observer.report(SyncProgress::counted(
            SyncPhase::Merge,
            merged.entities.len() as u64,
            merged.entities.len() as u64,
            0,
            0,
        ));
        let resolution_count = merged.resolutions.len();
        let resolutions = std::mem::take(&mut merged.resolutions);
        for resolution in resolutions {
            resolutions_log.push(resolution, &clock.last_stamp());
        }
        {
            let st = state.lock().await;
            store_resolutions(&st, &key, &resolutions_log)?;
            remember_clock(&mut config, &clock);
            save_config(&st, &config)?;
        }

        let referenced = merged
            .entities
            .iter()
            .flat_map(|entity| entity.resource_ids.iter().cloned())
            .collect::<BTreeSet<_>>();
        resources.retain(|id, _| referenced.contains(id));
        let revision_id = Uuid::new_v4().to_string();
        let candidate_manifest = RevisionManifest {
            format: REVISION_FORMAT.into(),
            version: FORMAT_VERSION,
            revision_id: revision_id.clone(),
            parents: remote_head
                .as_ref()
                .map(|(head, _)| vec![head.revision_id.clone()])
                .unwrap_or_default(),
            created_at: Utc::now().to_rfc3339(),
            entities: merged.entities.clone(),
            resource_ids: resources.keys().cloned().collect(),
        };
        let unchanged = !migrated
            && remote.as_ref().is_some_and(|remote| {
                remote.entities == merged.entities
                    && config.last_local_digest.as_deref() == Some(&digest)
                    && resolution_count == 0
            });
        let candidate = LocalSnapshot {
            manifest: candidate_manifest,
            resources,
            skipped_packages: capture.skipped_packages.clone(),
            skipped_entities: capture.skipped_entities.clone(),
        };
        if !unchanged {
            observer.report(SyncProgress::started(SyncPhase::Upload));
            upload_snapshot(&transport, &config, &key, &candidate, observer).await?;
            let retired: BTreeSet<String> = remote_head
                .as_ref()
                .map(|(head, _)| head.retired_devices.iter().cloned().collect())
                .unwrap_or_default();
            let devices = next_devices(
                remote_head
                    .as_ref()
                    .map(|(head, _)| head.devices.as_slice())
                    .unwrap_or(&[]),
                &config.device_id,
                &config.device_label,
                &app_version(),
                &retired,
            );
            let head = next_head(
                &candidate.manifest.revision_id,
                remote_head.as_ref().map(|(head, _)| head),
                &devices,
                remote_head
                    .as_ref()
                    .map(|(head, _)| head.retired_devices.as_slice())
                    .unwrap_or(&[]),
            );
            let published = publish_head(
                &transport,
                &config,
                &key,
                &head,
                remote_head.as_ref().and_then(|(_, etag)| etag.as_deref()),
            )
            .await?;
            if !published {
                backoff_tick(_attempt).await;
                continue;
            }
        }

        let approvals = pending_approvals(
            &candidate.manifest,
            baseline.as_ref(),
            &config.device_id,
            &candidate.resources,
        );
        let roster = next_devices(
            remote_head
                .as_ref()
                .map(|(head, _)| head.devices.as_slice())
                .unwrap_or(&[]),
            &config.device_id,
            &config.device_label,
            &app_version(),
            &BTreeSet::new(),
        );
        observer.report(SyncProgress::started(SyncPhase::Apply));
        let applied_total = candidate.manifest.entities.len() as u64;
        let (hold, outcome) = {
            let mut st = state.lock().await;
            let mut next = config.clone();
            let outcome = apply_merged_locked(
                &mut st,
                &mut next,
                &key,
                baseline.as_ref(),
                &capture.manifest,
                &candidate.manifest,
                &candidate.resources,
                &roster,
                &mut clock,
                approvals,
            )?;
            record_run(&mut next, &digest, &candidate.manifest.revision_id);
            save_config(&st, &next)?;
            (next, outcome)
        };
        observer.report(SyncProgress::counted(
            SyncPhase::Apply,
            applied_total,
            applied_total,
            0,
            0,
        ));
        {
            let st = state.lock().await;
            capture_cache::note_skipped(&st, &outcome.skipped);
            if outcome.held.is_empty() {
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
        }
        let mut config = hold;
        maybe_collect(&transport, &mut config, &key, remote_head.as_ref(), state).await;
        let mut st = state.lock().await;
        save_config(&st, &config)?;
        send_state_notification(tx, &mut st);
        return Ok(());
    }
    bail!("CONFIG_SYNC_CONFLICT: remote head changed while publishing")
}

async fn backoff_tick(attempt: usize) {
    let jitter_ms = u64::from(Uuid::new_v4().as_bytes()[0] % 31);
    tokio::time::sleep(std::time::Duration::from_millis(
        50 * (attempt as u64 + 1) + jitter_ms,
    ))
    .await;
}

/// Run collection after a successful publication, at most once a day.
///
/// A router without the endpoints answers "not supported", which is not a sync
/// failure and is logged at debug level only.
async fn maybe_collect(
    transport: &RouterTransport,
    config: &mut StoredConfig,
    key: &VaultKey,
    head: Option<&(RemoteHead, Option<String>)>,
    state: &Arc<Mutex<AppState>>,
) {
    if !gc::due(config, Utc::now()) {
        return;
    }
    let Some((head, _)) = head else {
        return;
    };
    let (heads, manifests) = match remote::reference_material(transport, config, key, &[head]).await
    {
        Ok(value) => value,
        Err(_) => return,
    };
    match gc::collect(transport, config, heads, manifests, Utc::now()).await {
        Ok(Some(outcome)) => {
            let st = state.lock().await;
            tracing::debug!(
                listed = outcome.listed,
                deleted = outcome.deleted,
                "collected unreferenced backup objects"
            );
            let _ = st;
        }
        Ok(None) => {}
        Err(error) => {
            tracing::debug!(error = %error, "backup garbage collection failed");
        }
    }
    config.last_gc_at = Some(Utc::now().to_rfc3339());
}

/// Runs one sync driven by the user: the manual path, with progress carried to
/// the renderer as `configSync.progress`.
pub(crate) async fn sync_now(
    state: Arc<Mutex<AppState>>,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value> {
    let observer = ProgressNotifier::new(tx.clone());
    sync_now_with(state, tx, &observer).await
}

/// Runs one sync with the observer the caller installed, and records the same
/// failure bookkeeping either way: a background poll and a manual run must not
/// differ in what they record about a failure.
pub(crate) async fn sync_now_with(
    state: Arc<Mutex<AppState>>,
    tx: mpsc::UnboundedSender<String>,
    observer: &dyn SyncProgressObserver,
) -> Result<Value> {
    if let Err(error) = sync_once(&state, &tx, observer).await {
        {
            let mut st = state.lock().await;
            if let Some(mut config) = load_config(&st)? {
                mark_error(&mut config, &error);
                config.retry_count = config.retry_count.saturating_add(1).min(8);
                let backoff = if matches!(
                    config.last_error_code.as_deref(),
                    Some("VERSION_SKEW" | "UNSUPPORTED_SERVER")
                ) {
                    VERSION_RETRY_SECONDS
                } else {
                    2_i64
                        .saturating_pow(config.retry_count.min(8))
                        .min(MAX_BACKOFF_SECONDS)
                };
                let jitter = i64::from(Uuid::new_v4().as_bytes()[0] % 7);
                config.next_retry_at =
                    Some((Utc::now() + chrono::Duration::seconds(backoff + jitter)).to_rfc3339());
                save_config(&st, &config)?;
                match config.last_error_code.as_deref() {
                    Some(crate::config_sync::engine::VERSION_SKEW_CODE) => tracing::warn!(
                        code = "VERSION_SKEW",
                        "configuration sync stopped: the vault was written by a newer build"
                    ),
                    _ => tracing::warn!(
                        code = config.last_error_code.as_deref().unwrap_or("ERROR"),
                        "configuration sync failed"
                    ),
                }
            }
            send_state_notification(&tx, &mut st);
        }
        return Err(error);
    }
    get_state(state).await
}

/// Run the configured foreground/background poll. The host process owns this
/// task so the renderer and Electron main never become a second scheduler.
pub(crate) async fn sync_if_enabled(
    state: Arc<Mutex<AppState>>,
    tx: mpsc::UnboundedSender<String>,
) -> Result<()> {
    let should_sync = {
        let st = state.lock().await;
        let Some(mut config) = load_config(&st)? else {
            return Ok(());
        };
        if !config.enabled || !config.automatic_sync || config.paused {
            return Ok(());
        }
        // `AUTH_REQUIRED` waits for the user to fix the account; everything
        // else, including a version skew, keeps retrying so an upgrade or a
        // peer's fix is picked up without another action here.
        if matches!(
            config.last_error_code.as_deref(),
            Some("LOCKED" | "AUTH_REQUIRED")
        ) {
            return Ok(());
        }
        // An upgrade clears a version skew: the vault may already be readable.
        if config.last_error_code.as_deref() == Some(crate::config_sync::engine::VERSION_SKEW_CODE)
            && config.app_version.as_deref() != Some(app_version().as_str())
        {
            clear_error(&mut config);
            config.app_version = Some(app_version());
            save_config(&st, &config)?;
        }
        if retry_deadline(&config).is_some_and(|deadline| deadline > Utc::now()) {
            return Ok(());
        }
        let key = local_vault_key(&st, &config)?;
        let Some(_key) = key else {
            return Ok(());
        };
        let now = Instant::now();
        let unchanged = capture_cache::unchanged_since_last_tick(&st, now).unwrap_or(false);
        let remote_due = config
            .last_success_at
            .as_deref()
            .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
            .map(|value| value.with_timezone(&Utc))
            .is_none_or(|last| {
                Utc::now().signed_duration_since(last).num_seconds() >= REMOTE_POLL_SECONDS
            });
        // A local change starts a run after the debounce below; an unchanged
        // device only runs when the vault is due for a poll. Either way no
        // capture happens here: the fingerprint already answered the question.
        if unchanged && !remote_due {
            return Ok(());
        }
        if unchanged {
            return Ok(());
        }
        let digest = match capture_cache::cached(&st) {
            Some(capture) => capture.digest,
            None => {
                // No capture in this process yet: a first run must capture once
                // to know whether the device changed.
                config.local_change_seen_at = Some(Utc::now().to_rfc3339());
                save_config(&st, &config)?;
                return Ok(());
            }
        };
        let local_changed = config
            .last_local_digest
            .as_deref()
            .is_some_and(|expected| expected != digest);
        if local_changed {
            let seen_at = config
                .local_change_seen_at
                .as_deref()
                .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
                .map(|value| value.with_timezone(&Utc));
            let now = Utc::now();
            if seen_at.is_none_or(|seen| {
                now.signed_duration_since(seen).num_seconds() < LOCAL_DEBOUNCE_SECONDS
            }) {
                if config.local_change_seen_at.is_none() {
                    config.local_change_seen_at = Some(now.to_rfc3339());
                    save_config(&st, &config)?;
                }
                return Ok(());
            }
            true
        } else {
            if config.local_change_seen_at.take().is_some() {
                save_config(&st, &config)?;
            }
            remote_due
        }
    };
    if should_sync {
        sync_now_with(state, tx, &NoSyncProgress).await.map(|_| ())
    } else {
        Ok(())
    }
}
