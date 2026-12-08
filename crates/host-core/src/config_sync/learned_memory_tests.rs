//! Learned-memory configuration-sync tests (ADR agent-long-term-memory §7).
//!
//! Split out of `engine_router_tests.rs` so one feature's tests do not push a
//! shared file past the architecture budget; the helpers they use come from the
//! parent module.

use super::*;
use crate::config_sync::domains::{PortableEntity, RevisionManifest};
use crate::config_sync::engine;
use crate::config_sync::merge_v2;
use crate::config_sync::resolutions;
use crate::config_sync::{FORMAT_VERSION, REVISION_FORMAT};
use crate::config_sync::transport::tests::fixture;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};
use crate::config_sync::engine::engine_test_support::{
    approve_all, configure_test_device, pending_approvals, run_in_isolated_process,
};
use crate::config_sync::engine::*;

// ---- learned memory in configuration sync (ADR §7) ---------------------

/// One note written the way the manager writes one, in the project's scope.
fn learned_note(
    state: &AppState,
    path: &str,
    content: &str,
    status: &str,
) -> Result<crate::memory::MemoryEntryRecord> {
    let scope = state.db.learned_memory_scope_for_path(path)?;
    let outcome = state
        .db
        .create_memory_entry(crate::memory::CreateMemoryRequest {
            scope,
            kind: "fact".into(),
            content: content.into(),
            rationale: None,
            origin: "user_ui".into(),
            evidence: "verified".into(),
            status: status.into(),
            source_session_id: None,
            source_message_ids: Vec::new(),
            override_tombstone: false,
        })?;
    match outcome {
        crate::memory::CreateMemoryOutcome::Created(entry)
        | crate::memory::CreateMemoryOutcome::Duplicate(entry) => Ok(*entry),
        crate::memory::CreateMemoryOutcome::Rejected(rejection) => {
            Err(anyhow!("rejected: {}", rejection.code))
        }
    }
}

fn learned_entities(state: &mut AppState) -> Result<Vec<PortableEntity>> {
    crate::config_sync::learned_memory::capture_learned_memory(state)
}

/// One note written the way the manager writes one, in the user's own scope.
fn learned_user_note(
    state: &AppState,
    content: &str,
    status: &str,
) -> Result<crate::memory::MemoryEntryRecord> {
    let outcome = state
        .db
        .create_memory_entry(crate::memory::CreateMemoryRequest {
            scope: MemoryScope::user(),
            kind: "fact".into(),
            content: content.into(),
            rationale: None,
            origin: "user_ui".into(),
            evidence: "verified".into(),
            status: status.into(),
            source_session_id: None,
            source_message_ids: Vec::new(),
            override_tombstone: false,
        })?;
    match outcome {
        crate::memory::CreateMemoryOutcome::Created(entry)
        | crate::memory::CreateMemoryOutcome::Duplicate(entry) => Ok(*entry),
        crate::memory::CreateMemoryOutcome::Rejected(rejection) => {
            Err(anyhow!("rejected: {}", rejection.code))
        }
    }
}

/// The old-version boundary, proven at the gate a released build runs first.
///
/// A revision carrying an entity whose domain has no adapter is **refused**
/// outright (`CONFIG_SYNC_UNSUPPORTED`), not skipped: a released build cannot
/// read a revision that carries the new domain at all, so its head read — and
/// with it every later sync and restore — fails. A domain that does not exist
/// yet stands in for any domain a released build does not know, because the gate
/// only asks whether an adapter exists.
#[test]
fn a_revision_carrying_an_unknown_domain_is_passed_through_not_refused() {
    let future = crate::config_sync::domains::entity(
        "aDomainFromTheFuture",
        "future:one",
        "Future domain",
        json!({}),
        false,
        false,
        false,
        Vec::new(),
    );
    let mut manifest = RevisionManifest {
        format: REVISION_FORMAT.into(),
        version: FORMAT_VERSION,
        revision_id: "rev-1".into(),
        parents: Vec::new(),
        created_at: String::new(),
        entities: vec![future.clone()],
        resource_ids: Vec::new(),
    };
    // A domain this build has no adapter for is kept: the revision stays
    // readable, and this device republishes the entity unchanged. Refusing it
    // would make one newer device's settings unreadable everywhere else.
    crate::config_sync::engine::remote::validate_remote_manifest(&mut manifest, "rev-1")
        .expect("an unknown domain is passed through");
    assert_eq!(manifest.entities, vec![future]);

    // The same is true on the migration path: a v1 vault that already carries a
    // newer domain must still fold and migrate.
    let folded = migrate_v2::fold_v1_revision(
        RevisionManifest {
            version: 1,
            entities: vec![crate::config_sync::domains::entity(
                "aDomainFromTheFuture",
                "future:two",
                "Future domain",
                json!({}),
                false,
                false,
                false,
                Vec::new(),
            )],
            ..manifest.clone()
        },
        &RevisionManifest {
            entities: Vec::new(),
            ..manifest.clone()
        },
        &mut resolutions::ResolutionLog::default(),
    );
    assert_eq!(folded.version, FORMAT_VERSION);
    assert_eq!(folded.entities.len(), 1);
    assert_eq!(folded.entities[0].entity_id, "future:two");

    // A domain this build does know still validates and stays.
    let learned = crate::config_sync::domains::entity(
        DOMAIN_LEARNED_MEMORY,
        "learned-memory:user",
        "Learned memory",
        json!({ "scopeKind": "user" }),
        false,
        true,
        false,
        Vec::new(),
    );
    let mut known = RevisionManifest {
        entities: vec![learned],
        ..manifest
    };
    crate::config_sync::engine::remote::validate_remote_manifest(&mut known, "rev-1")
        .expect("this build reads the domain it knows");
}

