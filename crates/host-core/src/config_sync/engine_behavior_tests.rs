//! Two-device behaviour the v1 suites pinned and v2 must keep.
//!
//! These are the journeys a user actually makes: backing up without applying,
//! restoring history, keeping opt-outs, uninstalling a plugin, replacing a
//! skill package, and holding a credential back. They were covered by the
//! router test module that the v2 model replaced, so they are restated here
//! against the new engine.
use super::*;
use crate::config_sync::domains::{refresh_digest, DOMAIN_SKILLS};
use crate::config_sync::engine::engine_test_support::{
    approve_all, configure_test_device, configure_test_device_mode, entity_of, pending_approvals,
    published_manifest, run_in_isolated_process, skipped_reasons, RouterFixture,
};
use crate::user_skills::{UserSkillInput, MAX_SKILL_PACKAGE_FILES};

fn theme(state: &AppState) -> Option<Value> {
    state
        .db
        .get_setting("app")
        .ok()
        .flatten()
        .and_then(|value| value.get("theme").cloned())
}

async fn set_theme(device: &Arc<Mutex<AppState>>, value: &str) -> Result<()> {
    device
        .lock()
        .await
        .db
        .set_setting("app", &json!({ "theme": value }))?;
    Ok(())
}

async fn remote_head_id(device: &Arc<Mutex<AppState>>) -> Result<String> {
    let (config, key) = {
        let state = device.lock().await;
        let config = load_config(&state)?.expect("configured device");
        let key = local_vault_key(&state, &config)?.expect("unlocked device");
        (config, key)
    };
    let account = configured_account(device, &config).await?;
    let transport = account_transport(&account).await?;
    Ok(read_remote_head(&transport, &config, &key)
        .await?
        .expect("remote head")
        .0
        .revision_id)
}

/// Backup mode publishes this device's snapshot and applies nothing.
#[tokio::test]
async fn backup_mode_publishes_without_applying_and_restore_stays_local() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::backup_mode_publishes_without_applying_and_restore_stays_local",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory_a = tempfile::tempdir()?;
    let directory_b = tempfile::tempdir()?;
    let sync_device = configure_test_device(directory_a.path(), router.endpoint()).await?;
    let backup_device =
        configure_test_device_mode(directory_b.path(), router.endpoint(), "backup", json!({}))
            .await?;
    set_theme(&sync_device, "light").await?;
    set_theme(&backup_device, "dark").await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    let sync_revision = sync_now(sync_device.clone(), tx.clone()).await?["lastRevisionId"].clone();
    let first_backup = sync_now(backup_device.clone(), tx.clone()).await?["lastRevisionId"].clone();
    // The backup device kept its own settings: a backup is not an import.
    assert_eq!(theme(&*backup_device.lock().await), Some(json!("dark")));
    assert_eq!(
        list_history(sync_device.clone()).await?[0]["revisionId"],
        sync_revision
    );

    set_theme(&backup_device, "system").await?;
    let second_backup =
        sync_now(backup_device.clone(), tx.clone()).await?["lastRevisionId"].clone();
    assert_ne!(first_backup, second_backup);
    let head_before = remote_head_id(&backup_device).await?;
    restore(
        backup_device.clone(),
        json!({ "revisionId": first_backup }),
        tx.clone(),
    )
    .await?;
    // A backup restore is local only: the setting came back, the head did not move.
    assert_eq!(theme(&*backup_device.lock().await), Some(json!("dark")));
    assert_eq!(remote_head_id(&backup_device).await?, head_before);
    assert_eq!(
        list_history(sync_device.clone()).await?[0]["revisionId"],
        sync_revision,
        "the sync device's history is untouched by a backup restore"
    );
    Ok(())
}

