# Portable configuration sync

Status: implemented router-account configuration backup and synchronization.

Portable configuration sync is a host-owned, encrypted workflow that stores
backups in the Minih Router backend under the signed-in account. It does not
synchronize conversation history, project source files, attachments, runtime
state, or model weights.

Conversation history stays out of configuration sync even with the
conversation archive (ADR conversation-archive) in place. The archive switch
(`learnedMemory.archive`) and the summaries are device-local: the switch is not
a portable application field, and `conversation_summaries` is not part of any
sync domain. What reaches another computer is the archive the *plugin* writes
into the user's own knowledge base, which the user controls and can inspect —
never a Host-owned replica of the conversations.

The Renderer only receives redacted status, preview counts, conflicts, and
activation summaries.

## 1. Ownership and boundaries

The process path remains:

```text
Renderer → Preload IPC → Electron Main → host-core → Minih Router backend
```

Host-core owns the vault key, router transport, revision state, merge base,
pending approvals, local encrypted staging, and import application. Electron
Main only registers the IPC handlers and forwards `configSync.changed`.
Agent Runtime has no sync implementation.

The remote destination is the Minih Router gateway's per-account client-backup
object storage: the same AccessKey that signs chat traffic authenticates
backup reads and writes over the control plane, and every object is namespaced
to that key server-side. Host-core resolves the account row from its own
providers store; the token never reaches the renderer or Electron Main.

The export path is an explicit per-domain allowlist in
`crates/host-core/src/config_sync/domains.rs`. It never serializes the
database, the secrets directory, or an arbitrary filesystem tree. Local paths,
window state, readiness flags, OAuth sessions, plugin binaries, and device
approvals are local overlays or excluded data.
The same module exposes an adapter registry declaring schema version,
portable/secret fields, local overlays, identity and references, merge
granularity, activation, and recovery policy for every supported domain.

## 2. Portable domains

The current adapter set covers application preferences, user-owned providers,
global MCP definitions, global user skills, global subagents, the global
instruction file, plugin installation intent, global scheduled automations, and
the user's own learned memory. Credentials are opt-in. Provider API keys and MCP
environment variables/headers are included only when the credential category is
selected; OAuth access/refresh tokens and cookies are never exported.

**Only global configuration travels.** Every project- and group-scoped record —
a project MCP server, a project skill and its resources, a project `AGENTS.md`,
a group instruction, pinned project or group memory, project learned notes, and
an automation bound to a folder — belongs to the machine that owns that folder
and is neither captured nor applied. Moving a project to another machine is an
explicit export and import of a project archive
([23-project-archive.md](23-project-archive.md)), which is a one-time migration
and not a sync relationship. The shared categories therefore describe global
content only, and the category list keeps the `memory` entry because it also
gates the learned-memory opt-in below.
The providers category includes a user-owned provider's name, vendor,
endpoint, non-secret account display label, headers, explicit provider
reasoning/limit overrides, and ordered model bindings. Model aliases, wire
protocol, limit provenance, thinking levels/default, attachment capabilities,
subagent availability, and hosted-search opt-in survive capture and restore.
Application preferences carry the default provider/model and image/speech model
bindings; provider dependencies remain staged until available. Live balances,
quota/usage responses, OAuth sessions, and readiness flags are not backed up.
Restoring an API token requires both the credential opt-in and local approval;
without it, a new secret-bearing provider remains disabled until configured.
Pinned project and group memory is device-local: it is neither captured nor
applied, and it moves between machines only inside a project archive.
The instruction adapter reads only the fixed global `~/.pi/agent/AGENTS.md`;
it does not scan nested repositories, project roots, group text, or arbitrary
files. An imported instruction file is written only after its category is
selected and the entity is approved. A project's root `AGENTS.md` is ordinary
project content: it travels inside that project's archive and never through the
cloud copy.
Instruction files carry no instruction-specific byte cap; their content is
bounded only by the shared portable-entity payload bound Host checks when it
uploads a revision and when it validates a remote one.
Directory-shaped skills carry bounded sibling resources as authenticated
objects. Package paths, symlinks, collisions, file counts, and total size are
validated by Host before approved resources are written: at most 256 resources
per package, 2 MiB per resource, and 16 MiB per package, while the skill
document itself stays capped at 128 KiB because it can reach a prompt. Git
metadata — `.git` at any depth — is repository state a skill directory happens
to contain, not a skill resource: the packager skips it while walking a package
and an import ignores it even when a revision still lists it, so a repository
kept beside a skill neither fails the capture nor travels to another device.
Scripts are stored as bytes and are never executed by import.

