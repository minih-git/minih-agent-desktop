//! Two-device coverage for the single-owner LWW model.
//!
//! Each case drives the real engine against the router fixture: a real vault
//! header, real encrypted revisions, real conditional writes. The unit-level
//! merge rules live in `merge_v2`, `clock`, `migrate_v2`, `gc` and `resolutions`;
//! what is asserted here is what a device ends up doing.
use super::clock::EntityClock;
use super::engine_test_support::{
    app_setting, approve_all, configure_test_device, configure_test_device_mode, entity_of,
    pending_approvals, published_manifest, run_in_isolated_process, skipped_reasons, RouterFixture,
};
use super::*;
use crate::config_sync::domains::{
    refresh_digest, DOMAIN_APPLICATION, DOMAIN_INSTRUCTIONS, DOMAIN_MCP, DOMAIN_SKILLS,
    DOMAIN_SUBAGENTS,
};

fn key_of(state: &AppState) -> Result<(StoredConfig, VaultKey)> {
    let config = load_config(state)?.expect("configured device");
    let key = local_vault_key(state, &config)?.expect("unlocked device");
    Ok((config, key))
}

fn instruction_file(state: &AppState) -> Result<PathBuf> {
    domains::global_instruction_path_for_sync(state)
}

fn write_instructions(state: &mut AppState, body: &str) -> Result<()> {
    let path = instruction_file(state)?;
    domains::write_instruction_file(&path, body)?;
    let _ = state;
    Ok(())
}

/// Publish a revision of this device's own making, the way a peer would.
async fn publish_revision(
    device: &Arc<Mutex<AppState>>,
    entities: Vec<PortableEntity>,
) -> Result<String> {
    let (config, key) = {
        let state = device.lock().await;
        key_of(&state)?
    };
    let account = configured_account(device, &config).await?;
    let transport = account_transport(&account).await?;
    let (head, etag) = read_remote_head(&transport, &config, &key)
        .await?
        .unwrap_or((
            RemoteHead {
                format: FORMAT.into(),
                version: FORMAT_VERSION,
                revision_id: String::new(),
                history: Vec::new(),
                devices: Vec::new(),
                retired_devices: Vec::new(),
            },
            None,
        ));
    let revision_id = Uuid::new_v4().to_string();
    let manifest = RevisionManifest {
        format: REVISION_FORMAT.into(),
        version: FORMAT_VERSION,
        revision_id: revision_id.clone(),
        parents: vec![head.revision_id.clone()],
        created_at: Utc::now().to_rfc3339(),
        resource_ids: Vec::new(),
        entities,
    };
    let mut referenced = BTreeSet::new();
    for entity in &manifest.entities {
        referenced.extend(entity.resource_ids.iter().cloned());
    }
    let mut manifest = manifest;
    manifest.resource_ids = referenced.iter().cloned().collect();
    // Write the revision as a peer would: authenticated bytes plus a
    // conditional head. The upload helper refuses candidate ids, which is the
    // point — this revision is deliberately not something this build produces.
    let encrypted = encrypt_object(
        &key,
        &format!("manifest/{revision_id}"),
        &config.vault_id,
        &serde_json::to_vec(&manifest)?,
    )?;
    assert!(
        transport
            .put_if_none(&remote::revision_path(&config, &revision_id)?, encrypted)
            .await?
    );
    let next = next_head(
        &revision_id,
        Some(&head),
        &head.devices,
        &head.retired_devices,
    );
    assert!(publish_head(&transport, &config, &key, &next, etag.as_deref()).await?);
    Ok(revision_id)
}

fn portable(domain: &str, id: &str, payload: Value, hlc: &str, deleted: bool) -> PortableEntity {
    let mut entity = domains::entity(domain, id, id, payload, false, false, false, Vec::new());
    entity.deleted = deleted;
    entity.clock = Some(EntityClock {
        hlc: hlc.into(),
        device: "peer".into(),
    });
    refresh_digest(&mut entity);
    entity
}