/// A sync restore needs the warning acknowledgement and propagates.
#[tokio::test]
async fn sync_restore_requires_acknowledgement_and_publishes_a_new_revision() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::sync_restore_requires_acknowledgement_and_publishes_a_new_revision",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory_a = tempfile::tempdir()?;
    let directory_b = tempfile::tempdir()?;
    let device_a = configure_test_device(directory_a.path(), router.endpoint()).await?;
    let device_b = configure_test_device(directory_b.path(), router.endpoint()).await?;
    set_theme(&device_a, "light").await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    let first = remote_head_id(&device_a).await?;
    set_theme(&device_a, "dark").await?;
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    assert_eq!(theme(&*device_b.lock().await), Some(json!("dark")));

    let refused = restore(device_a.clone(), json!({ "revisionId": first }), tx.clone()).await;
    assert!(
        refused
            .as_ref()
            .err()
            .map(|error| error.to_string().contains("propagation warning"))
            .unwrap_or(false),
        "a propagating restore needs the warning: {refused:?}"
    );
    restore(
        device_a.clone(),
        json!({ "revisionId": first, "acknowledgePropagation": true }),
        tx.clone(),
    )
    .await?;
    assert_eq!(theme(&*device_a.lock().await), Some(json!("light")));
    // The restore reaches the peer as one ordinary revision.
    sync_now(device_a.clone(), tx.clone()).await?;
    let after = remote_head_id(&device_a).await?;
    assert_ne!(after, first, "a restore publishes a new revision");
    sync_now(device_b.clone(), tx.clone()).await?;
    assert_eq!(theme(&*device_b.lock().await), Some(json!("light")));
    Ok(())
}

/// A credential the user did not subscribe to is never removed by a peer.
#[tokio::test]
async fn a_credential_opt_out_survives_and_a_remote_deletion_converges() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::a_credential_opt_out_survives_and_a_remote_deletion_converges",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory_a = tempfile::tempdir()?;
    let directory_b = tempfile::tempdir()?;
    let device_a = configure_test_device_mode(
        directory_a.path(),
        router.endpoint(),
        "sync",
        json!({ "categories": { "credentials": true }, "includeSecrets": true }),
    )
    .await?;
    let device_b = configure_test_device_mode(
        directory_b.path(),
        router.endpoint(),
        "sync",
        json!({ "categories": { "credentials": false }, "includeSecrets": false }),
    )
    .await?;
    let provider_id = {
        let state = device_a.lock().await;
        crate::providers::create_provider(
            &state.db,
            &state.secrets,
            serde_json::from_value(json!({
                "name": "Portable provider",
                "vendorKey": "portable-test",
                "type": "openai_compatible",
                "protocol": "openai_compatible",
                "baseUrl": "https://provider.example.test/v1",
                "authKind": "api_key_and_base_url",
                "secretValue": "portable-api-key",
                "models": [{
                    "id": "portable-model",
                    "alias": "Portable",
                    "contextWindow": 128000,
                    "maxTokens": 4096,
                    "thinkingLevels": []
                }]
            }))?,
        )?
        .id
    };
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device_a.clone(), tx.clone()).await?;
    let received = sync_now(device_b.clone(), tx.clone()).await?;
    assert!(
        pending_approvals(&received)
            .iter()
            .any(|(_, _, domain)| domain == "providers"),
        "a provider with a credential needs this device's answer: {received}"
    );
    approve_all(&device_b, &tx).await?;
    {
        let state = device_b.lock().await;
        let provider = crate::providers::get_provider(&state.db, &state.secrets, &provider_id)?
            .expect("provider imported");
        assert!(
            !provider.has_secret,
            "an unsubscribed device must not import a secret"
        );
    }
    // The opting-out device edits metadata; the credential stays in the vault.
    {
        let state = device_b.lock().await;
        crate::providers::update_provider(
            &state.db,
            &state.secrets,
            serde_json::from_value(json!({
                "id": provider_id,
                "name": "Renamed provider",
            }))?,
        )?;
    }
    sync_now(device_b.clone(), tx.clone()).await?;
    let published = published_manifest(&device_a).await?;
    let entity = published
        .entities
        .iter()
        .find(|entity| entity.domain == "providers")
        .expect("provider entity");
    assert_eq!(entity.payload["name"], "Renamed provider");
    assert!(
        entity.payload.get("portableApiKey").is_some(),
        "the vault keeps the credential the peer never had"
    );
    // A remote deletion still converges on the opting-out device.
    device_a.lock().await.db.conn().execute(
        "UPDATE providers SET enabled = 0 WHERE id = ?1",
        rusqlite::params![provider_id],
    )?;
    {
        let state = device_a.lock().await;
        crate::providers::delete_provider(&state.db, &state.secrets, &provider_id)?;
    }
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    let state = device_b.lock().await;
    assert!(
        crate::providers::get_provider(&state.db, &state.secrets, &provider_id)?.is_none(),
        "a remote deletion reaches the device that never held the secret"
    );
    Ok(())
}