A package bound is not a failure, and it is the user's decision. A skill whose
folder exceeds one of the bounds — a real skill carries twelve thousand icon and
sound files, far past 256 resources — is reported with its name, the bound, the
measured value and the limit, and none of it is captured until the user answers:
`document` publishes its `SKILL.md` alone, with a marker in place of the package
descriptors, and `skip` leaves the skill out of the synced set (a skill synced
before is then removed from the other devices). The answer is device-local
policy stored beside the sync configuration, so the next capture follows it. The
receiving device writes a marked skill's document and leaves whatever resources
it already holds untouched, so a copy that fits elsewhere is never reduced to
its document, and repeated syncs converge instead of conflicting. Written
package resources are still refused at the same bounds.

The connected Minih Router account row is device-local, like the project
lists. It is the sync transport's own identity — each device links its own
account — so it is never captured, applied, or tombstoned by sync or backup.
A second device joins the same backup by connecting the same account in
Settings → Accounts and entering the same vault password.

Project and project-group lists are device-local. Their names, pinning, root
lists, ordering, MCP servers, skills, instructions, memory, learned notes, and
folder-bound automations stay on the device that owns the folders; they are not
captured, applied, approved, or tombstoned by sync or backup, and there is no
projects category. Legacy `projects` entities and every project-scoped record in
an existing vault revision are ignored during sync and restore; this does not
delete local projects, remote revision history, or the local settings they
describe. A device registers its own projects and groups; a project moves
between machines only through an explicit archive export and import.

Learned memory is a separate domain (`learnedMemory`) gated by the same opt-in
memory category as pinned memory; it is not a category of its own. **Only the
user's own scope travels.** It is one entity that needs no folder mapping, and it
carries the `active` and `archived` notes plus the tombstones that make a delete
stick. A project's or a group's learned notes describe folders this machine
owns: they are never captured, never merged, and never applied through the cloud
copy, so no project-identity entity, folder mapping, or cross-device ordering
applies to them. They stay in the local database and travel only inside that
project's archive.

A note's identity inside the synced scope is the fingerprint of its kind and
content, and that is also the merge unit: two devices that wrote the same
sentence merge into one row instead of duplicating, and two devices that each
wrote their own note keep both, because the scope's payload is unioned by
fingerprint rather than offered as a whole-scope conflict. A note the same
fingerprint names on both sides is taken from the newer `updated_at`, and a
delete propagates as a tombstone that blocks both the same memory and the same
cited evidence from coming back. A delete wins over an edit of the same note —
an edit moves `updated_at` only — unless the note was created after the delete,
which is what "remember again" produces. Suggestions, the extraction cursor and
session state, the daily budget ledger, and the device-local usage counters never
travel: a merged `use_count` would turn every lookup into a sync edit, and
another device's numbers are not this device's usage. Provenance is not re-checked
against local messages on apply — the cited messages belong to the device that
wrote the note — while the structural, enum, bound, and credential checks run on
every entry, so a credential that reached one database is never written into
another.

Two limits follow from that design. Deletes and re-creations are ordered by the
timestamps the devices wrote, so a large clock difference between them can order
a delete and an edit the wrong way. And the scope contributes at most 500 notes
to a revision; more keeps the newest 500 and leaves the rest on the device that
holds them.

**Version requirement.** A device whose build does not know a domain cannot read
a revision that carries it: the manifest decode refuses an unknown domain
(`CONFIG_SYNC_UNSUPPORTED`) rather than skipping it, so its head read fails, and
with it every later sync and restore, until it is upgraded. Shipping a new
domain therefore requires every device of a vault to run a build that knows it.

### Declared plugin settings

The `plugins` category covers installation records and the separate
`pluginSettings` domain. A global plugin's saved `settings.json` contributes
only keys declared in `contributes.settings`, validated against their types.
The payload contains the plugin id, managed keys and saved values: a managed
key without a value is an explicit reset. Fresh installations without a saved
file contribute nothing. Each record is bounded to 256 keys and 64 KiB.