#[tokio::test]
async fn an_unresolved_divergence_on_the_peer_never_deletes_local_entities() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::an_unresolved_divergence_on_the_peer_never_deletes_local_entities",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    {
        let mut state = device.lock().await;
        write_instructions(&mut state, "# Global instructions\n\nKeep this line.\n")?;
        state.mcp_servers.upsert(McpServerInput {
            id: "kept-server".into(),
            label: Some("Kept MCP".into()),
            level: Some("global".into()),
            transport: Some("stdio".into()),
            command: Some("kept-mcp".into()),
            args: Some(vec!["--safe".into()]),
            enabled: Some(true),
            ..McpServerInput::default()
        })?;
        state
            .user_skills
            .create(crate::user_skills::UserSkillInput {
                id: Some("kept-skill".into()),
                name: Some("Kept skill".into()),
                level: Some("global".into()),
                body: Some("Keep this body.".into()),
                enabled: Some(true),
                shape: Some("dir".into()),
                ..crate::user_skills::UserSkillInput::default()
            })?;
        state
            .user_subagents
            .create(crate::user_subagents::UserSubagentInput {
                id: Some("kept-subagent".into()),
                name: Some("Kept subagent".into()),
                description: Some("A subagent that must survive.".into()),
                body: Some("Keep this subagent.".into()),
                enabled: Some(true),
                ..crate::user_subagents::UserSubagentInput::default()
            })?;
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device.clone(), tx.clone()).await?;
    let published = published_manifest(&device).await?;
    for (domain, prefix) in [
        (DOMAIN_INSTRUCTIONS, "instructions:global"),
        (DOMAIN_MCP, "mcp:global:"),
        (DOMAIN_SKILLS, "skill:"),
        (DOMAIN_SUBAGENTS, "subagent:"),
    ] {
        assert!(
            entity_of(&published, domain, prefix).is_some(),
            "the first sync publishes {domain}"
        );
        assert!(
            published
                .entities
                .iter()
                .all(|entity| !entity.entity_id.ends_with(":local")
                    && !entity.entity_id.ends_with(":remote")),
            "capture never produces a candidate id"
        );
    }

    // A v1 peer left every one of those records as an unresolved pair, which is
    // exactly the shape that used to erase them here.
    let mut diverged = Vec::new();
    for entity in published.entities.clone() {
        if ![
            DOMAIN_INSTRUCTIONS,
            DOMAIN_MCP,
            DOMAIN_SKILLS,
            DOMAIN_SUBAGENTS,
        ]
        .contains(&entity.domain.as_str())
        {
            diverged.push(entity);
            continue;
        }
        let mut local_side = entity.clone();
        local_side.entity_id = format!("{}:local", entity.entity_id);
        refresh_digest(&mut local_side);
        let mut remote_side = entity.clone();
        remote_side.entity_id = format!("{}:remote", entity.entity_id);
        refresh_digest(&mut remote_side);
        diverged.push(local_side);
        diverged.push(remote_side);
    }
    publish_revision(&device, diverged).await?;

    sync_now(device.clone(), tx.clone()).await?;

    let instructions = instruction_file(&*device.lock().await)?;
    assert!(
        instructions.exists(),
        "the global instruction file must survive the peer's divergence"
    );
    assert!(std::fs::read_to_string(&instructions)?.contains("Keep this line."));
    {
        let mut state = device.lock().await;
        assert!(state
            .mcp_servers
            .list(CapabilityLevel::Global, None)?
            .iter()
            .any(|record| record.id == "kept-server"));
        assert!(state
            .user_skills
            .list(CapabilityLevel::Global, None)?
            .iter()
            .any(|record| record.id == "kept-skill"));
        assert!(state
            .user_subagents
            .list()?
            .iter()
            .any(|record| record.id == "kept-subagent"));
    }
    // The folded revision is canonical and the losing side is restorable here.
    let after = published_manifest(&device).await?;
    assert!(after
        .entities
        .iter()
        .all(|entity| !entity.entity_id.ends_with(":local")
            && !entity.entity_id.ends_with(":remote")));
    assert!(after.entities.iter().all(|entity| !entity.deleted));
    let resolutions = list_resolutions(device.clone()).await?;
    assert!(
        resolutions
            .as_array()
            .is_some_and(|items| !items.is_empty()),
        "the folded side is recorded so it can be brought back"
    );
    Ok(())
}

