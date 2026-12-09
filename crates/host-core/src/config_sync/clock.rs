//! Per-entity clocks: the hybrid logical clock, and the stamping of a local
//! capture so a merge can decide which version of one entity is newer.
//!
//! A clock is two strings, `<unixMillis 13 digits>-<counter 6 digits>` and the
//! writing device id, and it orders lexicographically. Wall time keeps a
//! reading device's clock close to the truth; the counter keeps it strictly
//! increasing inside one millisecond, and keeps it increasing when a device's
//! wall clock steps backwards. Two devices that write the same millisecond are
//! ordered by device id, so every device picks the same winner.
//!
//! A clock is metadata, never content: it is excluded from an entity digest, so
//! two devices holding the same configuration produce the same digest and
//! converge instead of republishing each other forever.
use super::domains::{
    refresh_digest, CategorySelection, LocalSnapshot, PortableEntity, DOMAIN_APPLICATION,
    DOMAIN_MCP, DOMAIN_PROVIDERS,
};
use super::engine::baseline::Baseline;
use super::merge_v2::same_version;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// The clock a migrated or acknowledged-but-never-stamped entity carries: older
/// than any stamp a running device can produce.
pub(super) const EPOCH_HLC: &str = "0000000000000-000000";

/// Where one version of one entity sits in the order.
#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EntityClock {
    pub hlc: String,
    /// The writing device, the tie-break inside one millisecond. Empty for a
    /// migrated v1 entity, which no device wrote a clock for.
    #[serde(default)]
    pub device: String,
}

impl EntityClock {
    pub(super) fn epoch() -> Self {
        Self {
            hlc: EPOCH_HLC.into(),
            device: String::new(),
        }
    }

    pub(super) fn from_parts(hlc: String, device: &str) -> Self {
        Self {
            hlc,
            device: device.to_string(),
        }
    }
}

/// This device's clock: the last stamp it produced, and the counter inside that
/// millisecond. Persisted beside the sync configuration so a restart continues
/// the same order instead of reusing a millisecond another device also wrote.
#[derive(Debug, Clone, Default)]
pub(crate) struct HlcClock {
    millis: u64,
    counter: u64,
}

/// The largest counter one millisecond may carry before the clock borrows the
/// next millisecond.
const MAX_COUNTER: u64 = 999_999;

fn parse_stamp(stamp: &str) -> Option<(u64, u64)> {
    let (millis, counter) = stamp.split_once('-')?;
    if millis.len() != 13 || counter.len() != 6 {
        return None;
    }
    Some((millis.parse().ok()?, counter.parse().ok()?))
}

fn format_stamp(millis: u64, counter: u64) -> String {
    format!("{millis:013}-{counter:06}")
}

fn wall_millis() -> u64 {
    u64::try_from(Utc::now().timestamp_millis()).unwrap_or(0)
}

impl HlcClock {
    /// Resume from the stamp this device last wrote. An unreadable or absent
    /// stamp starts the clock at zero, which is still monotonic because the
    /// first tick takes the wall clock.
    pub(super) fn from_stamp(stamp: Option<&str>) -> Self {
        match stamp.and_then(parse_stamp) {
            Some((millis, counter)) => Self { millis, counter },
            None => Self::default(),
        }
    }

    pub(super) fn last_stamp(&self) -> String {
        format_stamp(self.millis, self.counter)
    }

    /// The next stamp: never earlier than this device's last one, and never
    /// earlier than the wall clock.
    pub(super) fn stamp(&mut self) -> String {
        let wall = wall_millis();
        if wall > self.millis {
            self.millis = wall;
            self.counter = 0;
        } else if self.counter >= MAX_COUNTER {
            self.millis = self.millis.saturating_add(1);
            self.counter = 0;
        } else {
            self.counter += 1;
        }
        self.last_stamp()
    }

    /// Move past a clock another device wrote, so this device's next stamp is
    /// newer than everything it has already read.
    pub(super) fn observe(&mut self, remote: Option<&EntityClock>) {
        let Some(remote) = remote else {
            return;
        };
        let Some((millis, counter)) = parse_stamp(&remote.hlc) else {
            return;
        };
        if millis > self.millis {
            self.millis = millis;
            self.counter = counter.max(1);
        } else if millis == self.millis && counter > self.counter {
            self.counter = counter;
        }
    }
}

/// Order two clocks. `None` is the epoch: older than any stamp, so a version a
/// device actually stamped wins over a migrated one.
pub(super) fn compare(
    left: Option<&EntityClock>,
    right: Option<&EntityClock>,
) -> std::cmp::Ordering {
    match (left, right) {
        (None, None) => std::cmp::Ordering::Equal,
        (None, Some(_)) => std::cmp::Ordering::Less,
        (Some(_), None) => std::cmp::Ordering::Greater,
        (Some(left), Some(right)) => left.cmp(right),
    }
}