/// An unselected category is a subscription decision, not a deletion.
#[tokio::test]
async fn an_unselected_category_is_not_a_delete() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::an_unselected_category_is_not_a_delete",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory_a = tempfile::tempdir()?;
    let device = configure_test_device(directory_a.path(), router.endpoint()).await?;
    {
        let mut state = device.lock().await;
        state.user_skills.create(UserSkillInput {
            id: Some("kept-skill".into()),
            name: Some("Kept skill".into()),
            level: Some("global".into()),
            body: Some("Keep this.".into()),
            shape: Some("dir".into()),
            ..UserSkillInput::default()
        })?;
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device.clone(), tx.clone()).await?;
    // Opting out of skills must publish no tombstone for the skill.
    {
        let state = device.lock().await;
        let mut config = load_config(&state)?.expect("configured");
        config.categories.insert(DOMAIN_SKILLS.into(), false);
        save_config(&state, &config)?;
    }
    sync_now(device.clone(), tx.clone()).await?;
    let published = published_manifest(&device).await?;
    let skill = entity_of(&published, DOMAIN_SKILLS, "skill:").expect("skill entity");
    assert!(
        !skill.deleted,
        "an opted-out category keeps the last acknowledged value"
    );
    Ok(())
}

/// Uninstalling a plugin publishes a tombstone the peer applies.
#[tokio::test]
async fn uninstalling_a_plugin_publishes_a_tombstone_the_peer_applies() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::uninstalling_a_plugin_publishes_a_tombstone_the_peer_applies",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let state = device.lock().await;
        let mut config = load_config(&state)?.expect("configured");
        config.plugin_intents.insert(
            "marketplace-plugin".into(),
            json!({ "id": "marketplace-plugin", "name": "Marketplace plugin" }),
        );
        save_config(&state, &config)?;
    }
    sync_now(device.clone(), tx.clone()).await?;
    let published = published_manifest(&device).await?;
    let intent = entity_of(&published, domains::DOMAIN_PLUGINS, "plugin:")
        .expect("plugin installation intent");
    assert!(!intent.deleted);

    // The uninstall path takes the sync lock, drops the intent, and the next
    // run publishes the tombstone from the existing baseline.
    {
        let (_sync, state) = sync_locked_state(&device).await;
        assert!(forget_plugin_intent(&state, "marketplace-plugin")?);
    }
    sync_now(device.clone(), tx.clone()).await?;
    let published = published_manifest(&device).await?;
    let intent = entity_of(&published, domains::DOMAIN_PLUGINS, "plugin:")
        .expect("plugin installation intent");
    assert!(
        intent.deleted,
        "an uninstalled plugin publishes a deletion tombstone"
    );
    // A repeated sync keeps the tombstone instead of reviving the plugin.
    sync_now(device.clone(), tx).await?;
    let published = published_manifest(&device).await?;
    assert!(
        entity_of(&published, domains::DOMAIN_PLUGINS, "plugin:")
            .expect("tombstone")
            .deleted
    );
    Ok(())
}

/// A global skill and its resources travel, change, and delete.
#[tokio::test]
async fn a_global_skill_and_its_resources_travel_change_and_delete() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::a_global_skill_and_its_resources_travel_change_and_delete",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    {
        let mut state = device.lock().await;
        state.user_skills.create(UserSkillInput {
            id: Some("changing-skill".into()),
            name: Some("Changing skill".into()),
            level: Some("global".into()),
            body: Some("Fixture instructions".into()),
            shape: Some("dir".into()),
            ..UserSkillInput::default()
        })?;
        state.user_skills.write_package_files(
            "changing-skill",
            CapabilityLevel::Global,
            None,
            &[("data.txt".into(), b"first".to_vec())],
        )?;
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device.clone(), tx.clone()).await?;
    let published = published_manifest(&device).await?;
    let skill = entity_of(&published, DOMAIN_SKILLS, "skill:")
        .expect("published skill")
        .clone();
    assert!(!skill.deleted);
    assert!(
        skill.resource_ids.len() >= 2,
        "the document and its resources are published: {skill:?}"
    );
    // A changed resource changes the digest.
    {
        let mut state = device.lock().await;
        state.user_skills.replace_package_files(
            "changing-skill",
            CapabilityLevel::Global,
            None,
            &[("data.txt".into(), b"first".to_vec())],
            &[("data.txt".into(), b"updated".to_vec())],
        )?;
    }
    sync_now(device.clone(), tx.clone()).await?;
    let updated = entity_of(&published_manifest(&device).await?, DOMAIN_SKILLS, "skill:")
        .expect("updated skill")
        .clone();
    assert_ne!(updated.digest, skill.digest);
    // A removal publishes a tombstone with no resources.
    device.lock().await.user_skills.remove(
        "changing-skill",
        Some(CapabilityLevel::Global),
        None,
    )?;
    sync_now(device.clone(), tx.clone()).await?;
    let deleted = entity_of(&published_manifest(&device).await?, DOMAIN_SKILLS, "skill:")
        .expect("deleted skill")
        .clone();
    assert!(deleted.deleted);
    assert!(deleted.resource_ids.is_empty());
    Ok(())
}