Undeclared or host-reserved fields, credentials, absolute filesystem paths,
plugin databases, caches, permissions and activation remain device-local.
Nested JSON is checked as well. The receiver validates the installed plugin's
declarations before any write, preserves private/local fields, and stages
missing plugins or model providers as dependency approvals. Every settings
import requires local approval; it never installs or enables a plugin.
Cloud deletion of a settings record does not erase the receiving plugin's
private file; declared field resets are the explicit cross-device reset path.

SDK writes use internal `plugins.settings.update` through Electron Main and
the Host settings repository. The existing file format and SDK signatures are
unchanged. Host serializes atomic replacement with sync application and refuses
linked, malformed or oversized files rather than replacing them with defaults.
Plugins caching settings may need to reload after an approved restore.

This domain has the version requirement above: upgrade every vault device
before synchronizing plugin settings. Older revisions without the domain stay
readable and do not reset local plugin settings. Installation intent remains
in its existing domain, separate from the settings file.

### 2.1 The global boundary is enforced on every path

The scope test reads the entity itself — the `mappingRequired` marker and the
project/group logical-id payload fields — so it classifies a record the same way
whether this device captured it, an older build uploaded it, or it sits in the
acknowledged baseline:

- Capture produces global entities only; a project record never enters a new
  snapshot, and its resources do not either.
- A decoded remote revision is authenticated first, then filtered:
  `retain_portable_entities` in `crates/host-core/src/config_sync/domains.rs`
  drops unsupported domains and every project-scoped entity and recomputes the
  revision's resource references from what remains. An older revision that still
  carries project data therefore neither applies it nor fails the sync.
- The stored baseline and a staged pending bundle are filtered when they are
  loaded. Dropped records never become tombstones, because a tombstone is only
  produced from a baseline entity that this build still transports; an approval
  staged for a project record is discarded instead of blocking future runs.
- Restore targets come from the same filtered remote reader, so restoring an old
  revision leaves local project settings untouched.
- History listing reports the entities this build would process. Old revisions
  and objects are retained: pruning cloud history is not part of sync.

No local path is written into an encrypted portable entity payload. Plugin data
that has no supported adapter is reported as unsupported rather than treated as
synchronized. Approved plugin installation intent is kept in a Host-owned local
overlay; it never pulls plugin bytes or permission grants.

The former folder-mapping workflow is retired: the Host still accepts
`configSync.mapProject` and keeps stored mappings so an older renderer, an older
pending bundle, or an in-flight upgrade does not fail, but no new project entity
is produced for it to map, and the Settings UI no longer offers the entry point.

### 2.2 Plugin uninstall publishes a deletion

An approved plugin installation intent is the only thing that makes another
device install a plugin from the cloud copy. A successful uninstall clears the
intent in the Host's sync configuration, so the next ordinary sync derives a
deletion tombstone from the existing baseline and publishes it; the peer drops
its intent and repeated syncs do not restore it. Disabling a plugin is not an
uninstall and never clears the intent. No remote revision or object is deleted,
and plugin bytes, permissions, and unrelated data are untouched.

## 3. Vault and router protocol

Each vault has a random data key. The backup password is processed with bounded
Argon2id parameters, and the data key is wrapped with AES-256-GCM. Every head,
revision manifest, and resource object is separately authenticated with a
purpose/vault-derived object key, domain-separated associated data, and a
fresh nonce. Resource object IDs are keyed content identifiers, so plaintext
global hashes are not required. The vault envelope version is independent from
the SQLite schema and is bumped when cryptographic derivation changes.

The remote layout uses one wrapped-key header, two mode-specific encrypted
heads, and immutable authenticated revision/resource objects, stored under the
account's server-side namespace:

```text
header
vault/<opaque-vault-id>/head
vault/<opaque-vault-id>/backup-head
vault/<opaque-vault-id>/revisions/<revision-id>
vault/<opaque-vault-id>/objects/<object-id>
```

The stored configuration format is `minih-agent-desktop-config-sync-router`,
version 1. Each head indexes at most 30 revisions, newest first. Sync and
backup have separate heads, history, and authentication purposes; neither mode
follows an unbounded parent graph. Immutable objects remain stored
indefinitely. This bounds history queries, **not storage usage**; the client
performs no physical garbage collection, and the backend enforces a per-account
quota instead.