pub(super) fn max_clock(
    left: Option<&EntityClock>,
    right: Option<&EntityClock>,
) -> Option<EntityClock> {
    match compare(left, right) {
        std::cmp::Ordering::Less => right.cloned(),
        std::cmp::Ordering::Equal => left.cloned().or_else(|| right.cloned()),
        std::cmp::Ordering::Greater => left.cloned(),
    }
}

fn index(
    manifest: Option<&super::domains::RevisionManifest>,
) -> BTreeMap<(String, String), PortableEntity> {
    manifest
        .map(|manifest| {
            manifest
                .entities
                .iter()
                .cloned()
                .map(|entity| ((entity.domain.clone(), entity.entity_id.clone()), entity))
                .collect()
        })
        .unwrap_or_default()
}

/// The payload field a credential-excluded capture never carries a value for.
fn credential_value_field(domain: &str) -> Option<&'static str> {
    match domain {
        DOMAIN_PROVIDERS => Some("portableApiKey"),
        _ => None,
    }
}

/// The MCP fields that hold credential values, paired with the field that holds
/// only their names.
///
/// A device that syncs credentials sends `env`/`headers` with values; a device
/// that does not sends `envKeys`/`headerKeys`. Both describe the same execution
/// surface, so both are read as one key set.
const MCP_KEY_FIELDS: &[(&str, &str)] = &[("env", "envKeys"), ("headers", "headerKeys")];

/// The key set one MCP projection describes, sorted so two projections compare
/// as sets.
pub(super) fn mcp_key_set(payload: &Value, values_field: &str, keys_field: &str) -> Vec<String> {
    let Some(object) = payload.as_object() else {
        return Vec::new();
    };
    let mut keys: Vec<String> = object
        .get(values_field)
        .and_then(Value::as_object)
        .map(|values| values.keys().cloned().collect())
        .unwrap_or_default();
    for key in object
        .get(keys_field)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if !keys.iter().any(|known| known == key) {
            keys.push(key.to_string());
        }
    }
    keys.sort();
    keys
}

/// Rewrite one MCP payload as its key sets, dropping the credential values.
///
/// This is the projection a credential-excluded device can compare: the names
/// it does know, without the values it never had. A key change survives it, so
/// a new env entry is still a local edit that publishes and asks.
fn mcp_key_projection(entity: &PortableEntity) -> Option<Value> {
    entity.payload.as_object()?;
    let mut projected = serde_json::Map::new();
    for (values_field, keys_field) in MCP_KEY_FIELDS {
        let keys = mcp_key_set(&entity.payload, values_field, keys_field);
        if !keys.is_empty() {
            projected.insert(
                (*keys_field).to_string(),
                Value::Array(keys.into_iter().map(Value::String).collect()),
            );
        }
    }
    Some(Value::Object(projected))
}

/// Whether two versions describe the same state for a device that does not sync
/// credentials.
///
/// Only the credential values are projected away. For MCP that means the key
/// sets are what the decision is about, which is exactly what the
/// execution-surface approval reads.
fn same_without_secrets(left: &PortableEntity, right: &PortableEntity) -> bool {
    if left.deleted || right.deleted {
        return left.deleted == right.deleted;
    }
    if left.resource_ids != right.resource_ids {
        return false;
    }
    match credential_value_field(&left.domain) {
        Some(field) => {
            let mut left = left.payload.clone();
            let mut right = right.payload.clone();
            if let Some(object) = left.as_object_mut() {
                object.remove(field);
            }
            if let Some(object) = right.as_object_mut() {
                object.remove(field);
            }
            left == right
        }
        None if left.domain == DOMAIN_MCP => mcp_key_projection(left)
            .zip(mcp_key_projection(right))
            .is_some_and(|(left, right)| left == right),
        None => left.payload == right.payload,
    }
}

/// Whether a fresh capture still matches the version this device wrote.
///
/// Without this projection a credential opt-out would read as a local edit on
/// every run, restamp its clock each time, and beat a peer's deletion forever.
/// Only the credential values are projected away, so a changed key set is still
/// a local edit that publishes and asks.
pub(super) fn same_capture(
    current: &PortableEntity,
    before: &PortableEntity,
    include_secrets: bool,
) -> bool {
    if include_secrets {
        return same_version(current, before);
    }
    same_without_secrets(current, before)
}