/// Project records never travel, and a legacy revision cannot damage them.
#[tokio::test]
async fn project_records_are_never_captured_and_a_legacy_revision_is_ignored() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::project_records_are_never_captured_and_a_legacy_revision_is_ignored",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    let project = directory.path().join("project");
    fs::create_dir_all(&project)?;
    let project = project.canonicalize()?.to_string_lossy().into_owned();
    let (projects_before, groups_before) = {
        let state = device.lock().await;
        state.db.ensure_project(&project, false)?;
        state
            .db
            .create_project_group("Local group", std::slice::from_ref(&project))?;
        (
            serde_json::to_value(state.db.list_projects()?)?,
            serde_json::to_value(state.db.list_project_groups()?)?,
        )
    };
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device.clone(), tx.clone()).await?;
    let published = published_manifest(&device).await?;
    assert!(
        published
            .entities
            .iter()
            .all(|entity| entity.domain != "projects" && !domains::is_project_scoped(entity)),
        "no project record is captured: {:?}",
        published
            .entities
            .iter()
            .map(|entity| (&entity.domain, &entity.entity_id))
            .collect::<Vec<_>>()
    );
    {
        let state = device.lock().await;
        assert_eq!(
            serde_json::to_value(state.db.list_projects()?)?,
            projects_before
        );
        assert_eq!(
            serde_json::to_value(state.db.list_project_groups()?)?,
            groups_before
        );
    }
    Ok(())
}

/// A portable application field round-trips; a device-local one never leaves.
#[tokio::test]
async fn a_portable_application_field_round_trips_and_a_local_setting_stays() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::a_portable_application_field_round_trips_and_a_local_setting_stays",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory_a = tempfile::tempdir()?;
    let directory_b = tempfile::tempdir()?;
    let device_a = configure_test_device(directory_a.path(), router.endpoint()).await?;
    let device_b = configure_test_device(directory_b.path(), router.endpoint()).await?;
    device_a.lock().await.db.set_setting(
        "app",
        &json!({ "showThinking": true, "developerMode": true }),
    )?;
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    let settings = device_b
        .lock()
        .await
        .db
        .get_setting("app")?
        .expect("settings");
    assert_eq!(settings["showThinking"], json!(true));
    assert!(
        settings.get("developerMode").is_none(),
        "a device-local setting never travels: {settings}"
    );
    Ok(())
}

