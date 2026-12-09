# ADR: Single-owner last-writer-wins configuration sync (v2)

- Status: Accepted and implemented.

## Context

Version 1 treated two devices of the same person as two writers that had to
agree. Every field both sides edited became a whole-object conflict; a first
join turned every same-id/different-content record into a conflict pair
(`x:local` / `x:remote`); those pairs were published into the shared head and
the canonical `x` disappeared. Five records on the author's own machine were
stuck that way.

The failure mode that forced this decision was deletion, not noise. Device B
publishes a conflict pair and leaves it unresolved. Device A then syncs: its
merge restores `x` to the shared value, sees `x` missing on the remote side,
derives a deletion tombstone, finds no divergence worth an approval, and applies
the deletion. A user who never touched the other device could lose the global
`AGENTS.md`, subagents, skills, and MCP servers.

The surrounding evidence, from the same investigation:

- The last successful sync was 2026-10-29. On 11-04 a peer wrote
  `pluginSettings`, the old build answered `CONFIG_SYNC_UNSUPPORTED`, and the
  `UNSUPPORTED_SERVER` code made automatic sync skip forever — an upgrade never
  healed it. Background scheduler errors were dropped with `let _ =`.
- The page could not read its state at all: a linked skill folder
  (`~/.agents/skills/ego-browser`) failed `package_files()?` in `capture_skills`,
  which failed the whole capture, and `public_state` also captured. The renderer
  treated "no state" as "no account" and told the user to connect one.
- Every domain asked for approval on every imported entity: skills, subagents,
  instructions, MCP, plugins, automations, and providers with a key. Sync was
  technically automatic and practically manual.
- The scheduler captured a full snapshot inside the global `AppState` lock every
  30 seconds, hashing every global skill package, and `apply_bundle_locked`
  captured again before each entity.
- The Router stores `ClientBackupObject` with a unique `(access_key_id, name)`,
  has no `LIST` or `DELETE`, and `probe` returned only `{conditionalWrites}`.
  An AccessKey has no UserID: the account *is* the key, and rotation updates the
  same row, so the server-side namespace survives a rotation while the desktop
  client's token fingerprint did not.

## Decision

### D1 — Entity clocks and last-writer-wins

`PortableEntity` gains `clock: Option<EntityClock>` and, for application
preferences, `fieldClocks: Option<BTreeMap<String, EntityClock>>`. A clock is
`<unixMillis 13 digits>-<counter 6 digits>` plus the writing device id, and it
orders lexicographically. `None` is the epoch and loses to any stamp, so a
migrated version never beats a written one. Clocks are excluded from the digest:
same content must converge on the same digest.

Each device keeps a hybrid logical clock, `now = max(wall, last + 1)`, resumed
from its own last stamp and advanced past any remote stamp it reads. A capture
stamps an entity only when its content changed.

### D2 — One decided merge

For every canonical id (base B, local L, remote R): identical content keeps L
with the larger clock; a side matching B takes the other side; both changed
resolves per domain — application field by field with `fieldClocks`, learned
memory by note, instructions by a line-level three-way merge, everything else by
entity clock. There is no conflict branch, so the losing version is never
published; it waits in the local resolution log.

Two invariants remove the v1 deletion path: **absence is not deletion** (only an
explicit tombstone deletes), and **an unknown domain passes through** untouched.
`:local`/`:remote` ids are rejected before upload and folded when a v1 revision
is read.

### D3 — Trust model

Joining needs the vault password, which is the device trust bar; the server
cannot forge AEAD content. Inside one person's vault, remote changes apply
automatically: application preferences, providers without a secret, skills,
subagents, instructions, plugin settings for an installed plugin, automations,
and learned memory.

Three surfaces still ask, because they run something or write a secret: an MCP
execution surface (new server, or a changed command/args/transport/url/cwd, or a
changed env/header **key set**), a credential write, and a plugin installation.
Approvals do not block each other and are bound to the entity digest. The head
carries a device roster (max 32); more than 8 devices is a hint that one
AccessKey may be shared, never a block.

### D4 — First-join strategy

`configSync.test` reports `vaultExists`; `configure` accepts
`joinStrategy: "merge" | "preferRemote" | "preferLocal"`. It is implemented as a
clock seed, not a second algorithm: `merge` seeds this device's entities with
the epoch clock so the vault wins and this device's version becomes a
resolution; `preferLocal` seeds the current clock so this device wins while a
vault-only entity still arrives. A join produces no conflicts.

The interface offers `merge` and `preferLocal` only. `preferRemote` stays
accepted as a compatibility alias for `merge` — an older draft or renderer must
not fail to configure — but it is not a third outcome, so a page that showed
both asked the user to choose between two names for one decision.

### D5 — Resolution log

`config-sync/router/<state-id>/resolutions.bin` holds `{id, at, domain,
entityId, label, outcome, loser, loserResources}` — at most 50 entries and 32
MiB, oldest dropped. `configSync.listResolutions` returns redacted summaries and
`configSync.restoreResolution` writes the losing version back as an ordinary
local edit with a fresh clock, so the next run publishes it.

### D6 — Capture robustness

