//! Credential opt-out coverage for an MCP execution surface.
//!
//! A device that does not sync credentials still owns the **key set** of an MCP
//! server: the names of the env entries and headers, without their values. That
//! set is what the execution-surface approval is about, so a key added here has
//! to reach the vault and has to ask on the peer. The projection that makes a
//! credential opt-out stop reading as a local edit used to hide the key set too,
//! which silently kept both sides running different commands.
use super::engine_test_support::{
    approve_all, configure_test_device_mode, pending_approvals, published_manifest,
    run_in_isolated_process, RouterFixture,
};
use super::*;
use crate::config_sync::domains::DOMAIN_MCP;

/// A device that does not sync credentials still owns the env **keys** of an MCP
/// server. Adding one has to reach the vault and has to ask on the peer, because
/// that is the execution surface an approval exists for.
#[tokio::test]
async fn an_env_key_added_without_credentials_publishes_and_asks_the_peer() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::credential_key_tests::an_env_key_added_without_credentials_publishes_and_asks_the_peer",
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