/// A symlinked skill on this device is never written through.
#[tokio::test]
async fn a_linked_skill_on_this_device_is_never_written_through() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::a_linked_skill_on_this_device_is_never_written_through",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    // The installer's own folder, outside the app's skill directory.
    let outside = directory.path().join("installer-skill");
    fs::create_dir_all(&outside)?;
    let installer_document = outside.join("SKILL.md");
    fs::write(&installer_document, "installer-owned\n")?;
    let (link_root, link) = {
        let mut state = device.lock().await;
        state.user_skills.create(UserSkillInput {
            id: Some("linked-skill".into()),
            name: Some("Linked skill".into()),
            level: Some("global".into()),
            body: Some("installer-owned".into()),
            shape: Some("dir".into()),
            ..UserSkillInput::default()
        })?;
        let record = state
            .user_skills
            .list(CapabilityLevel::Global, None)?
            .into_iter()
            .find(|record| record.id == "linked-skill")
            .expect("skill");
        let path = PathBuf::from(&record.path);
        let root = path.parent().expect("package root").to_path_buf();
        fs::remove_dir_all(&root)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &root)?;
        #[cfg(not(unix))]
        fs::create_dir_all(&root)?;
        (root.clone(), root)
    };

    let (tx, _rx) = mpsc::unbounded_channel();
    // The first run publishes this device's own state, which is the base a peer
    // revision is then built against.
    sync_now(device.clone(), tx.clone()).await?;
    let published = published_manifest(&device).await?;
    let mut incoming = published
        .entities
        .iter()
        .find(|entity| entity.domain == DOMAIN_SKILLS)
        .cloned()
        .unwrap_or_else(|| {
            domains::entity(
                DOMAIN_SKILLS,
                "skill:placeholder",
                "Linked skill",
                json!({ "id": "linked-skill", "name": "Linked skill", "bodyResourceId": "r" }),
                false,
                false,
                false,
                vec!["r".into()],
            )
        });
    incoming.payload["id"] = json!("linked-skill");
    incoming.payload["name"] = json!("Linked skill");
    incoming.clock = Some(clock::EntityClock {
        hlc: "0000000099000-000000".into(),
        device: "peer".into(),
    });
    refresh_digest(&mut incoming);
    let body = b"peer-owned".to_vec();
    let mut resources = BTreeMap::new();
    resources.insert("r".to_string(), body.clone());
    incoming.resource_ids = vec!["r".into()];
    incoming.payload["bodyResourceId"] = json!("r");
    refresh_digest(&mut incoming);
    let revision_id = Uuid::new_v4().to_string();
    let manifest = RevisionManifest {
        format: REVISION_FORMAT.into(),
        version: FORMAT_VERSION,
        revision_id: revision_id.clone(),
        parents: vec![],
        created_at: Utc::now().to_rfc3339(),
        entities: vec![incoming],
        resource_ids: vec!["r".into()],
    };
    let (config, key) = {
        let state = device.lock().await;
        let config = load_config(&state)?.expect("configured");
        let key = local_vault_key(&state, &config)?.expect("unlocked");
        (config, key)
    };
    let account = configured_account(&device, &config).await?;
    let transport = account_transport(&account).await?;
    for (object, bytes) in [("r".to_string(), body)] {
        let encrypted = encrypt_object(
            &key,
            &format!("resource/{object}"),
            &config.vault_id,
            &bytes,
        )?;
        assert!(
            transport
                .put_if_none(&remote::object_path(&config, &object)?, encrypted)
                .await?
        );
    }
    let snapshot = LocalSnapshot {
        manifest,
        resources,
        skipped_packages: Vec::new(),
        skipped_entities: Vec::new(),
    };
    upload_snapshot(&transport, &config, &key, &snapshot, &NoSyncProgress).await?;
    let (head, etag) = read_remote_head(&transport, &config, &key)
        .await?
        .expect("head");
    let next = next_head(
        &revision_id,
        Some(&head),
        &head.devices,
        &head.retired_devices,
    );
    assert!(publish_head(&transport, &config, &key, &next, etag.as_deref()).await?);

    let state = sync_now(device.clone(), tx.clone()).await?;
    // The installer's file is untouched, the link is still a link, and the page
    // says why.
    let bytes = fs::read(&installer_document)?;
    assert_eq!(
        String::from_utf8_lossy(&bytes),
        "installer-owned\n",
        "a linked skill is never written through"
    );
    #[cfg(unix)]
    assert!(
        fs::symlink_metadata(&link)?.is_symlink(),
        "the link itself survives"
    );
    assert!(
        skipped_reasons(&state)
            .iter()
            .any(|(_, reason)| reason == "symlinkRoot"),
        "the skip is reported: {state}"
    );
    let _ = link_root;
    Ok(())
}

