# 04. Data Storage (Schema v45)

### Native project path aliases (v29 to v30)

Before upgrading, Host creates and verifies `pi.sqlite.v29.bak`, then atomically
unifies native filesystem-confirmed case/separator aliases. Prefer a row with
sessions, then the latest opening time and lowest id. Rebind every session and
scheduled task before removing duplicate project rows; retain names, pinned
state, earliest creation, latest opening and the worktree setup command. Existing
keep-warm and conversation-archive data remain intact; transcript files are not
rewritten. Conflicting original pinned-memory records remain stored, and a
missing canonical record inherits the preferred row's value. Learned-memory
scope, forgetting evidence and extraction cursors use the existing scope merge.

Listing, upsert and removal repeat the repair when a directory becomes available.
Missing paths retain their spelling until native resolution confirms an alias.
Case-sensitive directories/volumes remain distinct; remote project identities
are opaque. A retargeted symlink cannot transfer historical ownership. Removal
prefers the selected stored path, including its sessions, scheduled tasks and
memory, before resolving a fallback path. Existing busy checks apply to the
unified project; the physical directory is never deleted. Older builds reject
v30 instead of opening the newer database. See the
[selected adaptation record](../../project/upstream-import-2026-11-09-reliability-path-scroll.md).

## 0. Ownership decision

**Rust host-core owns SQLite exclusively (D002), and the transcript file
store with it (D119). Plan/Goal artifacts and queue records are also host-owned
(D189); shell defaults are host settings (D190).**

- Node pi sidecar does not open the DB or transcript files directly
- Electron main does not write DB or transcript files directly
- All persistent app data — sessions, settings, providers, scheduled tasks,
  artifacts, notifications, audit — goes through host RPC. (v1 violation
  fixed: scheduled tasks previously lived in an Electron-owned
  `scheduled-tasks.json`.)

## 1. Goals

Local-first, recoverable after restart, sensitive data isolated — plus, for
schema v7, v8, v11, and v14:

1. **Lossless transcripts** — store the runtime message shape (content blocks),
   not the UI projection; UI shapes are derived at the RPC boundary.
2. **SQLite is an index, not a payload store (D119)** — message content lives
   in one JSONL file per session (codex/claude-code style): human-readable,
   greppable, copyable, and the database stays small no matter how much is
   chatted.
3. **High performance** — O(1) file appends, covering indexes for every hot
   query, integer times, single-writer WAL, no JSON scans on hot paths, and
   bounded renderer transcript reads even when a session contains very large
   message content.
4. **Extensible without migrations** where cheap (block vocabulary, JSONL line
   types, kv namespaces, `config_json` columns), **with migrations** where
   structural (new entities), versioned by `PRAGMA user_version`.

Project groups use the existing `kv` extension boundary rather than a new
relational schema. The host stores one JSON record per group in the
`projectGroups` namespace, shared memory in `projectGroupMemory`, and shared
instructions in `projectGroupInstructions`. The record contains the stable group
id, display name, ordered canonical roots, primary root, timestamps, and optional
`detachedPaths`. Removed roots without sessions stay in `detachedPaths` so an old
path project record is not recreated as a standalone legacy group. A removed root
with sessions is omitted from `detachedPaths` and remains readable as a standalone
legacy group; removing a root from group membership never deletes sessions or files.
Existing path projects are projected as legacy single-root groups at read time;
their path-scoped memory and filesystem instructions remain readable.
5. **Plan/Goal checkpoints are immutable host artifacts** with recorded path,
   hash, and size; the existing approval row also carries execution fields.
   Startup interruption is the process-epoch fence and no work is replayed.

### Delegation settlement snapshots

A completed `Task` tool call may still describe a running delegate. A later
terminal snapshot with the same session, message/call ID and delegation ID
replaces only that tool result and its display text. Existing metadata, message
order and index identity are preserved, including namespaced IDs after a
cross-session tool-call collision. A stale running replay, another delegation's
result or a later terminal replay cannot overwrite the settled snapshot. Other
duplicate appends retain their existing idempotent behavior. No schema migration
or transcript format change is required.

## 2. File layout

### Lossless tool images and schema v27

Schema v27 appends a backed-up v26-to-v27 compatibility gate; Minih's v26
learned-memory tables and migration remain intact. New code reads raw legacy
records and transcript schema 1. The first write upgrades a legacy file to
transcript schema 2 through verified temporary output and atomic replacement.
An existing encoded generation is validated before mutation; replacement,
size/time or identity changes invalidate the cached proof. Conversion failures
preserve the original bytes and remain visible.

`binaryStorage` version 1 is storage-private: record-local image tables and exact
text templates remove repeated image bytes and proven JSON mirrors. TS and Rust
restore the exact original values before business/RPC consumers see them. Live
transcripts, revisions, checkpoints and the Desktop outbox remain self-contained;
there is no global blob ownership or lossy field removal. Relocation decodes,
rewrites only known path fields and re-encodes, including quarantined outbox data.

Pending appends must reach Host before ID-based history mutation. A strict drain
failure preserves entries and fails the operation, never silently discarding or
quarantining its pending writes. Same-session deletions are serialized, and UI
projections change only after Host confirms deletion, preserving late events.
Revision-root acknowledgements update existing loaded rows; they never append
old roots or create incomplete caches for unloaded sessions.

Older applications refuse the upgraded profile. Rollback requires the complete
pre-upgrade profile backup, not lowering `user_version`. No user data is migrated
during development verification. See [the storage ADR](../../adr/lossless-tool-image-storage.md).

### User-selected storage location (issue #1213)

Settings → General → Storage can select an empty directory on a different
volume. A selected directory contains `data/` (the complete host/application
profile) and `browser/` (Chromium default and persistent plugin/browser session
state). The existing default directories remain unchanged until the user
explicitly migrates. Project files outside the application profile are not moved.

The original Electron `userData` directory remains the installation identity,
single-instance lock, and owner-only `storage-location.json` bootstrap anchor.
Chromium `sessionData` follows `browser/`; this preserves existing localStorage,
cookies, IndexedDB and persistent partition state by copying the complete old
profile. An explicit `MINIH_AGENT_DATA_DIR` still overrides the default and disables
settings-driven maintenance, since such profiles opt out of the installation lock.
A managed relaunch discards only the environment root published for child services
through the internal `--pi-managed-storage` argument before reacquiring the lock.
The location is machine-local and never part of cloud configuration sync.

Migration is cold: the accepted settings action journals pending work, then uses
existing ordered shutdown to settle turns/outbox and stop writers. The next launch
points Chromium `sessionData` at a temporary directory, then opens only a
sandboxed, nonpersistent maintenance window before importing the application
composition root. The default session initializes with that first window, so it
must not be inside a profile the job is about to copy or clean. It inventories bytes/files, checks free space, streams
the copy, preserves permissions and internal/external links, and SHA-256 verifies
both source and copied files. An interrupted copy may be retried only with its
matching ownership marker; nonempty/unrelated destinations and overlapping roots
are rejected. The stable installation lock prevents competing managed launches.

Filesystem maintenance uses Electron's `original-fs`: archives such as `app.asar`
inside session scratch or downloaded applications remain physical files, not
virtual directories. Their bytes and adjacent `.asar.unpacked` directories migrate
unchanged. Windows links are classified in one batch by their reparse-point
kind, preserving junctions as junctions and symbolic links as symbolic links.
For a symbolic link whose target exists, the target's kind determines whether
it is recreated as a directory or file link; for dangling or unavailable
targets, the link's own directory attribute determines that type. Internal
targets are relocated without requiring them to exist.
Windows absolute link targets are lexically normalized before creation and
verification, so trailing separators from junctions do not cause false failures. Copy
failures include the source and destination paths in the existing local error
detail. They never skip an entry or publish the destination as the active profile.

Confirming a directory selected in Settings creates it when it does not exist,
including missing parent directories. Overlap checks run before creating anything.
A first-install data root may be absent together with its parents; validation
resolves the nearest existing ancestor without creating an unused old profile.
This does not recreate an unavailable custom storage volume during startup.

Rust's offline `--relocate-data <old-root> <copied-root>` mode owns structured
path relocation in the copied SQLite index, transcripts/revisions/checkpoints,
outbox, installed plugin registry and agent capability metadata. It does not boot
RPC, upgrade schemas, recover turns, or sweep scratch. It changes only known
path-bearing fields under the old root. External projects, dev/builtin plugins,
narrative text, commands, source code, secrets, and arbitrary plugin-private formats
are preserved. Credentials and their machine key migrate as bytes with their
permissions. SQLite ownership stays exclusively in Rust.

A bot's home folder is `<data dir>/bots/<botSessionId>/`: `SOUL.md`, `MEMORY.md`,
`memory/<topic>.md` and `.history/`. It sits inside the data root, so the copy
stage carries it whole and relocation rewrites nothing inside it — a path a SOUL
mentions is the person's prose, not a stored key. host-core owns its structure
(`bot_home`); see `03-runtime/06-host-rpc-protocol.md` §5.29.

Relocated project database paths, project-memory/instruction keys and path-keyed
learned-memory scopes use the repository's canonical project identity: resolve
existing directory aliases, then normalize separators and trailing slashes.
This includes macOS `/var` versus `/private/var` aliases and Windows verbatim
prefixes. If a project directory is unavailable, retain the repository's lexical
normalization fallback. Ordinary file paths are not project identity keys and
keep the selected destination spelling. External project identities and memory
contents remain unchanged. The source profile is never re-keyed.

Only after validation/relocation succeeds is the flushed bootstrap pointer
atomically replaced. Errors keep the old profile active and visible in settings;
retrying the same destination uses the failed job's ownership identity. A crash
before publication leaves pending work to recopy from the source. An unavailable
selected volume refuses startup rather than creating a blank profile elsewhere.
If the managed installation's default data root is missing, startup pauses before
loading app services and offers two recovery choices: create a fresh default data
root or select an existing Minih-Agent-Desktop storage root. The selected location must
contain `data/pi.sqlite` or be the data directory containing `pi.sqlite`; its
pointer is written only after validation. A sibling `browser/` directory is used
when present, otherwise the installation's current browser root is retained.
Dismissal exits without changing the pointer or creating a profile. Missing custom
roots and pending cache/backup maintenance continue to refuse startup. A queued
migration may resume with an absent default data root only when its browser root
still exists, preserving first-install migration. An explicit `MINIH_AGENT_DATA_DIR`
remains outside this recovery flow.
Original directories remain explicit backups. Deleting these requires a separate
settings confirmation after checking new-location functionality, including plugins
that may own absolute references the host cannot safely rewrite. Backup cleanup
preflights every root and protects active storage and bootstrap/lock files.
The stable anchor retains Chromium's Windows `lockfile` alongside `Singleton*`
and `storage-location.json`; these installation files are also excluded from
browser-profile copies. Cleanup never releases the live single-instance lock.
The exclusion applies only to the browser root, not same-named nested user files
or files inside the host data root.
Retry after a partially completed cleanup tolerates already-absent old roots,
then clears the backup list only after the remaining cleanup succeeds.

Cache cleanup is a separate confirmed cold-restart operation. Its filesystem
allowlist is `cache/`, `plugins/cache/download/`, `plugins/cache/backup/`,
`openable-attachments/`, and Chromium's Cache/Code Cache/GPU/shader cache
folders in the default profile and persistent partitions. Intermediate or leaf
symlinks cannot redirect cleanup, even within the same profile. It never clears
cookies/localStorage/IndexedDB, transcripts, attachments, secrets, scratch,
review snapshots, plugin code/data, models, configuration, or logs. Partial cleanup
failure remains observable, retains active roots, and can be retried.


A packaged installation keeps this tree in `~/.minih-agent-desktop`. A development build
keeps the same tree in `~/.minih-agent-desktop-dev`, because a shipped app and a
`pnpm dev` host are two installations that have to run at the same time (D599,
ADR 0094). `MINIH_AGENT_DATA_DIR` replaces either root outright and is resolved
to an absolute path before it reaches host-core as a child-process variable.

```text
~/.minih-agent-desktop/
 ├── pi.sqlite            # index database (WAL: + -wal/-shm) — host-core only
 ├── pi.sqlite.v6.bak     # archived pre-v7 database (D119 breaking reset)
 ├── pi.sqlite.v8.bak     # exact readable backup before v8→v15 destructive work
 ├── pi.sqlite.v9.bak     # exact readable backup before v9→v15 destructive work
 ├── pi.sqlite.v10.bak    # exact readable backup before v10→v15 destructive work
 ├── sessions/            # transcript file store (D119) — host-core only
│    ├── <sessionId>.jsonl           # live transcript (header + messages)
│    ├── <sessionId>.jsonl.layout    # disposable, versioned byte-offset cache
│    ├── <sessionId>.revisions.jsonl # regenerate branches, append-only
 │    └── <sessionId>.inflight.json   # streaming reply checkpoint (D299), transient
 ├── secrets/             # encrypted secret blobs + .machine-key (unchanged)
 ├── config-sync/         # encrypted sync base/pending bundles — host-core only
 ├── attachments/         # content-addressed blobs (sha256 name), refs from messages
 ├── plugins/             # code + data + registry.json (unchanged, spec 07-11)
 ├── logs/                # NDJSON app/<category>, host/<category>, agent/<category> logs
 ├── cache/               # disposable caches
 ├── crash-dumps/         # local Crashpad minidumps (never uploaded; D602)
 ├── crash-dumps.json     # last-reported dump mtime (best-effort marker)
 ├── review-changes/<sessionId>/<snapshotId>/
 │    ├── before          # bounded pre-tool bytes, when reversible
 │    └── meta.json       # path, hashes, diff state, and ownership
 └── scratch/<sessionId>/ # per-session agent temp files (D114), including
                          # composer pasted files under pasted/ and replayed/
                          # image fallbacks — deleted
                          # with the session; startup sweep removes orphans
                          # and stale dirs
```

One database file keeps cross-entity writes transactional (e.g. session +
turn + artifact in one commit). The DB stores **no large payloads**: message

turn + artifact in one commit). The DB stores **no large payloads**: message
content lives in `sessions/`, attachments and tool outputs beyond the limits
of [16-tool-result-limits](16-tool-result-limits.md) live on disk, referenced
by path/hash.

### 1.3 Portable configuration sync

Host Core stores router-account configuration at `configSyncRouter/config` in
the key-value store. The vault key uses existing encrypted secret storage;
the account token stays in the providers store. Local state lives under
`config-sync/router/<state-id>/`: `base.bin` stores shared and observed
baselines, while `pending.bin` and local recovery points are also
authenticated encrypted bundles replaced through temp-file rename. Account or
mode changes create a fresh state ID. The legacy `configSync` namespace and
the former S3 configuration (kv namespace, credentials and local files) are
preserved, not migrated or deleted. Remote immutable objects remain
indefinitely; only the mode-specific history index is capped at 30 revisions.
This does not change the SQLite schema or transcript retention.

### 2.0 Message-owned review snapshots (ADR 0043)

Successful workspace `Write`/`Edit` tool results carry the bounded
`details.review` record described in [03-tools-and-permissions](03-tools-and-permissions.md).
The transcript JSONL is the durable index for the visible card; the previous
bytes and hashes live outside the workspace in
`review-changes/<sessionId>/<snapshotId>/`. The host removes a session's
snapshot directory with `session.delete` and sweeps directories whose session
no longer exists at startup. A snapshot is never inferred from Git, so a later
commit does not remove historical review evidence.

### 2.1 Transcript files (D119)

`sessions/<sessionId>.jsonl` — first line is a session header, then one line
per message; `seq` is implied by line order:

```jsonl
{"type":"session","schema":1,"sessionId":"0b0e…","createdAt":"2026-07-26T09:00:00.000Z"}
{"type":"message","id":"m1","role":"user","createdAt":"…","blocks":[{"type":"text","text":"…"}]}
{"type":"message","id":"m2","role":"tool","toolName":"Write","blocks":[{"type":"tool_call","callId":"c1","args":{},"result":{},"status":"success"}]}
{"type":"message","id":"m3","role":"assistant","createdAt":"…","blocks":[{"type":"thinking","text":"…"},{"type":"text","text":"…"}],"meta":{"usage":{},"modelId":"…"}}
{"type":"compaction","id":"cp1","summary":"…","firstKeptMessageId":"m2","throughMessageId":"m3","tokensBefore":917000,"retainedTail":[…],"providerId":"…","modelId":"…","createdAt":"…"}
```

Internal system-state rows use role `system`, empty visible content, and optional
`meta.modelSystem = { version: 1, messageJson, beforeMessageId?, afterMessageId? }`.
`messageJson` is validated JSON text of a Pi system message with sections and tool
schema deltas; executable functions are excluded. JSON text preserves section and schema key
order across Rust storage; parsing for validation never reserializes it. Stable row IDs make retries
idempotent. The anchors restore logical model order when a user row was already
persisted before its preceding declaration; a surviving following anchor takes
precedence, then a preceding anchor, then the record's continuation position.
Forks remap surviving anchor IDs. Normal system notices remain visible; internal
model-state rows do not produce transcript bubbles or search text.

Compaction details may include one `systemMessageJson` checkpoint. It replaces old
system updates in the retained tail and is restored before the summary. These
optional metadata fields use the existing JSONL/SQLite index and require no
schema migration. Old sessions remain readable; their first continuation records
a new baseline. Older app versions ignore the metadata and reconstruct their
usual current prompt, so downgrade does not promise the same cache prefix.

`sessions/<sessionId>.inflight.json` — the assistant reply currently
streaming in the session, as one `{ schema, sessionId, turnId, savedAt,
message }` object that host-core replaces atomically (temp + rename) on every
`session.saveInflightMessage` (D299). Electron main sends a checkpoint at most
every 1.5 s while `message_update` events carry visible text, so a quit or
crash mid-reply loses at most the last interval of output instead of the whole
reply. The file is transient: the final row's `session.appendMessage` with the
same id removes it; a `completed`/`error` turn end removes it only when that
id is already indexed (D327); and the boot sweep plus a sidecar-loss turn
end (`recoverInflight`) promote a leftover whose final row never landed —
as `complete` when the turn already completed, otherwise as an `aborted`
assistant message under its turn. It is never appended to, never read by the sidecar, and never
mirrored into SQLite; a late checkpoint for an id that is already indexed is
dropped. Delegate replies are not checkpointed.
The shared runtime tracks issued checkpoint writes until they finish, even
after message settlement removes pending snapshots. Shutdown drains those
writes before disposing host-core, and a newer message in the same session
cannot overtake an older write. Message-scoped drains do not force a newer
reply past its throttle; late settlement only clears the matching message.

`sessions/<sessionId>.revisions.jsonl` — append-only, one line per archived
regenerate branch; the *active* flag lives only in the DB index so switching
revisions never rewrites this file:

```jsonl
{"type":"revision","rootUserId":"u1","revisionIndex":1,"createdAt":"…","messages":[…message records…],"turns":{"<messageId>":"<turnId>"}}
{"type":"revision_live","rootUserId":"u2","revisionIndex":2,"createdAt":"…"}
```

A branch is the transcript suffix rooted at its user turn, so a branch that is
**still live** is byte-identical to content the transcript already stores. That
branch gets a `revision_live` line: identity only, no `messages` payload, with
the reader resolving the branch against the transcript. Storing the suffix
instead is what made this file grow quadratically — a measured session wrote
107 MB to hold 16 MB of unique content, because every finished turn rewrote a
tail that had grown since the turn before. `revision` stays the line for a
branch that has **left** the transcript, and it is the only line kind a legacy
file contains.

A reference line is constant-sized (99 bytes for a UUID family in a measured
session) and does not grow with the branch it names. It deliberately omits the
`turns` map a stored branch carries: that map exists for messages a restore has
to re-attach after they left the index, and a live branch's messages *are* the
session's index rows, so a restore reads their turns from the index. A copy here
would put one entry per branch message on every finished turn — measured at 197
bytes on the first turn and 1943 by the fortieth, which is the same quadratic
growth this line kind exists to remove.