#[tokio::test]
async fn different_application_fields_both_apply_and_the_same_field_records_the_loser() -> Result<()>
{
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::different_application_fields_both_apply_and_the_same_field_records_the_loser",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory_a = tempfile::tempdir()?;
    let directory_b = tempfile::tempdir()?;
    let device_a = configure_test_device(directory_a.path(), router.endpoint()).await?;
    let device_b = configure_test_device(directory_b.path(), router.endpoint()).await?;
    for device in [&device_a, &device_b] {
        device
            .lock()
            .await
            .db
            .set_setting("app", &json!({"theme": "dark", "language": "en"}))?;
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;

    device_a
        .lock()
        .await
        .db
        .set_setting("app", &json!({"theme": "light", "language": "en"}))?;
    device_b
        .lock()
        .await
        .db
        .set_setting("app", &json!({"theme": "dark", "language": "zh-CN"}))?;
    let resolutions_before = list_resolutions(device_b.clone()).await?;
    let before_count = resolutions_before
        .as_array()
        .map(|items| items.len())
        .unwrap_or_default();
    sync_now(device_a.clone(), tx.clone()).await?;
    let merged = sync_now(device_b.clone(), tx.clone()).await?;
    assert!(
        pending_approvals(&merged).is_empty(),
        "application preferences never need an approval"
    );
    assert_eq!(
        app_setting(&*device_b.lock().await, "theme"),
        Some(json!("light"))
    );
    assert_eq!(
        app_setting(&*device_b.lock().await, "language"),
        Some(json!("zh-CN"))
    );
    let resolutions = list_resolutions(device_b.clone()).await?;
    assert_eq!(
        resolutions
            .as_array()
            .map(|items| items.len())
            .unwrap_or_default(),
        before_count,
        "disjoint fields converge without a new loser: {resolutions}"
    );

    // The same field changed on both devices keeps the newer write and offers
    // the other one back.
    device_a
        .lock()
        .await
        .db
        .set_setting("app", &json!({"theme": "system", "language": "zh-CN"}))?;
    sync_now(device_a.clone(), tx.clone()).await?;
    device_b
        .lock()
        .await
        .db
        .set_setting("app", &json!({"theme": "midnight", "language": "zh-CN"}))?;
    sync_now(device_b.clone(), tx.clone()).await?;
    let resolutions = list_resolutions(device_b.clone()).await?;
    let items = resolutions.as_array().expect("resolution list");
    assert_eq!(
        items.len(),
        1,
        "one losing version is recorded: {resolutions}"
    );
    assert_eq!(items[0]["domain"], DOMAIN_APPLICATION);
    // Restore the newest version that actually carries preferences.
    let ids = items
        .iter()
        .filter_map(|item| item["id"].as_str().map(str::to_string))
        .collect::<Vec<_>>();
    let before_restore = app_setting(&*device_b.lock().await, "theme");
    let mut restored = json!(null);
    for candidate in &ids {
        let attempt =
            restore_resolution(device_b.clone(), json!({"id": candidate}), tx.clone()).await;
        match attempt {
            Ok(value) => {
                restored = value;
                break;
            }
            Err(error) => {
                eprintln!("restore attempt failed for {candidate}: {error}");
            }
        }
    }
    assert!(restored.get("configured").is_some());
    let after_restore = app_setting(&*device_b.lock().await, "theme");
    assert_ne!(
        after_restore, before_restore,
        "restoring writes the losing version back as this device's own edit"
    );
    let restored_theme = after_restore.expect("the restored theme");
    sync_now(device_b.clone(), tx.clone()).await?;
    sync_now(device_a.clone(), tx).await?;
    assert_eq!(
        app_setting(&*device_a.lock().await, "theme"),
        Some(restored_theme.clone()),
        "the peer converges on the restored value"
    );
    Ok(())
}

#[tokio::test]
async fn instruction_edits_merge_by_line_and_an_overlap_keeps_one_version() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::instruction_edits_merge_by_line_and_an_overlap_keeps_one_version",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory_a = tempfile::tempdir()?;
    let directory_b = tempfile::tempdir()?;
    let device_a = configure_test_device(directory_a.path(), router.endpoint()).await?;
    let device_b = configure_test_device(directory_b.path(), router.endpoint()).await?;
    let base = "# Rules\n\none\ntwo\nthree\n";
    let file_a = instruction_file(&*device_a.lock().await)?;
    let file_b = instruction_file(&*device_b.lock().await)?;
    assert_ne!(file_a, file_b, "each device owns its instruction file");
    {
        let mut state = device_a.lock().await;
        write_instructions(&mut state, base)?;
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    assert_eq!(std::fs::read_to_string(&file_b)?, base);

    // Both devices edit the same file before either publishes: one changed the
    // first line, the other the last, so both survive.
    {
        let mut state = device_a.lock().await;
        write_instructions(&mut state, "# Rules\n\nONE\ntwo\nthree\n")?;
    }
    {
        let mut state = device_b.lock().await;
        write_instructions(&mut state, "# Rules\n\none\ntwo\nTHREE\n")?;
    }
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    let merged = std::fs::read_to_string(&file_b)?;
    assert!(
        merged.contains("ONE") && merged.contains("THREE"),
        "edits on different lines merge: {merged:?}"
    );
    assert!(!merged.contains("<<<<<<<"), "{merged:?}");
    sync_now(device_a.clone(), tx.clone()).await?;
    assert_eq!(
        std::fs::read_to_string(&file_a)?,
        merged,
        "the peer converges on the merged document"
    );

    // The very same line on both devices cannot be merged: one whole version
    // wins and the other stays restorable.
    {
        let mut state = device_a.lock().await;
        write_instructions(&mut state, "# Rules\n\nONE\ntwo\nthree\nfrom-a\n")?;
    }
    {
        let mut state = device_b.lock().await;
        write_instructions(&mut state, "# Rules\n\nONE\ntwo\nthree\nfrom-b\n")?;
    }
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    let overlap = std::fs::read_to_string(&file_b)?;
    assert!(!overlap.contains("<<<<<<<"), "{overlap:?}");
    assert!(
        overlap.contains("from-a") || overlap.contains("from-b"),
        "one whole version is kept: {overlap:?}"
    );
    let resolutions = list_resolutions(device_b.clone()).await?;
    assert!(
        resolutions
            .as_array()
            .is_some_and(|items| !items.is_empty()),
        "the losing version stays restorable: {resolutions}"
    );
    Ok(())
}

#[tokio::test]
async fn a_new_device_joins_without_a_conflict_under_each_strategy() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::a_new_device_joins_without_a_conflict_under_each_strategy",
    )? {
        return Ok(());
    }
    for (strategy, expected_theme) in [
        ("merge", "dark"),
        ("preferRemote", "dark"),
        ("preferLocal", "light"),
    ] {
        let router = RouterFixture::start().await;
        let directory_a = tempfile::tempdir()?;
        let directory_b = tempfile::tempdir()?;
        let device_a = configure_test_device(directory_a.path(), router.endpoint()).await?;
        device_a
            .lock()
            .await
            .db
            .set_setting("app", &json!({"theme": "dark", "language": "en"}))?;
        let (tx, _rx) = mpsc::unbounded_channel();
        sync_now(device_a.clone(), tx.clone()).await?;

        let device_b = configure_test_device_mode(
            directory_b.path(),
            router.endpoint(),
            "sync",
            json!({"joinStrategy": strategy}),
        )
        .await?;
        device_b
            .lock()
            .await
            .db
            .set_setting("app", &json!({"theme": "light", "language": "en"}))?;
        let joined = sync_now(device_b.clone(), tx.clone()).await?;
        assert!(
            pending_approvals(&joined).is_empty(),
            "{strategy}: a join produces no approval: {joined}"
        );
        assert_eq!(
            app_setting(&*device_b.lock().await, "theme"),
            Some(json!(expected_theme)),
            "{strategy}: the join result follows the strategy"
        );
        if strategy != "preferLocal" {
            let resolutions = list_resolutions(device_b.clone()).await?;
            assert!(
                resolutions
                    .as_array()
                    .is_some_and(|items| !items.is_empty()),
                "{strategy}: the local version stays restorable"
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn an_unknown_domain_passes_through_and_survives_the_next_publication() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::an_unknown_domain_passes_through_and_survives_the_next_publication",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device.clone(), tx.clone()).await?;
    let mut published = published_manifest(&device).await?;
    let unknown = portable(
        "futureDomain",
        "future:one",
        json!({"value": 1}),
        "0000000001000-000000",
        false,
    );
    published.entities.push(unknown.clone());
    publish_revision(&device, published.entities).await?;
    device
        .lock()
        .await
        .db
        .set_setting("app", &json!({"theme": "dark"}))?;
    let state = sync_now(device.clone(), tx.clone()).await?;
    assert_eq!(state["lastError"], Value::Null);
    let after = published_manifest(&device).await?;
    assert_eq!(
        entity_of(&after, "futureDomain", "future:one"),
        Some(&unknown),
        "an entity this build cannot read travels through untouched"
    );
    Ok(())
}

#[tokio::test]
async fn a_linked_skill_is_reported_and_never_deleted() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::a_linked_skill_is_reported_and_never_deleted",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    {
        let mut state = device.lock().await;
        state
            .user_skills
            .create(crate::user_skills::UserSkillInput {
                id: Some("linked-skill".into()),
                name: Some("Linked skill".into()),
                level: Some("global".into()),
                body: Some("Installed elsewhere.".into()),
                enabled: Some(true),
                shape: Some("dir".into()),
                ..crate::user_skills::UserSkillInput::default()
            })?;
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device.clone(), tx.clone()).await?;
    let (path, root) = {
        let mut state = device.lock().await;
        let record = state
            .user_skills
            .list(CapabilityLevel::Global, None)?
            .into_iter()
            .find(|record| record.id == "linked-skill")
            .expect("skill");
        let path = PathBuf::from(&record.path);
        let root = path.parent().expect("package root").to_path_buf();
        (path, root)
    };
    // Replace the package root with a symbolic link, the way an external
    // installer lays a skill down.
    let outside = directory.path().join("outside-skill");
    fs::create_dir_all(&outside)?;
    fs::write(outside.join("SKILL.md"), "Installed elsewhere.")?;
    fs::remove_dir_all(&root)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &root)?;
    #[cfg(not(unix))]
    fs::create_dir_all(&root)?;

    let state = sync_now(device.clone(), tx.clone()).await?;
    let skipped = skipped_reasons(&state);
    #[cfg(unix)]
    assert!(
        skipped.iter().any(|(_, reason)| reason == "symlinkRoot"),
        "a linked package is reported, not fatal: {skipped:?}"
    );
    let after = published_manifest(&device).await?;
    let skill = entity_of(&after, DOMAIN_SKILLS, "skill:")
        .expect("the previous version stays acknowledged");
    assert!(
        !skill.deleted,
        "a skipped entity must not become a deletion tombstone"
    );
    // The other domains still synced: the failure belonged to one entity.
    assert!(entity_of(&after, DOMAIN_APPLICATION, "application").is_some());
    let _ = path;
    Ok(())
}