Requests are authenticated with the account AccessKey as a Bearer token over
the gateway control plane. Object reads are `GET /api/client-backup/objects/…`,
writes are conditional `PUT`s, and both speak raw bytes with strong quoted
ETags. Initialization uses `If-None-Match: *`; head updates require the current
strong ETag and `If-Match`. A rejected precondition restarts reconciliation,
never a blind overwrite. The backend derives ETags from a per-object write
version, so every successful write yields a new strong ETag, and the
conditional check plus write are atomic in one database transaction.

Capability discovery is `POST /api/client-backup/probe`: the backend runs the
same create/duplicate/stale-etag sequence against a reserved probe name,
deletes it, and answers `{ conditionalWrites: true }`. Configure and connection
tests both require a successful probe. There is no client-visible fallback to
unconditional writes, no append-only mode, and no third-party object storage.

Only GET 404 means absent. 401/403 are authorization failures (a rotated or
disconnected account reappears here); 413 is the account storage quota.
Conditional PUT 409/412 means a lost publication race. Errors retain stable
`CONFIG_SYNC_*` codes without exposing the account token, URLs containing it,
or server response bodies.

The gateway address comes from the connected account row's base URL; when the
EasyTier LAN endpoint is reachable it is preferred, with the public address as
fallback — the same resolution the chat path uses. The network policy decides
which of the two may be used, and never the other way round: under strict
policy the LAN forward is a plaintext loopback address, so sync uses the
account's public HTTPS address instead, and the policy is never relaxed to make
the forward acceptable. A transport built on the LAN forward also retries once
on the public address when the first request cannot connect or times out,
because a forward can accept a connection and stay silent. Redirects and public
plaintext HTTP are rejected; LAN HTTP is allowed only by the Host's relaxed
network policy. Connection timeout is 10 seconds, request timeout is 60
seconds, streamed objects are capped at 64 MiB, and the backend caps each
account at 1 GiB of backup storage. Object names use bounded safe ASCII
segments; traversal and weak ETags are rejected.

The destination identity is the SHA-256 fingerprint of the account token.
Rotating the key or switching accounts changes the destination, requires
setting the backup up again, and creates a fresh local state identity; pending
imports must be resolved first. Re-saving preserves an existing pause. Joining
an existing vault adopts the remote header when the same backup password
unlocks it; a different account that already holds another vault is refused
until disconnect.

## 4. Merge and activation

The encrypted baseline stores both the acknowledged shared revision and its
observed local projection. Credential opt-out and device-local overlays must
not manufacture local edits or block remote deletions. Unacknowledged local
edits are not absorbed when another entity is approved.

### 4.1 Entity clocks and last-writer-wins

Every entity carries an optional clock (`clock`) and, for application
preferences, an optional per-field clock (`fieldClocks`). A clock is the pair
`<unixMillis 13 digits>-<counter 6 digits>` and the writing device id, and it
orders lexicographically: first the stamp, then the device id. `None` is the
epoch and loses against any stamp, so a migrated version never beats one a
device actually wrote. Clocks are metadata and never part of an entity digest:
two devices holding the same configuration produce the same digest and
converge instead of republishing each other.

A capture stamps an entity only when its content changed; an unchanged entity
inherits the clock the vault already holds, so a run that changed nothing
publishes nothing. Application preferences stamp each changed field, which is
what lets two devices change different preferences and keep both.

### 4.2 One decided merge, no conflict candidates

The vault belongs to one person's devices. Two devices that changed the same
entity both changed it deliberately, so the merge decides and keeps the losing
version restorable instead of asking:

| Domain | Rule when both sides changed |
| --- | --- |
| `application` | Field by field: a field only one side changed takes that side; a field both changed takes the newer `fieldClocks` entry. Never a whole-object conflict. |
| `learnedMemory` | Notes merge by fingerprint; a note both sides changed keeps the newer one. |
| `instructions` | Line-level three-way merge against the acknowledged base when the edits touch different lines; overlapping edits keep the newer whole version. |
| Everything else | Whole-entity last-writer-wins on the clock. A deletion is a state with its own clock: delete-then-edit keeps the edit, edit-then-delete keeps the deletion. |

Two invariants make the model safe:

* **Absence is not deletion.** An entity missing from one manifest is unchanged
  on that side, never a tombstone. Only an explicit tombstone deletes, and only
  for a selected category and an entity the capture did not report as skipped.