Rules:

- `blocks` is the canonical block vocabulary (§4.7) — not the UiMessage
  projection. `meta` is the parsed metadata object (usage / modelId /
  providerId / status / error / revision fields).
- Timestamps in files are RFC3339 wire spellings (readability); the DB index
  keeps integer ms.
- Readers skip unknown `type` lines and a torn trailing line: new line kinds
  need no migration, and a crash mid-append cannot poison the file.
- A `revision_live` line is meaningful only while its branch is the live
  transcript suffix. Three writers keep that true: `archive_live_branch`
  (revision switch) and `archive_discarded_regenerate_branch` (regenerate,
  edit) each write the full `revision` line *before* the rewrite that stops
  holding the branch, and `archive_dropped_live_branches` — reached through
  `replace_messages` — does the same when a rewrite deletes the root turn
  itself (message delete, smart Stop). A branch that is no longer live
  therefore always ends with a stored payload, and a reader only ever resolves
  a reference for the branch that is live right now. A new path that drops a
  branch from the transcript without archiving it first would strand that
  branch's reference line.
- `compaction` is a model-context checkpoint, not a message — but it is
  rendered, as a divider row rather than a chat bubble (D203). Readers return
  every message unchanged and separately return **every** still-valid
  checkpoint, oldest first; the newest is the active one and the whole chain is
  what the transcript draws its rows from, so a checkpoint outlives the
  compaction that produced it. A record whose `throughMessageId` anchor no
  longer exists is dropped, per record, on read and on fork.
  `throughMessageId` is the durable transcript boundary;
  `firstKeptMessageId` and `retainedTail` reproduce the summary + applicable
  context after restart. `retainedTail` holds at most the latest user message
  for an active turn; a completed-turn checkpoint has an empty tail. The
  `details.retainedTailMode` value (`active_turn` or `completed_turn`) preserves
  that boundary, while legacy records are normalized to their latest user
  message. When the bound model requires DeepSeek-style reasoning replay,
  `details.retainedReasoning` may hold a bounded list of prior thinking turns
  (text + thinking only) so post-compaction Completions requests can echo
  usable reasoning without restoring tool-call pairs (ADR 0256 / #296). If the active message crossed the retention limit it is stored in
  marked, truncated form; the original message lines stay complete and
  authoritative for UI/diagnostics. An automatic compaction failure may store
  `details.fallback = "retained_tail"` and a short recovery summary instead of
  an LLM-generated summary; the complete transcript remains authoritative and
  the fallback tail is only a model-context recovery view. `details` also
  carries the checkpoint generation and the compaction family, both opaque to
  the host.
- Writers append with flush + fsync (message durability ≈ WAL
  `synchronous=NORMAL`); full transcript rewrites (regenerate/edit, revision
  switch, import) go through a sibling temp file + atomic rename. A normal
  context checkpoint is one appended line and never rewrites visible messages.
  A rewrite carries forward every checkpoint that is still valid against the
  rewritten messages, not just the newest one.
- Ordering: the file is written **before** the DB index transaction. A crash
  between the two costs one derived index row — never content — and the next
  full rewrite self-heals; transcript reads dedupe repeated message ids
  keep-last.
- Transcript files are user data: removed only when their session is deleted,
  never by an age or orphan sweep (unlike `scratch/`).

## 3. Connection bootstrap

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;      -- durable enough under WAL; app-crash safe
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;       -- 16 MB page cache
PRAGMA trusted_schema = ON;       -- required by the FTS triggers (§4.8); the DB
                                  -- is app-owned at a fixed path, never an
                                  -- untrusted input, so schema trust is safe
PRAGMA auto_vacuum = INCREMENTAL; -- set at creation, before any table
```

- Schema version lives in `PRAGMA user_version` (v15 = `15`). The v1 `meta`
  table is gone.
- host-core is the **single writer**; statements use `prepare_cached`; every
  multi-row write runs in one transaction.
- Boot maintenance runs before RPC service: one transaction marks every
  `plan_approvals` row with `status='pending'` as `interrupted` and every row
  with `execution_state IN ('queued', 'running')` as `interrupted`; it also
  aborts running turns and appends the recovery audit records. No process epoch
is serialized. An already-approved queued/running Plan/Goal interruption leaves
  `sessions.mode = 'agent'`. The transaction then proceeds to the normal
  `PRAGMA incremental_vacuum` and audit retention pruning (§9).

## 4. Schema

### 4.1 kv — namespaced configuration

Replaces v1 `settings` + `meta`, and hosts plugin settings (spec 07-11 §5).

```sql
CREATE TABLE kv (
  ns         TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
) WITHOUT ROWID;
```

| ns | contents |
|---|---|
| `app` | the settings blob (`settings.get/set`), `currentProjectId`. Optional `networkProxy` (`mode`/`url`/`bypass`) is a JSON field in that blob: `url`/`bypass` survive a switch to System or Direct and are applied only in Custom mode (issue #1541); no schema version bump (D340). Optional `browserProxyRouting` (`enabled`/`profiles`/`rules`/`defaultTarget`) is the same: the built-in browser's per-address table, applied only while `enabled` is true, validated by `browser_proxy_routing.rs` on write, and absent for every user who never opened it — so no migration (ADR 0342) |
| `ui` | non-critical UI state the renderer asks the host to keep |
| `cache` | model-refresh stamps, recent model refs (spec 13 §3) |
| `plugin:<id>` | per-plugin settings; uninstall = `DELETE WHERE ns = ?` |
| `projectMemory` | durable user-authored context keyed by canonical project path; structured values contain `format: "entries-v1"`, visual `entries`, derived `content`, and `updatedAt` |

The app settings JSON optionally stores `showThinking` (boolean) for transcript
reasoning visibility. It is a portable application preference and synchronizes
across devices like the legacy field. Missing values fall back to the legacy
`thinkingDisplayMode` field (`compact` hides, `detailed`/unknown/absent shows),
which is retained only for persisted-settings compatibility and as that
fallback. It may also store `transcriptDensity` (`compact` / `standard` /
`detailed`), the portable transcript-detail preference; an absent or unknown
value reads as `standard`. These additive display preferences neither rewrite
stored reasoning nor change the database schema.

The settings blob may still contain legacy prompt-enhancement keys from an
earlier release. They are retained for rollback and downgrade compatibility,
but the host no longer reads or writes them as active preferences. When the
user installs and grants the standalone `pi.prompt-enhancement` plugin, Electron
copies valid legacy values into that plugin's private settings once (see
`04-ux/12-prompt-enhancement.md`). The migration marker is also stored in the
plugin's private data directory; the host settings schema does not change.

New config domains (e.g. MCP servers) start as a namespace; they graduate to
tables only when they need relations or indexes.

#### Renderer sidebar preferences (D093)

Sidebar organization is non-authoritative presentation state. Main keeps an
atomic `sidebar-preferences.json` backup in the selected application data root;
renderer localStorage key `pi.desktop.sidebarPreferences` supplies first paint.
See [sidebar layout recovery](../../adr/sidebar-layout-recovery.md).

```ts
type SidebarPreferences = {
  sessionMeta: Record<string, {
    pinned?: boolean;
    archived?: boolean;
    manualTitle?: boolean;
    order?: number; // renderer-local manual order
  }>;
  projectMeta: Record<string, {
    pinned?: boolean;
    archived?: boolean;
    collapsed?: boolean;
    order?: number; // renderer-local manual order
  }>;
  projectSort: "recent" | "created" | "oldest" | "name" | "manual";
  sessionView: {
    sort: "recent" | "created" | "oldest" | "name" | "manual";
    archived: boolean;
  };
  openProjectPaths: string[];
};
```

- Project keys and retained paths use normalized full paths; session keys use
  durable session ids. Duplicate/slash-variant paths are discarded on load.
- `projectSort: "manual"` and `projectMeta[*].order` store renderer-local
  project presentation order. Dragging a project title or using ArrowUp
  and ArrowDown on that title writes contiguous order values for the visible normalized paths.
  Missing or invalid values fall back to stable path order; pinned and archived
  priority remains applied before manual order. Session `manual`/`order` remain
  compatibility fields and are not exposed by the sidebar.
- Restore the application backup before bootstrap persists the selected project.
  Without a backup, migrate a valid legacy cache, including an explicitly empty
  tab list. Only if neither copy is valid, recover registered projects from
  `projects.list`. Existing layouts never reopen intentionally closed tabs.
- Unreadable backups disable replacement instead of being overwritten by empty
  startup state. Failed catalog reads do not persist empty recovery results.
  Writes are limited to 2 MiB, flushed and atomically renamed through trusted
  Main-top-frame IPC. Storage relocation remaps internal paths and metadata keys,
  not external projects or labels. `manualTitle` survives recovery; generations
  reject old startup results and user changes outrank in-flight recovery.
  Rust remains authoritative for projects, groups, sessions and the workspace.
- The record never contains transcript content, tool arguments, provider
  configuration, or secrets. Clearing it changes presentation only.
- `openProjectPaths` retains sidebar tabs. The selected workspace remains
  host-owned `kv(app, currentProjectId)` and is restored through
  `workspace.get`; the renderer does not persist a competing active path.

### 4.2 projects — places work happens

Replaces the v1 `workspace` singleton. Feeds the Settings Project archive index
(D066/D133), sidebar group-by-project (benchmark §3.8), and future per-project
defaults.

```sql
CREATE TABLE projects (
  id             INTEGER PRIMARY KEY,
  path           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_opened_at INTEGER NOT NULL
);
```

- Rows are auto-upserted by path whenever a workspace is opened, a session is
  created with a project path, or an import references one.
- Project paths are trimmed, separators are normalized to `/`, and trailing
  separators are removed before the unique-path upsert. Imports therefore
  materialize one durable logical project directory per distinct path.
- `projects.list` is the Project archive index source of truth. Renderer
  preferences may hide an archived project from the default sidebar, but cannot
  remove or hide its durable Projects-index row.
- A project row is a logical index entry. Import never creates an operating
  system directory: historical paths may be missing, remote, or read-only.
- The *current* visible workspace is `kv(app, currentProjectId)` — no singleton
  table, no partial-unique flag. Retained tabs do not add more current-project
  fields.
- Project memory is host-owned in `kv(ns='projectMemory', key=<canonical path>)`
  rather than renderer preferences. It is independent for every project path,
  capped at 32 KiB, and is loaded by Electron main when a project session
  starts. Visual entries are normalized and rendered to plain `content` for
  the runtime; legacy plain-text values remain readable and are shown as one
  untitled entry when opened in the editor. The runtime labels it as
  user-provided context so it cannot become a replacement for safety, tool, or
  collaboration rules.
- Pinned memory follows a folder into a project group. A group is the identity a
  session reads its pinned memory through, so every folder that becomes a root of
  one — a legacy project being upgraded, a new group built around saved projects,
  or a stored group gaining a root — hands over the memory keyed by its own path
  in the same transaction that publishes the group. Existing group entries and
  their order are kept, the joining folders' entries are appended behind them,
  and content the group already holds is not appended again, so moving a root out
  and back does not duplicate it. A joining entry's id is unique inside the group:
  the derived `root-{position}-{id}` spelling is kept when it is free, and an
  occupied one gains the first free `-2`, `-3`… suffix, because a group keeps what
  a root handed over after that root leaves and the same position can be filled
  again. The path-scoped `projectMemory` record itself is left in place, which is
  what the legacy upgrade path has always done, so nothing here deletes or
  truncates user text. A merge that would push the group past the 32 KiB cap is
  refused whole instead of stored: no group record, no group memory, and no
  re-keyed learned memory is written, the folders keep their own path-scoped
  memory, and the caller gets `PROJECT_MEMORY_TOO_LARGE`
  ([08-error-codes](08-error-codes.md)) so the editor can explain it in the user's
  language. Nothing is truncated or dropped: the user shortens the memories that
  are joining and retries.
### 4.3 providers

Same role as v1; `headers_json` + `compatibility_json` collapse into one
extensible `config_json` (shape per [12-provider-config-schema](12-provider-config-schema.md)).

```sql
CREATE TABLE providers (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  vendor_key       TEXT NOT NULL DEFAULT 'custom',
  type             TEXT NOT NULL DEFAULT 'openai_compatible',
  protocol         TEXT NOT NULL DEFAULT 'openai_compatible',
  api_style        TEXT,
  auth_kind        TEXT NOT NULL DEFAULT 'api_key_and_base_url',
  base_url         TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  secret_ref       TEXT,
  default_model_id TEXT,
  config_json      TEXT NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  -- Owning plugin id for a row a plugin declared in `contributes.providers`
  -- (schema v17, ADR 0259). NULL is a user-owned row: the plugin refreshes its
  -- own fields on every load, while the user path may edit or delete only the
  -- rows it owns.
  owner_plugin_id  TEXT
);
CREATE INDEX idx_providers_owner ON providers(owner_plugin_id)
  WHERE owner_plugin_id IS NOT NULL;
```

### 4.4 models — catalog cache

Implements [13-model-catalog-and-selection](13-model-catalog-and-selection.md)
(v1's dead `provider_models` never did).

```sql
CREATE TABLE models (
  provider_id       TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id          TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  source            TEXT NOT NULL DEFAULT 'user',  -- bundled | discovered | user
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  context_window    INTEGER,
  max_output_tokens INTEGER,
  deprecated        INTEGER NOT NULL DEFAULT 0,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (provider_id, model_id)
) WITHOUT ROWID;
```

Refresh (spec 13 §6/§9) upserts `discovered` rows and **never overwrites
`source='user'`** rows. Recent-model MRU stays in `kv(cache)` — it is a
bounded display list, not relational data.

### 4.5 sessions

```sql
CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  provider_id TEXT,                            -- loose ref, see below
  model_id    TEXT,
  mode        TEXT NOT NULL DEFAULT 'agent',   -- plan | agent
  title_source TEXT NOT NULL DEFAULT 'legacy'  -- legacy | default | manual | generated
               CHECK (title_source IN ('legacy', 'default', 'manual', 'generated')),
  thinking_level TEXT NOT NULL DEFAULT 'off'
                CHECK (thinking_level IN ('off', 'minimal', 'low', 'medium',
                                          'high', 'xhigh', 'max', 'omit')),
  permission_mode TEXT NOT NULL DEFAULT 'inherit' -- D115: inherit follows settings
                CHECK (permission_mode IN ('inherit', 'ask', 'accept-edits', 'auto')),
  source      TEXT,                            -- import origin: claude-code | codex | opencode | pi
  deleted_at  INTEGER,                         -- plugin trash marker; null means active
  pinned      INTEGER NOT NULL DEFAULT 0,
  last_seq    INTEGER NOT NULL DEFAULT 0,      -- current message count / ordinal allocator
  -- Where the session came from (schema v44, ADR persisted-session-origin).
  -- `user` is the person opening a conversation; the other four name the
  -- creator the sidebar tags. Stored rather than derived because every derived
  -- source is prunable.
  origin      TEXT NOT NULL DEFAULT 'user'
              CHECK (origin IN ('user', 'agent', 'plugin', 'task', 'scheduled')),
  origin_session_id TEXT,                      -- the session that created this one
  origin_task_id    TEXT,                      -- the scheduled task of a run
  -- The delegate role this session acts in (schema v45, ADR
  -- session-create-model-and-role). A subagent definition handle, written only
  -- by Electron main when `SessionCreate({ agent })` names one; the runtime
  -- turns it into a prompt section on every turn. Null means no role.
  agent_name  TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_updated_id ON sessions(updated_at DESC, id DESC);
CREATE INDEX idx_sessions_project ON sessions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_sessions_deleted ON sessions(deleted_at) WHERE deleted_at IS NOT NULL;
```

Plugin imports add a host-owned origin sidecar. It is deliberately separate
from the core session identity and scopes every plugin read/write to the
`plugin_id` that created the row:

```sql
CREATE TABLE session_import_origins (
  plugin_id    TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  session_id   TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  source_label TEXT,
  origin_json  TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE(plugin_id, source_id, external_id)
);
CREATE INDEX idx_session_import_origins_plugin
  ON session_import_origins(plugin_id, source_id, created_at DESC);
```

- `provider_id`/`model_id` are **loose references** (no FK), like on `turns`:
  selection is `(providerId, modelId)` per spec 13 with custom ids always
  allowed, and built-in runtimes (e.g. `pi`) never exist in `providers`.
- `thinking_level` is the durable session selector. New and v2-migrated
  sessions default to `off`; capability resolution may clamp the effective
  request without rewriting the stored preference. Schema v19 adds `omit`
  (ADR 0295): send no thinking override. Existing rows keep their stored
  canonical values.

- `project_id` normalizes v1's free-text `project_path` (grouping, badges,
  hover-`+` new-session-in-project all become indexed lookups).
- `last_seq` is exposed as `SessionSummary.messageCount`. Appends allocate the
  next ordinal and full transcript rewrites reseat it to the current message
  count, so zero is the durable empty-session predicate.
- `title` is user-visible session metadata. The `session.rename` boundary trims
  and validates it to 1–80 Unicode code points before persisting it. A manual
  rename does not update `updated_at`, so changing a label cannot reorder
  recent activity; transcript rows, message count, and session state remain
  unchanged.
- `title_source` records `legacy`, `default`, `manual`, or `generated`. The
  v22→v23 migration leaves every pre-existing title as `legacy`; new session
  creation and manual rename write the corresponding source. `default` means
  "not chosen by the user and still replaceable": it covers a new session's
  placeholder and the deterministic first-prompt fallback, which host-core
  writes only while the stored title is still a recognized placeholder. A
  placeholder is recognized in every shipped locale, because the renderer
  writes its localized `chat.untitledTask` label when it creates a session;
  recognition trims the stored title and compares it case-insensitively. A
  v22 database records no provenance, so an untouched placeholder and a
  deliberate rename to that same text are indistinguishable; keeping
  pre-existing rows `legacy` protects the deliberate rename from
  automatic replacement. Only the future v22→v23 step behaves this way: rows a
  database already upgraded to v23 or later keep the source they recorded and
  are never reclassified. The standalone title plugin can read
  exact-title compare-and-set, so a manual rename wins a race.
- Import binds every non-empty normalized `projectPath` to `project_id`;
  path-less imports remain `NULL`. Re-importing a deterministic session id
  creates neither another session nor another project row.
- The schema `pinned` column is retained for project-index ordering and
  migration compatibility. D093 sidebar pin/archive/collapse state is the
  renderer preference overlay and does not require a schema migration. No
  `status` column: live running/waiting state is runtime truth, not durable
  truth; badge data comes from the latest `turns` row (§4.6) plus in-memory
  state.
- `source` + deterministic imported ids keep re-imports idempotent and let the
  UI badge imported sessions.
- `deleted_at` is a host timestamp used by the plugin `trash` operation. A
  trashed plugin session is hidden from normal session lists and plugin reads,
  but its transcript and origin remain until the owning plugin purges it. Core
  session deletion cascades the sidecar; purging also removes transcript files.
- `session_import_origins` stores the plugin/source/external idempotency key and
  the original `projectPath`, `modelId`, and `providerId` as history JSON. Those
  values never become active session bindings for plugin imports. A plugin may
  explicitly supply a host-created `projectId`; only that id becomes the active
  `project_id`, while the historical fields remain unchanged.
- `project_id` is also the tool-root authority for that session. Switching the
  visible workspace cannot redirect an in-flight or later tool call belonging
  to a different session.
- Forking a session copies its current active transcript into a new session
  row while retaining the exact `project_id`, provider/model, mode, thinking,
  and permission configuration. No parent/child column is stored: the result
  is an independent session, not a durable navigation tree.
- `mode` is the authoritative operating mode. `plan` and `goal` mean the same pi
  Agent is negotiating a contract of that kind; neither ever selects another
  runtime. A live `pending` row
  in `plan_approvals` projects `awaiting_approval`; `execution_state` values
  `queued`/`running` project post-approval execution. Otherwise a Plan or Goal
  session is `planning` when its
  Agent is active or ready. The row's `kind` is what tells the two apart, since
  the projected state is shared. Terminal approval rows are historical
  durable records, not renderer gates; reject, expiry, or pending interruption
  returns live planning to editable state. The renderer may retain the latest
  proposal/execution snapshot per session only for its current lifetime from
  live Host events; `plans.pending` rehydrates only pending rows.
- New sessions default to `agent`. Imported legacy `chat` values are normalized
  to `plan`; forked sessions copy the durable mode but never copy pending,
  queued, or running approval rows.
- A message-scoped fork copies only the canonical prefix through the selected
  message. Assistant Edit uses that child and records the original/edited
  response tails in the child's existing `message_revisions` store; the source
  transcript and source revisions are never rewritten.
- Forks copy existing referenced files from `scratch/<sourceId>/pasted/` to
  `scratch/<childId>/pasted/` and rewrite message/checkpoint paths before
  indexing. Source deletion cannot remove the child copies. Unreferenced files,
  later-message inputs outside a bounded fork, and other scratch outputs are
  excluded. Missing expired inputs stay missing; no cross-session read grant
  is added. Handled fork failures remove copied inputs and child transcripts.

### 4.6 turns — one row per agent run

The persistence half of [10-session-state-machine](10-session-state-machine.md)
(`turn_runs` in the old logical model), and the rollup point for usage/cost.

```sql
CREATE TABLE turns (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'running', -- running | completed | aborted | error
  provider_id   TEXT,                            -- snapshot at run time, no FK
  model_id      TEXT,                            -- snapshot at run time
  error_code    TEXT,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  usage_json    TEXT,                            -- full provider usage (cached breakdown, …)
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER
);
CREATE INDEX idx_turns_session ON turns(session_id, started_at DESC);
CREATE INDEX idx_turns_ended_at ON turns(ended_at DESC);
```

### 4.6a plan_approvals — immutable checkpoint and execution fields (schema v11)

The host writes each submitted Markdown snapshot to a new unique file under the
proposal kind's directory: `<workspaceRoot>/.pi/plan/` for a plan and
`<workspaceRoot>/.pi/goal/` for a goal. The existing `plan_approvals` row stores
the kind, the structured title/question, artifact metadata, and post-approval
execution descriptor. The file path is relative to the session workspace and
always has the form `.pi/<kind>/<unique-name>.md`. One table serves both kinds
(D198), so the single-pending-approval invariant, the execution queue, and every
index are shared rather than duplicated.

```sql
CREATE TABLE plan_approvals (
  request_id               TEXT PRIMARY KEY,
  session_id               TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id                  TEXT NOT NULL,
  tool_call_id             TEXT NOT NULL UNIQUE,
  kind                     TEXT NOT NULL DEFAULT 'plan'
                             CHECK (kind IN ('plan', 'goal')),
  plan_json                TEXT NOT NULL, -- exact submitted Markdown snapshot
  title                    TEXT NOT NULL DEFAULT '',
  question                 TEXT NOT NULL DEFAULT '',
  status                   TEXT NOT NULL CHECK (status IN (
    'pending', 'approved', 'changes_requested', 'rejected',
    'expired', 'interrupted'
  )),
  action                   TEXT CHECK (action IN ('approve', 'request_changes', 'reject')),
  target_permission_mode  TEXT CHECK (target_permission_mode IN ('ask', 'accept-edits', 'auto')),
  feedback                 TEXT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL,
  expires_at               INTEGER,
  resolved_at              INTEGER,
  error_code               TEXT,
  artifact_relative_path   TEXT,
  artifact_sha256          TEXT,
  artifact_size_bytes      INTEGER,
  version                  INTEGER NOT NULL DEFAULT 1,
  execution_id             TEXT UNIQUE,
  execution_state          TEXT CHECK (execution_state IN (
    'queued', 'running', 'completed', 'interrupted'
  ))
);
CREATE INDEX idx_plan_approvals_session
  ON plan_approvals(session_id, created_at DESC);
CREATE INDEX idx_plan_approvals_pending
  ON plan_approvals(status, created_at DESC);
CREATE UNIQUE INDEX idx_plan_approvals_one_pending_session
  ON plan_approvals(session_id) WHERE status = 'pending';
CREATE INDEX idx_plan_approvals_execution_queue
  ON plan_approvals(execution_state, created_at DESC)
  WHERE execution_state IN ('queued', 'running');
CREATE INDEX idx_plan_approvals_execution_id
  ON plan_approvals(execution_id) WHERE execution_id IS NOT NULL;
```

`plan_json` is the exact Markdown snapshot kept for the approval/execution
record; it is not a canonical wrapper. `title` and `question` are separate
structured fields. Each artifact file is immutable and unique, so a later
Plan/Goal turn creates a new complete snapshot/approval row and never replaces an
earlier file. Hash and byte size authenticate the file before approval, but the
approval UI may simply open the relative path.

Approval changes `status` to `approved`, sets `execution_id` and
`execution_state = 'queued'`, updates `sessions.mode` to `agent`, and stores
the explicit permission mode in one transaction. Reject/expiry leave the
session in its contract mode — Plan stays Plan and Goal stays Goal — and close
the active gate; a later prompt can create a new pending row. The new protocol
has no request-changes action; compatibility columns remain for older records.

At startup, before serving RPC, one transaction changes every `pending` row to
`interrupted` and every `queued` or `running` execution state to `interrupted`.
The associated running turn is aborted. There is no serialized process-epoch
column and no replay. A pending interruption leaves the session in its contract
mode, while an already-approved queued/running interruption leaves it Agent.
Renderer reload
within the same host can list the pending row and its original `expires_at`;
`plans.pending` returns no terminal rows, so rejected, expired, approved,
completed, and interrupted cards are not rehydrated.

Serves: mid-session model switches ("next turn only", spec 13 §4), the
per-message cost chip's session rollup (benchmark §3.2), failed/aborted badges
(§3.8), and retry lineage.

### 4.6b turn_queue — Host-owned turn queue (introduced in schema v15)

```sql
CREATE TABLE turn_queue (
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  principal        TEXT NOT NULL,
  idempotency_key  TEXT,
  input_hash       TEXT NOT NULL,
  content          TEXT NOT NULL,
  attachments_json TEXT,
  session_message_id TEXT,
  user_message_id TEXT,
  permission_mode  TEXT NOT NULL,
  position         INTEGER NOT NULL,
  priority         INTEGER,
  voice_origin_json TEXT,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_turn_queue_session ON turn_queue(session_id, position);
CREATE UNIQUE INDEX idx_turn_queue_idempotency
  ON turn_queue(session_id, principal, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
```

- One row per prompt admitted behind an active turn (D375 / ADR 0213). The
  headless Agent Host module is the only writer through `session.queuePush`,
  `session.queueList`, `session.queueRemove`, `session.queuePrioritize`, and
  `session.queueReorder`; the store never starts a turn.
- `position` is per session and only grows, so a removed entry never
  reorders the rest. `principal` plus `idempotency_key` make a retried push
  return the same row; a reused key with a different `input_hash` fails with
  `IDEMPOTENCY_CONFLICT`. A session holds at most eight entries.
- `priority` (schema v18, ADR 0265) is `NULL` until the entry is promoted with
  "send now"; a promotion writes `MAX(priority) + 1` inside the session, so
  promoted entries are delivered first in click order and the remaining entries
  keep their `position` order. `queueReorder` swaps two adjacent non-promoted
  `position` values and refuses a promoted entry.
- `user_message_id` and `voice_origin_json` (schema v20) retain the stable
  user-message identity and optional Live Voice operation provenance across
  restart. They are metadata only: queue recovery still does not replay work.
  `IDEMPOTENCY_CONFLICT`. A session holds at most eight entries.
- `attachments_json` keeps the prompt's attachment references; bytes stay in
  the session scratch or project root like any other prompt attachment.
- After a restart the module lists every entry, holds each session's queue
  until a controller attaches, and drains one entry after the active turn's
  terminal event. Deleting the session cascades to its entries.

**Session Todo checklist — schema v21**

```sql
CREATE TABLE session_todo (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0 AND position < 50),
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'completed', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('high', 'medium', 'low')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, position)
);
```

`sessions.todo_revision` and `sessions.todo_updated_at` retain ordering metadata
even when the checklist is empty. A host transaction updates those fields,
deletes the prior rows, and inserts the normalized replacement. The revision
advances for every successful write, including a clear. A unique partial
`in_progress` index enforces the single active item invariant at the database
boundary. Forks begin with revision zero and no rows; session deletion cascades
the rows.

The row content is bounded at 500 Unicode scalar values, contains no NUL, and
is trimmed before storage. TodoWrite is the only writer; renderer and sidecar
code access this state through host RPC.

### 4.6c session collaboration ledger — Host-owned delivery state (schema v16)

```sql
CREATE TABLE session_collaboration_links (
  session_id            TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  created_by_session_id TEXT NOT NULL,
  plugin_id             TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);

CREATE TABLE session_collaboration_messages (
  id                    TEXT PRIMARY KEY,
  plugin_id             TEXT NOT NULL,
  source_session_id     TEXT NOT NULL,
  source_title          TEXT NOT NULL,
  target_session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  target_title          TEXT NOT NULL,
  kind                  TEXT NOT NULL CHECK(kind IN ('task', 'message', 'completion')),
  content               TEXT NOT NULL,
  status                TEXT NOT NULL CHECK(status IN
    ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  notify_on_completion  INTEGER NOT NULL DEFAULT 0,
  turn_id               TEXT REFERENCES turns(id) ON DELETE SET NULL,
  reply_to_message_id   TEXT,
  idempotency_key       TEXT NOT NULL,
  remaining_hops        INTEGER NOT NULL,
  permission_ceiling    TEXT NOT NULL CHECK(permission_ceiling IN
    ('ask', 'accept-edits', 'auto')),
  result                TEXT,
  error                 TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE(plugin_id, source_session_id, idempotency_key)
);

CREATE UNIQUE INDEX idx_session_collaboration_turn
  ON session_collaboration_messages(turn_id) WHERE turn_id IS NOT NULL;
CREATE UNIQUE INDEX idx_session_collaboration_receipt
  ON session_collaboration_messages(reply_to_message_id)
  WHERE kind = 'completion';
```

- The ledger is the authoritative identity and lifecycle record for a
  plugin-mediated delivery. `source_session_id` and `target_session_id` are
  real durable Session IDs; titles are display snapshots only. `turn_id` is
  assigned when the target actually begins the delivery, not when a plugin
  creates the record.
  `source_session_id` deliberately has no foreign key, unlike
  `target_session_id`, which cascades, so a delivery record and its completion
  receipt outlive a deleted sender. Read projections therefore report such
  references with `available: false` instead of dropping the row.
- `reply_to_message_id` records what a row answers. It is set on a `completion`
  receipt (pointing at the delivery it reports), on a restart delivery
  (pointing at the delivery the fence interrupted), and on a `task`/`message`
  a turn sends back to the sender of the delivery that turn is executing. Only
  a `completion` row reads it as provenance for the completion-notice path; the
  third case is the reply itself, and it is what makes the settlement below
  skip the receipt.
- A callback is a `kind = 'completion'` row with
  `reply_to_message_id` pointing at a reporting delivery. The host settlement
  transaction creates at most one receipt per worker execution, requester,
  owner, permission ceiling and terminal status. `messageIds` lists the
  reporting deliveries from that execution; their individual rows retain their
  own results for `SessionResult`. Text equality is not an identity key:
  independent executions with equal text still report independently. Callback
  bodies contain a bounded result/error projection; the
  original target transcript remains the full source of truth. A delivery whose
  turn answered its sender as its last real work (see `reply_to_message_id`)
  writes no callback: the answer in the sender's inbox is the report. A reply
  the turn kept working after was progress, so the callback still arrives — a
  lost result is worse than a duplicate notice. A `failed`, `cancelled`, or
  `interrupted` delivery always writes one.
- The host snapshots the sender's effective permission ceiling and rejects a
  target whose current effective mode exceeds it. Autonomous chains decrement
  `remaining_hops`; completion rows cannot create another automatic callback.
- On startup, queued work that still has a `turn_queue` row remains held for
  the Agent Host controller. Buffered completion rows share that hold when a
  queued report wake exists for the same target, owner and ceiling. Host-linked
  `message` replies without completion notification or a mandate share this
  hold and pending-dispatch rescan; ordinary messages and tasks do not. Running
  work and other queued deliveries without a queue admission become
  `interrupted`; the startup fence never replays a turn without controller
  admission.
- Internal KV namespace `sessionReportBatch` holds a bounded target-only
  consumption snapshot keyed by primary delivery ID: serialized content,
  companion IDs and the carrying turn after acceptance. Original ledger bodies
  are not rewritten, so source-scoped result reads and idempotency comparisons
  never contain another reporter's body. Each actual send refreshes its snapshot;
  accepted steering claims only the frozen IDs. Cancelled/failed/settled orphan
  snapshots are cleaned up on lifecycle transitions and recovery. This is an
  additive KV extension, not a schema or Plugin SDK change.
- Collaboration provenance is stored in the transcript line's `meta` as
  `sessionMessage` and is projected to the UI as `UiMessage.sessionMessage`.
  Host validation prevents forged, stripped, edited, or regenerated
  collaboration input from becoming ordinary human input. This metadata is
  additive and does not require a column in `messages`.
- A delivery that a turn which was **already running** accepted as steering input
  (`send now`, ADR 0265) has no `turn_id` of its own. Since schema v46 it records
  the carrying turn in `host_turn_id`, is claimed `running` by
  `session.collaboration.steered` (a `completion` receipt settles to `completed`
  immediately), and is closed by that turn's settlement. Nothing else may claim
  it: the row leaves `queued` exactly once, so a drain can never deliver the same
  content twice (§4.19g).
### 4.19 bot sessions and the task mandate (schema v31, ADR bot-sessions-and-steward)

An employee is a durable session, so the identity is two nullable columns on
the row that already owns the conversation, and the authorization is three
columns on the delivery row that already owns the work. No new table: a bot
cannot diverge from its session, and a Mandate cannot diverge from the delivery
that carries it.

```sql
-- sessions
role             TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'bot')),
bot_profile_json TEXT,