/// Restore the credential values a credential opt-out keeps out of this
/// device's capture, so an opted-out device is not read as having removed them.
///
/// A device that does not subscribe to credentials never captured them: its
/// payload is missing exactly those fields, and comparing that payload with the
/// previous one would look like a local edit on every sync.
fn carry_credentials(entity: &mut PortableEntity, acknowledged: &PortableEntity) {
    if entity.deleted || acknowledged.deleted {
        return;
    }
    match credential_value_field(&entity.domain) {
        Some(field) => {
            let Some(source) = acknowledged.payload.get(field).cloned() else {
                return;
            };
            let Some(payload) = entity.payload.as_object_mut() else {
                return;
            };
            payload.insert(field.to_string(), source);
        }
        None if entity.domain == DOMAIN_MCP => {
            // The local projection is already the key set: the capture writes
            // `envKeys`/`headerKeys` itself, so nothing has to be carried back.
            return;
        }
        None => return,
    }
    entity.secret_bearing = acknowledged.secret_bearing;
    entity.requires_approval |= acknowledged.requires_approval;
    refresh_digest(entity);
}

/// Order one application field's clocks against the acknowledged version.
fn stamp_application_fields(
    entity: &mut PortableEntity,
    observed: Option<&PortableEntity>,
    acknowledged: Option<&PortableEntity>,
    clock: &mut HlcClock,
    device: &str,
) {
    let local_keys: Vec<String> = entity
        .payload
        .as_object()
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default();
    let observed_payload = observed.and_then(|value| value.payload.as_object());
    let mut inherited = acknowledged
        .and_then(|value| value.field_clocks.clone())
        .unwrap_or_default();
    let mut field_clocks = BTreeMap::new();
    for key in local_keys {
        let unchanged =
            observed_payload.is_some_and(|object| object.get(&key) == entity.payload.get(&key));
        let stamp = if unchanged {
            inherited.remove(&key).unwrap_or_else(EntityClock::epoch)
        } else {
            inherited.remove(&key);
            EntityClock::from_parts(clock.stamp(), device)
        };
        field_clocks.insert(key, stamp);
    }
    // A field this device removed keeps a fresh clock, so a peer that edited it
    // is ordered against the removal rather than silently reappearing.
    if let Some(object) = observed_payload {
        for key in object.keys() {
            if field_clocks.contains_key(key) {
                continue;
            }
            field_clocks.insert(key.clone(), EntityClock::from_parts(clock.stamp(), device));
        }
    }
    for (key, value) in inherited {
        field_clocks.entry(key).or_insert(value);
    }
    if field_clocks.is_empty() {
        entity.field_clocks = None;
    } else {
        entity.field_clocks = Some(field_clocks);
    }
}