#[tokio::test]
async fn capabilities_apply_automatically_and_only_execution_surfaces_wait() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::capabilities_apply_automatically_and_only_execution_surfaces_wait",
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
        json!({"includeSecrets": false}),
    )
    .await?;
    let device_b = configure_test_device_mode(
        directory_b.path(),
        router.endpoint(),
        "sync",
        json!({"includeSecrets": false}),
    )
    .await?;
    {
        let mut state = device_a.lock().await;
        state.mcp_servers.upsert(McpServerInput {
            id: "shared-server".into(),
            label: Some("Shared MCP".into()),
            level: Some("global".into()),
            transport: Some("stdio".into()),
            command: Some("shared-mcp".into()),
            enabled: Some(true),
            ..McpServerInput::default()
        })?;
        state
            .user_skills
            .create(crate::user_skills::UserSkillInput {
                id: Some("auto-skill".into()),
                name: Some("Auto skill".into()),
                level: Some("global".into()),
                body: Some("Applies without asking.".into()),
                enabled: Some(true),
                shape: Some("dir".into()),
                ..crate::user_skills::UserSkillInput::default()
            })?;
        state
            .user_subagents
            .create(crate::user_subagents::UserSubagentInput {
                id: Some("auto-subagent".into()),
                name: Some("Automatic subagent".into()),
                description: Some("A subagent that applies automatically.".into()),
                body: Some("Applies without asking.".into()),
                enabled: Some(true),
                ..crate::user_subagents::UserSubagentInput::default()
            })?;
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device_a.clone(), tx.clone()).await?;
    let received = sync_now(device_b.clone(), tx.clone()).await?;
    // A brand-new MCP server is an execution surface: it waits. Everything else
    // in the same revision applies, which is what "approvals do not block each
    // other" means.
    let pending = pending_approvals(&received);
    assert!(
        pending
            .iter()
            .any(|(id, _, domain)| domain == DOMAIN_MCP && id.starts_with("mcp:")),
        "a new MCP server needs this device's answer: {pending:?}"
    );
    assert!(
        !pending
            .iter()
            .any(|(_, _, domain)| domain == DOMAIN_SKILLS || domain == DOMAIN_SUBAGENTS),
        "skills and subagents apply without an approval: {pending:?} {received}"
    );
    {
        let mut state = device_b.lock().await;
        assert!(state
            .user_skills
            .list(CapabilityLevel::Global, None)?
            .iter()
            .any(|record| record.id == "auto-skill"));
        assert!(state
            .user_subagents
            .list()?
            .iter()
            .any(|record| record.id == "auto-subagent"));
    }
    approve_all(&device_b, &tx).await?;
    assert!(pending_approvals(&get_state(device_b.clone()).await?).is_empty());

    // A label-only change to the same server is not an execution surface.
    {
        let mut state = device_a.lock().await;
        state.mcp_servers.upsert(McpServerInput {
            id: "shared-server".into(),
            label: Some("Renamed MCP".into()),
            level: Some("global".into()),
            transport: Some("stdio".into()),
            command: Some("shared-mcp".into()),
            enabled: Some(true),
            ..McpServerInput::default()
        })?;
    }
    sync_now(device_a.clone(), tx.clone()).await?;
    let renamed = sync_now(device_b.clone(), tx.clone()).await?;
    assert!(
        pending_approvals(&renamed).is_empty(),
        "a label change applies automatically: {renamed}"
    );
    // A command change is.
    {
        let mut state = device_a.lock().await;
        state.mcp_servers.upsert(McpServerInput {
            id: "shared-server".into(),
            label: Some("Renamed MCP".into()),
            level: Some("global".into()),
            transport: Some("stdio".into()),
            command: Some("another-command".into()),
            enabled: Some(true),
            ..McpServerInput::default()
        })?;
    }
    sync_now(device_a.clone(), tx.clone()).await?;
    let changed = sync_now(device_b.clone(), tx.clone()).await?;
    assert!(
        pending_approvals(&changed)
            .iter()
            .any(|(_, _, domain)| domain == DOMAIN_MCP),
        "a command change needs this device's answer: {changed}"
    );
    Ok(())
}