-- session_collaboration_messages
mandate_json TEXT,
stage        TEXT CHECK (stage IS NULL OR stage IN (
               'person/answer', 'person/accept', 'blocked', 'failed',
               'queued', 'waiting', 'working')),
report_seq   INTEGER NOT NULL DEFAULT 0 CHECK (report_seq >= 0)
```

- `role` is the only bot discriminator. A value outside the two known roles
  fails closed on read; it is never normalized to `user`.
- `bot_profile_json` is the encoded bot profile (`name`, `avatar`, `duty`,
  nullable `homeHostId`, `permissionMode`, `mustAsk[]`, `observe`, and an optional
  `definition` naming the job it runs as). It is present exactly when
  `role = 'bot'`, is bounded, and `observe` is always written — an absent flag is
  not read as "auto-start". Since schema v42 no profile carries
  `definition = 'steward'`: the built-in dispatcher left the host in 1.7.0, and a
  session that used to hold it is an ordinary employee session (§4.19c).
- `mandate_json` is the encoded Mandate frozen when the person confirmed the
  task card. The host treats it as an opaque, bounded opaque value: it stores,
  scopes to its delivery, and returns it. Shape, bounds, and invariants are one
  shared codec, so the renderer, Electron main, the plugin gateway and a later
  cross-host protocol validate the same thing once. A pre-existing row has no
  Mandate, which means "delivered without a frozen authorization" and never
  "authorized without limits".
- `stage` is null until the work reports, then holds the derived stage of
  `10-session-state-machine.md` §6. It is written only by the transaction that
  settles a report, never by a client, and it never replaces the delivery
  `status`: status answers "did the turn finish", stage answers "who is
  holding this".
- `report_seq` is the monotonic per-delivery report counter. A report carrying
  a sequence not greater than the stored one is ignored, so a duplicated or
  out-of-order report cannot move a task backwards.
- Session deletion still cascades the ledger row, so a dismissed bot takes its
  task history with it; completion receipts outlive a deleted *sender* exactly
  as before, because `source_session_id` still has no foreign key.

**Schema v30 -> v31.** `migrate_v30_to_v31` runs as one ordered step in the
same transactional chain as every other structural change (§7) and stamps
`user_version = 31` only after the last `ALTER TABLE` succeeds; a failure rolls
the whole step back and leaves v30 authoritative, so the next open retries from
the same version. It is **not a destructive step** — every statement only adds a
defaulted column and no row is rewritten — so this build keeps no
`pi.sqlite.v30.bak` copy, exactly as §7 allows. Each column is still probed with
`pragma_table_info` first, so a file that already carries some of them (created
from the current DDL, or re-opened by a fixture that downgrades in place) is
completed instead of failing on a duplicate column.

Existing rows keep their exact meaning: every pre-existing session is an
ordinary conversation, and every pre-existing delivery is a plain delivery with
no Mandate, no stage, and `report_seq = 0`.

### 4.19a tasks — one piece of work an employee holds (schema v33, ADR bot-sessions-and-steward §7)

An employee session is a container and a profile; the work it does is a task,
and a task is a session of its own. The row below records what only this task
knows, so nothing about identity, delivery or permission is duplicated.

```sql
CREATE TABLE tasks (
  id                  TEXT PRIMARY KEY,
  employee_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  session_id          TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  title               TEXT NOT NULL,
  origin              TEXT NOT NULL CHECK (origin IN ('steward', 'direct')),
  project_id          INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  branch              TEXT,
  workspace_path      TEXT,          -- reserved for the worktree slice; unwritten
  stage               TEXT NOT NULL CHECK (stage IN (
                        'person/answer', 'person/accept', 'blocked', 'failed',
                        'queued', 'waiting', 'working')),
  delivery_id         TEXT,          -- the ledger delivery that authorizes it
  source_utterance    TEXT,
  created_at          INTEGER NOT NULL,
  archived_at         INTEGER
);
CREATE INDEX idx_tasks_employee ON tasks(employee_session_id, archived_at);
CREATE INDEX idx_tasks_delivery ON tasks(delivery_id) WHERE delivery_id IS NOT NULL;

-- sessions (v33)
role               TEXT NOT NULL DEFAULT 'user'
                   CHECK (role IN ('user', 'bot', 'task')),