* **An unknown domain is passed through.** An entity this build has no adapter
  for travels from the remote revision to the new one untouched, without being
  captured, applied, or approved.

An overridden version is never published. It waits in the local resolution log
(exactly one entry per entity, newest 50 within 32 MiB): restoring one writes it
back as an ordinary local edit with a fresh clock, so the next run publishes it
and the other devices converge on it.

### 4.3 What still needs this device's answer

Every remote change applies automatically — application preferences, providers
without a secret, skills, subagents, instructions, plugin settings for an
installed plugin, automations, and learned memory. Three surfaces are gated,
because they can run something or write a secret:

| Reason | What raised it |
| --- | --- |
| `securityChange` | A new MCP server, or a changed `command`/`args`/`transport`/`url`/`cwd`, or a changed env/header **key set**. A provider whose base URL changed while it bears a secret. |
| `credential` | A portable credential value written by the vault: a provider key, or MCP env/header values that were previously absent here. |
| `pluginInstall` | A plugin installation intent for a plugin this device does not have. |
| `dependency` | A retained provider/plugin reference the write depends on. |

Approvals never block each other: a held entity keeps this device's current
value while every other entity from the same run applies. An approval is bound
to the entity digest, so a further change asks again. Approving publishes no
candidate. A device that introduced an entity locally is not asked about it.

The credential opt-out is a projection, not a filter on the whole payload. An
opted-out capture keeps the MCP **key set** (`envKeys`/`headerKeys`) and drops
only the values, because the key set is the execution surface the approval is
about; a key added on such a device therefore publishes and asks. The
comparison that decides "did the user change anything here" applies the same
projection, so an unsubscribed credential value never reads as a local edit.

### 4.4 Capture robustness and state

Each entity is captured on its own. A record that cannot be read becomes a
`skippedEntities` entry with a fixed reason — `files`, `resourceBytes`,
`packageBytes`, `symlinkRoot`, `unreadable`, or `invalid` — and everything else
still syncs. A skipped entity never becomes a deletion: a linked skill folder
(owned by an installer), an instruction file that is a symlink, and an
unreadable record keep their acknowledged version, and the safety checks that
reject a linked package root are not relaxed.

`public_state` reads the last capture from a cache and never captures to draw
the page. A local state it cannot decrypt is reported as `stateError` instead of
failing the request, and the page shows a reload for it — never "connect an
account", which cannot fix a local read.

### 4.5 Status, peer version, and self-healing

`status` reports `versionSkew` when the remote head or manifest declares a newer
format than this build understands, with the error code `VERSION_SKEW`. The
upgrade is the only way out, so the page says so instead of offering a retry.

Automatic sync pauses only for `LOCKED` and `AUTH_REQUIRED`, and resumes when the
vault is unlocked or the account row is created, updated, or given a secret.
`VERSION_SKEW` and `UNSUPPORTED_SERVER` retry at a low frequency (30 minutes)
and are cleared immediately when the app version changes. Scheduler and
coordinator failures are logged with their error code and the domain/entity id
only — never content or credential values.

### 4.6 First join

Joining a vault that already exists asks what happens when both sides hold a
version of the same entity. The answer is a clock seed, not a second algorithm:

| Strategy | Result |
| --- | --- |
| `merge` (default) | The vault wins for an entity both sides have, and this device's version goes to the resolution log so it stays restorable; a device-only entity uploads. |
| `preferLocal` | This device wins for an entity both sides have; a vault-only entity still arrives. |

The interface offers these two answers, because they are the two outcomes. The
host still accepts `preferRemote` as a compatibility alias for `merge`, so an
older draft or an older renderer cannot fail to configure; it is not a third
choice and the page no longer shows it.

The strategy is read only while this device has no acknowledged baseline. A join
produces no conflict candidates.

### 4.7 Devices, rotation, and storage

The head carries a device roster (at most 32 entries, oldest last-seen evicted)
and the page lists it. More than 8 devices is a **hint** that one Minih Router
AccessKey may be shared with other people, never a block: a vault belongs to one
person, and a shared key would let someone else read this device's synced
settings.

The destination identity is the SHA-256 fingerprint of the account token. When
the fingerprint changes and the stored namespace id still matches the Router's
own for the new key, the fingerprint is updated silently and syncing continues:
that is a key rotation, not a different account. A differing namespace reports
`CONFIG_SYNC_AUTH` and asks for the account to be set up again. A Router that
does not report a namespace id keeps the previous fingerprint behavior.