Each entity is captured independently. A failure becomes a `skippedEntities`
entry with a fixed reason (`files`, `resourceBytes`, `packageBytes`,
`symlinkRoot`, `unreadable`, `invalid`). A linked skill root is reported as
`symlinkRoot` and left alone; `user_skills.rs` safety checks are not relaxed. A
skipped entity is never a deletion.

### D7 — Errors, state, and self-healing

A newer remote format reports `CONFIG_SYNC_VERSION_SKEW` and status
`versionSkew`. Only `LOCKED` and `AUTH_REQUIRED` pause automatic sync, and
unlocking or saving the account row clears them; `VERSION_SKEW` and
`UNSUPPORTED_SERVER` retry every 30 minutes and clear on an app version change.
Scheduler and coordinator errors are logged with code and domain/entity only.
`public_state` never captures: it reads the cached capture and degrades to
`stateError` rather than failing. The renderer offers a reload for a failed read
and no longer infers "account missing".

### D8 — Performance

Capture reads the database inside the lock and files outside it, hashing file
content cached by `(path, mtime, size)`. The scheduler checks a cheap fingerprint
before capturing, and apply captures once at the start and once at the end
instead of once per entity.

### D9 — Migration

The remote head and manifest move to version 2 under the same object name. A v1
build refuses it — on purpose, so a mixed vault cannot silently diverge. The
first v2 device folds a v1 vault: conflict pairs collapse, all entities are
seeded with the epoch clock, local changes are stamped after it. Local
`StoredConfig` migrates from version 1 in place, keeping identity, categories,
modes, and skill choices and dropping retired conflict bookkeeping.

### D10 — Stable identity across key rotation

The Router `probe` response gains `namespaceId` (a stable opaque string derived
from the AccessKey). When the token fingerprint changes but `namespaceId`
matches, the desktop updates the fingerprint silently and keeps syncing; a
different namespace reports `CONFIG_SYNC_AUTH`. A Router without `namespaceId`
keeps the previous behavior.

### D11 — Cloud garbage collection

At most once per 24 hours after a successful publication, objects under the
vault prefix that no retained revision references and that are older than 7 days
are deleted. A Router without list/delete support (404/405) makes this a silent
no-op. The page shows used/quota when the Router reports it.

## Consequences

- A merge never reaches a user as a question, so the conflict UI, the conflict
  candidate ids, and the "accept this device / accept the vault" choice are gone.
- Deletion requires an explicit tombstone from a selected category on a device
  that could actually read the entity. The v1 deletion path cannot recur.
- The renderer lost its riskiest rendering rule: "no state" no longer means "no
  account".
- Skills, subagents, instructions, automations, and learned memory apply without
  approval; only execution surfaces, credentials, and plugin installs wait.
- A whole vault must be upgraded together. The first v2 device rewrites the head,
  and every v1 peer then refuses it.
- The resolution log is the only place a superseded version survives, and it is
  local: another device cannot restore this device's losing version.
- Storage is bounded server-side by GC plus revision retention, but only on a
  Router that supports list/delete.

## Migration

1. Ship the Router contract first (namespace id, usage, list, delete). It is
   backward compatible: an old desktop ignores the new fields.
2. Ship version 2 to every device. Release notes must say so.
3. The first v2 device migrates the vault and local state on its first sync; the
   second device then reads a v2 head.
4. A v1 device that syncs after the migration reports an unsupported format. It
   does not publish and does not delete anything.

## Alternatives considered

**Keep the v1 conflict model and fix the deletion bug.** It would leave two
writers negotiating forever: every divergent field is still a question, the
first join still creates a pair per shared id, and conflict candidates still
travel through the shared head. The deletion path was one symptom of a model
that treats one person's devices as peers that must agree.

**Merge everything with a CRDT.** A full CRDT (per-character text, per-element
sets, tombstones per field) would remove conflicts and manual resolution, but it
needs a library, a persisted operation log, and a size bound the Router's object
model does not offer; skills and MCP definitions are whole-file or whole-record
anyway. The chosen model gets the same user outcome for the domains that exist
(no question, both edits kept where they can be) at a fraction of the state.

**Let the server merge.** It would be authoritative and simple for the client,
but it requires the Router to read plaintext configuration. The vault is
end-to-end encrypted precisely so the server cannot; giving that up to remove a
merge is a worse trade than any conflict.

**Use `diffy` 0.5 for the line-level text merge.** It is the obvious crate for
this and was the plan's first choice. It was measured rather than assumed before
rejecting it: `diffy::merge` does detect overlaps correctly (the same-line case
returns `Err` with conflict markers, it never silently drops a side). What it
rejects is stricter than the domain: its hunk boundaries are finer than a line,
so an insertion immediately before a line the other device edited comes back as
a conflict —

```text
base   a\nb\nc\n
ours   a\nX\nb\nc\n      (insert before b)
theirs a\nB\nc\n        (edit b)
diffy  Err: conflict markers around X/b and B
```

That is an ordinary edit pair here: appending a paragraph while a peer edits the
next one is exactly what a line merge is for, and pushing it to whole-version
last-writer-wins throws away one side for no reason. The implemented merge diffs
each side into line ranges, applies both when the ranges are disjoint, and
refuses — recording the loser — only when they touch the same lines. It is total,
explainable in a few dozen lines, adds no dependency, and never loses an edit
silently.