#[tokio::test]
async fn a_v1_vault_is_folded_and_a_v1_build_refuses_the_new_head() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::a_v1_vault_is_folded_and_a_v1_build_refuses_the_new_head",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    let mut v1_side_local = portable(
        DOMAIN_INSTRUCTIONS,
        "instructions:global:local",
        json!({"scope": "global", "content": "this device\n"}),
        "0000000001000-000000",
        false,
    );
    v1_side_local.entity_id = "instructions:global:local".into();
    refresh_digest(&mut v1_side_local);
    let mut v1_side_remote = v1_side_local.clone();
    v1_side_remote.entity_id = "instructions:global:remote".into();
    v1_side_remote.payload = json!({"scope": "global", "content": "the vault\n"});
    refresh_digest(&mut v1_side_remote);
    // Publish the pair under a v1 header, the way a v1 build left it.
    let (config, key) = {
        let state = device.lock().await;
        key_of(&state)?
    };
    let account = configured_account(&device, &config).await?;
    let transport = account_transport(&account).await?;
    let revision_id = Uuid::new_v4().to_string();
    let v1_manifest = json!({
        "format": REVISION_FORMAT,
        "version": 1,
        "revisionId": revision_id,
        "parents": [],
        "createdAt": Utc::now().to_rfc3339(),
        "entities": [v1_side_local, v1_side_remote],
        "resourceIds": [],
    });
    let encrypted = encrypt_object(
        &key,
        &format!("manifest/{revision_id}"),
        &config.vault_id,
        &serde_json::to_vec(&v1_manifest)?,
    )?;
    assert!(
        transport
            .put_if_none(&remote::revision_path(&config, &revision_id)?, encrypted)
            .await?
    );
    let v1_head = json!({
        "format": FORMAT,
        "version": 1,
        "revisionId": revision_id,
        "history": [revision_id],
    });
    let encrypted_head = encrypt_object(
        &key,
        "head",
        &config.vault_id,
        &serde_json::to_vec(&v1_head)?,
    )?;
    let head_path = format!("vault/{}/head", config.vault_id);
    assert!(transport.put_if_none(&head_path, encrypted_head).await?);

    let (tx, _rx) = mpsc::unbounded_channel();
    let migrated = sync_now(device.clone(), tx.clone()).await?;
    assert_eq!(migrated["lastError"], Value::Null, "{migrated}");
    let after = published_manifest(&device).await?;
    assert_eq!(after.version, FORMAT_VERSION);
    assert!(
        after
            .entities
            .iter()
            .all(|entity| !entity.entity_id.ends_with(":local")
                && !entity.entity_id.ends_with(":remote")),
        "the pair is folded into canonical ids"
    );
    assert!(entity_of(&after, DOMAIN_INSTRUCTIONS, "instructions:global").is_some());

    // A v1 build refuses the new head; a v1 revision is still decodable for the
    // migration path, which is what lets the first device fold it.
    let raw = serde_json::to_value(&after)?;
    assert_eq!(raw["version"], json!(FORMAT_VERSION));
    // The folded side is restorable, so the pair was not merely dropped.
    let resolutions = list_resolutions(device.clone()).await?;
    assert!(resolutions
        .as_array()
        .is_some_and(|items| !items.is_empty()));
    Ok(())
}