After a successful publication, at most once per 24 hours, objects under the
vault prefix that no retained revision references — and that are older than 7
days — are deleted. A Router without listing or deletion support (404/405) makes
this a silent no-op, and the page then shows no quota figure.

### 4.8 Backup mode

In `backup` mode, a run publishes a local snapshot to `backup-head`. It reads
head metadata for CAS/history but does not download or apply remote
configuration. Multiple devices keep independent snapshots in that history, not
merged configurations. Unchanged snapshots do not create new revisions.

## 5. Settings workflow

The Settings → Cloud sync destination is available in development and
packaged builds and carries an Experimental badge on its rail row and page
title. Its visibility does not change the Host-owned sync behavior described
here.

Settings → Cloud sync shows the connected Minih Router account (endpoint and
connection test), a vault password, device label, `sync` (default) or `backup`
mode, automatic-run selection, global-scope categories, manual run, unlock,
pause, approval/rejection, history/restore, password rewrap, and disconnect. The
category block states that only global configuration travels and points at the
project archive for moving a project; the retired folder-mapping list is gone.
Without a connected account the page explains that an account is required and
links to Settings → Accounts; setup controls stay disabled until one exists.
The renderer displays `notConfigured`, `locked`, `upToDate`,
`localChangesPending`, `syncing`, `offline`, `unsupportedServer`, `versionSkew`,
`awaitingActivation`, `paused`, and `error` as distinct states. `conflict` stays
decodable for an old stored value but this build never reports it. Disconnect
keeps local data and does not delete remote data.

The page prioritizes status, last success, manual run, pause and inline unlock
above maintenance. Connection testing probes the account's backup storage;
setup needs the vault password and device label only. Saved configurations
reopen collapsed; unfinished drafts reopen for editing. Automatic runs use the
shared switch. Category choices are available before the first save inside
connection settings, with credentials and memory still opt-in. History,
preview, mappings and security/connection maintenance expand on demand;
errors, manual progress and pending approvals stay visible. Collapsing content
does not reset form values or issue a Host request.

The approval list shows only what still needs this device's answer — an MCP
execution-surface change, a credential write, a plugin installation, or a
retained dependency — each with its reason sentence. A merge is decided by the
host, so nothing on the page offers a conflict side.

An automatic merge decision is listed in a folded section (time, domain, item,
outcome) with a restore action per entry; restoring one calls
`configSync.restoreResolution`, shows a confirmation, and refreshes both the
state and the list. A first join into an existing vault adds the three
join-strategy options, and only a probe that reported `vaultExists` reveals
them. The device roster is listed with the shared-key hint above eight devices,
and the vault's used/quota figures appear when the Router reports them.

Every entity a capture left out is listed with the sentence its reason implies
(`files`, `resourceBytes`, `packageBytes`, `symlinkRoot`, `unreadable`,
`invalid`). A skill whose package broke a bound keeps its document/skip choice
on the same card. A state read that failed shows "could not read" with a retry
and never the account prompt.

Reopening the page paints cached redacted state/history and a validated,
non-sensitive draft, then refreshes in the background. The draft key is
`pi.desktop.configSyncRouterDraft.v1`; the legacy S3 draft key is removed on
the next save. Only mode, device label, automatic-run choice, and categories
are persisted. Passwords remain transient input memory and are cleared after a
successful save. Changing the account or mode invalidates history and
outstanding history reads. An unsaved mode selection does not change restore
behavior.

A manual run reports `capture`, `download`, `merge`, `upload`, and `apply` via
`configSync.progress`; there is no cleanup phase. `done`/`total` count objects
while transferring and entities otherwise. A total of 0 means unknown, and a
`bytesTotal` of 0 means the byte size is unknown, which is the normal case for a
download. Reports are throttled and phase changes are never dropped; the Host
state event and call return are terminal signals. Background polls report
nothing, while a manual Host-owned sync reports progress independent of the view.

`configSync.syncNow` has no aggregate RPC deadline. The Host owns the operation,
so navigating away from Settings does not cancel it. Returning to the page reads
the Host's `syncing` state, disables duplicate actions, and subscribes to the
remaining progress reports. Individual backend requests retain their own
timeouts; normal Host/process shutdown remains the lifecycle boundary.