/// Stamp every entity of a local capture and turn a genuinely missing entity
/// into an explicit tombstone.
///
/// The tombstone is the only deletion this model understands. It is derived
/// from an acknowledged entity this device no longer holds **and** a selected
/// category: an unselected category is a subscription decision, and an entity a
/// capture could not read (a linked skill folder, an unreadable file) is
/// reported as skipped and keeps its acknowledged version. Neither is a delete,
/// so a peer's divergent or unreadable state can never erase local data.
pub(super) fn prepare_local_input(
    snapshot: &mut LocalSnapshot,
    base: Option<&Baseline>,
    selection: &CategorySelection,
    include_secrets: bool,
    skipped: &std::collections::BTreeSet<(String, String)>,
    clock: &mut HlcClock,
    device: &str,
) {
    let observed = index(base.map(|value| &value.observed));
    let shared = index(base.map(|value| &value.shared));
    for entity in &mut snapshot.manifest.entities {
        let key = (entity.domain.clone(), entity.entity_id.clone());
        let before = observed.get(&key);
        let acknowledged = shared.get(&key);
        if !include_secrets {
            if let Some(acknowledged) = acknowledged {
                carry_credentials(entity, acknowledged);
            }
        }
        let unchanged = before.is_some_and(|before| same_version(entity, before));
        if unchanged {
            entity.clock = acknowledged.and_then(|value| value.clock.clone());
            entity.field_clocks = acknowledged.and_then(|value| value.field_clocks.clone());
            continue;
        }
        entity.clock = Some(EntityClock::from_parts(clock.stamp(), device));
        if entity.domain == DOMAIN_APPLICATION {
            stamp_application_fields(entity, before, acknowledged, clock, device);
        }
    }

    // An entity the acknowledged baseline still holds and this capture does not
    // is a local deletion — unless this device could not read it, or the
    // category is not subscribed.
    let mut tombstones = Vec::new();
    for (key, acknowledged) in &shared {
        if acknowledged.deleted || skipped.contains(key) || !selection.is_selected(&key.0) {
            continue;
        }
        let present = snapshot
            .manifest
            .entities
            .iter()
            .any(|entity| entity.domain == key.0 && entity.entity_id == key.1);
        if present {
            continue;
        }
        let mut tombstone = acknowledged.clone();
        tombstone.deleted = true;
        tombstone.resource_ids.clear();
        tombstone.field_clocks = None;
        tombstone.clock = Some(EntityClock::from_parts(clock.stamp(), device));
        refresh_digest(&mut tombstone);
        tombstones.push(tombstone);
    }
    snapshot.manifest.entities.extend(tombstones);
    snapshot.manifest.entities.sort_by(|left, right| {
        left.domain
            .cmp(&right.domain)
            .then(left.entity_id.cmp(&right.entity_id))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clock_at(hlc: &str, device: &str) -> EntityClock {
        EntityClock::from_parts(hlc.into(), device)
    }

    #[test]
    fn a_clock_never_goes_backwards_inside_one_millisecond() {
        let mut clock = HlcClock::from_stamp(None);
        let stamps: Vec<String> = (0..4).map(|_| clock.stamp()).collect();
        let mut ordered = stamps.clone();
        ordered.sort();
        assert_eq!(stamps, ordered, "{stamps:?}");
        assert_eq!(
            stamps.len(),
            stamps
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
        );
    }

    #[test]
    fn a_clock_resumes_past_its_own_last_stamp_and_past_a_remote_one() {
        let mut clock = HlcClock::from_stamp(Some("0000000009000-000004"));
        let next = clock.stamp();
        assert!(next.as_str() > "0000000009000-000004", "{next}");
        clock.observe(Some(&clock_at("0000099999000-000002", "peer")));
        let after = clock.stamp();
        assert!(after.as_str() > "0000099999000-000002", "{after}");
        // An unreadable stamp is ignored instead of poisoning the clock.
        clock.observe(Some(&clock_at("nonsense", "peer")));
        assert!(clock.stamp().as_str() > after.as_str());
    }

    #[test]
    fn clocks_are_ordered_by_stamp_and_then_by_device() {
        let earlier = clock_at("0000000001000-000000", "zz");
        let later = clock_at("0000000001001-000000", "aa");
        assert_eq!(
            compare(Some(&earlier), Some(&later)),
            std::cmp::Ordering::Less
        );
        let same_millis_a = clock_at("0000000001000-000000", "aa");
        assert_eq!(
            compare(Some(&same_millis_a), Some(&earlier)),
            std::cmp::Ordering::Less
        );
        // A migrated entity carries no clock and loses against a stamped one.
        assert_eq!(
            compare(None, Some(&same_millis_a)),
            std::cmp::Ordering::Less
        );
        assert_eq!(compare(None, None), std::cmp::Ordering::Equal);
        assert_eq!(
            max_clock(Some(&earlier), Some(&same_millis_a)),
            Some(earlier.clone())
        );
    }

    #[test]
    fn a_digest_does_not_depend_on_the_clock() {
        let mut entity = super::super::domains::entity(
            DOMAIN_APPLICATION,
            "application",
            "Preferences",
            serde_json::json!({"theme": "dark"}),
            false,
            false,
            false,
            Vec::new(),
        );
        let without = entity.digest.clone();
        entity.clock = Some(clock_at("0000000001000-000000", "device"));
        entity.field_clocks = Some(BTreeMap::from([(
            "theme".to_string(),
            clock_at("0000000001000-000001", "device"),
        )]));
        refresh_digest(&mut entity);
        assert_eq!(
            entity.digest, without,
            "the same content must converge on one digest"
        );
    }

    fn mcp_entity(payload: serde_json::Value) -> PortableEntity {
        super::super::domains::entity(
            DOMAIN_MCP,
            "mcp:one",
            "One",
            payload,
            true,
            false,
            true,
            Vec::new(),
        )
    }

    #[test]
    fn a_new_env_key_survives_the_credential_opt_out_projection() {
        let before = mcp_entity(serde_json::json!({
            "id": "one",
            "transport": "stdio",
            "command": "run",
            "envKeys": ["TOKEN"],
        }));
        let current = mcp_entity(serde_json::json!({
            "id": "one",
            "transport": "stdio",
            "command": "run",
            "envKeys": ["TOKEN", "EXTRA"],
        }));
        assert!(
            !same_capture(&current, &before, false),
            "a key set change is a local edit even though the values are not synced"
        );
        assert!(
            same_capture(&before, &before.clone(), false),
            "an unchanged key set is not a local edit, or it would restamp forever"
        );
    }

    #[test]
    fn a_credential_value_alone_is_not_a_local_edit_when_credentials_are_off() {
        let before = mcp_entity(serde_json::json!({
            "id": "one",
            "env": {"TOKEN": "first"},
        }));
        let current = mcp_entity(serde_json::json!({
            "id": "one",
            "env": {"TOKEN": "second"},
        }));
        assert!(
            same_capture(&current, &before, false),
            "an unsubscribed device must not treat a value it never read as its edit"
        );
    }
}
