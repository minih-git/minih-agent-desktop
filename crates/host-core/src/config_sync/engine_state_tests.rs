//! What the settings page can read without a capture, and how a failed read is
//! reported.
//!
//! `public_state` is the page's only source of truth: it must answer without
//! scanning the disk, and a local state it cannot decrypt must become data
//! (`stateError`) instead of a failed request. Otherwise the page has nothing to
//! show and has to guess, which is how a local read error used to be reported as
//! "connect an account".
use super::engine_test_support::{configure_test_device, run_in_isolated_process, RouterFixture};
use super::*;

fn key_of(state: &AppState) -> Result<(StoredConfig, VaultKey)> {
    let config = load_config(state)?.expect("configured device");
    let key = local_vault_key(state, &config)?.expect("unlocked device");
    Ok((config, key))
}

#[tokio::test]
async fn public_state_never_captures_and_reports_a_failure_as_data() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::state_tests::public_state_never_captures_and_reports_a_failure_as_data",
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

/// A pending bundle v1 left behind must not look like an open question.
///
/// This device carried a 39 MB v1 `pending.bin` from an interrupted import: it
/// held conflict pairs and a new-device approval, so v2 read it as work waiting
/// for the user, showed "awaiting activation", and had no card to show. The
/// upgrade retires the file once, before any state read reports it.
#[tokio::test]
async fn a_version_one_pending_bundle_is_retired_by_the_upgrade() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::state_tests::a_version_one_pending_bundle_is_retired_by_the_upgrade",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    let (config, key) = {
        let state = device.lock().await;
        key_of(&state)?
    };
    // A v1 bundle: a staged manifest, a journal state and conflict approvals.
    let legacy = serde_json::json!({
        "manifest": {
            "format": "minih-agent-desktop-config-revision",
            "version": 1,
            "revisionId": "v1-revision",
            "parents": [],
            "createdAt": "2026-10-29T00:00:00Z",
            "entities": [],
            "resourceIds": [],
        },
        "localBefore": null,
        "resources": {},
        "approvals": [
            {
                "entity": {
                    "domain": "mcp",
                    "entityId": "mcp:global:id:conflict:local",
                    "label": "Conflict side",
                    "deleted": false,
                    "requiresApproval": true,
                    "secretBearing": false,
                    "mappingRequired": false,
                    "digest": "00",
                    "payload": {},
                },
                "reason": "conflict",
                "resources": {},
            },
            {
                "entity": {
                    "domain": "mcp",
                    "entityId": "mcp:global:id:new",
                    "label": "New device import",
                    "deleted": false,
                    "requiresApproval": true,
                    "secretBearing": false,
                    "mappingRequired": false,
                    "digest": "01",
                    "payload": {},
                },
                "reason": "newDevice",
                "resources": {},
            },
        ],
        "conflicts": [],
        "journalState": "staged",
        "remoteRevisionId": "v1-revision",
    });
    {
        let state = device.lock().await;
        let bytes = serde_json::to_vec(&legacy)?;
        let sealed = encrypt_object(&key, "local-pending", &config.vault_id, &bytes)?;
        atomic_write(&local_path(&state, "pending.bin")?, &sealed)?;
    }
    let value = get_state(device.clone()).await?;
    let retired = {
        let state = device.lock().await;
        !local_path(&state, "pending.bin")?.exists()
    };
    assert!(retired, "the v1 bundle is retired");
    assert_ne!(
        value["status"], "awaitingActivation",
        "a retired bundle leaves nothing waiting: {value}"
    );
    assert!(
        value
            .get("pendingApprovals")
            .and_then(Value::as_array)
            .is_some_and(|items| items.is_empty()),
        "no approval is reported for the retired bundle: {value}"
    );
    assert!(
        value.get("stateError").is_none(),
        "retiring the bundle is not an error: {value}"
    );
    Ok(())
}

/// Only a reason the interface can show keeps a device waiting.
#[tokio::test]
async fn a_showable_approval_makes_the_state_wait_and_arrives_with_the_state() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::state_tests::a_showable_approval_makes_the_state_wait_and_arrives_with_the_state",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    let (_config, key) = {
        let state = device.lock().await;
        key_of(&state)?
    };
    let entity = PortableEntity {
        domain: "mcp".into(),
        entity_id: "mcp:global:id:pending".into(),
        label: "Shared MCP".into(),
        deleted: false,
        requires_approval: true,
        secret_bearing: false,
        mapping_required: false,
        digest: "02".into(),
        payload: serde_json::json!({ "id": "pending", "command": "shared-mcp" }),
        resource_ids: Vec::new(),
        clock: None,
        field_clocks: None,
    };
    {
        let state = device.lock().await;
        store_pending(
            &state,
            &key,
            &PendingBundle {
                approvals: vec![PendingApproval {
                    entity: entity.clone(),
                    reason: "securityChange".into(),
                    resources: BTreeMap::new(),
                }],
            },
        )?;
    }
    let value = get_state(device.clone()).await?;
    assert_eq!(value["status"], "awaitingActivation");
    let listed = value["pendingApprovals"]
        .as_array()
        .expect("approvals are reported");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["reason"], "securityChange");
    Ok(())
}

/// A reason this build cannot show never holds the device.
#[tokio::test]
async fn an_unknown_approval_reason_does_not_hold_the_device() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::state_tests::an_unknown_approval_reason_does_not_hold_the_device",
    )? {
        return Ok(());
    }
    let router = RouterFixture::start().await;
    let directory = tempfile::tempdir()?;
    let device = configure_test_device(directory.path(), router.endpoint()).await?;
    let (_config, key) = {
        let state = device.lock().await;
        key_of(&state)?
    };
    let entity = PortableEntity {
        domain: "mcp".into(),
        entity_id: "mcp:global:id:pending".into(),
        label: "Shared MCP".into(),
        deleted: false,
        requires_approval: true,
        secret_bearing: false,
        mapping_required: false,
        digest: "03".into(),
        payload: serde_json::json!({ "id": "pending" }),
        resource_ids: Vec::new(),
        clock: None,
        field_clocks: None,
    };
    {
        let state = device.lock().await;
        store_pending(
            &state,
            &key,
            &PendingBundle {
                approvals: vec![PendingApproval {
                    entity,
                    reason: "newDevice".into(),
                    resources: BTreeMap::new(),
                }],
            },
        )?;
    }
    let value = get_state(device.clone()).await?;
    assert_ne!(value["status"], "awaitingActivation");
    assert!(
        value["pendingApprovals"]
            .as_array()
            .is_some_and(|items| items.is_empty()),
        "an unshowable approval is dropped, not reported: {value}"
    );
    Ok(())
}