Credentials and memory are unchecked by default. The setup preview reports
supported, excluded, secret-bearing, mapping-required, and pending-activation
counts. Raw exported secrets and vault keys are never returned to the
renderer; backup passwords cross IPC only as transient inputs, and the account
token never crosses IPC for sync at all.

The host owns an immediate startup check, a 30-second local-change debounce,
and a bounded five-minute remote poll when automatic sync is enabled. Failed
network attempts use bounded exponential retry with jitter. Only `LOCKED` and
`AUTH_REQUIRED` pause automatic sync, and unlocking the vault or saving the
account row clears them. A newer remote format (`VERSION_SKEW`) and
`UNSUPPORTED_SERVER` retry every 30 minutes and clear when the app version
changes, so an upgraded peer no longer stalls the loop forever. The worker is
cancelled with the host; there is no extra daemon after the app exits.

## 6. Durability and compatibility

Configuration is stored at `configSyncRouter/config` in the Host `kv` store.
The vault key uses existing encrypted Host secret storage. That implementation
uses encrypted files and a `.machine-key` in the same data directory, not an
OS Keychain backend; copying the entire data directory is not a protected
cloud backup. The account token stays in the providers store where Accounts
manages it; sync keeps no second copy.

Local state lives under `config-sync/router/<state-id>/`. The encrypted
shared/observed baseline, pending bundle, and recovery points use temp-file
rename. A malformed or unauthenticated bundle is an error, not an empty state.
Only the router-account format is supported. Old S3 configuration and local
state are not detected, interpreted or migrated; they are left inert, and
existing cloud objects are not deleted. No SQLite migration is needed.

Restore first saves an encrypted local recovery point. Sync restore requires
`acknowledgePropagation: true` and immediately publishes a new shared revision;
sensitive local activation remains separately approved on each device. Backup
restore is local only and does not move either remote head. The latest backup
can also be restored. Neither mode silently overwrites a pending import.

A password change CAS-updates and authenticates the wrapped-key header without
changing the vault data key. Previously unlocked devices retain access; this
is rewrapping, not device revocation. A fresh device without trusted head
history cannot prove a malicious server returned the newest valid backup.
Availability and freshness against such a server are not guaranteed.

The protocol and connection contracts are intentionally router-account-only.
All devices sharing the vault must use this implementation against the same
account. The former WebDAV and S3 backends are removed, not emulated; their
cloud objects remain untouched.

The wire format is version 2. A v1 build that reads a v2 head reports an
unsupported format and stops publishing, which is the deliberate "upgrade every
device" signal: a mixed vault would silently diverge, because v1 understands
neither entity clocks nor the automatic merge. Every device must therefore be
upgraded together. The first v2 device to meet a v1 vault folds it forward: v1
conflict candidates (`x:local`/`x:remote`) collapse into `x` (the side matching
this device's own digest, else the `:local` side, with the other side recorded
as a resolution), and every migrated entity is seeded with the epoch clock so
this device's real changes order after it. Local state migrates from version 1
in place: vault/device/state identity, categories, modes, and skill choices are
kept, and the retired conflict bookkeeping is decoded for compatibility and
then cleared. A version 1 pending bundle is retired once: a bundle that was
interrupted mid-apply (`journalState: "applying"`) is dropped and the next sync
reconciles whatever the interrupted run left, and any other bundle is dropped
without applying. A stored flag records that this happened, so it runs once. A
pending bundle is also filtered on read: only the approval reasons this build
asks about survive, and a v1 conflict candidate (`x:local`/`x:remote`) is never
an entity. The Host and the interface read one reason list, so a device never
waits for an approval the page cannot show.
The learned-memory domain is the first that added a portable domain to a vault
whose other devices may predate it: a device on an older build refuses a
revision carrying `learnedMemory` (see §2), so the vault's devices move
together — the same rule version 2 now enforces for every domain. The global-only scope is a behavior change rather than a protocol
change: an older device still captures and uploads project records, and this
build ignores them, so every device should be upgraded before relying on the
new boundary. A device that stays on an older build keeps its own project
settings working, because the project data it receives from a newer device is
simply absent rather than deleted.
See [the router-account decision](../../adr/router-account-configuration-backup.md)
and [the single-owner model](../../adr/config-sync-v2-single-owner-lww.md).