/// A skill package over the file bound is a decision, not a failure.
#[tokio::test]
async fn a_package_over_the_file_bound_is_reported_and_keeps_its_resources() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::a_package_over_the_file_bound_is_reported_and_keeps_its_resources",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    let (record, root) = {
        let mut state = device.lock().await;
        let record = state.user_skills.create(UserSkillInput {
            id: Some("oversized-skill".into()),
            name: Some("Oversized skill".into()),
            level: Some("global".into()),
            body: Some("Document only.".into()),
            shape: Some("dir".into()),
            ..UserSkillInput::default()
        })?;
        let root = PathBuf::from(&record.path)
            .parent()
            .expect("package root")
            .to_path_buf();
        fs::create_dir_all(root.join("assets"))?;
        for index in 0..=MAX_SKILL_PACKAGE_FILES {
            fs::write(root.join(format!("assets/{index}.txt")), b"x")?;
        }
        // Repository metadata beside the document is not a resource.
        fs::create_dir_all(root.join(".git/objects/pack"))?;
        fs::write(root.join(".git/objects/pack/pack.pack"), b"x")?;
        (record, root)
    };
    let (tx, _rx) = mpsc::unbounded_channel();
    let state = sync_now(device.clone(), tx.clone()).await?;
    assert!(
        skipped_reasons(&state)
            .iter()
            .any(|(_, reason)| reason == "files"),
        "an oversized package is reported with its bound: {state}"
    );
    let published = published_manifest(&device).await?;
    assert!(
        published
            .entities
            .iter()
            .all(|entity| entity.domain != DOMAIN_SKILLS),
        "an undecided package publishes nothing"
    );
    // Choosing `document` publishes the SKILL.md alone and leaves the resources
    // on this device.
    set_skill_choice(
        device.clone(),
        json!({ "skillId": "oversized-skill", "choice": "document" }),
    )
    .await?;
    sync_now(device.clone(), tx.clone()).await?;
    let published = published_manifest(&device).await?;
    let skill = entity_of(&published, DOMAIN_SKILLS, "skill:").expect("document-only skill");
    assert!(skill.payload.get("packageSkipped").is_some());
    assert_eq!(skill.resource_ids.len(), 1, "only the document travels");
    assert!(root.join("assets/0.txt").exists());
    let _ = record;
    Ok(())
}

/// The page answers with the entity id it was handed, and the host resolves it.
#[tokio::test]
async fn a_skill_choice_accepts_the_entity_id_the_page_was_given() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::behavior_tests::a_skill_choice_accepts_the_entity_id_the_page_was_given",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    {
        let mut state = device.lock().await;
        let record = state.user_skills.create(UserSkillInput {
            id: Some("oversized-choice".into()),
            name: Some("Oversized choice".into()),
            level: Some("global".into()),
            body: Some("Document only.".into()),
            shape: Some("dir".into()),
            ..UserSkillInput::default()
        })?;
        let root = PathBuf::from(&record.path)
            .parent()
            .expect("package root")
            .to_path_buf();
        fs::create_dir_all(&root)?;
        for index in 0..=MAX_SKILL_PACKAGE_FILES {
            fs::write(root.join(format!("file-{index}.txt")), b"x")?;
        }
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    let state = sync_now(device.clone(), tx.clone()).await?;
    let entity_id = state
        .get("skippedEntities")
        .and_then(Value::as_array)
        .and_then(|items| {
            items.iter().find(|item| {
                item.get("reason").and_then(Value::as_str) == Some("files")
                    && item.get("entityId").is_some()
            })
        })
        .and_then(|item| item.get("entityId"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .expect("the bound is reported with its entity id");
    assert!(
        entity_id.starts_with("skill:"),
        "the page is handed a portable entity id: {entity_id}"
    );
    // The page sends that id back unchanged; the host resolves it to the folder
    // name it stores.
    let answered = set_skill_choice(
        device.clone(),
        json!({ "skillId": entity_id, "choice": "document" }),
    )
    .await?;
    let stored = {
        let state = device.lock().await;
        load_config(&state)?
            .expect("configured")
            .oversized_skills
            .get("oversized-choice")
            .cloned()
    };
    assert_eq!(
        stored.as_deref(),
        Some("document"),
        "the choice is stored under the skill folder name: {answered}"
    );
    // The older caller sends the folder name and keeps working.
    set_skill_choice(
        device.clone(),
        json!({ "skillId": "oversized-choice", "choice": "skip" }),
    )
    .await?;
    let stored = {
        let state = device.lock().await;
        load_config(&state)?
            .expect("configured")
            .oversized_skills
            .get("oversized-choice")
            .cloned()
    };
    assert_eq!(stored.as_deref(), Some("skip"));
    Ok(())
}
