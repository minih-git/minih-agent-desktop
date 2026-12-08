//! Host-owned portable configuration sync (v2: single-owner, last-writer-wins).
//!
//! The vault belongs to one person's devices. Every remote change is applied
//! automatically; two devices that changed the same entity are ordered by the
//! entity clock (`clock.rs`) and merged by `merge_v2.rs`, and the losing version
//! waits in the local resolution log (`resolutions.rs`) instead of being
//! published as a conflict candidate. Only a change to an execution surface, a
//! credential write, or a plugin installation is gated by a local approval.
pub(crate) mod capture_cache;
pub(crate) mod clock;
mod crypto;
pub(crate) mod domains;
pub(crate) mod engine;
/// Re-exported so a sibling module can name the engine's public vocabulary
/// (`StoredConfig`, `SyncMode`, ...) through `use super::*`.
pub(crate) use engine::*;
mod gc;
pub(crate) mod learned_memory;
mod merge_v2;
pub(crate) mod plugin_settings;
mod resolutions;
mod transport;

pub(crate) use crypto::{
    create_vault, decrypt_object, encrypt_object, object_id, rewrap_vault, unlock_vault,
    vault_key_b64, vault_key_from_b64, VaultHeader, VaultKey,
};
pub(crate) use engine::{forget_plugin_intent, sync_locked_state};
pub(crate) use transport::{remote_error_is_offline, RouterConfig, RouterTransport};

/// One revision carries at most this many entities.
pub(crate) const MAX_ENTITIES: usize = 4096;
/// One revision references at most this many resource objects.
pub(crate) const MAX_RESOURCES: usize = 4096;
/// A remote head keeps this many revisions, newest first.
pub(crate) const MAX_RETAINED_REVISIONS: usize = 30;
/// A vault publishes at most this many devices in its roster.
pub(crate) const MAX_DEVICES: usize = 32;
/// The stored configuration format name. Unchanged across versions so an older
/// build reports an unsupported version rather than an unknown format.
pub(crate) const FORMAT: &str = "minih-agent-desktop-config-sync-router";
/// The revision format name, also unchanged across versions.
pub(crate) const REVISION_FORMAT: &str = "minih-agent-desktop-config-revision";
/// The wire version of the stored configuration, head, and revision. A v1 build
/// refuses anything else, which is the deliberate "upgrade every device" signal:
/// a mixed vault would silently diverge.
pub(crate) const FORMAT_VERSION: u32 = 2;