/// A device whose opt-in memory category is on: learned memory only travels
/// when the user has enabled it, exactly like pinned memory.
async fn configure_memory_device(data_dir: &Path, endpoint: &str) -> Result<Arc<Mutex<AppState>>> {
    let device = configure_test_device(data_dir, endpoint).await?;
    configure(
        device.clone(),
        json!({
            "deviceLabel": "test-device",
            "backupPassword": "portable-backup-password",
            "mode": "sync",
            "categories": {
                "application": true,
                "providers": true,
                "credentials": true,
                "mcp": true,
                "skills": true,
                "memory": true,
            },
            "includeSecrets": true,
            "includeMemory": true,
            "automaticSync": false,
        }),
    )
    .await?;
    Ok(device)
}

/// The user's own learned memory travels: a note written here reaches the other
/// device, and a delete propagates as a tombstone instead of being undone by the
/// next capture.
#[tokio::test]
async fn user_learned_notes_and_their_deletions_propagate() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::learned_memory::tests::user_learned_notes_and_their_deletions_propagate",
    )? {
        return Ok(());
    }
    let fixture = fixture(false).await;
    let directory_a = tempfile::tempdir()?;
    let directory_b = tempfile::tempdir()?;
    let device_a = configure_memory_device(directory_a.path(), &fixture.endpoint).await?;
    let device_b = configure_memory_device(directory_b.path(), &fixture.endpoint).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let state = device_a.lock().await;
        learned_user_note(&state, "The gateway is Rust.", "active")?;
    }
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    approve_all(&device_b, &tx).await?;
    sync_now(device_b.clone(), tx.clone()).await?;

    let contents = |state: &AppState| -> Result<Vec<String>> {
        Ok(state
            .db
            .list_memory_entries(&MemoryScope::user(), None, None, 50, 0)?
            .into_iter()
            .map(|entry| entry.content)
            .collect())
    };
    {
        let peer = device_b.lock().await;
        assert!(
            contents(&peer)?
                .iter()
                .any(|note| note == "The gateway is Rust."),
            "the user's note must reach the other device"
        );
    }

    {
        let state = device_a.lock().await;
        let entry = state
            .db
            .list_memory_entries(&MemoryScope::user(), None, None, 50, 0)?
            .into_iter()
            .find(|entry| entry.content == "The gateway is Rust.")
            .expect("written note");
        state.db.delete_memory_entry(&entry.id)?;
    }
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    approve_all(&device_b, &tx).await?;
    // Repeated syncs must not resurrect a deleted note.
    sync_now(device_b.clone(), tx.clone()).await?;
    sync_now(device_a.clone(), tx.clone()).await?;
    sync_now(device_b.clone(), tx.clone()).await?;
    {
        let peer = device_b.lock().await;
        assert!(
            !contents(&peer)?
                .iter()
                .any(|note| note == "The gateway is Rust."),
            "a synced delete must remove the note and stay removed"
        );
    }
    Ok(())
}

/// A folder's learned notes describe folders this machine owns, so they stay
/// local: capture never produces a project entity, the peer receives nothing,
/// and no approval is staged for a note it could never apply.
#[tokio::test]
async fn project_learned_notes_stay_on_their_device() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::learned_memory::tests::project_learned_notes_stay_on_their_device",
    )? {
        return Ok(());
    }
    let fixture = fixture(false).await;
    let directory_a = tempfile::tempdir()?;
    let directory_b = tempfile::tempdir()?;
    let device_a = configure_memory_device(directory_a.path(), &fixture.endpoint).await?;
    let device_b = configure_memory_device(directory_b.path(), &fixture.endpoint).await?;
    let project_a = directory_a.path().join("app");
    let project_b = directory_b.path().join("app");
    std::fs::create_dir_all(&project_a)?;
    std::fs::create_dir_all(&project_b)?;
    let path_a = project_a.canonicalize()?.to_string_lossy().into_owned();
    let path_b = project_b.canonicalize()?.to_string_lossy().into_owned();
    device_b.lock().await.db.ensure_project(&path_b, false)?;

    {
        let mut state = device_a.lock().await;
        state.db.ensure_project(&path_a, false)?;
        learned_note(&state, &path_a, "The gateway is Rust.", "active")?;
        let entities = learned_entities(&mut state)?;
        assert!(
            entities.is_empty(),
            "a project's notes must not be captured: {entities:?}"
        );
    }
    let (tx, _rx) = mpsc::unbounded_channel();
    sync_now(device_a.clone(), tx.clone()).await?;
    let received = sync_now(device_b.clone(), tx.clone()).await?;
    assert_eq!(
        received["pendingApprovals"],
        json!([]),
        "a project note must not become an approval on the other device"
    );
    let state = device_b.lock().await;
    let scope = state.db.learned_memory_scope_for_path(&path_b)?;
    assert!(
        state
            .db
            .list_memory_entries(&scope, None, None, 50, 0)?
            .is_empty(),
        "the other device keeps its own project notes"
    );
    Ok(())
}

#[path = "learned_memory_merge_tests.rs"]
mod learned_memory_merge_tests;