owner_session_id   TEXT REFERENCES sessions(id) ON DELETE CASCADE,
archived_at        INTEGER
```

- `session_id` is `UNIQUE`: one session carries exactly one task. That is what
  makes "the task of this conversation" a lookup rather than a guess.
- `project_id` mirrors `sessions.project_id`, which is written first and read
  back: the runtime launches a turn in the session's workspace, so the task's
  repository has one source of truth and the two rows cannot disagree.
- `origin` is provenance only. `direct` is work the person typed into the
  employee's workbench — the only value any write path produces since 1.7.0.
  `steward` marks work a confirmed card dispatched before that: the value stays in
  the CHECK and on historical rows because `task.restart`, the relay chain, the
  completion card and `task_stage.rs` still read it, and rewriting the column
  would rewrite what those tasks were.
- `stage` uses the §4.19 vocabulary and is written by the host alone: the same
  transaction that accepts a ledger report (`session_collaboration.progress`)
  and the one that settles a turn (`settlement`) move a task bound to that
  delivery.
- `archived_at` is written together with `sessions.archived_at` in one
  transaction. A second archive keeps the first timestamp.
- `branch` is the card's `repo.ref`. `repo.origin` — a normalized git remote
  (`host/owner/name`), not a path — is never resolved into a project; mapping a
  remote origin to a local checkout belongs to the worktree slice.
- `workspace_path` exists for a later slice that gives a task an isolated
  worktree (ADR 0329); nothing writes it yet.

**Schema v32 -> v33.** The step is additive in what it stores but forces one
table rebuild, because SQLite cannot alter `sessions.role`'s `CHECK`. The
rebuild copies every column of `sessions`, drops and renames the copy, and
re-points every reference at the new table; the two new columns are then added
with `ALTER TABLE`, and the `tasks` table is created from one DDL shared with
the fresh schema.

Because dropping a table other tables reference makes SQLite run an implicit
`DELETE FROM`, the rebuild runs with constraint enforcement off
(`migrate_v32_to_v33` sets `PRAGMA foreign_keys = OFF` before its transaction —
inside one the pragma is a silent no-op). The step refuses to run if enforcement
is still on, rather than risk emptying every session-owned table.

Before committing it proves two things: the copy kept every session (the row
count is unchanged), and the rebuild added no dangling reference — the whole
file is counted with `pragma_foreign_key_check` before and after, and only an
increase fails the step. A real user database arrives with orphan rows from
older builds, and repairing them is a separate decision that needs the person's
authorization; a step that refused on any of them left the application unable
to start at all. A pre-existing session keeps its exact role and its NULL new
columns, and `tasks` starts empty.

### 4.19b tasks — the workspace a task works in (schema v34, ADR 0329 amendment 2026-11)

A task that touches a repository works in its own git worktree inside it
(`<top level>/.worktree/<short id>-<slug>`). The folder, branch, port block and
setup log stay in the `worktrees` table of ADR 0329; these columns hold what only
the task knows.

```sql
-- tasks (v34, added with ALTER TABLE)
workspace_status  TEXT NOT NULL DEFAULT 'none'
                  CHECK (workspace_status IN ('none', 'preparing', 'ready', 'failed')),
workspace_error   TEXT,            -- why the preparation failed, in words
base_ref          TEXT,            -- 'refs/remotes/origin/main' or 'refs/heads/main'
base_remote       INTEGER NOT NULL DEFAULT 0,   -- 1 when base_ref came from a fetch
delivery_mode     TEXT CHECK (delivery_mode IN ('pr', 'local', 'none')),
workspace_branch  TEXT             -- the branch the worktree was created on
```

- `workspace_status` is the host's: `none` (no repository, the task works in its
  session's own folder), `preparing`, `ready`, or `failed`. The first turn of a
  task is only sent when it is `ready`; a failure records `workspace_error` and
  can be retried in the same folder.
- `workspace_path` (v33) and `workspace_branch` are written when the workspace
  becomes `ready`. `branch` keeps its v33 meaning — the branch the task asked for
  (`repo.ref` on a card) — so the mismatch between asked and created is visible.
- `base_ref` and `base_remote` record where the branch really started: the
  project's fetched remote branch, or its local tip when there is no remote or the
  fetch failed.
- `delivery_mode` is `pr` for a project with a GitHub remote, `local` otherwise
  (ADR 0329's "merge into project"), and `none` without a project. Deciding is
  this schema; delivering is the completion card's job.
- Archiving removes the workspace when nothing is left in it and returns
  `workspace_status` to `none`; a removal that fails keeps the folder and leaves
  `failed` (the pending cleanup `cleanup_orphans` finishes). "Nothing left" counts
  only the task's own commits — not on `base_ref`, not on the delivery target —
  so a task branched from a remote that its local branch has not caught up with
  is not asked to discard the remote's commit. A count that cannot be read (the
  project's branch was renamed, the repository is damaged, git timed out) refuses
  the archive with `WORKSPACE_UNSAVED_UNKNOWN`; it is never read as zero, because
  that would delete commits that exist only on this machine.

**Schema v33 -> v34.** A pure `ALTER TABLE ... ADD COLUMN` step: no table is
rebuilt and no row is rewritten, so a long-lived file that carries historical
foreign-key violations upgrades exactly like a clean one. Each column is added
only when absent, which completes a step that stopped before its stamp instead of
failing on the second attempt; the fresh schema applies the same list
(`task_workspace_ddl`) so a new file and a migrated one have one shape. Every
pre-existing task reads as `workspace_status = 'none'` with NULL base and
delivery fields.

`tasks.delivery_status` and `tasks.delivery_updated_at` are **not columns**: they
are read from the ledger row `tasks.delivery_id` names, so the interruption the
startup fence writes (schema v35, ADR 0239 amendment) is visible on the task
without a second source of truth and without widening the `stage` check — the
stage vocabulary has no word for "the application stopped".

**Schema v34 -> v35.** One rebuilt table: the ledger's `kind` check gains `stage`
(ADR 0239 amendment 2026-11-13), and SQLite cannot alter a `CHECK`. The step
copies every column of `session_collaboration_messages`, compares the row count
before and after, and fails only when the file's `pragma_foreign_key_check`
count *increased*; historical orphans are carried across untouched, which is what
a real user file requires (a 525 MB v32 file carried 214 781 of them). It is
idempotent — a file whose table already accepts `stage` is stamped without a
rebuild — and no other table references this one, so the `DROP` cannot cascade.
The four indexes are recreated under their original names.

**Schema v36 -> v37.** Three additive columns on `tasks` (ADR
bot-sessions-and-steward, waiting channel): `waiting_json` (the requests the
task's session is blocked on, as structured entries), `blocker_json` (what a
stuck task reported, or the reason it stopped / the code it failed with) and
`stage_seq INTEGER NOT NULL DEFAULT 0` (how many times the stage has moved — the
notice key). Nothing is rebuilt and no row is rewritten, so the step runs on a
file that already carries historical foreign-key violations; a column that already
exists is completed rather than restarted, and `user_version` is stamped only
after the last statement.

**Schema v37 -> v38.** Four additive columns (ADR bot-sessions-and-steward, the
completion card): `tasks.accepted_at` (the person accepted the work — not an
archive), `tasks.result_json` (the employee's own `ready` report: summary, one
line per acceptance criterion, leftovers), `tasks.delivery_json` (the fixed merge
steps with their status and time, so a retry resumes instead of repeating an
irreversible push), and `task_card_drafts.batch_id` (the turn that proposed
several cards). No table is rebuilt and no row is rewritten; the step must also
run on a file that already carries historical foreign-key violations, completes a
column that already exists rather than restarting it, and stamps `user_version`
last.

**Schema v38 -> v39.** The employee lesson layer (ADR bot-sessions-and-steward,
"Employee experience and inspection"). `memory_entries` and `memory_tombstones`
are **rebuilt** with `'bot'` added to the `scope_kind` check (the key is the
employee's session id); every row is copied verbatim, the row counts and the
`memory_entries_fts` hit count are compared before and after, the external-content
index and its three triggers are recreated and rebuilt from the copied rows, and
the step refuses only *new* dangling references — the v32→v33 lesson, again. On
`tasks`, two additive columns: `experience_json` (the extraction state of one
archived task: `pending`, `running`, `done`, `skipped:disabled`,
`failed:<code>`, `exhausted`, plus the entry ids it wrote) and
`stage_changed_at` (when the current stage was written; the hourly inspection
measures a wait from it, and a historic row leaves it NULL, which reads as
"unknown" and is never reported).

### 4.19c schema v42 — the built-in Super Agent layer leaves the profile

The dispatcher the host used to create for itself stored
`bot_profile_json.definition = 'steward'`. From 1.7.0 that value names nothing:
the layer is gone and the delegate catalog does not have the job.

**Schema v41 -> v42** is one `UPDATE` over one table:

```sql
UPDATE sessions
   SET bot_profile_json = json_remove(bot_profile_json, '$.definition')
 WHERE role = 'bot'
   AND bot_profile_json IS NOT NULL
   AND json_valid(bot_profile_json)
   AND json_extract(bot_profile_json, '$.definition') = 'steward';
```

- **Only the definition is cleared.** `name`, `duty`, `role`, `permissionMode`,
  `observe` and `mustAsk` — every setting the person chose — stay exactly as they
  were, and the session is never deleted, archived or renamed: its transcript and
  its memory are still theirs, and it reads as an ordinary employee session.
  `json_remove` drops the key rather than storing `null`, because an absent
  definition is what "no job" already means and a second spelling of it would have
  to be special-cased by every reader.
- **No table is rebuilt.** A file that carries historical dangling references
  upgrades exactly like a clean one, so the step counts
  `pragma_foreign_key_check` before and after with enforcement on and refuses only
  *new* violations. Rewriting a JSON column cannot add one.
- **Idempotent.** After the first run no row matches, and `user_version = 42` is
  stamped last, so a launch that stopped mid-step is completed rather than
  restarted. A v42 file cannot be opened by an older build, as with every schema
  bump.
- **`task_card_drafts` stays.** Its v32 / v38 / v40 steps remain on the migration
  chain and the table is simply not written any more: dropping a table with a
  history of foreign keys buys nothing and would cost a rebuild. Historical
  `tasks.origin = 'steward'` rows and their `mandate_json` are likewise left
  untouched (§4.19a).

### 4.19d tasks — the plugin that created a task (schema v43)

`tasks.plugin_id` names the plugin whose `tasks.manage` call created the task.
It is one nullable column, added with `ALTER TABLE`, and it changes nothing
else about the table:

```sql
-- tasks (v43, added with ALTER TABLE)
plugin_id TEXT        -- NULL: a person or the employee started this task
CREATE INDEX idx_tasks_plugin
  ON tasks(plugin_id) WHERE plugin_id IS NOT NULL;