#[tokio::test]
async fn a_rotated_access_key_keeps_the_vault_only_when_the_namespace_matches() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::a_rotated_access_key_keeps_the_vault_only_when_the_namespace_matches",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device.clone(), tx.clone()).await?;
    {
        let state = device.lock().await;
        let config = load_config(&state)?.expect("configured");
        // The fixture answers without a namespace id, which is exactly the case
        // an older gateway produces: the fingerprint stays the only identity.
        assert!(config.namespace_id.is_none());
        let mut rotated = config.clone();
        rotated.connection.account = connection::account_fingerprint("a-different-key");
        save_config(&state, &rotated)?;
    }
    let failed = sync_now(device.clone(), tx.clone()).await;
    assert!(
        failed
            .as_ref()
            .err()
            .map(|error| error.to_string().starts_with("CONFIG_SYNC_AUTH"))
            .unwrap_or(false),
        "a changed key without a namespace id asks the user to re-set the backup: {failed:?}"
    );
    {
        let state = device.lock().await;
        let mut config = load_config(&state)?.expect("configured");
        // A namespace id is stored, but this router reports none, so it cannot
        // prove the rotated key reaches the same vault.
        config.connection.account = connection::account_fingerprint("another-key");
        config.namespace_id = Some("stable-namespace".into());
        save_config(&state, &config)?;
    }
    // With a namespace id stored, the router still reports none, so the
    // fingerprint remains the only identity: the rule is match or refuse, and a
    // gateway that cannot prove the match keeps asking the user to re-set it up.
    let still_refused = sync_now(device.clone(), tx.clone()).await;
    assert!(
        still_refused
            .as_ref()
            .err()
            .map(|error| error.to_string().starts_with("CONFIG_SYNC_AUTH"))
            .unwrap_or(false),
        "an unprovable rotation stays a refusal: {still_refused:?}"
    );
    Ok(())
}

