//! Refusals that reach the user outside the apply loop.
//!
//! `apply_merged_locked` turns a linked local target into a `skippedEntities`
//! entry, so that path never surfaces an error. Restore and approval call the
//! same `apply_entity` from the handlers instead, where the refusal leaves as an
//! RPC error with its own code. What a device does to the link target on that
//! path is what these cases pin down.
use super::engine_test_support::{configure_test_device, run_in_isolated_process, RouterFixture};
use super::*;
use crate::agent_capabilities::CapabilityLevel;
use crate::config_sync::domains::{self, DOMAIN_SKILLS};
use crate::config_sync::merge_v2;
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use tokio::sync::mpsc;

/// A restore must not write through a link an installer owns.
///
/// The apply loop turns this refusal into a skipped entity, but a restore and an
/// approval reach the same refusal outside that loop, so the code travels to the
/// renderer as the reason the item was left alone. What matters here is that the
/// bytes at the link target are untouched: the entity is refused, not followed.
#[tokio::test]
async fn restoring_a_linked_skill_is_refused_and_leaves_the_link_target_alone() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::link_refusal_tests::restoring_a_linked_skill_is_refused_and_leaves_the_link_target_alone",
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
    let root = {
        let mut state = device.lock().await;
        let record = state
            .user_skills
            .list(CapabilityLevel::Global, None)?
            .into_iter()
            .find(|record| record.id == "linked-skill")
            .expect("skill");
        PathBuf::from(&record.path)
            .parent()
            .expect("package root")
            .to_path_buf()
    };
    let outside = directory.path().join("outside-skill");
    fs::create_dir_all(&outside)?;
    let link_target = outside.join("SKILL.md");
    fs::write(&link_target, "Installed elsewhere.")?;
    fs::remove_dir_all(&root)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &root)?;
    #[cfg(not(unix))]
    fs::create_dir_all(&root)?;

    // Approval and restore share one refusal. Approving the entity writes it
    // outside the apply loop, which is the path this case covers.
    let resolution = {
        let state = device.lock().await;
        let config = load_config(&state)?.expect("configured");
        let key = local_vault_key(&state, &config)?.expect("unlocked");
        let mut log: ResolutionLog =
            resolutions::load(&state, &key, &local_path(&state, "resolutions.bin")?)?;
        let entity_id = "skill:restored-linked-skill";
        log.push(
            merge_v2::Resolution {
                domain: DOMAIN_SKILLS.into(),
                entity_id: entity_id.into(),
                label: "Linked skill".into(),
                outcome: merge_v2::ResolutionOutcome::RemoteWon,
                loser: domains::entity(
                    DOMAIN_SKILLS,
                    entity_id,
                    "Linked skill",
                    json!({
                        "id": "linked-skill",
                        "name": "Linked skill",
                        "level": "global",
                        "enabled": true,
                        "shape": "dir",
                    }),
                    false,
                    false,
                    false,
                    vec!["restored-body".into()],
                ),
                resources: BTreeMap::from([(
                    "restored-body".to_string(),
                    b"Restored from the resolution log.".to_vec(),
                )]),
            },
            "0000000001234-000001",
        );
        let id = log.entries.last().expect("logged entry").id.clone();
        resolutions::store(&state, &key, &local_path(&state, "resolutions.bin")?, &log)?;
        id
    };
    let refused = restore_resolution(device.clone(), json!({ "id": resolution }), tx.clone()).await;
    #[cfg(unix)]
    {
        let error = refused.expect_err("the link owns the write, so the restore is refused");
        assert!(
            error.to_string().starts_with("CONFIG_SYNC_SKIPPED_SYMLINK"),
            "the renderer matches this code to its own sentence: {error}"
        );
        assert_eq!(
            fs::read_to_string(&link_target)?,
            "Installed elsewhere.",
            "a refused write must not reach the file the link points at"
        );
    }
    // On a platform without symlinks the same write is an ordinary replace.
    #[cfg(not(unix))]
    assert!(refused.is_ok(), "no link exists to refuse: {refused:?}");
    Ok(())
}