```

- **`origin` keeps its two values.** An earlier draft widened the check with
  `'plugin'`; that is void. `origin` records which workbench path dispatched the
  task (`steward` for the pre-1.7.0 confirmed card, `direct` for the surface a
  person uses), and a plugin-initiated task arrives through that same direct
  path. The plugin is provenance of a different kind, so it is recorded beside
  the origin rather than as a third value — which would need a rebuild, would
  rewrite historical rows, and would duplicate what `plugin_id` already says.
- The column is a **label, not an owner**. Deleting the plugin does not delete
  the task, its session, or its transcript: the work is the employee's, and a
  plugin that is gone only means `tasks.manage` can no longer reach it. An
  uninstall clears `plugin_id` (`UPDATE tasks SET plugin_id = NULL WHERE
  plugin_id = ?`), which is what "this plugin may no longer drive this task"
  already means.
- The effective permission mode is not stored here: it lives on the session like
  every other mode, and `tasks.manage` only bounds what the plugin may request
  (§4.19a, `min(declared, the employee's own mode)`). A second copy would be a
  second source of truth for something the session already answers.

### 4.19e plugin_webhook_events + plugin_schedules + plugin_tcp_usage (schema v43)

Three tables hold durable host capability state and are created by the same DDL
on fresh and upgraded files. B2 writes webhook events; other capabilities own
their corresponding writers.

```sql
-- One accepted inbound webhook request (`inbound.webhook`). The host owns the
-- listening socket, the path, and the per-webhook token; what it keeps here is
-- the delivery, so a request accepted just before a restart is still owed to
-- the plugin instead of being silently lost. The body itself is never stored:
-- `body_ref` names where the accepted copy lives, and the token lives in the
-- secret store.
CREATE TABLE plugin_webhook_events (
  id           TEXT PRIMARY KEY,
  plugin_id    TEXT NOT NULL,
  webhook_id   TEXT NOT NULL,
  source_ip    TEXT,
  body_ref     TEXT,
  received_at  INTEGER,
  delivered_at INTEGER
);
CREATE INDEX idx_plugin_webhook_events_delivery
  ON plugin_webhook_events(plugin_id, webhook_id, delivered_at);

-- One plugin-owned timer (`scheduler`). Independent of scheduled_tasks: this
-- calls a plugin function, spends no model tokens, and needs no prompt. The row
-- keeps what the host knows from the last attempt, not the declaration itself —
-- `every` / `cron` / `runWhen` stay in the manifest.
CREATE TABLE plugin_schedules (
  plugin_id   TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  last_run_at INTEGER,
  last_ok     INTEGER,
  attempts    INTEGER,
  paused      INTEGER DEFAULT 0,
  PRIMARY KEY (plugin_id, schedule_id)
);

-- Host-mediated TCP (`net.tcp`), totalled per peer per day. The plugin never
-- holds a socket of its own, so this is the only record of what its traffic
-- cost.
CREATE TABLE plugin_tcp_usage (
  plugin_id TEXT NOT NULL,
  host      TEXT NOT NULL,
  port      INTEGER NOT NULL,
  bytes_in  INTEGER,
  bytes_out INTEGER,
  day       TEXT NOT NULL,
  PRIMARY KEY (plugin_id, host, port, day)
);
```

- `plugin_webhook_events` stores one metadata row per accepted request, never
  the body or token. `body_ref` is the filename of a private JSON sidecar under
  `<dataDir>/plugin-webhooks/<pluginId>/`; it contains the method, sanitized
  headers and UTF-8 body. Directories are mode 0700 and files mode 0600 where
  supported. The host marks `delivered_at` only after the plugin finishes.
  Cleanup removes files before rows; startup removes unreferenced generated
  sidecars. `source_ip` stores the peer address. The token is in the secret
  store (§4.12); the delivery index is `(plugin_id, webhook_id, delivered_at)`.
  A non-secret `receivers.json` records previously declared receiver IDs so
  uninstall and interrupted-uninstall recovery can remove their stored tokens.
- `plugin_schedules` keeps attempt state, not the declaration: `every` / `cron` /
  `runWhen` stay in the manifest, the source of truth, and three facts live here
  — `last_run_at`, `last_ok` (the last attempt succeeded), and `attempts` (the
  current consecutive-failure count). `paused` (default `0`) is the host's brake:
  once a timer has failed too often it is paused rather than deleted, so the
  state survives a restart and the Plugins page can offer to resume it. A row
  whose schedule is no longer declared is deleted when the plugin loads, so an
  uninstalled timer cannot fire.
  `last_run_at` is the start of an actual attempt; `last_ok` is null before
  its result is recorded, including after an interrupted attempt. Disabling a
  plugin keeps its rows; uninstall removes them, and boot reconciles orphans
  against the installed registry under the host lock.
- `plugin_tcp_usage` is a **daily counter, not an event log**: one row per
  `(plugin_id, host, port, day)`, with `bytes_in` / `bytes_out` accumulated by an
  upsert on that primary key. It records byte totals and nothing else — no
  per-connection row, no payload, and no refusal reason. `day` is the local
  calendar day (`YYYY-MM-DD`) used by the
  usage view. TCP retention pruning is not yet implemented; it is a follow-up
  alongside the other usage families (§8).
- None of the three references `sessions` or `tasks`: a webhook delivery, a
  timer, and a dialed connection belong to a plugin, and a plugin is not a row in
  this database (it is a directory under the plugin root). `plugin_id` is a label
  with the same lifecycle as `providers.owner_plugin_id` (§4.3). TCP usage rows
  are deleted on uninstall. Boot-time orphan reconciliation for TCP is deferred
  until the plugin registry reports a trustworthy successful load; an empty or
  unreadable registry must never be treated as proof that plugins were removed.

### 4.19f sessions — the delegate role (schema v45, ADR session-create-model-and-role)

One nullable column, added with `ALTER TABLE` in its own step and stamped only
once the column exists, so the migration is additive and idempotent:

```sql
ALTER TABLE sessions ADD COLUMN agent_name TEXT;
```

- It stores a subagent definition handle, and only Electron main writes it: the
  built-in `SessionCreate` tool records the role it asked for, and the renderer's
  IPC handler drops the key the way it drops the origin columns.
- There is no backfill. The role was never recorded before this version, and
  deriving one from a task's employee or a plugin's parent would claim a session
  acts in a role nobody chose for it.
- It is read, never edited. A definition that is later deleted or switched off
  leaves the handle in place; the runtime stops adding the prompt section and the
  sidebar tooltip keeps naming the role.
- `session.fork` does not copy it: a branch is the person's own conversation, the
  same rule the origin follows.

### 4.19g session_collaboration_messages — the turn that carried a steered delivery (schema v46)

`send now` folds a queued delivery into the turn that is already running (ADR
0265). That turn is the delivery's turn, but it is not the delivery's own turn:
`turn_id` references a turn the delivery started and is unique, so a carried
delivery needs its own column.

```sql
ALTER TABLE session_collaboration_messages ADD COLUMN host_turn_id TEXT;
CREATE INDEX idx_session_collaboration_host_turn
  ON session_collaboration_messages(host_turn_id) WHERE host_turn_id IS NOT NULL;
```

- `host_turn_id` is written by `session.collaboration.steered` for an active
  carrying turn, or by `session.beginTurn` when a completion wake atomically
  claims its bounded buffer. It is never set together with `turn_id`; several
  deliveries can share one carrying turn. Batched companion receipts stay
  `running` until that turn settles; their original worker outcomes are kept on
  the deliveries they report. Cancelling a running carried delivery returns its
  actual `host_turn_id` for interruption; cancelling several rows on that turn
  returns the turn once. Main retains its exact-active-turn cancellation guard.
- A `completion` receipt needs no later settlement — it reports a result and
  never triggers a receipt of its own — so the claim closes it immediately as
  `completed`. Every other kind becomes `running` and closes when the carrying
  turn settles: `settle_turn` now closes the row that owns the turn and every
  row that turn carried, and writes their callbacks in the same transaction.
- Provenance follows the carrying turn, not the row's status. The runtime writes
  the steering row only at its next boundary — minutes later in practice — so
  "claimed first, appended second" is the normal order and the row may already
  be `completed` (a receipt the claim settled) when `session.appendMessage`
  validates it. `prepare_append` therefore accepts a row whose `host_turn_id` is
  this turn in any status, or a row that is still `queued`; the target session,
  the body, and the no-attachment rule are the same as a delivery's own turn. A
  rejected provenance is a lost transcript line, because the outbox drops a
  poisoned write instead of retrying it forever.
- **A claim that fails is recorded as a failure, not left `queued`.** The claim
  is a separate host call made after the runtime accepted the input, so it can
  fail on its own (host restarting, transport error). Such a row is written
  `failed` with `STEERED_CLAIM_FAILED` in `error`, because a row left `queued` is
  exactly what the next drain delivers a second time. Limits: the work did run,
  yet a `task`/`message` delivery then reports a failure receipt to its sender;
  the write only touches a row that is still `queued`, so it never overwrites a
  claim or a settlement that won the race.
- `recover` needs no extra rule: a carried row is `running`, and the startup
  fence already marks every `running` row `interrupted`.
- There is no backfill. Before v46 a steered delivery was never recorded, and
  the startup fence marks those rows `interrupted`, so guessing which of them
  were steered would claim work nobody can verify.
- **Schema v45 -> v46.** One additive nullable column plus one partial index, in
  its own transactional step that stamps `user_version = 46` last. No row is
  rewritten, so the step is idempotent and non-destructive.

### 4.19h bot_items, bot_item_links, bot_item_events, bot_item_questions — the item ledger (schema v47)

A bot's promise used to be a sentence in a transcript, and the transcript is
exactly what compaction removes. An item is that promise as a row: one
deliverable or one decision the bot owes its owner.

```sql
CREATE TABLE bot_items (
  id                TEXT PRIMARY KEY,
  bot_session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  number            INTEGER NOT NULL,
  origin_session_id TEXT,
  title             TEXT NOT NULL,
  description       TEXT,
  done_means        TEXT,
  status            TEXT NOT NULL,          -- planned|working|waiting|needs_you|done|canceled
  waiting_note      TEXT,
  close_note        TEXT,
  version           INTEGER NOT NULL,       -- every write sends the one it read
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  last_activity_at  INTEGER NOT NULL,
  closed_at         INTEGER,
  UNIQUE (bot_session_id, number)
);

CREATE TABLE bot_item_links (
  item_id     TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,                -- task|pr|url
  reference   TEXT NOT NULL,
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (item_id, kind, reference)
);

CREATE TABLE bot_item_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,                 -- created|status|comment|answer|link|task_stage|closed|closed_forced
  actor      TEXT NOT NULL,                 -- bot|person|host
  data_json  TEXT NOT NULL,
  mail       TEXT,                          -- owed|sent, or NULL: nothing to deliver
  dedupe_key TEXT UNIQUE,                   -- a fact that may be reported twice
  created_at INTEGER NOT NULL
);

CREATE TABLE bot_item_questions (
  id             TEXT PRIMARY KEY,
  item_id        TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
  ask            TEXT NOT NULL,
  options_json   TEXT NOT NULL,
  recommended    INTEGER,
  opened_at      INTEGER NOT NULL,
  answered_at    INTEGER,
  answer         TEXT,
  superseded_at  INTEGER
);

ALTER TABLE tasks ADD COLUMN item_id TEXT;
ALTER TABLE tasks ADD COLUMN worker_definition TEXT;
CREATE INDEX idx_tasks_item ON tasks(item_id) WHERE item_id IS NOT NULL;
```

- `number` is allocated per bot at insert and never reused; `version` starts at
  one and is bumped by every write, which is what `botItems.set` and
  `botItems.close` compare against.
- `mail` is the outbox: the host writes the event and marks it `owed` **in the
  same transaction as the fact**, so nothing can be lost between "the answer was
  stored" and "the bot was told". Main drains it, starts the turn, and then marks
  those ids `sent`. Delivery is at least once: a crash between the turn and the
  flag composes the same rows again, under the same `item-mail:<newest id>` key,
  which stops the Agent Host opening a second turn for them.
- `dedupe_key` is what makes a repeated fact one event: a worker stage is keyed
  `task-stage:<taskId>:<stageSeq>`, so the same stage written twice — by the
  move and by the startup recovery — is one row.
- A question is settled, never deleted: `answered_at` and `answer` keep what the
  person said, and `superseded_at` marks the ones a new set of asks replaced.
  The card shows the words the person chose rather than an option index, because
  the options may have been re-worded since.
- `tasks.item_id` is the worker's link to the item it serves, and the close guard
  reads it: an item with an unarchived task under it does not close. It is
  deliberately **not** a foreign key with `ON DELETE CASCADE` — an item's history
  outlives a deleted task row, and the link table carries the title the timeline
  shows.
- `tasks.worker_definition` is the role a dispatched worker plays; the session
  launch resolves it against the role catalog, and a name that no longer exists
  falls back to the bot's own definition rather than failing the turn.
- **Schema v46 -> v47.** Four new tables, two additive nullable columns on
  `tasks`, and one partial index. Nothing is rewritten and nothing is dropped, so
  the step is idempotent and non-destructive. A database that only ever opens at
  v47 gets the same DDL on the fresh path, so the two paths cannot drift.
- A question also writes a `notifications` row of kind `prompt.ask` with
  `request_id = "item-question:<questionId>"`, inside the same transaction. The
  inbox already knows how to show and settle that kind, so the ledger adds no
  notification kind and no CHECK-constraint rebuild; the prefix is what tells an
  item's question apart from any other ask.

### 4.19i bot_waits — the promises a bot made to come back (schema v48)

One row per wait, and the two origin columns that let a settlement decide silence:

```sql
CREATE TABLE bot_waits (
  id                  TEXT PRIMARY KEY,
  bot_session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  item_id             TEXT REFERENCES bot_items(id) ON DELETE SET NULL,
  title               TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  prompt              TEXT NOT NULL CHECK (length(prompt) BETWEEN 1 AND 2000),
  on_json             TEXT,          -- the event filter; NULL for a plain deadline
  by_at               INTEGER,       -- the deadline in ms
  expires_at          INTEGER NOT NULL,  -- by_at, or creation plus seven days
  status              TEXT NOT NULL CHECK (status IN ('armed','fired','cancelled')),
  fired_reason_json   TEXT,          -- {kind:'event'|'deadline'|'expired', at, event?}
  mail                TEXT CHECK (mail IN ('owed','sent')),
  created_turn_origin TEXT CHECK (created_turn_origin IN ('owner','host')),
  created_at          INTEGER NOT NULL,
  fired_at            INTEGER,
  cancelled_at        INTEGER,
  CHECK (on_json IS NOT NULL OR by_at IS NOT NULL)
);
CREATE INDEX idx_bot_waits_armed ON bot_waits(expires_at) WHERE status = 'armed';
CREATE INDEX idx_bot_waits_owed  ON bot_waits(bot_session_id) WHERE mail = 'owed';
```

- `status` has no fourth value and no way back: `fire` and `cancel` are conditional
  `UPDATE`s on `status = 'armed'`, so the row decides whether a firing happened and
  a second caller changes nothing.
- `mail` is the same owed/sent outbox `bot_item_events` uses, so a wake-up survives
  a crash between firing and delivery. `item_id` is `ON DELETE SET NULL`: dismissing
  an item never strands a wait nobody can find.
- `on_json` and `by_at` cannot both be absent; the first shape of `on_json` is
  `{"taskStage": {"taskId": …, "stages": […]}}` (ADR bot-home-items-waits §8).
- **`turns.origin` and `turn_queue.origin`** are the other half of v48: the column
  the quiet rule and the dispatch read (`turn_quiet::effective_quiet_in`,
  `bot_items::start_worker::running_turn_origin`). Nullable, with
  `CHECK (origin IN ('owner','host'))`, and carried into the queue row so a restored
  turn keeps the answer it was enqueued with.
- **Schema v47 -> v48.** One new table, two partial indexes and two additive
  nullable columns. Nothing is rewritten and nothing is dropped, so the step is
  idempotent; a database that only ever opens at v48 gets the same DDL on the fresh
  path, so the two paths cannot drift.

### 4.7 messages — transcript index

The transcript itself is the per-session JSONL file (§2.1); this table is its
derived index: one row per message carrying ordering, promoted filter columns,
and the extracted plain text that feeds FTS. Tool calls are rows in the
stream (as today) with `text = NULL`.

```sql
CREATE TABLE messages (
  mid          INTEGER PRIMARY KEY,             -- stable rowid: FTS anchor, VACUUM-safe
  id           TEXT NOT NULL UNIQUE,            -- caller-facing uuid (optimistic UI); colliding provider toolCallIds remap to {sessionId}:{id} (D444)
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id      TEXT REFERENCES turns(id) ON DELETE SET NULL,
  seq          INTEGER NOT NULL,                -- per-session ordinal
  role         TEXT NOT NULL,                   -- user | assistant | tool | system
  tool_name    TEXT,                            -- promoted for tool rows (filters, audit joins)
  is_error     INTEGER NOT NULL DEFAULT 0,
  text         TEXT,                            -- extracted plain text (search/preview); NULL for tool rows
  created_at   INTEGER NOT NULL,
  UNIQUE (session_id, seq)
);
```

**Block vocabulary** (open set — new types need no migration; stored in the
transcript file's `blocks` array):

```ts
type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; callId: string; name: string; args: unknown;
      status: "ok" | "error" | "denied"; result?: unknown;
      completedAt?: string; durationMs?: number;
      toolUsage?: ToolTokenUsage }
  | { type: "attachment"; kind: "image" | "file" | "session"; name: string;
      ref: string /* attachments/<sha256>, absolute path, or session id */;
      mimeType?: string; size?: number;
      text?: string /* bounded referenced-conversation excerpt */ }
  | { type: "hostedSearch"; status: "searching" | "completed" | "failed";
      rounds: Array<{ id: string;
        status: "searching" | "completed" | "failed";
        kind?: "search" | "openPage" | "findInPage";
        query?: string; url?: string;
        sources: Array<{ url: string; title?: string }> }>;
      replay?: Array<{ type: "hostedSearch"; phase: string;
        blockId?: string; name?: string; input?: unknown;
        status?: string; isError?: boolean; wire?: unknown }> };
```

- Tool results are stored **post-truncation** (16-tool-result-limits); full
  raw output is not a storage concern.
- A user attachment block stores only kind, display name, MIME/size metadata,
  and a ref. Image bytes are content-addressed under `attachments/` before the
  turn is dispatched; transient base64 used to build a pi-ai
  image block never enters the transcript, database, or renderer message.
  Non-vision and oversized-image turns retain a safe scratch/project `@path`
  fallback for the model. Replayed content-store images use
  `scratch/<sessionId>/replayed/` when a path fallback is required. Images
  above the inline bound are hashed and copied with streaming file operations;
  startup and history hydration must not load the whole image into memory.
- A `kind: "session"` block is a conversation reference: it stores the session
  id it names, the display title, and the bounded excerpt quoted to the model,
  so a later turn reads the same reference instead of re-reading the referenced
  conversation. The excerpt bound, the same-project rule, and the
  `<session_reference>` prompt block belong to the reference contract
  (`04-ux/08-component-spec.md` §20B); the host stores exactly what it is given
  and never reads the referenced session to build one.
- Assistant thinking is stored only in `thinking` blocks inside the file. The
  derived `text` column contains final answer text, so transcript search and
  answer previews do not expose or mix reasoning.
- Per-response usage/model metadata rides in the file line's `meta` object;
  `turns` holds the summable rollup — no `json_each` at query time. Optional
  response stream duration and estimated tool token footprints are preserved
  with the message metadata so the context inspector survives reload.
- Ordering: `seq` is allocated O(1) inside the index transaction via
  `UPDATE sessions SET last_seq = last_seq + 1 … RETURNING last_seq`; the
  file's line order is the same ordering. `UNIQUE(session_id, seq)` doubles
  as the covering index for index scans; transcript *content* loads from the
  file, not this table.
- The index is derived state: losing a row (crash between file append and
  index commit) degrades search for that message until the next full rewrite,
  but never loses content.
- `mid` (explicit INTEGER PRIMARY KEY) pins rowids across `VACUUM`, which the
  FTS external-content mapping depends on; `id` stays the wire-format uuid.

### 4.7a Subagent attribution (D201, ADR 0062)

Rows a subagent produced are stored in the same transcript file and the same
index as the parent's; what marks them is two fields in the file line's `meta`
object, written by host-core when the sidecar sends them:

```ts
meta.parentToolCallId?: string  // the `Task` call that spawned the delegate
meta.agentName?: string         // the definition name, e.g. "code-reviewer"
```

No column, no table, no migration: attribution is metadata about a message, and
promoting it would buy a query nobody makes.

Both fields survive reload, which is what makes a restored session nest exactly
like a live one (`04-ux/08-component-spec.md` §9.9). Two consumers read them:

- The renderer groups attributed rows under their `Task` row and renders them
  one level in; the turn stream and the minimap never see them.
- The session runtime **excludes** attributed rows when it rebuilds model
  context on restore. The parent only ever saw the delegate's report, which is
  the `Task` tool result and is stored as such; replaying the delegate's own
  rows would both misrepresent the conversation and reintroduce the context cost
  delegation exists to avoid.

Retention and deletion treat them as ordinary rows: a deleted session takes its
delegate rows with it, and regenerate archives them with the branch they belong
to.

### 4.8 messages_fts — full-text search

The legacy `search.query` message search uses a trigram tokenizer for CJK and
substring matches; queries shorter than 3 chars fall back to `LIKE` on
`messages.text`. The desktop session search below reuses this index with a
Unicode-aware literal verification step.

Desktop session discovery (`search.sessions`) counts every matching indexed
user/assistant message before paginating by session. It excludes sessions with
`deleted_at` set and treats title/project matches separately from body counts.
FTS queries are quoted literals and all candidates are verified with a
host-owned Unicode lowercase literal predicate. Short queries and non-ASCII
case mappings use that predicate directly, preserving title search behavior
and keeping message retrieval consistent with renderer highlighting. `%`, `_`, quotes, and
backslashes are literal text. Snippets surround the match, including short CJK
queries, rather than always taking the start of the message. Context navigation
resolves stable IDs against physical JSONL positions, and displays canonical
JSONL text without modifying SQLite or the live transcript cache. See
[ADR session-content-search](../../adr/session-content-search.md).

```sql
CREATE VIRTUAL TABLE messages_fts USING fts5(
  text,
  content='messages', content_rowid='mid',
  tokenize='trigram'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages WHEN new.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(rowid, text) VALUES (new.mid, new.text); END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages WHEN old.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(messages_fts, rowid, text)
        VALUES ('delete', old.mid, old.text); END;
CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text)
      SELECT 'delete', old.mid, old.text WHERE old.text IS NOT NULL;
    INSERT INTO messages_fts(rowid, text)
      SELECT new.mid, new.text WHERE new.text IS NOT NULL;
  END;
```

Session titles are searched with a plain scan (sessions number in the
hundreds; no second FTS table). Index maintenance uses triggers rather than
application code so that **cascade deletes** (session → messages) clean the
index too; this is why `trusted_schema = ON` is part of the bootstrap. DDL
validated end-to-end (insert/update/delete/cascade + CJK trigram match) with
`sqlite3` 3.43+.

### 4.9 message_revisions — regenerate history index

Archives discarded regenerate branches so users can page previous variants
without stacking them in the live transcript (D105/D109). One row is one
linear branch rooted at a user turn; the branch **payload** lives in the
append-only `sessions/<id>.revisions.jsonl` (§2.1), keyed by
`(rootUserId, revisionIndex)`. A branch that is still live stores a reference
(`revision_live`) instead of a second copy of a transcript suffix the session
already has; see §2.1.

```sql
CREATE TABLE message_revisions (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  root_user_id    TEXT NOT NULL,            -- wire id of the root user message
  revision_index  INTEGER NOT NULL,         -- 1-based per (session, root)
  is_active       INTEGER NOT NULL DEFAULT 0,
  message_count   INTEGER NOT NULL DEFAULT 0, -- pager label, no payload parse
  created_at      INTEGER NOT NULL,
  UNIQUE (session_id, root_user_id, revision_index)
);
CREATE INDEX idx_message_revisions_root
  ON message_revisions(session_id, root_user_id, revision_index);
```

- Live transcript remains the active branch only (transcript file + index).
- Switching a pager entry reads the branch from the revisions file, rewrites
  the live transcript file, rebuilds index rows, and flips `is_active` —
  the revisions file itself is never rewritten.
- Cascade on `session_id` clears index rows; file deletion rides on session
  deletion.
- `root_user_id` is the stable regenerate-family key. Live rewritten user
  prompts may carry a new message `id`, but `meta.revisionRootId` keeps
  pointing at the original family so later regenerates append to one set.
- Root user `meta` also stores `revisionCount` / `activeRevision` for the
  transcript pager; those fields are presentation metadata, not a second source
  of truth for branch payloads.
- The branch that finished a turn is archived by `session.saveActiveRevision`,
  which reads the transcript, appends the revision line, and stamps the root's
  pager metadata inside one host call. The stamp rewrites only the root's own
  transcript line, and the file is re-read at write time, so an assistant or
  tool line appended by the persistence outbox in the meantime survives. A
  whole-transcript rewrite from a snapshot taken outside the host lock would
  delete it (ADR 0060).
- A branch keeps growing after its archive: later prompts append to it and an
  error-ended turn never reaches `agent_end`. So every operation that discards
  the live branch first writes it back over the revision it belongs to (D307):
  `session.activateRevision` re-archives the live branch of the family from
  the durable transcript before the switch, `session.truncateFrom` archives the
  discarded tail on regenerate/retry (refreshing the stamped variant, or
  minting an inactive one), and `session.saveActiveRevision` refreshes an
  already-archived index instead of skipping it. The refresh is one more line
  in the append-only file (last record for `(rootUserId, revisionIndex)` wins)
  plus a `message_count` update. The variant named by the live root's
  `activeRevision` stamp is the one refreshed; a stamped variant with no index
  row yet (its turn failed before archive) is stored as its own new variant,
  never over a previous one.


### 4.10 artifacts — files a session produced

Backs the Artifacts surface (benchmark §3.7). v1 planned to derive this from
`audit_log`, but audit payloads never recorded file paths; an explicit
projection is precise, indexed, and survives audit pruning.

```sql
CREATE TABLE artifacts (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,               -- absolute, workspace-resolved
  op         TEXT NOT NULL,               -- write | edit | delete
  turn_id    TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
) WITHOUT ROWID;
CREATE INDEX idx_artifacts_time ON artifacts(updated_at DESC);
```

Upserted by host-core in the same transaction as the `tool_execute` audit row
whenever Write/Edit (or a plugin tool declaring file effects) succeeds —
repeat edits update `op`/`updated_at`, keeping one row per file per session.
Writes into the session scratch directory (D114) are excluded: artifacts list
workspace deliverables only.

### 4.11 scheduled_tasks + task_runs — automations

Moves scheduled tasks out of Electron's `scheduled-tasks.json` (D002 fix) and
adds the run-history the Automations page needs (定时任务 / 运行记录 tabs).

```sql
CREATE TABLE scheduled_tasks (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  cadence     TEXT NOT NULL DEFAULT 'manual',  -- manual | hourly | interval | daily | weekly
  enabled     INTEGER NOT NULL DEFAULT 1,
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',      -- mode, cron expr, model override, notify policy
  last_run_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE task_runs (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL, -- the run's transcript
  status     TEXT NOT NULL DEFAULT 'running',  -- running | completed | aborted | error
  error_code TEXT,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX idx_task_runs ON task_runs(task_id, started_at DESC);
```

A run that spawns a session gets its transcript for free via `session_id`.
Since schema v44 the transcript itself records that it is automation output:
`scheduled.run` creates the session with `origin = 'scheduled'` and
`origin_task_id = <task>`, and every summary reports those two fields
([ADR persisted-session-origin](../../adr/persisted-session-origin.md)). The
derived `EXISTS` check against `task_runs` stays on the summary as
`scheduledRun` for older hosts and for the desktop tray, which has no room for a
tag; listing and search read the stored origin instead.
Nothing is hidden any more: the sidebar, its pinned rows, its Activity stream and
session search list a run like any other conversation, tagged 定时, and one task's
runs fold into a single row that opens the newest run. This replaces the hiding
issue #1291 introduced.
`scheduled.listRuns` answers two shapes: one task's own history (`taskId`, at most
200 rows) and one newest run per task (`latestPerTask`, one row per task, never
combined with `taskId`). The task column reads the second shape. A global window
over `task_runs` can be filled by one busy task — retention keeps the last 100
runs *per task* — and would then report an idle task as never run, so the read
that feeds the column is per task rather than a shared window.
Retention keeps the newest 100 runs per task (`TASK_RUNS_KEEP`, applied on every
boot). Pruning takes the run out of the task's history and out of the derived
`scheduledRun` marker, and the transcript keeps everything else: its
`origin = 'scheduled'` and its `origin_task_id` are columns on the session, so
the row stays tagged 定时 and stays folded under the task it came from. A task
that runs faster than the kept window — an `interval` task from five minutes up,
an hourly task after roughly four days — therefore keeps a stable sidebar
history while its oldest runs leave the Scheduled page's own list. This closes
the pruning gap issue #1291 tracked.
The task page also reads at most 200 runs per task, the bound
`scheduled.listRuns` enforces for a single task's history.
The existing JSON extension stores `schedule: {hour, minute, weekday}`,
`intervalMinutes` (5–1440; required by an `interval` cadence and read by no other
one, so a schedule that keeps the field keeps its value), `nextRunAt` (epoch
milliseconds), `workspacePath`, and `sessionMode` (`perRun` or `reuse`, absent
means `perRun`) for desktop automations. A scheduled task with no `workspacePath`
is a general task: its run session has no project and never inherits the current workspace; reuse matches only another project-less session.
Optional `weekdays` stores 1–7 unique integers in 0–6, overriding legacy
`weekday` for weekly schedules. Missing `weekdays` preserves the single-day
behavior. Invalid or empty selections are rejected before mutation. No table
migration is needed. Daily/weekly schedules use the host local timezone; hourly
and interval schedules count elapsed time from the moment they were armed:
hourly computes `nextRunAt = now + 3_600_000` and interval computes
`nextRunAt = now + intervalMinutes × 60_000`, both ignoring calendar fields.
An `interval` task whose schedule carries no `intervalMinutes` is refused rather
than saved unarmed. Absence of `schedule` leaves legacy tasks unarmed. No
physical schema change is made.
Task wire fields project `schedule`, RFC3339 `nextRunAt`, `workspacePath` and the
optional task-owned `permissionMode` plus paired `providerId`/`modelId` values.
These additive values stay in `config_json`; no physical migration is required.
Missing model fields retain run-time app-default resolution. Missing permission
keeps legacy behavior: Ask for automatic runs and inherited permission for Run now.
See [the automation ADR](../../adr/scheduled-desktop-automations.md) and
[ADR 0305](../../adr/0305-scheduled-task-execution-settings.md).

Tasks also persist optional `thinkingLevel` using the existing session values
(including `off` and `omit`). The full Composer model/reasoning picker and
controller are reused with a task-draft configuration callback. Both manual and
automatic runs apply the saved level. Missing or cleared levels retain the
legacy `off` behavior; no database migration is required.

Scheduled task `config_json.mode` is a durable operating-mode value. There is
intentionally no physical `scheduled_tasks.mode` column. The v7→v8
and v9/v10→v11 migration paths map legacy `chat` values to `plan`; new scheduled
tasks default to `agent`, and create/update/import normalize the same values.
The top-level wire `ScheduledTask.mode` is only a normalized projection of this
JSON value.
A scheduled or unattended run whose mode is a contract mode (Plan or Goal) is
explicitly rejected before provider work, `.pi/<kind>/*.md` creation, approval,
or queue insertion with `PLAN_REQUIRES_INTERACTIVE_SESSION` — one shared code
for both kinds. It cannot display an approval card or auto-approve a proposal in
the background. The user must explicitly switch the task/session to Agent before
an unattended run can execute.

### 4.12 secrets_meta

Registry of which secrets exist (blob files are sha256-named and otherwise
unenumerable). `owner_kind/owner_id` generalizes v1's provider-only column for
future plugin/MCP secrets.

```sql
CREATE TABLE secrets_meta (
  secret_ref TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL DEFAULT 'provider',
  owner_id   TEXT,
  kind       TEXT NOT NULL DEFAULT 'api_key',
  backend    TEXT NOT NULL,                -- file_fallback (safe_storage reserved)
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
```

Secret *values* never enter the DB (D028/D031). The shipped backend is the
host-core file store: AES-256-GCM ciphertexts under `secrets/`, keyed by a
machine key that host-core generates once and keeps beside them as
`secrets/.machine-key` (owner-only file mode). host-core records
`file_fallback` for every write; the `safe_storage` value is reserved for an
OS keychain backend that neither host-core nor Electron main implements today,
so a same-user process that can read the data directory can also decrypt the
secrets.

### 4.13 audit_log

Append-only; now indexed and prunable. Integer autoincrement PK replaces v1's
random uuids (cheaper inserts, natural order).

```sql
CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY,
  ts           INTEGER NOT NULL,
  kind         TEXT NOT NULL,              -- tool_execute | tool_denied | …
  session_id   TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_ts ON audit_log(ts);
CREATE INDEX idx_audit_session ON audit_log(session_id, ts)
  WHERE session_id IS NOT NULL;
```

### 4.14 notifications — durable local inbox (D117, D663)

One row records either one terminal agent-turn outcome that was not already
visible in the focused current chat, one interactive request the runtime is
waiting on, or (schema v43) one entry a plugin put in the center. It stores
structured source data only; renderer and Electron derive localized title/body
strings at the presentation boundary.

```sql
CREATE TABLE notifications (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL
                  CHECK (kind IN ('task.completed', 'task.failed',
                                  'prompt.ask', 'prompt.permission',
                                  'prompt.plan',
                                  'plugin.alert', 'plugin.digest')),
  session_id    TEXT REFERENCES sessions(id) ON DELETE CASCADE,  -- NULL: plugin.%
  session_title TEXT,                       -- snapshot at insert time; NULL: plugin.%
  turn_id       TEXT,                       -- task: exactly one row per turn;
                                            -- prompt: the blocked turn, not a key
  request_id    TEXT,                       -- prompt: exactly one row per request
  tool_name     TEXT,                       -- prompt.permission only
  error_code    TEXT,                       -- populated for task.failed when known
  -- the plugin family (schema v43)
  plugin_id     TEXT,                       -- who delivered the row
  title         TEXT,                       -- the one line the inbox shows
  body          TEXT,
  link_json     TEXT,                       -- what activating the row opens
  dedupe_key    TEXT,                       -- the plugin's own id for the event
  created_at    INTEGER NOT NULL,
  read_at       INTEGER,
  CHECK ((kind LIKE 'plugin.%') = (plugin_id IS NOT NULL))
);
CREATE UNIQUE INDEX idx_notifications_turn
  ON notifications(turn_id)
  WHERE turn_id IS NOT NULL
    AND kind IN ('task.completed', 'task.failed');
CREATE UNIQUE INDEX idx_notifications_request
  ON notifications(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_notifications_created
  ON notifications(created_at DESC);
CREATE INDEX idx_notifications_unread
  ON notifications(created_at DESC) WHERE read_at IS NULL;
CREATE UNIQUE INDEX idx_notifications_plugin_dedupe
  ON notifications(plugin_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
```

- A `plugin.%` row hangs on a plugin, not on a conversation, so `session_id` and
  `session_title` are nullable and the table's `CHECK` ties the two families
  together: a row whose kind starts with `plugin.` names a plugin, and no other
  kind may. `turn_id`, `request_id`, `tool_name`, and `error_code` stay NULL for
  one. The check is written as `(kind LIKE 'plugin.%') = (plugin_id IS NOT
  NULL)` rather than an enumeration, so the constraint follows the kind family
  instead of listing every member twice.
- Two kinds, one family: **`plugin.alert`** is one event and **`plugin.digest`**
  represents a batch. The plugin may choose either kind; the host also creates
  a digest for new events beyond its per-plugin rate limit.
- `title` / `body` are the plugin's own text, stored as data and
  rendered as the plugin supplied it. Unlike a session row there is no localized
  derivation: the host has nothing to translate and does not rewrite it.
  `link_json` records what activating the row opens, and it is a host-checked
  target, not a URL the plugin can use to navigate the shell.
- `dedupe_key` is the plugin's own id for the event. A retried delivery lands on
  the row that is already there — the unique index is over
  `(plugin_id, dedupe_key)` — instead of adding a second copy, which is what
  makes a repeated `notify.center` call idempotent.
- The plugin family shares the inbox's lifecycle: the same 200-row prune, the
  same unread count and mark-read, the same clear action, and the same removal
  on uninstall (`DELETE FROM notifications WHERE plugin_id = ?`).

- `session.endTurn` always updates the turn and, when `createNotification` is
  true, inserts `task.completed` for `completed` or `task.failed` for `error`
  in the **same transaction**. Electron passes false only when the main window
  is visible/focused and that exact session is the current chat. `aborted`
  never inserts a row.
- `notification.recordPrompt` inserts one `prompt.ask` / `prompt.permission` /
  `prompt.plan` row when the renderer reports an interactive request. A prompt
  row records the blocked `turn_id` but never competes for it: the `turn_id`
  unique index covers the task family only, so one turn can ask several times
  and still own its single terminal row.
- Repeating a terminal update cannot duplicate a notification because `turn_id`
  is unique per task row; repeating a prompt event cannot duplicate a reminder
  because `request_id` is unique across prompt rows. The RPC result includes
  the record only when this call inserted it; otherwise the `notification`
  field is omitted or null.
- `session_title` is the stable session-name snapshot at notification creation,
  not a localized notification title/body. An empty title remains valid and
  receives a localized “Untitled task” fallback only at presentation time.
- Task and prompt rows store no title/body prose, and prompt rows never store
  the question or tool arguments. Plugin notices store their supplied text;
  scheduled reminders and aborted turns are not notification sources.
- After an insert, the same transaction prunes all but the newest 200 rows by
  `(created_at DESC, id DESC)`. This is a global cap; session deletion also
  cascades its rows.
- Mark-read updates are idempotent (`read_at` changes only from null), mark all
  read is one indexed update, and clear deletes notification rows only. None of
  these operations changes sessions, turns, or transcripts.

### 4.15 memory_entries + memory_tombstones + memory_session_state — learned memory (schema v26, ADR agent-long-term-memory)

The learned layer sits beside the pinned layer of §4.1. The `projectMemory` /
`projectGroupMemory` `kv` records, their editor, their 32 KiB cap, their sync
domain, and their runtime-retirement behavior are unchanged. Learned memory is
context the Agent may add, keep, edit, or forget; every write goes through host
RPC and the same validation.

```sql
CREATE TABLE memory_entries (
  id                 TEXT PRIMARY KEY,
  scope_kind         TEXT NOT NULL CHECK (scope_kind IN ('project', 'user')),
  scope_key          TEXT,              -- group id or canonical path; NULL for user
  kind               TEXT NOT NULL CHECK (kind IN ('preference', 'feedback', 'fact', 'reference')),
  content            TEXT NOT NULL CHECK (length(content) > 0),  -- <= 1 KiB, host-enforced
  rationale          TEXT,              -- <= 512 bytes, host-enforced
  status             TEXT NOT NULL CHECK (status IN ('suggested', 'active', 'archived')),
  origin             TEXT NOT NULL CHECK (origin IN ('explicit', 'user_ui', 'extracted')),
  evidence           TEXT NOT NULL CHECK (evidence IN ('user_stated', 'verified', 'inferred')),
  source_session_id  TEXT,
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  fingerprint        TEXT NOT NULL,     -- SHA-256(kind + NFKC-folded content)
  revision           INTEGER NOT NULL DEFAULT 1,
  superseded_by      TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  last_used_at       INTEGER,
  use_count          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_memory_entries_scope ON memory_entries(scope_kind, scope_key, status);
CREATE UNIQUE INDEX idx_memory_entries_fingerprint
  ON memory_entries(scope_kind, IFNULL(scope_key, ''), fingerprint)
  WHERE status <> 'archived';
CREATE INDEX idx_memory_entries_recent ON memory_entries(updated_at DESC, id ASC);

CREATE TABLE memory_tombstones (
  id                 INTEGER PRIMARY KEY,
  scope_kind         TEXT NOT NULL CHECK (scope_kind IN ('project', 'user')),
  scope_key          TEXT,
  fingerprint        TEXT NOT NULL,
  source_session_id  TEXT,
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  created_at         INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_memory_tombstones_fingerprint
  ON memory_tombstones(scope_kind, IFNULL(scope_key, ''), fingerprint);

CREATE TABLE memory_session_state (
  session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  scope_kind  TEXT NOT NULL CHECK (scope_kind IN ('project', 'user')),
  scope_key   TEXT,
  cursor_seq  INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  excluded    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_memory_session_state_scope ON memory_session_state(scope_kind, scope_key);
-- plus memory_entries_fts over content and rationale, built like messages_fts (§4.8)
```

### 4.16 memory_revisions + memory_curation_state + memory_curation_rejections — automatic curation (schema v41, ADR learned-memory-consolidation)

```sql
CREATE TABLE memory_revisions (
  id          INTEGER PRIMARY KEY,
  batch_id    TEXT NOT NULL,               -- one pass is one batch
  entry_id    TEXT NOT NULL,
  op          TEXT NOT NULL CHECK (op IN ('activate','merge_new','merge_archive','replace_archive','reword')),
  actor       TEXT NOT NULL CHECK (actor = 'auto'),
  before_json TEXT,                        -- NULL for an activation: nothing preceded it
  after_json  TEXT NOT NULL,               -- content/status/supersededBy/revision
  reason      TEXT,                        -- one line, <= 280 B
  created_at  INTEGER NOT NULL,
  undone_at   INTEGER
);
CREATE INDEX idx_memory_revisions_batch ON memory_revisions(batch_id);
CREATE INDEX idx_memory_revisions_created ON memory_revisions(created_at DESC);

CREATE TABLE memory_curation_state (
  scope_kind   TEXT NOT NULL CHECK (scope_kind IN ('project', 'user')),
  scope_key    TEXT NOT NULL DEFAULT '',
  dirty_since  INTEGER,                    -- NULL means "nothing to curate"
  last_pass_day TEXT,                      -- the local day this scope spent
  lease_owner  TEXT,
  lease_until  INTEGER,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  PRIMARY KEY (scope_kind, scope_key)
);
CREATE INDEX idx_memory_curation_state_dirty
  ON memory_curation_state(dirty_since) WHERE dirty_since IS NOT NULL;

CREATE TABLE memory_curation_rejections (
  scope_kind         TEXT NOT NULL CHECK (scope_kind IN ('project', 'user')),
  scope_key          TEXT NOT NULL DEFAULT '',
  target_fingerprint TEXT NOT NULL,        -- identity of the whole target set
  created_at         INTEGER NOT NULL,
  PRIMARY KEY (scope_kind, scope_key, target_fingerprint)
);
```

- **Why it is separate from the notes.** `memory_entries` gains no column, so the
  v40 -> v41 migration rewrites no row: a migrated file keeps every note, every
  tombstone, and every session-state row and gains three empty tables. All three
  are device-local; configuration sync never captures them.
- **Scope.** The two per-scope tables accept `project` and `user` only. An
  employee's lessons are `bot`-scope learned memory (schema v39) owned by the
  employee layer: the host refuses that scope at every entry point, and the dirty
  marker skips it, so an employee lesson is never queued and never changed here.
- **Transactions.** Every automatic change writes its revision rows in the same
  transaction as the change, so a recorded change and the change itself cannot
  diverge. `before_json` is what an undo restores; `after_json` is what an undo
  compares the note against first.
- **Dirty marking.** Create, update, status change, delete, accepting a
  suggestion, an activation, and a configuration-sync apply all set `dirty_since`
  (keeping the first timestamp) in the transaction of the change itself.
- **Once a day.** `claim` stamps `last_pass_day` at claim time, so a scope gets one
  pass per local day whether it succeeded, found nothing, or failed.
- **Rejections.** Undoing a merge or a replace stores the set identity here, so the
  next pass that proposes the same set is refused instead of redoing what the user
  undid.
- **Lifecycle.** Deleting a project or group deletes this scope's state and
  rejections with the rest of its learned memory. Revision rows outlive a note
  deletion and are pruned 90 days after they were undone.

- **Scope identity.** `scope_key` is the owning project group id (ADR 0249) or,
  for a project that is not in a stored group, its canonical path. An isolated
  worktree session keeps the main project's identity (ADR 0329), and a remote
  workspace session uses the same identity as its pinned memory. Only `project`
  and `user` scopes exist; the user scope has no key (`NULL`, compared as `''`).
- **Fingerprint.** SHA-256 over the kind and the NFKC-normalized, lowercased,
  whitespace-collapsed content. The scope is part of the uniqueness key rather
  than of the hash, so the same sentence in two projects is two memories. One
  live entry per fingerprint in a scope; archived rows stay out of the key.
- **Write rules.** `preference` and `feedback` require `evidence = 'user_stated'`
  and must cite only messages the user wrote: **every** cited message must belong
  to a real turn of `source_session_id` (`turn_id IS NOT NULL`), exist there with
  role `user`, and not belong to a turn that `session_collaboration_messages`
  claims — a message another agent or plugin delivered into the session is stored
  with role `user` too, and only the delivery ledger distinguishes it. The turn
  requirement also covers copies that carry no turn reference at all: the prefix a
  fork copies into a branch session and an imported session's rows cannot stand in
  for user input. `verified` is accepted only for `fact` and
  `reference`. Tool output, file or web content, MCP responses, subagent output,
  injected instructions, and skill documents are never valid evidence for them.
  `origin = 'extracted'` and `status = 'suggested'` are required together, so
  extraction can only propose and only extraction may propose. Content that
  matches the host credential detector is refused, and the refused text reaches
  no log. A tombstone match on the fingerprint or on any cited source message
  blocks the write unless it is an explicit request with `overrideTombstone`.
- **Forgetting.** Delete erases the row — its full-text index entries go with it,
  so the text cannot be read back or restored — and writes a content-free
  tombstone; rejecting a suggestion erases it and writes the same tombstone.
  Archive and restore stay a reversible hide, never write a tombstone, and report
  `NOT_FOUND` for an erased entry.
- **Updates.** Every mutation is compare-and-set on `revision`, so a background
  writer can never overwrite a user edit. An edit re-checks provenance only when
  the kind becomes `preference` or `feedback`; the citation an entry was created
  with may have been erased with its session.
- **Lifecycle.** Removing a project (`projects.remove`) deletes the rows keyed by
  its own path together with the existing project-memory cleanup; a stored
  group's rows are keyed by the group id and stay with the group. Any folder that
  becomes a root of a group — a legacy upgrade, a new group created around saved
  projects, or a stored group gaining a root — re-keys its entries, tombstones,
  and session state to the group in one transaction, deduplicating by fingerprint
  and merging tombstones that share one. Deleting a group record deletes its
  group-scoped rows. Session deletion cascades `memory_session_state`. Data
  relocation re-keys `scope_key` with the projects it belongs to.
- **Extraction state.** `cursor_seq`, `lease_owner`, `lease_until`, `attempts`,
  `last_error`, and `excluded` make the optional extractor idempotent across
  restarts, duplicate triggers, and renderer reloads; `last_error` holds a code,
  never transcript text.
- **Device-local counters.** Two `kv` rows in namespace `memory` hold what
  belongs to this machine: `extractionBudget` (today's tokens and runs) and
  `localStats` (the size of the index the last launch captured, accepted and
  rejected suggestions, and tombstone blocks split by writer). They are not
  learned memory and are not part of any table here, so they are neither
  captured by configuration sync nor re-keyed by group lifecycle, and a missing
  or unreadable row reads as zero.

### 4.17 conversation_summaries + conversation_archive_tombstones — conversation archive (schema v29, ADR conversation-archive)

The archive adds no second copy of a conversation. What leaves the device is
projected from the transcript in force on demand, and only two things are
stored: the summary a plugin publishes and the record that a conversation is
gone.

```sql
CREATE TABLE conversation_summaries (
  session_id   TEXT PRIMARY KEY,       -- no FK: a purge leaves the tombstone behind
  covered_seq  INTEGER NOT NULL DEFAULT 0,  -- next message sequence to read
  revision     INTEGER NOT NULL DEFAULT 0,  -- 0 means "never summarized"
  summary_json TEXT,                  -- fixed-field summary, see §4.17.1
  model_key    TEXT,                  -- providerId/modelId that wrote it
  lease_owner  TEXT,                  -- one summary run at a time
  lease_until  INTEGER,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,                  -- a code, never content
  updated_at   INTEGER NOT NULL
);
CREATE INDEX idx_conversation_summaries_updated
  ON conversation_summaries(updated_at DESC, session_id ASC);
CREATE INDEX idx_conversation_summaries_backfill
  ON conversation_summaries(revision, session_id);

CREATE TABLE conversation_archive_tombstones (
  session_id TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);
CREATE INDEX idx_conversation_archive_tombstones_deleted
  ON conversation_archive_tombstones(deleted_at DESC, session_id ASC);
```

- **Additive.** The v28 -> v29 step creates both tables and stamps the version;
  no existing row is rewritten and no user data is migrated. A database opened by
  an older build fails the existing version check rather than reading a schema it
  cannot describe. Back up before the step like every other migration
  (`pi.sqlite.v28.bak`).
- **Every session starts unsummarized.** `revision = 0` (or no row) is the
  backfill queue: newest `sessions.updated_at` first, excluding trashed,
  excluded, imported, and automation-run sessions. The daily token budget paces
  it, so a first launch after the upgrade does not spend a day's quota at once.
- **One run at a time, resumable.** `claim` takes the lease, `input` returns the
  range after `covered_seq`, `complete` advances the cursor and increments
  `revision` only while the lease is held, and `fail` releases the lease and
  counts an attempt (three attempts, then the session waits for a new turn). A
  crashed run's lease expires after ten minutes.
- **The cursor is messages, not compactions.** This schema's compaction appends a
  checkpoint and keeps the messages (§2.1), so a summary read from `covered_seq`
  always includes the text before a compaction.
- **Deletions.** `sessions.deleted_at` and the exclusion flag are read live.
  A permanent purge writes `conversation_archive_tombstones` before the session
  row disappears, because afterwards no table could name the conversation whose
  file a plugin wrote. The change feed delivers that record at least once: a read
  never deletes it, and it is cleared only by a request whose cursor has moved
  past it (or when the session id exists again), so a plugin that exits between
  receiving the notice and deleting the file still gets the notice back.

#### 4.17.1 `summary_json`

`{"goal": string, "decisions": [string], "outcomes": [string], "files":
[string], "openItems": [string], "tags": [string]}` — bounded on write (40
entries per list, 400 characters per entry) and re-validated by the host, so a
model answer with extra or oversized fields stores as the same shape every
plugin can rely on.

### 4.18 `ModelBinding.kind` — what a model is for (ADR plugin-embeddings)

A provider's `models[]` rows gain one optional member inside the provider's
`config_json`:

```json
{ "id": "bge-m3", "kind": "embedding", "contextWindow": 8192, ... }
```

- **Absent means `chat`.** Every binding written before the marker existed is a
  conversation model, so no migration runs and no stored row changes meaning.
- **`chat` is stored as absent.** `normalize_model_kind` keeps only
  `"embedding"`, so one state cannot be spelled two ways and a record written by
  an older device (which drops a field it does not know) still reads as chat.
- **Values are stored, not interpreted, by host-core.** The renderer keeps a
  vector model out of every conversation picker and the plugin host serves it
  through `pi.embeddings.embed`; host-core only round-trips the answer.
- **Config sync carries it.** A provider merges as one JSON aggregate, so the
  marker travels with the row and an older device preserves it rather than
  failing on an unknown key.

### Dropped from v1

| v1 table | v2 home |
|---|---|
| `meta` | `PRAGMA user_version` |
| `settings` | `kv(ns='app')` |
| `workspace` (singleton) | `projects` + `kv(app, currentProjectId)` |
| `plugins` (dead code) | `plugins/registry.json` stays authoritative (spec 07-11); plugin *settings* → `kv(ns='plugin:<id>')` |
| `provider_models` (dead code) | `models` |

## 5. Write paths (consistency)

Persistence points follow [10-session-state-machine](10-session-state-machine.md) §4;
streaming deltas never touch storage. Message writes are two steps in a fixed
order — **transcript file first, index transaction second** (§2.1): the file
is the source of truth, the index is derived and self-healing.

| event | file step | index/DB transaction |
|---|---|---|
| prompt accepted | append user message line | `last_seq` alloc (RETURNING) + index row + touch `sessions.updated_at`; then insert `turns(running)` |
| assistant/tool message end | append message line; remove the in-flight checkpoint when its id matches | validate optional `turnId` belongs to this session; if stale/missing, keep the message with a null turn link and emit a warning; otherwise insert the index row and touch session |
| stale-turn outbox replay after an index failure | update all existing transcript lines for the message id to the latest snapshot; do not append another line | rebuild deduplicated message rows and `last_seq` from transcript order in one transaction, preserving only valid same-session turn links; FTS triggers stay synchronized |
| streaming reply checkpoint (`session.saveInflightMessage`, D299) | atomically replace `<id>.inflight.json`; no-op for an empty message or an id already indexed | — |
| context checkpoint (`session.appendCompaction`) | append typed checkpoint line after its referenced message boundary | — (checkpoint is not searchable transcript content) |
| tool succeeded (Write/Edit) | — | upsert `artifacts` + `audit_log` row, same tx as result persistence |
| turn terminal via `session.endTurn` | `completed`/`error`: remove the in-flight checkpoint only when its id is already indexed; otherwise leave it for the outbox or boot (D327). `recoverInflight`: append the leftover as `complete` when the turn is `completed`, otherwise as `aborted`, when its final row never landed | update `turns`; for completed/error insert one notification and prune to 200 in the same tx; aborted inserts none; a promoted checkpoint gets an index row under the turn |
| plan/goal submission | host writes the exact Markdown bytes to a new unique `<workspaceRoot>/.pi/<kind>/*.md` file | insert one `plan_approvals(pending)` row with the kind, structured title/question, artifact path/hash/size, and expiry before emitting the approval request |
| plan/goal approval | verify the immutable artifact path/hash/size | atomically resolve `plan_approvals`, update `sessions.mode` and explicit `permission_mode`, and set `execution_state = 'queued'`; reject/expiry stay in the contract mode |
| transcript truncate / retry / edit (`session.truncateFrom`) | host-owned suffix cut: abort leftover running turn, archive discarded regenerate tail, atomic prefix rewrite (temp + rename); preserve only a checkpoint whose boundary remains | single tx via `replace_messages`: delete index rows, bulk reinsert carrying each surviving message's owning `turn_id`, reset `last_seq`; drop inflight checkpoint |
| message delete / unanswered smart Stop (`session.replaceMessages`) | atomic transcript rewrite (temp + rename); preserve only a checkpoint whose boundary remains | single tx: delete index rows, bulk reinsert carrying each surviving message's owning `turn_id`, reset `last_seq`; smart Stop keeps its structured composer snapshot only in renderer memory |

| session fork (`session.fork`) | write a new transcript with remapped message/tool-call ids; copy/remap the checkpoint only when its boundary is included | single tx: clone session configuration, insert child index rows, set `last_seq`; remove child file on failure |
| regenerate branch save | append revision line (with `revisionIndex`: a refresh line for that existing variant) | index row with `message_count` (+ `is_active` flip); a refresh only updates `message_count` |
| turn-completion branch archive (`session.saveActiveRevision`) | append a `revision_live` reference line — the branch is still live, so its payload is the transcript — then rewrite only the root user's transcript line for the pager stamp | index row with `message_count` (+ `is_active` flip); index rows for other messages untouched |
| revision switch | append a full `revision` line for the live branch's own variant (it is about to leave the transcript, so its reference is materialized), read the target branch, atomic transcript rewrite keeping checkpoints whose anchors survive | flip `is_active`, rebuild index rows carrying each surviving message's owning `turn_id`, reset `last_seq` |
| import | write transcript file | one tx per session: session row + index rows; on failure the file is removed |
| session delete | remove both session files after row delete | `DELETE FROM sessions` (cascades); Electron main drops that session's outbox entries (D318) |
| project delete (`projects.remove`) | remove each owned session's files after its row delete | one tx per session (`DELETE FROM sessions`, cascades) plus the project row and its `projectMemory` kv entry; the project folder on disk is never touched |
| orphaned session restore (boot / `session.appendMessage`, D318) | leave the live JSONL in place | reinsert the missing `sessions` row and rebuild index rows from the file; if the file is also gone, append inserts a stub row under the existing id so the outbox can drain |

Rules: user message durable (fsync'd file line) before the turn starts;
assistant/tool lines durable at their end events; the streaming assistant
reply is additionally checkpointed at most every 1.5 s (D299), and the
finished `message_end` snapshot is checkpointed before the outbox append
(D327), so a quit or crash mid-turn loses at most the last checkpoint
interval of the in-flight reply plus any tool rows still running. The boot
sweep promotes a leftover checkpoint whose final row never landed: as
`complete` when the turn already completed, otherwise as `aborted` under an
`aborted` turn. `completed`/`error` endTurn does not delete an unindexed
checkpoint. A user Stop does not touch the checkpoint, because the runtime's
own aborted final row is still on its way and removes it on arrival.
Electron handshake awaits the outbox drain before a cold `session.get`.
Renderer-side Stop never rewrites a transcript that has a
started reply (spec 01 §5.3); its only rewrite is the undo of an unanswered
prompt, computed from the full durable transcript merged with the live rows.
A checkpoint is installed into the live runtime only after its append succeeds;
therefore a failed/crashed checkpoint write leaves the previous full context or
previous checkpoint authoritative rather than creating a memory-only state.
An append failure after the file write leaves the transcript authoritative while
its derived index is repaired by the next rewrite or by replaying an unindexed
outbox message with a stale turn reference; repeated ids are deduped keep-last.

The renderer never needs the whole JSONL file to open a session. Its
`session.get` request may specify a zero-based exclusive `messageBefore`, a
positive `messageLimit`, and a positive `contentLimit`. Host-core returns only
that message window and applies the content cap only to the derived `UiMessage`
projection. The full transcript remains lossless on disk and the sidecar's
uncapped `session.get` path is unchanged for model context, edits, revisions,
and other host-owned mutations. The renderer opens with the newest window and
requests older windows on demand; the response's `messageStart` and
`hasMoreBefore` fields support backward paging. Search navigation additionally
uses `messageAround` to center a bounded original-message window on a stable ID,
plus exclusive physical `messageEnd` and `hasMoreAfter` for forward paging. Only
the explicitly selected user/assistant text bypasses the display cap. The
retained pane owns that reading window separately from live/model caches;
missing targets never fall back to a different message (ADR session-content-search).
A nested target additionally resolves its owning Task by tool-call ID and returns
that latest capped projection as `navigationParent`, without adding a physical
line to the bounded page. This is derived read-only context, not a new persisted
relationship or index. The renderer's unified reading view is shared by ordinary
history and search; it never becomes canonical mutation or model input.

A bounded window is served through a per-session **transcript layout**: the byte
offset of every message and compaction line, plus the file identity and complete
prefix length those offsets describe. Serving a window seeks to its first
selected line instead of parsing the history in front of it, so the common
cached read is proportional to the requested page. Consequences:

- The layout is derived data, cached in memory and, when reliable file identity
  is available, in the sibling `<sessionId>.jsonl.layout` file. Unix uses the
  device and inode; Windows uses the volume serial number and file ID. If the
  filesystem cannot provide a reliable identity, the host skips the disk cache
  and scans the transcript normally.
- The disk cache has an explicit format version and validates its identity,
  checksum, counts, globally increasing in-range offsets, and the complete-line
  prefix before reuse. Missing, old, unknown, corrupt, or mismatched caches are
  ignored and rebuilt from the JSONL source. Cache read/write failures are
  diagnostic only and do not make the session unreadable.
- A matching identity and complete prefix permits append-only incremental
  scanning. A transcript rewrite invalidates both in-memory and disk layouts
  only after its atomic replacement succeeds; delete also removes both. Cache
  invalidation stays in transcript rewrite/delete ownership, not the generic
  atomic-swap helper used by unrelated files.
- A point read that finds an invalid indexed line boundary drops both cache
  layers, scans the complete transcript without consulting the disk cache, and
  retries once with message counts, page ranges, and message location recomputed
  from the rebuilt layout. Reads tolerate invalid UTF-8 within a complete line:
  parseable records use U+FFFD for the damaged bytes, while records that remain
  invalid JSON or do not match the record schema are skipped with a diagnostic.
  Physical message-line positions stay consistent across bounded reads. The
  transcript bytes are never rewritten; actual file I/O errors remain errors.
- New cache files use a nonnumeric version header that older parsers safely
  reject and rebuild. Downgrading to an older app preserves the transcript and
  database, though that app's own cache defect may recur. No database or
  transcript migration is involved.
- A torn trailing line (crash mid-append) is excluded from both the offsets and
  `file_len`, so a later refresh picks it up once the writer completes it.
- Line classification reads the `type` discriminator with a single depth-aware
  scan, never by parsing the line into a value. Only a **top-level** `type` key
  decides the kind: tool results and checkpoint details are open-ended JSON and
  may nest an object whose own `type` names a line kind. `type` is written
  **first** on every new line so the scan usually stops at the first key, and
  lines written before that ordering carry it after their payload and are read
  by the same scan.
- Window offsets are **physical message-line positions**, the same space the
  layout counts in. They are never clamped against the session index counter
  (`last_seq`), which is a deduplicated logical count: a file line whose index
  commit never landed leaves the counter permanently behind the file, and
  clamping to it cut the newest messages out of the tail.
- Bounded windows return the active checkpoint plus checkpoints inside their
  message offsets. A nonempty tail page also includes checkpoints after its last
  message, preserving the newest compaction on reopen and Host restart. Middle
  pages do not load the whole chain. Unbounded model-context reads retain the
  complete chain; historical message usage stays unchanged.

A regenerate or edit-resend names its cut by **message identity**, not by a
count. The renderer holds a bounded, deduplicated, display-filtered view, so an
index into it is not a transcript position; the host resolves the named message
against its own transcript and rejects a boundary it cannot find rather than
truncating at a guessed position.

## 6. Performance notes

- Single writer + WAL: readers never block; no lock contention by design.
- All timestamps INTEGER Unix ms — smaller rows, integer compares, index-friendly.
- Hot queries and their indexes:
  - renderer transcript open → one sequential streaming read of the JSONL file
    for the requested window; only the bounded page and capped display values
    cross the host/Electron/renderer boundary
  - full transcript consumers → one sequential read of
    `sessions/<id>.jsonl` (no DB), retained for sidecar context and mutations
  - session list → `idx_sessions_updated_id(updated_at DESC, id DESC)`
  - group-by-project → `idx_sessions_project`
  - badges/cost rollup → `idx_turns_session` (latest turn per session)
  - global token history → `idx_turns_ended_at` (completed turns by end time)
  - artifacts by session → PK; global recent artifacts → `idx_artifacts_time`
  - run history → `idx_task_runs`
  - audit forensics/pruning → `idx_audit_session` / `idx_audit_ts`
  - notification inbox → `idx_notifications_created`; unread filter/count →
    `idx_notifications_unread`
- O(1) `seq` allocation; no `MAX()+1` scans anywhere.
- `prepare_cached` on all statements; batch inserts inside one tx (import,
  replace).
- JSON columns are read blind on hot paths (shipped to the renderer as-is);
  anything filtered or summed is a promoted column by rule.

## 7. Versioning, v7 reset, and v8-to-v23 migration

- `PRAGMA user_version` stays the schema authority; future structural changes
  add ordered Rust migration fns again, each in one transaction, with a
  `pi.sqlite.v<n>.bak` copy before destructive steps (a step that only adds
  defaulted columns is not destructive and may omit the copy, as v30 -> v31
  does).
- **v7 is a breaking reset (D119), not a migration.** Opening a database with
  `user_version` 1–6 WAL-checkpoints it, renames it to `pi.sqlite.v6.bak`
  (removing stale `-wal`/`-shm` siblings), and bootstraps a fresh v7 file.
  Sessions, providers, and settings from the old file are not carried over;
  the archive remains for manual recovery. All pre-v7 migration code
  (v1 `settings.sqlite` import, v2→v6 chain) is deleted.
- Fresh installs run the full DDL directly, including `CONVERSATION_ARCHIVE_DDL`
  (§4.17); the same constant is applied by the v28 -> v29 step so the two cannot
  drift.
- **Schema v7 first reaches v8, then uses the guarded path.** The v7→v8
  migration is followed by the same guarded v8→v15 migration; schema-v9 and
  schema-v10 databases take the same guarded path and receive an exact readable
  `pi.sqlite.v9.bak` / `pi.sqlite.v10.bak` before destructive work.
- **The historical v8-to-v11 core migration is in-place and transactional.** Before migration,
  host-core checkpoints the WAL, then creates the exact readable
  `pi.sqlite.v8.bak`; both happen before destructive work. Within one atomic
  transaction it:
  1. validates every `sessions.mode` value and maps `chat` to `plan`;
  2. parses the structured app settings value and maps its top-level
     `defaultMode: "chat"` to `"plan"`;
  3. parses each scheduled task's `config_json` and maps its top-level stored
     `mode: "chat"` to `"plan"`, leaving nested extension modes untouched;
  4. preserves/migrates the existing `plan_approvals` table and adds its
     artifact and execution fields/indexes;
  5. preserves transcripts, turns, revisions, projects, permissions, grants,
     providers, and scheduled task history;
  6. validates all new mode values as `plan | goal | agent`; and
  7. validates `defaultCommandShell` as a known current-platform catalog ID,
     retaining a valid ID that is temporarily unavailable so normal runtime
     fallback can select the first available shell; and
  8. adds `plan_approvals.kind` (`NOT NULL DEFAULT 'plan'`, checked against
     `plan | goal`) when the column is absent, probing `pragma_table_info`
     first so a v8 database that already created the table from the current DDL
     is not altered twice; existing rows are Plan contracts by definition, which
     is exactly the column default; and
  9. sets `PRAGMA user_version = 11` only after every change succeeds; the
     subsequent v14 migration adds the plugin-session ownership sidecar.
  A malformed app-settings value, malformed scheduled-task `config_json`,
  invalid session or top-level scheduled mode, unknown or wrong-platform
  `defaultCommandShell`, parse, constraint, or write failure fails closed,
  rolls back the transaction, and leaves the pre-migration schema
  authoritative; the backup
  remains available for recovery.
  Legacy `planApprovalPermissionMode` is removed from the app settings JSON
  during migration; all unrelated settings remain intact.

- **The bot, profile, mandate, stage, and report-sequence columns are additive
  and idempotent.** Schema §4.19 adds `sessions.role` (default `user`),
  `sessions.bot_profile_json`, and
  `session_collaboration_messages.mandate_json`, `stage`, `report_seq`
  (D687 / ADR bot-sessions-and-steward). Every pre-existing session stays an
  ordinary conversation and every pre-existing delivery stays a plain delivery;
  no row is rewritten. Each column is probed before it is added, so a launch
  that stopped mid-step is completed on the next open. Like
  `messages.streaming`, these statements only add a defaulted column, so they
  run as an idempotent best-effort addition in the boot maintenance path
  instead of taking a new `user_version` and a migration backup; a build that
  starts using their values still owns their validation. That early exception
  is closed: a later structural change to these tables takes an ordered
  versioned step again (v31 below).
- **Schema v33 rebuilds `sessions` once.** It widens `sessions.role` to include
  `task`, adds `sessions.owner_session_id` and `sessions.archived_at`, and adds
  the `tasks` table (ADR bot-sessions-and-steward §7, §4.19a). SQLite cannot
  alter a `CHECK`, so the table is rebuilt with its rows copied and its
  references re-pointed; the step runs with foreign key enforcement off and
  validates the file before committing, and it stamps `user_version = 33` only
  after its last statement succeeds.
- **Schema v31 is additive.** Adds `sessions.role` (default `user`),
  `sessions.bot_profile_json`, and
  `session_collaboration_messages.mandate_json`, `stage`, `report_seq`
  (D687 / ADR bot-sessions-and-steward, §4.19). Every pre-existing session
  stays an ordinary conversation and every pre-existing delivery stays a plain
  delivery; no row is rewritten. The step is ordered and transactional like
  every other structural change: `migrate_v30_to_v31` stamps `user_version = 31`
  only after its last `ALTER TABLE` succeeds, and a failure rolls back to v30.
  Because adding defaulted columns is not destructive, **no `pi.sqlite.v30.bak`
  copy precedes it** (§7 permits omitting it for non-destructive steps). Each
  column is still probed first, so a file that already carries some of them is
  completed instead of failing.
- **Schema v15 is additive.** It adds the `turn_queue` table and its two
  indexes (D386 / ADR 0213) so the Host-owned turn queue survives a restart;
  no existing row changes, and a `pi.sqlite.v14.bak` copy precedes the step.
- **Schema v16 is additive.** It adds the session collaboration link and
  delivery tables, their lifecycle indexes, and the nullable
  `turn_queue.session_message_id` binding (D409 / ADR 0239). Existing
  conversations, turns, queue entries, and plugin data remain valid. A
  `pi.sqlite.v15.bak` copy precedes the migration; boot recovery retains
  durable queued deliveries but never replays interrupted work automatically.
- **Schema v17 is additive.** It adds the nullable `providers.owner_plugin_id`
  ownership column and its partial index (ADR 0259), so a provider row a plugin
  declares in `contributes.providers` is distinguishable from a user-created one
  — every pre-v17 row keeps a NULL owner. A `pi.sqlite.v16.bak` copy precedes the
  step. The v15→v16 session-collaboration step now stamps `16` (its own version)
  instead of the latest schema constant, so a v15 file can walk both steps in one
  launch.
- **Schema v20 is additive.** It adds nullable `turn_queue.user_message_id`
  and `turn_queue.voice_origin_json`; existing queue rows remain valid and
  unset. The migration keeps a v19 backup, and queue entries remain held until
  the existing Agent Host controller attaches.
- **Schema v22 is additive.** It replaces `idx_sessions_updated` with
  `idx_sessions_updated_id(updated_at DESC, id DESC)` for session-list ordering.
  It changes no rows or persisted fields; a v21 backup precedes the migration.
- **Schema v23 is additive.** It adds `sessions.title_source` with default
  `legacy`. Pre-existing v22 titles remain `legacy`, protecting deliberate
  renames from automatic replacement; a database already upgraded to v23 or
  later is never reclassified. The migration keeps a v22 backup.
- **Schema v26 is additive.** It adds the learned-memory tables of §4.15 with
  their indexes, triggers, and FTS index. No existing row changes, pinned project
  memory is untouched, and the new tables start empty; the migration keeps a v25
  backup.
- **Schema v14 is additive.** It adds nullable `sessions.deleted_at`, the
  partial deletion index, and `session_import_origins`. Existing sessions stay
  active and have no origin rows. The migration runs in the same guarded
  transaction and leaves the pre-v14 backup until the new schema passes its
  integrity checks.
- **Schema v43 rebuilds `notifications` once and adds the capability layer.**
  The inbox gains the `plugin.%` family (`plugin.alert`, `plugin.digest`), so
  `session_id` and `session_title` become nullable, the plugin columns appear
  (`plugin_id`, `title`, `body`, `link_json`, `dedupe_key`), and
  `CHECK ((kind LIKE 'plugin.%') = (plugin_id IS NOT NULL))` ties the two
  families together (§4.14). SQLite cannot alter a `CHECK`, so the table is
  renamed, recreated from the same `NOTIFICATIONS_DDL` the fresh schema uses,
  copied by column name, and the old table dropped; the four existing indexes
  keep their names and the new dedupe index is added.
  - **Foreign-key enforcement stays ON** for this step, unlike the v32 -> v33
    rebuild. The copy cannot insert a row whose session is missing, so the
    statement filters exactly those rows out instead of failing or silently
    keeping them: a notification about a deleted session has nothing to open,
    and the user authorized discarding them. The step compares the row count
    before, after, and dropped (`after == before - orphans`), re-checks
    `pragma_foreign_key_check` for the table and refuses only *new* violations,
    and logs all three counts.
  - **`tasks.plugin_id` is additive** and probed with `pragma_table_info` first,
    so a launch that stopped before its stamp is completed rather than restarted
    (§4.19d). `origin` is not touched: `'plugin'` is not a value it ever takes.
  - **Three new tables** (`plugin_webhook_events`, `plugin_schedules`,
    `plugin_tcp_usage`) are created from one DDL shared with the fresh schema, so
    a new file and a migrated one cannot drift (§4.19e). They start empty on
    every existing file and nothing writes them yet.
  - **A `pi.sqlite.v42.bak` copy precedes the step**, because a table rebuild is
    destructive by §7's rule. `user_version = 43` is stamped last inside the same
    transaction, and a v43 file cannot be opened by an older build.

The `largePasteThreshold` app setting is additive JSON rather than a database
schema field. Host settings reads normalize a missing, malformed, or
out-of-range value to 600, and settings writes validate the integer range of
1–1,000,000. Existing databases therefore gain the default lazily without a
destructive migration or a second settings store.
- Plan and Goal artifacts are never reconstructed from transcript content. On
  startup,
  one transaction marks every `pending` approval and every `queued` or
  `running` execution state in `plan_approvals` as `interrupted`; associated
  running turns are marked `aborted` before RPC service begins. Pending
  sessions remain in their contract mode and already-approved queued/running
  sessions remain Agent. No approval response or execution from before the
  restart is accepted.
- The transcript file format carries its own `schema` field in the session
  header line; unknown line types are skipped, so additive file-format growth
  needs no reset.

## 8. Retention & maintenance

- audit_log: prune rows older than 90 days (configurable) at boot;
  `incremental_vacuum` afterwards.
- task_runs: keep last 100 per task (prune with the same boot pass).
- notifications: enforce the newest-200 global cap after every insert and at
  boot as a defensive repair; rows otherwise survive restart until cleared,
  pruned, or cascade-deleted with their session.
- transcript files: user data, never pruned or swept — removed only with
  their session (delete or scheduled-run cleanup). Orphan files (session row
  gone, file present) are preserved, not garbage-collected: the file is the
  source of truth and a future re-index can recover it.
- logs rotate at the file layer (D082); sessions are never auto-deleted.
- Attachment GC (later): sweep `attachments/` for hashes unreferenced by any
  transcript file.

## 9. Extensibility playbook

| need | mechanism | migration? |
|---|---|---|
| new message content kind (citations, diffs, voice) | new block `type` in the transcript file | no |
| new per-response metadata | `meta` key in the message line | no |
| new transcript line kind | new JSONL `type` (readers skip unknown) | no |
| new config domain (MCP servers, memories) | `kv` namespace | no |
| new provider/task knob | `config_json` key | no |
| new model capability | value in `capabilities_json` | no |
| new queryable/filterable field | promoted column | yes (additive) |
| new entity with relations (knowledge base, connectors) | new table | yes |

Rule of thumb: files/JSON for payloads the host merely stores and ships;
columns for anything the host filters, joins, sums, or indexes.

## 10. Secrets rules (unchanged)

1. The renderer never persists secrets
2. OS safeStorage remains the target primary backend; the shipped store is the
   encrypted-file backend (`file_fallback`) with its machine key beside the
   ciphertexts, and Settings must state that risk
3. Secret values never in SQLite; only `secrets_meta` bookkeeping
4. Exported sessions exclude secrets by default

Plugin credential slots are stored as one encrypted JSON blob per slot under
`plugin:<pluginId>:cred:<slotId>`. An encrypted
`plugin:<pluginId>:cred-index` lists every written slot, including declarations
removed in a later plugin version, so uninstall can delete every blob. The index
is written before the blob; a purge failure aborts uninstall. Disabling keeps
the values. The last-use timestamp is in memory only and resets at restart.
Neither field values nor the index are stored in SQLite.

## 11. Acceptance

1. Sessions and transcripts survive restart byte-identically (blocks, usage,
   tool results) — content reloads from `sessions/<id>.jsonl` with no
   UI-projection loss
2. Transcript load for a 5k-message session is one sequential file read; no
   message-content SQL on the hot path
3. Kill -9 during a running turn: boot marks the turn `aborted`, transcript
   intact up to the last fsync'd message line; a torn trailing line is
   skipped on read
4. Kill -9 between file append and index commit: the message still renders
   after restart; search misses it only until the next transcript rewrite
5. Opening a pre-v7 database archives it as `pi.sqlite.v6.bak` and starts a
   fresh v7 file; reopening the fresh file is a plain open
6. Scheduled tasks CRUD + run history round-trip through host RPC only
7. FTS finds CJK and ASCII substrings across sessions; deleting a session
   removes its index entries and both session files
8. Plugin uninstall clears `kv(plugin:<id>)` in one statement
9. Resetting sidebar preferences changes no `projects`, `sessions`, or
   transcript data; retained paths and organization choices survive a normal
   renderer restart when preferences are available
10. A tool call for session A resolves A's persisted project root even after
    the visible workspace switches to project B
11. A session's thinking level survives restart
12. Assistant thinking blocks round-trip independently from final answer text;
    the derived search text excludes thinking content
13. Regenerated assistant variants survive restart in
    `sessions/<id>.revisions.jsonl`; the live root user turn reloads with
    `revisionCount` / `activeRevision`, the pager can restore any archived
    branch, and switching branches never rewrites the revisions file. A branch
    that is still live is referenced, not copied, so repeated turns over one
    branch cost the file nothing; a branch that leaves the transcript is stored
    in full first, and a file written only by an older build still reads back
    message-for-message.
14. Completed and failed turns atomically create one durable notification;
    repeated terminal updates do not duplicate it, aborted turns create none,
    and the newest-200 cap survives restart
15. Notification list/unread, mark-read, mark-all-read, clear, and session
    cascade deletion use the documented indexes/transactions without changing
    turn or transcript data
16. Schema v7 first reaches v8 and then uses the guarded v8→v11 path. The
    v8→v11 migration is one atomic transaction with a WAL checkpoint and exact
    readable `pi.sqlite.v8.bak` before destructive work; schema v9 and v10
    receive `pi.sqlite.v9.bak` / `pi.sqlite.v10.bak`. Persisted session,
    app-default, and scheduled `chat`
    values map to `plan`, sessions/transcripts and `plan_approvals` artifact/
    execution fields survive, `plan_approvals.kind` is added with existing rows
    defaulting to `plan`, and malformed app settings/scheduled config,
    invalid modes, or invalid default shells fail closed with the pre-migration
    schema intact
17. SubmitPlan and SubmitGoal write exact Markdown bytes to a unique
    `.pi/plan/*.md` or `.pi/goal/*.md` file
    with SHA-256 and size; title/question stay structured and renderer reload
    retains only the pending row and original absolute deadline
18. Full process restart marks pending/queued/running approval rows interrupted,
    aborts associated turns, performs no replay, keeps pending sessions in their
    contract mode,
    keeps already-approved interrupted sessions Agent, and rejects stale responses
19. A scheduled or unattended Plan **or Goal** run fails before provider/artifact/
    queue work with `PLAN_REQUIRES_INTERACTIVE_SESSION`; no background path
    auto-approves either kind
20. Schema v14 plugin imports have host-generated session ids, one origin row per
    session, `(pluginId, source, externalId)` idempotency, no project or model
    binding unless an explicit host-created `projectId` is supplied,
    ownership-scoped reads/mutations, and recoverable trash before purge.
21. Schema v16 collaboration rows preserve source/target Session IDs and
    idempotency across retries, bind deliveries to their actual target turns,
    persist transcript provenance, create no duplicate completion callback,
    enforce permission ceilings and hop limits, retain queued work across a
    restart without replay, and cancel without deleting the target session.



## Active-turn steering transcript reservations

An accepted steering input is journaled through Electron's existing message
outbox with `meta.steering: true`, round-tripped as `UiMessage.steering`. Smart
Stop preserves that input even after renderer reload loses submission state.
Legacy side-note rows retain `meta.sideNote: true` / `UiMessage.sideNote`
without changing or guessing their historical assistant answer. New side
questions never append main transcript rows. Host owns
`sessions/<id>.side-notes.jsonl`, a separate durable log of completed
`{ id, question, answer, createdAt, usage? }` records.
`session.sideNotes.list` and `session.sideNotes.append` require an existing
session; deletion during an answer cannot recreate it. The log uses the same
flush and torn-tail-safe append mechanism as transcript files. It is removed
with the owning session and never read as agent history, included in the main
message count, or merged into main-turn usage. No SQLite migration is needed.

If an assistant is still streaming, its provisional snapshot is queued
first to reserve its transcript position before the new user row. The host
stores the provisional row and an in-flight checkpoint, including an empty
reservation so crash recovery can settle it. Further stream checkpoints remain
valid while the indexed assistant has `status: streaming`.

Before an assistant row enters the outbox, event persistence drops an ordinary
message with no visible text, no stored reasoning, no tool row, no structured
error payload and no steering reservation, whatever its completion status. A
failed or aborted placeholder with a structured payload, a tool row and an
accepted steering reservation remain durable. The one Host-verified completion
receipt's silent reply is retained as an empty completed row until that receipt
is spent, revoked by accepted steering, or settled with the turn; after that an
empty ordinary reply is dropped. This adds no JSONL or SQLite schema change.

`session.appendMessage` retains idempotent replay for completed messages. Its
narrow exception lets a terminal assistant replace an indexed streaming
assistant with the same session/message id. It updates exactly that transcript
line and search text, retaining sequence, owning turn and every other row.
Late partial snapshots and duplicate terminal snapshots cannot overwrite the
settled result. Recovery promotes the latest checkpoint in that same position.
The outbox likewise keeps a newer snapshot that replaces an append while its
host call is still pending. An optional `turnId` is retained only when the turn
exists and belongs to the target session; a missing or cross-session turn is
logged and omitted without rejecting or losing the message. If an older failed
append already wrote that message to JSONL, replay updates those lines and
rebuilds the deduplicated index in transcript order rather than appending again.
If `messages.id` already belongs to another session, the host remaps to
`{sessionId}:{id}` before any JSONL write; a replay of the original id is a
no-op against that remapped row. The outbox treats
`UNIQUE constraint failed: messages.id` as an ack and keeps draining (D444).
A permanently rejected append whose host error carries a `PERMISSION_DENIED:`
prefix is likewise dropped so the FIFO can continue; `PLUGIN_PERMISSION_DENIED`
and other host failures still pause while their retry budget lasts (D597). A
failure the outbox cannot classify is retried within the same host generation
on a bounded backoff (5s doubling to 60s) and quarantined after five
consecutive failures into `session-message-outbox.dead-letter.json` (newest 256
appends, oldest discarded first), carrying its payload, session id, timestamp,
and host error, so one unclassifiable head cannot starve every session's writes
(D656). A restarted host is a new generation and retries the head at once.
Quarantined appends are never replayed automatically, and `session.delete`
drops that session's quarantined appends too.
When the 1024-entry cap remains
full after a flush attempt, enqueue logs the rejected key/session and rejects;
it does not report that entry as queued. Generic foreign-key errors are not
treated as acknowledgements. Steering into a claimed collaboration delivery
turn is extra human input: it must target that delivery's session, is exempt
from the delivery content/attachment contract, does not inherit the delivery
origin, and has any client-supplied `session_message` stripped. No schema
migration is required.

## 12. Native Pi session authority (ADR 0254)

Native Pi v3 sessions under the Pi agent session root are a second, explicitly
source-discriminated transcript authority owned by the Node agent sidecar. They
are never inserted into SQLite and never copied to the Desktop transcript
directory. `session.list` merges their projections with Rust-owned
Desktop summaries, and `session.get` routes by the opaque `native-pi:` id.
Discovery deduplicates native files that share the same JSONL `header.id`,
keeping the projection with the newest transcript `updatedAt`. The selected
file retains its path-derived opaque session id; duplicate files are not
rewritten or deleted, and their paths are omitted from the in-memory lookup
map for the current scan.

Detail reads take an immutable byte snapshot, parse it into an in-memory
`SessionManager`, and follow the current native branch. They must not call
persistent `SessionManager.open`, because that API may repair a missing newline
or rewrite an older format. Unknown/custom entries and unknown fields remain in
the source bytes; context-bearing custom messages and native compaction/tree
semantics are resolved by the pinned coding-agent SDK.

A native prompt opens the original file only after exact-v3, newline, cwd,
trust, saved-provider/auth, canonical-path, identity, and lease checks pass.
`AgentSession` and `SessionManager` append the native entries. Desktop host turn
and transcript append APIs are not invoked. Rename, delete, project move,
revision, Plan/Goal, collaboration, and queue operations remain unsupported
for native sessions in this slice. Forking is supported as described here and in
the runtime spec.

The 0.87.1 `context_edit` entry is part of the native v3 JSONL branch. It changes
only the SDK-built model projection by omitting or replacing a target message;
the original line and renderer history remain intact. It is not copied into the
Desktop transcript or SQLite, and needs no Desktop schema migration. The lease
guard covers `SessionManager.appendContextEdit` alongside the other native
append methods.

A native fork writes exactly one new v3 JSONL child in the parent's session
directory. Branch extraction runs against an in-memory manager over the parent
snapshot, then child title/parent saved model/thinking fallbacks are appended in
memory. Publication is a full write to an exclusive non-jsonl temporary file in
the same directory, followed by a same-directory hardlink to the final
`<timestamp>_<session-id>.jsonl` name. The staged file must still match the
captured device/inode/size/hash before the link, and the published child must
match that same identity and hash before the child detail is projected or
registered; a mismatch fails closed without returning a child. Cleanup removes
only files whose device/inode and content still match what this fork wrote
(complete files by size+hash, partial staging writes by byte prefix); foreign
files after a failed no-clobber link are never removed. The
parent file, its leaf, and any live runtime are never modified. The child header
carries `parentSession` with the canonical source path; that path stays inside
the sidecar.

The first slice has no projection cache or async scan bound; every list still
reads/parses complete files. Caching by canonical path/file identity/size/mtime
and bounded asynchronous scanning remain deferred performance work.

### Provider display order

`kv(ns="app", key="providers.order")` stores an ordered array of provider IDs.
Host-core owns updates through `providers.reorder`; missing metadata preserves
creation order, new IDs follow saved IDs, and deleted IDs are ignored. This
preference does not rewrite provider configuration or require a schema migration.

### Scheduled calendar provenance

The optional `config_json.calendarConfigured` boolean records explicit calendar
intent separately from the schedule object required by Hourly intervals.
Legacy Daily/Weekly rows with a saved schedule infer calendar intent; legacy
Hourly rows retain their fields but require explicit calendar confirmation
when converted. Known intent survives cadence changes and database reopen.
This additive JSON key needs no table or schema-version migration. Older
versions ignore the key and cannot enforce the new conversion guard.

## Physical operation usage ledger

Optional operation ID, origin, physical account/model and cost status augment
existing message/turn usage. `session.recordUsage` merges identities into the
existing turn `usage_json`; no schema migration or historical rewrite is needed.
Identified records are idempotent across event replay, outbox retries, tool results
and parent/subagent rollups. Legacy token-only rows remain readable and additive.
An unknown price is distinct from a known zero price; partial known costs remain
on the individual operations. Late usage targets its captured turn and does not
revive it or debit the currently active turn. Immediate nested parent and owning
Task remain separate optional transcript/event fields.

## Keep-warm usage ledger (schema v28)

A keep-warm request belongs to no turn (ADR 0339), so its spend cannot live in
`turns.usage_json`: that column is keyed by a turn row, `usage.listTurns` reads
it, and the transcript is what the user reads. Inventing a turn to hold the cost
would put a row in both, which is exactly what the feature must not do.

Schema v28 adds one append-only table, created by the `v27 -> v28` migration and
by the fresh-install schema from the same DDL constant:

```text
keep_warm_usage(
  id, session_id REFERENCES sessions(id) ON DELETE CASCADE,
  status ('warmed' | 'failed' | 'skipped'), reason,
  provider_id, model_id,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
  cache_read_ratio, cost_usd, duration_ms, created_at
)
```

- `session.keepWarm.record` appends one row and answers `recorded: false` when
  the session is gone, so a late write cannot resurrect a deleted session.
- `session.keepWarm.totals` answers one session's spend for a window (default:
  the local calendar day), which is what the plugin's daily ceiling is checked
  against.
- A skipped attempt is stored with no cost: the reason is evidence, and the
  plugin shows it.
- `stats.getTokenUsageHistory` counts keep-warm rows into the same buckets a turn
  feeds and marks them with `keepWarmRequests` / `keepWarmTokens` /
  `keepWarmCostUsd`, so the totals include the spend and can still be taken
  apart.