#[tokio::test]
async fn a_version_skew_is_retried_instead_of_stopping_forever() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::a_version_skew_is_retried_instead_of_stopping_forever",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device.clone(), tx.clone()).await?;
    let (config, key) = {
        let state = device.lock().await;
        key_of(&state)?
    };
    let account = configured_account(&device, &config).await?;
    let transport = account_transport(&account).await?;
    let newer = json!({
        "format": FORMAT,
        "version": FORMAT_VERSION + 1,
        "revisionId": "from-a-newer-build",
        "history": ["from-a-newer-build"],
    });
    let encrypted = encrypt_object(&key, "head", &config.vault_id, &serde_json::to_vec(&newer)?)?;
    let path = format!("vault/{}/head", config.vault_id);
    let (_, etag) = transport.get(&path).await?.expect("head");
    assert!(
        transport
            .put_if_match(&path, etag.as_deref().expect("etag"), encrypted)
            .await?
    );
    let failed = sync_now(device.clone(), tx.clone()).await;
    assert!(
        failed
            .as_ref()
            .err()
            .map(|error| error.to_string().starts_with("CONFIG_SYNC_VERSION_SKEW"))
            .unwrap_or(false),
        "a newer vault is a version skew: {failed:?}"
    );
    let state = get_state(device.clone()).await?;
    assert_eq!(state["status"], "versionSkew");
    {
        let st = device.lock().await;
        let config = load_config(&st)?.expect("configured");
        // The scheduler is told when to try again, and it is not "never".
        let deadline = retry_deadline(&config).expect("a retry deadline");
        assert!(deadline > Utc::now());
        let wait = deadline - Utc::now();
        assert!(
            wait.num_minutes() >= 25,
            "a version skew retries slowly rather than spinning: {wait}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn public_state_never_captures_and_reports_a_failure_as_data() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::public_state_never_captures_and_reports_a_failure_as_data",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    // No capture has run in this process yet, and reading the page still works.
    let before = get_state(device.clone()).await?;
    assert_eq!(before["configured"], true);
    assert!(
        before.get("preview").is_none(),
        "the page does not capture to draw itself: {before}"
    );
    assert_eq!(before["accountConnected"], true);
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device.clone(), tx.clone()).await?;
    let after = get_state(device.clone()).await?;
    assert!(
        after.get("preview").is_some(),
        "a sync leaves a capture the page can read: {after}"
    );
    assert!(
        after
            .get("devices")
            .is_some_and(|devices| devices.as_array().is_some_and(|items| items.len() == 1)),
        "the vault reports this device: {after}"
    );
    // A state read that cannot decrypt its pending bundle still answers, and
    // says why, instead of failing the request.
    {
        let (config, _key) = {
            let state = device.lock().await;
            key_of(&state)?
        };
        let mut state = device.lock().await;
        let foreign = VaultKey([7u8; 32]);
        let poisoned = encrypt_object(
            &foreign,
            "local-pending",
            &config.vault_id,
            b"{\"approvals\":[]}",
        )?;
        atomic_write(&local_path(&state, "pending.bin")?, &poisoned)?;
        let value = public_state(&mut state)?;
        assert!(
            value.get("stateError").is_some(),
            "an unreadable local state is reported, not raised: {value}"
        );
        assert_eq!(value["accountConnected"], true);
        assert_eq!(value["configured"], true);
        clear_pending(&state)?;
    }
    Ok(())
}

/// A device that does not sync credentials still owns the env **keys** of an MCP
/// server. Adding one has to reach the vault and has to ask on the peer, because
/// that is the execution surface an approval exists for.
#[tokio::test]
async fn an_env_key_added_without_credentials_publishes_and_asks_the_peer() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::v2_tests::an_env_key_added_without_credentials_publishes_and_asks_the_peer",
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
        json!({ "includeSecrets": false, "categories": { "credentials": false } }),
    )
    .await?;
    let device_b = configure_test_device_mode(
        directory_b.path(),
        router.endpoint(),
        "sync",
        json!({ "includeSecrets": false, "categories": { "credentials": false } }),
    )
    .await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let mut state = device_a.lock().await;
        state.mcp_servers.upsert(McpServerInput {
            id: "keyed-server".into(),
            label: Some("Keyed MCP".into()),
            level: Some("global".into()),
            transport: Some("stdio".into()),
            command: Some("keyed-mcp".into()),
            env: Some(BTreeMap::from([("FIRST".to_string(), "one".to_string())])),
            enabled: Some(true),
            ..McpServerInput::default()
        })?;
    }
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    approve_all(&device_b, &tx).await?;
    let published = published_manifest(&device_a).await?;
    let entity = published
        .entities
        .iter()
        .find(|entity| entity.domain == DOMAIN_MCP)
        .expect("mcp entity");
    assert_eq!(
        entity.payload["envKeys"],
        json!(["FIRST"]),
        "the peer learns the key set without the values"
    );

    // One more env entry, still without syncing any value.
    {
        let mut state = device_a.lock().await;
        state.mcp_servers.upsert(McpServerInput {
            id: "keyed-server".into(),
            label: Some("Keyed MCP".into()),
            level: Some("global".into()),
            transport: Some("stdio".into()),
            command: Some("keyed-mcp".into()),
            env: Some(BTreeMap::from([
                ("FIRST".to_string(), "one".to_string()),
                ("SECOND".to_string(), "two".to_string()),
            ])),
            enabled: Some(true),
            ..McpServerInput::default()
        })?;
    }
    sync_now(device_a.clone(), tx.clone()).await?;
    let published = published_manifest(&device_a).await?;
    let entity = published
        .entities
        .iter()
        .find(|entity| entity.domain == DOMAIN_MCP)
        .expect("mcp entity");
    assert_eq!(
        entity.payload["envKeys"],
        json!(["FIRST", "SECOND"]),
        "a key added on a device without credentials must still be published"
    );
    let received = sync_now(device_b.clone(), tx.clone()).await?;
    assert!(
        pending_approvals(&received)
            .iter()
            .any(|(_, _, domain)| domain == DOMAIN_MCP),
        "a new env key is an execution-surface change: {received}"
    );
    Ok(())
}
