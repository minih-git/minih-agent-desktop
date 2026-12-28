# 06. Host RPC Protocol

## 1. Goal

Define the local protocol between:

- Electron main (orchestrator)
- Rust host-core (privileged backend)
- Node pi agent sidecar (tool requester / event source consumer via host)

MVP transport decision (**D001**):

> **stdio JSON-RPC over NDJSON**

## 2. Transport

### Bounded canonical history mutations

Additive Host methods `session.deleteMessage({ sessionId, messageId })` and
`session.retractPendingPrompt({ sessionId, userMessageId, turnId? })` mutate
canonical history by identity rather than accepting an uploaded replacement.
Deletion is idempotent when the target no longer exists. Retraction is limited
to the final stopped, durably attributed ordinary prompt: steering, active turns,
newer prompts/turns, mismatched attribution and substantive replies refuse mutation.
A refusal reports `retracted: false` and its reason without changing history.

`session.activateRevision` accepts opt-in `requireCanonicalPrefix: true`; Host
then derives the prefix from its canonical transcript. Legacy explicit-prefix
activation and `session.replaceMessages` remain compatible. The incoming frame
ceiling remains 64 MiB; this is neither compression nor an increased limit.
Main serializes writes, strictly drains pending appends before mutation and
preserves the transcript rewrite fence on refusals and failures. Restore failures
remain observable instead of silently continuing with stale runtime history.


- Process: Electron main spawns Rust host-core sidecar
- Channel: child process stdin/stdout
- Framing: one JSON object per LF-delimited line (NDJSON); CRLF is accepted.
  U+2028 and U+2029 inside JSON strings are payload, never frame delimiters.
  All Node stdio readers preserve UTF-8 characters across input chunks and
  release buffered fragments/listeners on transport close. A final unterminated
  frame is accepted at EOF for compatibility.
- Invalid JSON frames produce a diagnostic containing only the byte length,
  never payload text, before being discarded. Later complete frames remain
  readable. Existing session text is not rewritten or migrated.
- Encoding: UTF-8
- Request/response: JSON-RPC 2.0 style

The control pipe is resource-isolated inside host-core. One dedicated OS
thread reads stdin and one dedicated OS thread serializes stdout; request and
tool tasks never perform Tokio stdio operations. This keeps temporary OS
thread exhaustion from turning a pipe read/write into a Tokio blocking-pool
panic. The threads retry interrupted and transient nonblocking errors while
preserving one-message-per-line framing; an unrecoverable pipe error ends the
host and is handled by the normal Electron supervision path.

### 2.1 Runtime admission and backpressure

Host-core does not create an unbounded task or subprocess for every request.
The RPC dispatcher caps active requests at 32. `tools.execute` then enters a
bounded execution budget:

- 16 total tool executions
- 8 concurrent `Bash` processes globally; a session-level limit would also cap
  the subagents that share its id, so each session is bounded only by the total
  per-session tool limit
- 8 read/search tools globally
- 8 background task tools globally; `BackgroundTaskList`,
  `BackgroundTaskOutput` and `BackgroundTaskStop` start no process, but a
  `waitSeconds` wait holds its slot for up to a minute, so they keep their own
  quota instead of spending the read or plugin one
- 2 mutating tools globally, 1 per session
- 4 plugin tools globally
- 4 tool executions per session
- 64 queued tool executions globally

Permission prompts do not consume an execution slot. A full queue returns
`HOST_OVERLOADED` with retryable semantics in the tool result instead of
waiting indefinitely or spawning more work. The limits are host-owned so
Electron and the sidecar cannot independently over-admit the same resources.
Admission reserves total, tool-class, session, and session-mutation capacity
atomically. A queued call holds no execution capacity. When capacity returns,
the oldest runnable request is admitted; a request blocked by one class or
session does not block unrelated runnable work. Calls wait at most 30 seconds.
Dropping a waiting admission future or letting it time out removes its queue
entry and releases any reservation made before the caller receives its permit. The health counters report only
fully admitted reservations, including those awaiting delivery to the caller;
`queued` counts only requests still waiting for capacity.

Electron's `HostProcess` treats an explicit `HOST_OVERLOADED` response as
retryable backpressure for renderer-facing calls. It waits 50, 100, 200, and
400 ms between at most four retries, then returns the structured error to the
caller. This retry applies only to an admission rejection; transport failure,
timeout, and errors from an admitted request are never replayed.

### Request

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "method": "tools.execute",
  "params": {}
}
```

### Response

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "result": {}
}
```

### Error

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "error": {
    "code": 1003,
    "message": "PATH_OUTSIDE_WORKSPACE",
    "data": {
      "errorCode": "PATH_OUTSIDE_WORKSPACE",
      "details": {}
    }
  }
}
```

### Notification (server → client, no id)

```json
{
  "jsonrpc": "2.0",
  "method": "permissions.request",
  "params": {}
}
```

## 3. Handshake

On spawn, Electron must call:

### `app.handshake`

Params:

```ts
type HandshakeParams = {
  protocolVersion: 12
  client: "electron-main"
  clientVersion: string
  locale: string // default "en"
}
```

Result:

```ts
type HandshakeResult = {
  protocolVersion: 12
  host: "rust-host-core"
  hostVersion: string
  features: string[]
  capabilities: string[] // does not include "a2a"
}
```

Rules:

1. If protocol major version mismatches → abort boot
2. Electron should exit with actionable error if handshake fails
3. All subsequent calls require successful handshake
4. Version 4 introduced the durable notification inbox and the
   notification-bearing `session.endTurn` result.
5. Version 5 requires the host-owned `session.fork` snapshot operation; a
   version 4 host must be rejected before chat becomes interactive (ADR 0023).
6. Version 6 adds durable model-context checkpoints through
   `session.appendCompaction`; a version 5 host must be rejected before the
   runtime claims automatic context protection (ADR 0030).
7. Version 9 is the frozen ADR 0053/0054 contract: it covers the checkpoint
   Plan artifact/queue, active-turn Plan identity/CAS, explicit approval
   permission, shell catalog identity and dialect pin, streamed command output,
   and scheduled-task mode projection from `config_json`. A v7 or incompatible
   v8 host must be rejected before the UI becomes interactive.
8. Version 10 added the A2A protocol stack (ADR 0147): the host-core A2A broker,
   the `a2a.*` method domain, and the `a2a.task.event` / `a2a.push` host→client
   notifications. The `capabilities` array advertised `"a2a"`; a v9 host that
   could not advertise `a2a` was rejected before the UI became interactive.
9. Version 11 withdraws that stack (ADR 0165 / D326). The `a2a.*` methods and
   `a2a.task.event` / `a2a.push` notifications are gone. Handshake no longer
   advertises `"a2a"`. A v10 host or client is rejected before the UI becomes
   interactive, so a mixed pair cannot call a missing domain.

Protocol v11 is paired with host-core storage schema v23. Schema v12 had added
the A2A tables (`a2a_tasks`, `a2a_messages`, `a2a_artifacts`,
`a2a_push_configs`) via `migrate_v11_to_v12`; `migrate_v12_to_v13` drops those
tables, and v14 adds the plugin-session ownership sidecar and soft-delete
column. Schema v15 adds the Host-owned turn queue, and schema v16 adds the
session collaboration ledger and its turn-queue binding. Schema v23 adds
`sessions.title_source` to preserve default, manual, and plugin-generated title
ownership. A fresh database
creates neither A2A tables nor unowned plugin-session rows. The schema version is an
internal persistence invariant, not an additional JSON-RPC field; the
checkpoint architecture remains host-owned.

## 4. Method catalog (MVP)

### App
- `app.handshake`
- `app.health`
- `app.getVersion`
- `app.getOnboarding` — inline onboarding checklist state (D031)

`app.health` returns a diagnostic `toolBudget` object:

```ts
type ToolBudgetHealth = {
  active: number
  queued: number
  total: number
  shell: number
  reads: number
  mutations: number
  plugins: number
  backgroundTasks: number
}
```

### Workspace
- `workspace.get`
- `workspace.set`
- `workspace.clear`

### Review snapshots (ADR 0043)
- `review.rollback({sessionId, snapshotId})` — verify the current post-tool
  hash, restore the session-owned previous bytes, and return one of
  `rolledBack`, `alreadyRolledBack`, `conflict`, or `unavailable`.

### Projects
- `projects.list` — returns durable project records ordered pinned-first, then
  by last-opened time; includes records materialized by session imports
- `projects.create({ path })` — upserts a durable project record without
  changing the active workspace and returns the host-generated project id
- `projects.remove({ path })` — deletes one durable project row together with
  every session attached to it, removing those sessions' transcript, scratch,
  and review files, the project's durable memory, and the project's learned
  memory keyed by its own path, and never touching the project folder on disk. Idempotent: an unknown path returns
  `{ removed: false, sessionsRemoved: 0 }`. If the path belongs to a stored
  project group, deletion detaches that root in the same flow; deleting the
  primary promotes the first remaining root, and deleting the last root also
  removes the group record. The call is refused (1008 / `CONFLICT`) while any
  attached session has a running turn, before changing group membership, so a
  live turn never loses the transcript it is writing and a rejected delete
  leaves the project group unchanged.
  Native case/separator aliases are reconciled before this ownership check.
  A stored historical symlink spelling remains the selected project rather than
  following a new target. All owned conversations participate in the busy check
  and removal; unrelated projects and their automation/memory remain untouched.
  Schema v29-to-v30 backs up and repairs stored aliases (storage spec §Native
  project path aliases); no method or protocol version changes.
- `project.memory.get({ path })` — returns the durable memory for the canonical
  project path, or an empty record when no memory has been saved
- `project.memory.set({ path, entries })` — normalizes and stores visual memory
  entries, derives readable `content`, and validates the 32 KiB limit. The
  derived value is injected into that project's next runtime context as
  user-provided context. `{ path, content }` remains supported for legacy
  callers and returns a memory record without structured entries.
- `project.groups.list` — returns one host-owned logical group per named
  project. Existing path-only records are compatibility `legacy` groups.
- `project.group.create({ name, folders })` — validates the display name and
  local directories, stores the ordered roots, and returns the new group
  without changing the active workspace. A non-legacy root cannot belong to a
  second group. A merge that would push the group's pinned memory past the
  32 KiB cap is refused with `PROJECT_MEMORY_TOO_LARGE` (spec 08 §3.11) and
  stores nothing.
- `project.group.rename({ groupId, name })` — persists the group display name.
- `project.group.update({ groupId, name, folders, primary? })` — edits the group
  name and ordered roots. The stored primary root must remain first; naming a
  `primary` promotes that selected root and reorders the roots around it, while
  omitting it keeps the stored primary and refuses dropping it. Duplicate roots
  are removed, a `primary` outside `folders` is rejected, roots owned by
  another non-legacy group are rejected, and a root with existing chats cannot
  be detached. Removed roots are retained as suppressed historical paths rather
  than reappearing as standalone legacy groups. Adding a root whose memory would
  push the group past the 32 KiB cap is refused with
  `PROJECT_MEMORY_TOO_LARGE`, leaving the group, its memory, and the joining
  folders untouched.
- `project.group.memory.get/set({ groupId, entries })` — reads or normalizes
  shared group memory using the existing 32 KiB entry limit.
- `project.group.instructions.get/set({ groupId, content })` — reads or stores
  shared group instructions using a bounded host-owned value.
- `project.group.context({ path })` — resolves the group containing a primary or
  member root and returns its shared instructions and memory for runtime launch.
  Legacy groups return no group context so the path-scoped compatibility APIs
  remain authoritative. Builtin tools default to the primary root; absolute
  paths under registered additional roots use the same canonical containment
  resolver and never become arbitrary external access.

### Learned memory (ADR agent-long-term-memory)

Pinned project memory (`project.memory.*`, `project.group.memory.*`) is
unchanged. These methods own the learned layer, which a session reads through a
session-start snapshot that is frozen for the runtime's lifetime and through the
recall tools.

- `memory.list({ scope?, path?, sessionId?, status?, kind?, limit?, offset? })` —
  entries of one scope, newest first. `scope` is `project` (default) or `user`; a
  project scope resolves from `path` (the desktop manager) or from the session the
  caller names. Returns `{ entries, scope }`.
- `memory.search({ query, path?, sessionId?, kinds?, limit?, recordUse? })` —
  literal search over the active entries of the session's project scope plus the
  user scope, with the trigram FTS index as a prefilter. `limit` defaults to 8 and
  is capped at 20. Hits refresh `lastUsedAt` and `useCount` only with
  `recordUse: true`; the session-start index never does.
- `memory.index({ sessionId?, path? })` — the session-start index. With
  `sessionId` the host resolves the scopes itself: the session's project scope
  (when it has one), the user scope, and — for a `role = 'task'` session — the
  employee that owns it, whose lessons arrive in a **separate** `lessons` array
  with their own 12-line / 2 KiB budget (employee mode 0.5 slice 5). `path` is
  the older project-only shape for a caller without a session. Explicit entries
  come first, then by recency of use, bounded to 40 entries and 6 KiB; without a
  session or path the snapshot is the user scope alone. Returns
  `{ index: { entries, omittedCount, bytes, lessons?, omittedLessons? } }`. A
  launch that cannot read it continues without an index.
- `memory.stats()` — the device-local counters the memory manager shows:
  `{ stats: { index: { entries, bytes, omitted, capturedAt }, suggestions:
  { accepted, rejected }, tombstones: { fromExtraction, fromCreate },
  extraction: { day, tokens, runs } } }`. The launch path records the index it
  captured, a suggestion decision records the decision, and a refused write
  records the tombstone that stopped it, split by whether extraction or a user
  write attempted it. None of it is part of a configuration-sync revision, so
  the numbers never leave the device that made them.
- `memory.create({ ... })` — the only create path. Params: `scope`, `path` or
  `sessionId`, `kind`, `content`, optional `rationale`, `origin` (`explicit` |
  `user_ui`, the default | `extracted`), `evidence` (`user_stated`, the default |
  `verified` | `inferred`), `status` (`active`, the default | `suggested`),
  `sourceSessionId`, `sourceMessageIds`, `overrideTombstone`. `overrideTombstone`
  clears a delete and is reserved for the user's own action — the desktop sends
  it from the receipt's "remember again", which uses `memory.rememberAgain`;
  the `MemoryRemember` tool never sets it. `origin` and
  `status` must agree: `extracted` requires `suggested` and `suggested` requires
  `extracted`, so extraction can only propose and only extraction may propose.
  Returns
  `{ entry, duplicate }` when it stores the entry or finds the one already there,
  and `{ rejected: { code, message } }` when a rule refuses it. Rejection codes:
  `MEMORY_EMPTY_CONTENT`, `MEMORY_CONTENT_TOO_LARGE`, `MEMORY_RATIONALE_TOO_LARGE`,
  `MEMORY_INVALID_FIELD`, `MEMORY_CREDENTIAL_DETECTED`,
  `MEMORY_PROVENANCE_REQUIRED`, `MEMORY_TOMBSTONED`. A rejected message never
  repeats the refused text.
- `memory.rememberAgain({ sessionId, turnId, kind, content, scope?, basis?, rationale? })`
  — the transcript receipt's "remember again", the one write that clears a
  tombstone. It is reached only from the renderer, never from `tools.execute`, so
  no model-callable path can undo a delete. The cited evidence is the user
  messages of `turnId`, resolved by the host; that turn may already have ended,
  but it must belong to `sessionId`, and the caller never supplies a message id.
  Returns `{ entry, duplicate }` or `{ rejected: { code, message } }` like
  `memory.create`.
- `memory.update({ id, revision, content?, rationale?, kind?, scope?, path? })` —
  edit an entry. Compare-and-set on `revision`: a stale revision fails with 1008 /
  `MEMORY_REVISION_CONFLICT` and leaves the row unchanged. The provenance of a
  `preference` / `feedback` entry is checked only when the edit changes the kind
  into one of those, because the messages it cites may have been erased with their
  session.
- `memory.archive({ id })` / `memory.restore({ id })` — hide or unhide. Neither
  writes a tombstone, and neither can reach an entry that was deleted: a forgotten
  memory no longer exists, so both answer 1007 / `NOT_FOUND`. Unhiding content that
  a live entry already holds fails with 1008 / `MEMORY_DUPLICATE_CONTENT`.
- `memory.delete({ id })` — forget: erase the entry, its full-text index entries,
  and record a content-free tombstone that blocks the same fingerprint and the same
  source messages. The text cannot be read back or restored afterwards. Idempotent;
  returns `{ ok }`, which is `false` when the id is already gone.
- `memory.suggestions.list({ scope?, path?, sessionId?, limit? })` — the
  suggestion inbox for one scope: pending proposals oldest first, plus `count`,
  the scope's whole backlog. Each entry is a normal `memory.list` shape with an
  extra `quotes` array — up to three of the cited user messages of the entry's own
  source session, each `{ id, seq, createdAt, text }` with the text
  display-bounded to 240 characters. This is what makes a suggestion reviewable:
  the user sees the words it came from. A quote whose message has since been
  erased simply does not appear.
- `memory.suggestions.decide({ id, decision })` — `accept` activates a suggestion
  and returns `{ entry }`; `reject` erases it, writes the same tombstone, and
  returns `{ rejected: true }`. An id that is not a pending suggestion answers
  1007 / `NOT_FOUND`.
- `memory.session.get({ sessionId })` / `memory.session.setExcluded({ sessionId,
  excluded })` — per-session extraction state, including "don't learn from this
  conversation".
- `memory.curation.activate({ scope | path | sessionId, ids, reason? })` — turn
  suggestions of that scope into active notes (ADR learned-memory-consolidation
  §6.1). Only `origin = extracted` / `status = suggested` rows are eligible and at
  most one pass cap moves per call, so a backlog drains over several calls.
  Answers `{ report: { batchId, activated, skipped, cap, capped } }`. Every
  activation records a revision row, which is what makes the manager's undo work.
- `memory.curation.dirtyScopes()` — the scopes with something to curate, oldest
  change first: `{ scopes: [{ scope, key }] }`. The pass takes one at a time.
- `memory.curation.claim({ scope | path, owner, day, leaseMs? })` — take one
  scope's lease. Answers `{ claimed: true }` or `{ claimed: false, reason }` with
  `already-ran-today` (this scope spent its day) or `busy` (another pass holds the
  lease). The day is stamped at claim time.
- `memory.curation.input({ scope | path })` — what one pass may read:
  `{ input: { scopeKind, scopeKey, changed, neighbours, others, bytes, cap } }` or
  `{ input: null, skipped }` with `nothing-changed`. The host assembles it from that
  scope's own notes only — the changed ones, up to five same-kind full-text
  neighbours of each, then the rest newest first, inside 24 KiB. Each note carries
  `id`, `kind`, `origin`, `evidence`, dates, content, rationale, its `revision`,
  and `rewordable` / `userEdited`. No transcript, tool output, or workspace content
  is ever part of it.
- `memory.curation.apply({ scope | path, items })` — apply one pass's items, each
  `{ op, targetIds, targetRevisions, content?, reason?, kind? }`. The host
  validates and caps them in one transaction (§ ADR learned-memory-consolidation
  4): a per-pass cap of `min(8, max(1, 20 % of the scope's active notes))`, the
  user's quiet window, the same write rules for a merge result, a per-target
  revision check that voids the whole item (`stale`), and the rejection table.
  Answers `{ report: { batchId, applied, cap, outcomes, capped } }`, where each
  outcome's `result` is `applied`, `stale`, `capped`, `rejected`, `user-edited`,
  `explicit-reword`, `already-undone`, `tombstoned`, or one of the
  `MEMORY_*` refusal codes.
- `memory.curation.complete({ scope | path, owner, day })` /
  `memory.curation.fail({ scope | path, owner, error })` — release the lease after a
  pass, or record its failure (which increments `attempts` and keeps the dirty
  flag). The failed text is a code, never note content.
- `memory.curation.list({ scope | path, sinceDays? })` — the scope's recent
  automatic changes, newest batch first: `{ records, changes, days }`. A batch
  whose rows were all undone is left out.
- `memory.curation.undo({ batchId })` — undo one batch. Every row is first
  compared against its `after` snapshot; a note that moved since (the user's edit,
  a sync apply) answers 1008 / `MEMORY_UNDO_CONFLICT` with nothing written, and an
  already-undone batch answers 1008 / `MEMORY_UNDO_ALREADY_DONE`. Success is
  `{ undone }`.
- `memory.extraction.claim({ sessionId, owner, leaseMs? })` — take the per-session
  lease. Returns `{ claimed: true, state }`, or `{ claimed: false, reason }` where
  `reason` is `busy` (another run holds the lease) or `excluded` (the user set
  "don't learn from this conversation"). The two are both refusals but not the
  same fact, so the service never reports the user's own decision as a race.
- `memory.extraction.input({ sessionId })` — what one run may read:
  `{ input: { sessionId, scopeKind, scopeKey, cursorSeq, messages, summary?, bytes } }`
  or `{ input: null, skipped }` with `skipped` one of `excluded`,
  `scheduled-run`, `imported`. An isolated worktree session (ADR 0329) is **not**
  skipped: it is ordinary project work under the main project's memory identity.
  The host assembles it because
  it owns the rule for user-authored input: messages with a real turn, role
  `user`, not claimed by `session_collaboration_messages`, at or after
  `cursorSeq`, oldest first, plus the latest compaction summary, inside a 16 KiB
  budget (summary at most 4 KiB, cut on a character boundary). `cursorSeq` is the
  next sequence to read, so a message that did not fit stays unread.
- `memory.extraction.budget({ day, tokens? })` — the device-local daily ledger
  keyed by the caller's local `YYYY-MM-DD`. Without `tokens` it reads
  `{ budget: { day, tokens, runs } }`; with `tokens` it adds one run's usage
  first. A stored counter from another day reads as `0`, so a spent budget
  clears itself at the user's midnight without a reset job.
- `memory.extraction.complete({ sessionId, owner, cursorSeq })` /
  `memory.extraction.fail({ sessionId, owner, error })` — the cursor and lease the

`tools.execute` with `toolName: "MemoryRemember"` is the explicit write the tool
of the same name performs. It takes `{ content, kind, scope?, basis?, rationale? }`
and stores one `active` entry with `origin = explicit`; the transport's
`sessionId` and `turnId` are the provenance, so no argument can name a session, a
turn, or a message. Results: `{ entry, duplicate, note }` with
`entry = { id, kind, scope, content, rationale, revision, createdAt }` when it
stored or found the entry, and the usual tool outcome `{ error, code }` when a
rule refused it — `MEMORY_CREDENTIAL_DETECTED`, `MEMORY_PROVENANCE_REQUIRED`,
`MEMORY_TOMBSTONED`, `MEMORY_INVALID_FIELD`, `MEMORY_CONTENT_TOO_LARGE`,
`TOOL_TURN_CANCELLED`, `TOOL_DENIED`, `INVALID_ARGUMENT`. A refused write never
repeats the refused text. The entry's `revision` is what the receipt's Edit
passes back to `memory.update`.
  optional extractor uses. Only the lease owner may advance the cursor or record a
  failure, and the cursor never moves backwards.

### Secrets
- `secrets.set`
- `secrets.delete`
- `secrets.has`
- `secrets.getForRuntime` — main/host only, never reachable from the renderer
- // never `secrets.get` to renderer logs

A provider row has two independent refs — `secret:provider:<id>:api_key` and
`secret:provider:<id>:oauth` (D237/D240). The generic methods above serve both, so a
vendor-account credential needed no new host method. `ProviderPublic` therefore
reports `hasSecret` (true for **either** credential), `hasOauth`, and the
non-secret `oauthAccountLabel`; `providers.create` / `providers.update` accept
`oauthAccountLabel` and optional `headers` (stored in `config_json.headers`,
cleared with `{}`), and `providers.delete` clears both refs for
exactly one row. Login orchestration and token refresh stay in Electron main
and never reach this protocol — see [14-secrets-storage](14-secrets-storage.md)
§10. An OAuth row's headers are edited after the account exists and apply
to later refresh and inference; the vendor picker does not collect them.

### Settings
- `settings.get`
- `settings.set` — optional `networkProxy` (`system` / `direct` / `custom`).
  Custom requires an `http`/`https`/`socks5` URL. host-core uses the stored
  value for marketplace `curl --proxy` and does not put it on process env.

### Sessions
- `session.list` — returns summaries with host-authoritative `messageCount`
  alongside the existing session metadata
- `session.create` — accepts optional `thinkingLevel` and optional
  `inheritPermissionFromSessionId`; when present, the host copies the existing
  session's persisted permission mode atomically, while omission preserves the
  existing `inherit` default. Missing/null thinking level defaults to `off`.
  Optional `isolated: true` (ADR 0329) also requires `projectPath` and gives
  the new session its own git worktree before it returns; if the worktree
  cannot be created the session is deleted again and the call fails with a
  `WORKTREE_*` error (§7).
- `session.fork` — accepts `sessionId`, an optional caller-provided display
  `title`, and optional `throughMessageId`; creates
  one independent session from the source's current active canonical
  transcript, truncated inclusively at the selected message when supplied.
  The child inherits project/provider/model/mode/thinking and
  permission configuration, receives new message/tool-call ids, and starts
  without turns, revisions, notifications, artifacts, grants, or scratch data.
  Missing sources or anchors return `NOT_FOUND`. While a Desktop source runs,
  only a completed assistant prefix containing no indexed messages owned by a
  running turn is allowed. This check and publication share the host RPC lock.
  Whole-session, non-assistant, streaming/error, or live-turn anchors return
  `CONFLICT`, normalized by Electron to `AGENT_BUSY`. The source turn continues
  without sharing runtime state with the child.
- `session.get` — accepts an optional renderer read window:
  `messageBefore` is the exclusive zero-based end offset, `messageLimit` is
  the positive page size, and `contentLimit` is the positive character budget
  for the derived display projection. The response includes
  `messageStart` and `hasMoreBefore` when a window is requested. Omitting all
  three options returns the complete lossless UI projection for sidecar and
  mutation callers. Window offsets are physical transcript message-line
  positions, clamped against the cached transcript layout rather than the
  deduplicated session index counter, and a window is served by seeking to its
  first selected line instead of scanning the history before it.
  Optional `messageAround` centers that window on a stable message ID resolved
  against the canonical file, requires `messageLimit`, and excludes
  `messageBefore`. Missing IDs return no session. Optional `messageBeforeId`
  ends the window where a stable message ID begins — the `messageLimit`
  messages immediately older than it — which is the shape a backwards paging
  client has (`beforeItemId`); it requires `messageLimit` and excludes both
  `messageAround` and `messageBefore`. An ID the transcript no longer holds
  (a compaction rewrote it after the caller read a page) returns an empty
  window with `hasMoreBefore: false` rather than the tail, because answering
  with newer messages would replay them into the client's older-page slot.
  The focused user/assistant message retains its complete text; neighboring
  text and tool fields stay capped. `contentLimit` also applies to the
  compaction records: a display read drops the newest checkpoint from
  `compaction` (it is the last entry of `compactions`, so sending both sent the
  same 599 KB record twice on a real session), drops each record's
  `retainedTail` and `details.systemMessageJson` (model-facing payload no
  renderer reads), and caps each `summary` at the same budget. The checkpoint
  identity a renderer uses — `id`, `throughMessageId`,
  `details.generation`, `details.strategy`, `details.fallback` — survives.
  An uncapped read keeps every field, because the sidecar rebuilds the model
  context from them. Bounded reads also return exclusive
  physical `messageEnd` and `hasMoreAfter` to support contiguous forward pages
  (ADR session-content-search).
  When the selected message has `parentToolCallId`, optional `navigationParent`
  contains the latest matching Task tool-call projection from the same canonical
  transcript. It is capped separately and does not widen the window or alter its
  cursors. Ordinary and uncapped reads omit this navigation-only field.
- `session.delegations({ sessionId })` — read-only roster summaries for the work
  panel. Returns `{ sessionId, messages }`, where each message is one
  delegation start reduced to identity, agent, brief, status and timing, plus
  the `TaskWait`/`TaskList`/`TaskStop` counters that settle a status. The read
  covers the whole persisted transcript rather than a `session.get` window, so
  the oldest delegation of a long session stays discoverable, and it never
  carries a delegate's conversation or report: a single brief is capped, and a
  lifecycle row is reduced to its counters. The method derives no status and
  mutates nothing.
- `session.delegation({ sessionId, delegationId })` — read-only conversation of
  one delegation chain, resolved through `resume` links (a link may name a
  prior delegation id or a bare call id). Returns
  `{ sessionId, delegationId, messages, truncated }`. `messages: null` means the
  session no longer has that delegation. Each text field is capped and the whole
  response has a total budget; `truncated` reports that the budget ended the
  conversation early instead of silently shortening it. Lifecycle rows are
  filtered to the entries naming this chain, so the detail's status matches the
  roster row that opened it. An unknown session is `NOT_FOUND`.
- `session.delete` — for an isolated session, also removes its worktree and
  branch (discarding unmerged work)
- `session.getScratchPath` — the session's scratch directory (D114), created
  on demand
- `session.rename({ id, title })` trims and validates the title at the host
  boundary. It accepts 1–80 Unicode code points and returns `{ ok: boolean }`;
  blank or overlong titles are `INVALID_PARAMS`. A successful rename changes
  title metadata and marks the title source `manual`; it does not update
  `updated_at`, transcript content, message count, or historical notification
  title snapshots.
- `session.deriveTitle({ id, title })` applies the deterministic first-prompt
  fallback and returns `{ updated: boolean }`. It validates the title with the
  same 1–80 code-point rule, then writes only when the stored title is still a
  recognized placeholder whose title source is `default`. The write keeps that
  source so a title plugin can still replace the derived text, and it does not
  update `updated_at`, transcript content, or message count.
- `session.autoTitle({ id, expectedTitle, title })` composes a model title for
  an untouched session (ADR 0323 amendment, 2026-10-17). It validates `title`
  with the same 1–80 rule, then applies the `set_automatic_session_title`
  compare-and-set: the write lands only while the stored title still equals
  `expectedTitle` with the `default` source, so a manual rename or an earlier
  generated title wins the race. Returns `{ updated: boolean }`.
- `session.autoTitleContext({ id })` returns the bounded first-turn context the
  built-in title generator needs — `expectedTitle`, the first persisted user
  message (≤1,000 characters), the first assistant reply (≤500 characters),
  and the session's `providerId/modelId` key — but only while the title source
  is still `default`. It answers `null` once a manual or generated title owns
  the session, so the caller skips generation entirely and a session is never
  renamed twice by later messages.
- `session.retitleContext({ id })` returns the current title and model key for
  a post-compaction re-title, but only while the title source is still
  `default` or `generated`; it answers `null` for a manual rename, so the
  caller never spends a model call on a user-chosen name. It carries no
  transcript text — the naming input is the compaction summary the caller
  already holds.
- `session.retitleFromCompaction({ id, expectedTitle, title })` refreshes a
  session title after a context compaction. It applies a compare-and-set that
  replaces a `default` **or** `generated` title (the conversation's subject
  legitimately drifts) but never a `manual` rename. Returns `{ updated: boolean }`.
- `session.configure` — atomically persists `mode`, `providerId`, `modelId`,
  and optional `thinkingLevel` (`off|minimal|low|medium|high|xhigh|max|omit`)
  for the next pi turn; omitting/null
  `thinkingLevel` preserves the current value; invalid modes or levels return
  `INVALID_PARAMS`; mode is `plan | goal | agent` and changing any session
  configuration is allowed only while idle and without a pending/queued/running
  Plan or Goal record
- `session.moveProject({ sessionId, projectPath })` moves an idle session to a
  project and returns `{ session }` carrying the canonical project path. It
  upserts the project row and updates only `sessions.project_id` and
  `updated_at`; transcript, revisions, artifacts, notifications, and scratch
  data stay with the session. Blank ids or paths are `INVALID_PARAMS`, an
  unknown session is `NOT_FOUND`, and a session with a running turn is
  `CONFLICT` so a live agent never switches instruction roots mid-turn.
  An isolated session is refused with `WORKTREE_MOVE_UNSUPPORTED`.
  Additive RPC; no protocol version bump.
- `session.appendMessage`
- `session.saveInflightMessage` — Electron-main-only checkpoint of the
  assistant reply currently streaming, including the finished `message_end`
  snapshot: `{ sessionId, turnId?, message }`
  atomically replaces `sessions/<id>.inflight.json` (D299, D327, spec 04 §2.1).
  Returns `{ ok, saved }`; `saved` is false for a message without visible text
  or for an id that is already indexed (the final row landed first), and in the
  latter case any leftover checkpoint is removed. Non-assistant roles are
  `INVALID_PARAMS`-class failures. A `completed`/`error` `session.endTurn`
  deletes the file only when that id is already indexed.
- `session.recoverInflightMessages` — Electron-main-only post-drain sweep
  (D327). Promotes leftover checkpoints whose final row never landed,
  including `completed` turns as `complete`. Boot recovery skips completed
  leftovers so the outbox can append first. Returns `{ ok, count }`.
- `session.appendCompaction` — sidecar-only append of the newest typed
  model-context checkpoint. It requires non-empty checkpoint/summary/boundary
  ids and non-negative `tokensBefore`; it does not insert a message/search row
  or change the visible transcript projection
- `session.replaceMessages` — atomic transcript rewrite (temp-file rename +
  one index transaction, D119) used by message delete and unanswered
  renderer smart-stop undo; it preserves the
  newest checkpoint only while both its boundary and optional first-kept id
  remain valid in the rewritten prefix, and it carries each surviving message's
  owning `turn_id` across the rewrite. It is only safe from a caller that owns
  the whole transcript for the duration of the call: any rewrite from a snapshot
  taken outside the RPC lock can delete a message appended in between.
  Regenerating and retrying use `session.truncateFrom` instead so the kept
  prefix never crosses the JSON-RPC pipe (ADR 0216)
- `session.truncateFrom` — host-owned suffix cut for regenerate / retry /
  edit-resend: `{ sessionId, fromMessageId?, truncateBefore? }`. Identity
  wins; an unknown `fromMessageId` is `NOT_FOUND`. Under the state lock it
  aborts a leftover running turn, archives the discarded regenerate tail
  (refreshing the stamped variant, or minting an inactive one), rewrites the
  kept prefix, and drops the in-flight checkpoint. Returns
  `{ ok, keptCount, discardedCount, abortedTurnId, revision }` where `revision`
  is the pager stamp for the upcoming user prompt, or null when the discarded
  tail has no user root. No transcript snapshot is in the request or the
  result. Additive on protocol v11 (ADR 0216)

- `session.saveRevision` — archive a regenerate branch under
  `(sessionId, rootUserId)`. With `revisionIndex`, refresh that existing
  variant's payload in place (the branch grew since it was archived) instead
  of minting a new index; the DB row keeps its identity and active flag and
  only `message_count` changes
- `session.saveActiveRevision` — archive the branch of the newest
  revision-bearing user root as its active revision and stamp that root's pager
  metadata, all under the RPC lock. The stamp rewrites one transcript line
  instead of the file, so a concurrent `session.appendMessage` survives.
  Returns `{ saved: null }` when the session owns no regenerate history.
  An already-archived active variant is refreshed, not skipped.
  Turn-completion callers use this instead of
  `session.get` + `session.replaceMessages`
- `session.listRevisions` — list linear variants for a root user family
- `session.activateRevision` — replace live transcript with `prefix + branch`
  and stamp root pager metadata. Before the switch it re-archives the live
  branch of that family from the durable transcript (refreshing the variant
  the live root's `activeRevision` stamp names, or storing a stamped but
  never-archived branch as its own variant), so nothing appended since the
  last archive is lost. When the family is present in the durable transcript,
  the prefix in front of the restored branch is taken from there rather than
  from the caller. Surviving messages keep their owning `turn_id`
- `session.beginTurn({ sessionId, origin, providerId?, modelId?,
  sessionMessageId? })` — starts one durable turn and writes `turns.origin`.
  `origin` is required: `owner` when the person's own words started it, `host`
  when Main started it (item mail, a wait firing, the greeting, a check-back).
  Only Main's internal paths may send `host` — the renderer's `agentPrompt`
  handler discards any origin a client sends and records `owner`, a RACP turn is
  always `owner`, and a queued turn carries the column into `turn_queue.origin`
  so a restart restores the same answer. When `sessionMessageId` is present,
  host-core atomically verifies that the queued collaboration delivery targets
  this session, rechecks its permission ceiling, claims the delivery, and binds
  the new turn to its message id. A collaboration turn cannot be started from
  caller-supplied replacement text. The response includes `turnId` and nullable
  `sessionMessageContent`: the Host-owned content **after** claiming. Both the
  Electron prompt path and headless RuntimeService persist and send that content
  rather than their pre-claim snapshot. For a completion wake, the same
  transaction claims up to 64 queued receipts for the same target, owner and
  permission ceiling. The primary body retains its existing outcome fields and
  gains `completions: [{ origin, content }]` for **additional receipts only**.
  The first result stays exclusively in the legacy top-level fields, and its
  origin stays on the enclosing session message. Each additional entry retains
  its own ledger identity and exact receipt body, so every original result
  appears once in the model input. The 64-receipt bound includes the first
  receipt. Final serialized UTF-8 content is bounded to
  96,000 bytes for multi-report envelopes; a legacy single message keeps its
  existing send limit without truncation. Overflow stays queued. Host-linked replies with `kind=message`,
  `notifyOnCompletion=false` and no mandate share this report path; independent
  tasks, messages requesting completion, and unlinked ordinary messages do not.
  Explicit primary replies use `{ content, completions }` only when batched;
  single replies and completion primary fields retain their existing encoding.
  Every ledger row keeps its original body for result reads and idempotency.
- `session.queuePush` / `session.queueList` / `session.queueRemove` /
  `session.queuePrioritize` / `session.queueReorder` — the Host-owned turn queue
  (D386 / ADR 0213 / ADR 0265, schema v18); push is idempotent per principal and
  key, bounded at eight entries per session. `queuePrioritize` appends an entry
  to the end of its session's priority block (`priority = MAX + 1`) and refuses
  an already promoted entry with `CONFLICT`; `queueReorder` swaps one
  non-promoted entry with its adjacent non-promoted neighbour and reports
  `{ moved }`. Listing and delivery order is `priority ASC` for promoted entries
  followed by `position ASC` for the rest
- `session.endTurn({ ..., quiet? })` — atomically moves a running turn to its
  terminal state and conditionally returns the newly created notification for
  `completed`/`error`; returns no notification when `createNotification=false`,
  for `aborted`, or for an already-terminal turn. `quiet: true` asks for silence
  and is honoured only when the turn's own `turns.origin` is `host`
  (`turn_quiet::effective_quiet_in`, read inside the settlement transaction); the
  answer always carries `quiet` — the effective decision, not the request — and a
  missing row, a missing origin, an unknown origin or no request all answer
  `false`, so the person is notified. A quiet `completed`/`error` writes no
  notification row; Main forwards the answer to the Agent Host, which suppresses
  the desktop's chime, banner and toast, the sidebar unread count and the RACP
  `turn.completed` push for that turn. It also settles the session's in-flight
  reply checkpoint (D299): `completed`/`error` remove it; `recoverInflight: true`
  (sent when the sidecar is gone and no final row can follow) promotes a
  checkpoint whose final row never landed into the transcript as an `aborted`
  assistant message and returns it as `recovered`; a plain `aborted` (user
  Stop) leaves the checkpoint for the arriving final row to supersede
- `session.import` — atomically imports one converted session; a non-empty
  project path is normalized and upserted into `projects` before the session
  references it; returns `{ imported, skipped }`

Plugin-owned session methods are additive to protocol v11 and are called only by
Electron main after plugin permission and manifest-source checks:

- `plugin.session.import` — import one host-owned session with an idempotency
  key `(pluginId, source, externalId)`; the host generates ids and binds to a
  project only when the caller supplies an existing `projectId` created by
  `projects.create`; the historical `projectPath` remains metadata
- `plugin.session.importBatch` — bounded `skip` or all-or-nothing `fail` batch
- `plugin.session.list` / `plugin.session.get` / `plugin.session.listMessages` —
  read only the calling plugin's active imported sessions
- `plugin.session.autoTitleContext` — under Electron's `session.autoTitle`
  permission, return only the first user prompt (≤1,000 characters) and first
  assistant reply (≤500 characters) for an active `default`-titled session
- `plugin.session.setAutoTitle` — validate a title and update only when the
  expected title and `default` source still match; returns `{ updated }`
- `plugin.session.rename` — rename an owned active imported session
- `plugin.session.delete` — `trash` hides and retains the transcript; `purge`
  removes it and permits re-import
- `plugin.usage.listTurns` — keyset page of completed-turn facts (identifiers
  and token counters, never a message body) for non-deleted sessions. Gated
  in Electron main by `usage.read`. Additive; no protocol version bump.
- `plugin.memory.list` — active-only, bounded learned-memory projection for a
  user scope or one plugin-named project path. Electron main gates it with
  `memory.read` and the `learnedMemoryRead` setting; no write path or protocol
  version bump.
- `plugin.conversations.changes` — one page of the conversation change feed,
  ordered by `(changedAt, sessionId)` where `changedAt` is the newer of the
  session row and its summary row; the cursor predicate runs in SQL. Sessions
  that are deleted, purged, or excluded from learning appear with
  `removed: true`. A purge arrives from `conversation_archive_tombstones` and is
  repeated for every request whose cursor has not yet moved past it, so a
  consumer that dies before handling it still receives it; only a later cursor
  clears the record. A session with no summary yet is listed with
  `summaryRevision: null`. Electron main gates it with `conversation.read` and
  the `learnedMemory.archive` switch.
- `plugin.conversations.summary` — the stored fixed-field summary of one session
  (`revision`, `coveredSeq`, `summary`), or `null`. Same gate.
- `plugin.conversations.transcript` — one turn-ordered page of the redacted
  transcript: user text, agent text, one line per tool call, compaction markers.
  Thinking, attachments, and tool results are dropped by the host projection.
  Same gate; `NOT_FOUND` for a missing or trashed session.
- `conversation.summary.queue` / `.claim` / `.input` / `.complete` / `.fail` /
  `.release` — the summary generator's own methods, called by Electron main
  after the user's switch and the shared daily budget check, never by a plugin.
  The lease, cursor, and attempt counter live in `conversation_summaries`, so a
  restart, a duplicate trigger, or a renderer reload cannot repeat a range or
  lose one. Additive; no protocol version bump.
- Successful plugin session mutations cause Electron main to emit one
  `sessionsChanged` renderer event; the renderer refreshes the session list,
  and plugins do not emit this UI synchronization event.

Host-internal session collaboration methods are additive to protocol v11 and
are called by Electron main only after the reviewed plugin gateway has checked
the plugin permission and active Agent tool invocation. They are not renderer
or general MCP operations:

- `session.collaboration.spawn` — create a bounded Agent worker session that
  inherits the source project's, thinking, and permission configuration, create
  its first `task` delivery, and return the real target `sessionId` plus the
  message record. Worker creation is limited per parent and plugin; a worker
  cannot create another worker.
- `session.collaboration.send` — enqueue a `task` or `message` delivery to an
  existing Agent session. The host binds `sourceSessionId` and `sourceTurnId`
  to the current plugin tool invocation, enforces idempotency, a target inbox
  bound, the source permission ceiling, and a bounded autonomous hop count.
  An optional `mandate` (the confirmed task card) is written **in the same
  insert**: a delivery is authorized when it exists, never a moment later. An
  invalid card refuses the whole call and leaves no row behind.
- `session.collaboration.message` — read one durable delivery by message id for
  Electron's dispatch and provenance paths. Additive `batchable` is Host-derived
  report eligibility. Internal `prepareBatch: true` rechecks the target ceiling
  and freezes the current bounded report inbox, returning the projected batch
  body without rewriting original rows. Each real steering attempt prepares
  once; the post-acceptance claim never rescans. Refused attempts consume no
  members; retries and automatic `beginTurn` rebuild from current queued rows.
  The projection is not exposed by `SessionResult`.
- `session.collaboration.status` / `session.collaboration.result` — return a
  bounded status/result projection without loading a complete worker
  transcript. `result` may select a delivery by `messageId` or `turnId`.
- `session.collaboration.pending` — list queued completion callbacks for the
  Electron drain; `fail` records a dispatch failure and creates the requested
  failure callback once; `settle` derives the result from the persisted turn
  and creates at most one completion callback per worker execution, requester,
  owner, permission ceiling and terminal status. The execution includes both its
  owning delivery and steering deliveries (`host_turn_id`); every original
  delivery remains individually queryable. A final explicit answer to any
  completed input suppresses the group's redundant success receipt.
  A delivery whose turn answered the sender through `SessionSend` as its last
  real work writes no callback: that answer is the report, and a receipt for
  the same settled row would wake the sender a second time. A reply the turn
  kept working after was progress, so the callback still arrives. The settled
  row keeps its `result`, so `session.collaboration.result` still answers, and
  a `failed`, `cancelled`, or `interrupted` outcome always writes its receipt.
  `restart` discards every unsettled execution state of exact currently-bound
  turns while retaining the target session and history.
- `session.collaboration.steered` — claim a queued delivery that a turn which is
  **already running** accepted as steering input (schema v46, ADR 0265). The
  carrying turn must be the session's own running turn; a row that is already
  claimed or settled answers `CONFLICT`, and repeating the same claim is a
  no-op. A `completion` receipt is settled to `completed` in the same
  transaction (a receipt never triggers another receipt); every other kind is
  marked `running` with `host_turn_id` set and closes when that turn is
  settled. Without the claim the row stays `queued` although its content is in
  the transcript, and the next `pendingDispatch` drain starts a second turn for
  it. When a prepared batch exists, the transaction claims only its frozen
  companions with the same carrier; a legacy claim without preparation touches
  only its primary. Queue removal and queue-change notification happen after
  this claim/compensation. Transcript provenance accepts the Host-frozen body
  whether append precedes or follows the claim; caller-authored batch bodies
  remain invalid.
- `session.collaboration.mandate` — attach the frozen task card (the Mandate of
  ADR `bot-sessions-and-steward`) to one queued delivery. Only before the
  delivery starts, and only once: the same card again is idempotent, a different
  one is `CONFLICT`. The host validates only what it can act on
  (a concrete `permissionMode` and the size bound) and stores the encoded card
  opaquely; the shared codec owns the shape.
- `bot.list` / `bot.create` / `bot.update` / `bot.dismiss` — the employee surface
  (§ADRs bot-sessions-and-steward).
  Each edits a session's `role` and `bot_profile_json`; `bot.list` also answers
  the status point, derived from the session's latest delivery stage. Dismissing
  sets the role back to `user` and keeps the conversation. `bot.create` accepts
  an optional `modelKey` (`providerId/modelId`), which is the model the employee's
  tasks inherit. Since ADR 0341 no desktop surface creates or dismisses an
  employee; the methods stay for the plugin host and for the Super Agent plugin
  that will own them. `bot.update` writes the
  profile and the session title together, so a rename is one fact. It announces
  both `botsChanged` and `sessionsChanged`, because the renderer keeps the roster
  and the session list in separate stores and the conversation topbar reads the
  session title — neither learns of the rename from a poll.
- `bot.forTaskSession` — the employee a **task session** belongs to (slice 6):
  `{ employee: { sessionId, profile } }`, resolved through `tasks.session_id`, or
  `{ employee: null }` when the session is not a task's own. Main reads it per
  launch so a task runs under its role's definition.
- `team.norms.get` / `team.norms.set` — the team norms (slice 6), one versioned
  row in the local `kv` table (`team`/`norms`). Three sections
  (`communication`, `scope`, `delivery`), each ≤ 1 000 characters and ≤ 2 500 in
  total; an over-long write is refused with `LIMIT_EXCEEDED`, and an all-blank
  write deletes the row. `{ norms: null }`-equivalent (empty sections) means
  "none written". Since ADR 0341 the desktop writes nothing here and no turn
  injects the norms: the row is kept untouched for the Super Agent plugin, which
  will decide what a turn does with it.
- `task.restart` — start a task again after the startup fence interrupted it. The
  host writes one new delivery from the same sender with the same Mandate,
  re-points `tasks.delivery_id` at it and leaves it `queued`; the operation is
  idempotent per interrupted delivery, so a double click is one restart. It answers
  `{ task, delivery }`, and Main starts that row: the host wrote it, so Main never
  sends one of its own. The new delivery keeps the replaced row's
  `notifyOnCompletion`, so work a reassignment handed over stays silent when it
  finishes while a card-dispatched task still reports its result.
- `task.waiting.open` — a **task session** is blocked on one structured request.
  `sessionId`, `requestId`, `kind` (`ask` | `permission`), and the request's own
  words: the AskTool `question` with its `options`, or the permission's `toolName`
  and `reason`. Bounded (question 500 characters, options 4 x 160), appended to
  `tasks.waiting_json` (at most 8, newest kept), and the stage becomes
  `person/answer` in the same transaction. Electron main calls it from the one
  funnel every interactive runtime event passes through, so a subagent's question
  is included; the host ignores a session that is not a task's.
- `task.waiting.close` — one request is no longer open. Named by `requestId`
  alone (`sessionId` is a hint), so a handler that only knows the id — a phone
  reply over RACP, an MCP client, the task session itself — closes the same entry.
  Closing the last request of a turn that is still running returns the task to
  `working`; after the turn ended the stage stays what the turn wrote. Idempotent,
  and silent: the person already acted.
- `task.report` — the task's own structured outcome, in two shapes:
  `{ sessionId, status: "ready", summary, acceptance: [{ criterion, met, note? }],
  leftovers }` when the work is done, and `{ sessionId, status: "blocked", where,
  tried, suggestion }` when it is stuck. `sessionId` is filled from the transport,
  never from the model's arguments; a session that is not a task's is refused.
  A `ready` report writes `tasks.result_json` and **does not move the stage** — the
  turn ending is what writes `person/accept` — while a `blocked` report writes
  `blocker_json` and moves the stage to `blocked` in one transaction. Any other
  status is refused.
- `task.accept` — the person accepts the work. Writes `tasks.accepted_at` and
  nothing else: the task stays open, its completion card stays reachable so the
  merge can still be done, and only the sidebar's waiting count drops it.
  Idempotent — a second click keeps the first timestamp. A new turn of the task's
  own session clears the stamp together with `result_json`.
- `task.delivery.check` — can this task be merged, and if not, why. Answers
  `{ canMerge, reason?, reasonDetail?, prUrl?, checks?, changes?, elapsedMs?,
  usage? }`. `reason` is a stable code (`pr-unreadable`, `pr-missing`,
  `ci-missing`, `ci-running`, `ci-failed`, `conflict`, `mergeable-unknown`,
  `review-required`, `no-project`, `conflict-local`, `nothing-to-merge`,
  `preview-failed`, `relay-fork`, `relay-unreadable`) that the renderer translates; a
  fact that cannot be read is a refusal, never a pass. `relay-fork` is a chain with
  two steps behind one: no step of it is provably last, so the card is greyed out
  with `reasonDetail` naming the step that forks, and `task.delivery.merge` and
  `task.relay.handoff` refuse it outright rather than pick a branch.
  `relay-unreadable` is a chain that cannot be walked at all — two steps that link
  to each other, or a chain longer than any chain can be: the same two calls refuse
  it, and `reasonDetail` is null because there is no step to name. `changes` is the host's own count of the commits on the
  task branch (at most 20) and the files it touched. The renderer calls it once
  when the card opens and again on 刷新 — never on a timer. `gh` is the only
  network read, and its credentials stay `gh`'s own.
- `task.delivery.merge` — accept **and** land the work. The click is the
  confirmation, so nothing raises a permission card: the host runs one fixed list
  of steps per delivery mode (`pr`: `read-pr`, `gate`, `head`, `land`,
  `push-main`, `push-remotes`, `verify-merged`, `delete-branches`, `cleanup`;
  `local`: `preview`, `merge`, `cleanup`), records each one in
  `tasks.delivery_json` before starting the next, and resumes at the first step
  that is not `done` when it is called again — **but only if the previous attempt
  published** (`push-main`, or `merge` on the local path). Everything before that
  is a precondition (the PR's head, its checks, its conflicts) and runs again on
  every attempt; a record that never published is discarded, and a new turn of the
  task's own session clears it as well. Answers `{ merged, task?,
  failedStep?, detail?, published? }` — a failure is a blocked task with
  `blocker.reason = "delivery"`, not an RPC error, because the person's next action
  is that card's 重试. No force-push, no merge commit, no request body ever
  contains a credential.
- `task.relay.handoff { taskId }` — 「接受并交给下一棒」: the person accepts a finished
  step and unlocks the step behind it (employee mode 0.5 slice 7). One
  transaction writes `accepted_at`, `relay_handoff_at`, and `relay_state = ready`
  on the successor, and answers `{ task, handedOffAt, unlocked: [{ taskId,
  deliveryId }], deliveries }`. Only a step in `person/accept` may be handed on;
  a repeat keeps the first timestamp and returns the same deliveries, so a
  retried click cannot start the next step twice. Main dispatches the returned
  deliveries — the successor was authorized when its own card was confirmed, so
  unlocking it is not a second decision.
- `task.relay.detach { taskId }` — 「改从 main 开工」 on a step whose predecessor was
  abandoned (`relay-orphaned`) or whose branch is gone (`relay-base`). Drops the
  edge, clears the blocker, leaves the task `queued`, and answers with the
  delivery to start. Refused for any other blocked task: the host never chooses
  this on its own.
- `task.overlap { projectPath, taskId? }` — what other open tasks in the same
  repository are changing: the files on their branch relative to `main` plus
  their workspace's uncommitted files, and the intersection with `taskId` when
  one is named. Answers `{ readable, reason?, tasks: [{ taskId, shortId, title,
  fileCount }], intersections: [{ taskId, shortId, title, files }] }`, where
  each `files` list is capped at 5. Two steps of one chain are excluded. A git
  read that fails answers `readable: false` — never an empty list, because
  "nobody else touches this file" and "nobody could tell" lead to opposite
  decisions. It is a hint on the card and blocks nothing.
- `task.report` — (blocked) the legacy reading of the same tool, kept in the table
  above for `blocked`:
  `{ sessionId, status: "blocked", where, tried, suggestion }`, each field at most
  600 characters. `sessionId` is filled from the transport, never from the model's
  arguments; a session that is not a task's is refused. Writes `blocker_json` and
  moves the stage to `blocked` in one transaction, and the turn that reported it
  ends by holding that stage.
- `task.reassign` — the same work, under somebody else: the host creates a **new**
  task under the employee the person picked, at `origin = direct`, carrying the
  original goal (the mandate's goal, else the person's words, else the title) and
  the same repository, **and writes the delivery that starts it in the same
  transaction**. There is no card and no second confirmation: the click that names
  the employee is the decision. The answer is `{ task, reassignedFrom, delivery }`,
  the same `delivery` shape `task.restart` answers with, and Main only starts that
  row (see "The delivery a click writes, and who starts it"). The original task is
  untouched and is not archived. The call runs git twice — resolve the repository,
  prepare the new workspace — outside the state lock, so the row it answers with is
  ready to run.
- Stage notices — a task that stops making progress on its own reaches the person
  through the notification inbox, not a conversation: one `task.failed` row whose
  `error_code` is `TASK_FAILED`, `TASK_BLOCKED` or `TASK_INTERRUPTED` and whose
  target is the task's own session. Written in the same transaction that moved the
  stage, under a key of (task, stage, `tasks.stage_seq`) in the inbox's unique
  `request_id` slot, so a repeated write or a restart of the fence adds nothing.
  The audience is the person: a task the person started and a historical
  card-dispatched task are announced the same way. A person's own stop leaves the
  task `blocked` with `reason: "stopped"` and is announced to nobody.
- `task.inspect()` — the hourly inspection (employee mode 0.5 slice 5). A
  deterministic check of every open task; **no model is called**. Answers
  `{ findings: [{ taskId, shortId, title, employeeSessionId, employeeName,
  sessionId, stage, condition, waitedMs, direct, since? }], notified, batch? }`,
  where `condition` is `answer-wait` (2 h in `person/answer`), `accept-wait`
  (24 h in `person/accept` and not accepted), `stuck` (4 h `blocked`, `failed`,
  or an `interrupted` delivery), or `running-long` (a turn running 3 h). One
  `(task, condition)` pair is reported at most once per 24 hours, and one run
  writes one notification-inbox row per finding, carrying the finding's own task
  session and an `error_code` that names the condition (`TASK_ANSWER_WAIT`,
  `TASK_ACCEPT_WAIT`, `TASK_STUCK`, `TASK_RUNNING_LONG`). A retried run is
  idempotent through the row's `(task, condition, batch)` key.
  An empty answer is the normal case and writes nothing.
- `task.experience.pending({ limit? })` / `.claim({ taskId, leaseMs? })` /
  `.input({ taskId })` / `.complete({ taskId, entries })` / `.fail({ taskId,
  code })` / `.skip({ taskId })` / `.list({ employeeSessionId })` — the employee
  lesson lifecycle. `pending` answers the archived tasks that still owe one
  extraction; `claim` moves one to `running` under a lease; `input` assembles the
  task's facts plus the tail of its transcript inside the session extractor's
  16 KiB budget; `complete` writes up to three `fact`/`reference` lessons into
  the employee's `bot` scope (active, extracted, inferred) and marks the task
  `done` — **terminal**; `fail` records a code and an attempt (three at most);
  `skip` records `skipped:disabled` when the switch is off. `list` returns one
  employee's lessons with the task each came from.
- `session.collaboration.report` — record one structured report
  (`progress | waiting | ready | blocked | failed | dropped`) with the worker's
  monotonic `seq` and the derived `stage`. A `seq` that is not greater than the
  stored one is answered `applied: false` instead of moving the task backwards.
  The stage is reported beside the delivery `status`, never in place of it.

A task's stage is written by the host alone, in one function
(`tasks::move_stage`), from facts the host owns: a turn of the task's own session
beginning (`working`) or ending (`person/accept`, `failed`, or `blocked` for a
stop), a structured report, a request opening or closing, and a `TaskReport`. The
turn edges are hooked in `sessions::begin_turn` / `end_turn_settling`, so a task
the person started directly follows its turns exactly like one a card dispatched —
it needs no delivery to move.

The ledger is durable across a host restart. A queued entry with its
`turn_queue.session_message_id` remains held for a new Agent Host controller;
an unclaimed or running delivery is marked `interrupted` by the startup fence
and is never replayed automatically. The fence also announces that interruption
to the person (one `task.failed` inbox row, `TASK_INTERRUPTED`), and the task
reads as `interrupted` through
`tasks.delivery_status` — the stage vocabulary has no word for it — until the
person clicks 「重新开工」 (`task.restart`). Transcript provenance is host-derived and
cannot be forged or removed by `session.appendMessage` or transcript
replacement. Steering (`UiMessage.steering`) into a claimed delivery turn is
additional human input in that session: it does not receive the delivery
origin, and a client-supplied `session_message` is stripped (D597).

The host rejects unknown roles, non-RFC3339 or non-monotonic timestamps, and
oversized/deep payloads. Tool values are sanitized for host-reserved keys. The
per-plugin rolling limits are 10 single imports, 5 batch imports, and 20
deletes per 60 seconds. P2/P3 methods are not present in protocol v11.

### Session Todo checklist

- `todos.get({ sessionId })` returns the committed checklist snapshot for a live
  Desktop session: `{ sessionId, todos, revision, updatedAt }`. Unknown or
  soft-deleted sessions return `NOT_FOUND`; native Pi sessions and blank ids are
  rejected as `INVALID_ARGUMENT`.
- `tools.execute` with `toolName: "TodoWrite"` accepts only `{ todos }` and
  replaces the complete ordered checklist. The host trims content, defaults
  priority to `medium`, truncates overlong Unicode content at 500 characters
  with a warning, demotes later `in_progress` items to `pending`, and rejects
  more than 50 items or malformed values. The owner session and running turn
  come from the trusted transport fields, never from tool arguments.
- TodoWrite is allowed only for an Agent session's own running turn. Plan/Goal,
  delegated, plugin, and MCP calls receive a tool result error and do not mutate
  storage. A successful replacement advances the session revision even when
  `todos` is empty and emits `todos.changed` after the transaction commits.
  The event payload is the same complete snapshot returned by `todos.get`.
- SQLite ownership is host-core only. The renderer receives snapshots through
  Electron Main IPC, keeps them by session id, and ignores revisions older than
  or equal to the cached revision. Remote RACP sessions are local-only for this
  vertical slice because RACP v1 has no Todo snapshot operation.

### Stats

- `stats.getTokenUsageHistory` — roll up completed `turns` token columns and
  `usage_json` cache/reasoning fields into local-calendar `day` / `week` /
  `month` buckets. Additive RPC; no protocol version bump. Default range is
  bounded (53 weeks / 52 weeks / 24 months). `week` uses ISO week year.
  Empty buckets in range are returned as zero rows so a calendar consumer sees a
  complete window. `session.endTurn.usage` is the durable turn total: parent
  assistant messages plus settled subagent usage, not a rewrite of
  `message.usage`. The user-facing dashboard is plugin `pi.token-insights`
  (D335 / ADR 0173), not a Settings destination.

### Plan and Goal state and approvals

Both contract kinds share these methods; the optional `kind`
(`plan | goal`, default `plan` so a pre-D198 sidecar still works) selects which
contract is being negotiated.

- `plans.enter` — accepts only the active Agent turn's `sessionId`, `turnId`,
  and `toolCallId` plus the `kind`; host-core performs the mode transition to
  that kind's mode with a compare-and-swap update and emits `plans.changed`
  carrying the `kind`. An unrecognized `kind` fails with `INVALID_PARAMS`
- `plans.submit` — writes the host-owned artifact under the kind's directory and
  creates a pending proposal whose `kind` is persisted on the row
- `plans.pending` — returns only pending approval rows, the session planning
  state, and the `kind` of the contract being negotiated (the pending row's kind,
  falling back to the session's own contract mode); renderer reload does not
  extend the absolute deadline while the host remains alive and does not restore
  terminal cards
- `plans.resolve` — validates one matching approve/reject response and, for
  approval, commits the selected permission mode and `execution_state = queued`
- `plans.queuedExecutions` / `plans.claimExecution` /
  `plans.finishExecution` — consume and transition execution fields on the
  same approval row; the claimed execution reports its `kind` so the sidecar can
  select the matching execution instruction
- `plans.abort` — marks pending approval work interrupted; it never replays or
  changes an already-approved session back to its contract mode

### Scheduled tasks

- `scheduled.list` / `scheduled.create` / `scheduled.update` /
  `scheduled.delete`
- `scheduled.import` — imports task records and normalizes their persisted mode
- `scheduled.run` / `scheduled.finishRun` / `scheduled.listRuns`

The wire `ScheduledTask.mode` is a normalized projection of the durable
`config_json.mode`; create, update, and import map legacy `chat` to `plan` and
default missing values to `agent`. `scheduled.run` reads the selected task's
persisted mode; a `plan` or `goal` task fails with
`PLAN_REQUIRES_INTERACTIVE_SESSION` before creating a session or run. It never
uses `settings.defaultMode` as the task mode.

Canonical thinking levels at the host boundary are:

```text
off | minimal | low | medium | high | xhigh | max
```

Session summaries/details always return `thinkingLevel`. Assistant messages
may return `thinking`; host storage maps it to a canonical content block rather
than appending it to answer `content`.

### Session worktrees (ADR 0329)

Additive `worktree.*` methods; no protocol version bump. Failures use code
1025 with a `WORKTREE_*` string code.

- `worktree.probe({ projectPath })` → `{ available, uncommittedChanges }`, or
  `{ available: false, errorCode, message }` when the project cannot host
  isolated sessions (not git, no commits, detached `HEAD`, git missing or
  older than 2.29, a remote-host project — `WORKTREE_REMOTE_UNSUPPORTED`, …).
  `session.create` refuses `isolated: true` for a remote-host project with the
  same code before any session is created.
- `worktree.preview({ sessionId })` → `{ preview }` with the commits and files
  that would land and a `previewToken`. The token covers the session `HEAD`,
  the project branch tip, the conflict state, and the full content of every
  uncommitted and untracked file.
- `worktree.merge({ sessionId, previewToken })` → `{ outcome }`. A token
  that no longer matches (the session or the project branch changed) is
  `WORKTREE_CHANGED_SINCE_PREVIEW`; a dirty project is
  `WORKTREE_PROJECT_DIRTY`; a conflict is `WORKTREE_CONFLICT` and leaves the
  worktree conflicted and the project untouched. The project checkout must
  still be on the session's owner branch and the worktree on its own branch,
  checked again before every write (`WORKTREE_OWNER_BRANCH_CHANGED`,
  `WORKTREE_SESSION_BRANCH_CHANGED`); the fast-forward is bound to the exact
  commit that was checked and verified afterwards. While it runs, host-core
  holds the session's tools: it waits up to five seconds for a running tool,
  then fails with `WORKTREE_BUSY`, and queues new ones until it is done.
- `worktree.behind({ sessionId })` → `{ commits }`, project-branch commits the
  session does not have yet.
- `worktree.behindAll()` → `{ counts, statusesChanged }`: the same count for
  every isolated session keyed by session id (sessions whose count cannot be
  read are omitted), computed a few sessions at a time. Conflicted sessions
  are checked for a resolution first; `statusesChanged` asks the renderer to
  refresh its session list. The renderer reads it in the background for the
  sidebar marker.
- `worktree.sync({ sessionId })` → `{ outcome }` (`synced` with `commits`, or
  `upToDate`): "Sync from project" merges the project branch into the session
  worktree after committing pending session work, under the same tool hold
  and own-branch check as a merge. The project checkout is not touched; a
  conflict is `WORKTREE_CONFLICT`, stays in the worktree, and marks the
  session like a merge conflict.
- `worktree.pendingWork({ sessionId })` → `{ pending }`, the unmerged work a
  delete would discard.
- `worktree.setupLog({ sessionId })` → `{ setupStatus, log }`.
- `worktree.location({ sessionId })` → `{ path }`; Electron Main uses it for
  "Reveal in folder" and never forwards it to the renderer.
- `worktree.setupCommand.get({ projectPath })` → `{ command }`;
  `worktree.setupCommand.set({ projectPath, command })` → `{ ok }` (unknown
  project is `NOT_FOUND`). The command runs once in each new worktree.
- `worktree.delegate.create({ sessionId, delegationId })` → `{ worktree }` and
  `worktree.delegate.settle({ sessionId, delegationId, merge })` →
  `{ settlement }` — agent-runtime only, for `Write`/`Edit` delegates of an
  isolated session (03-tools-and-permissions §10.2). Both use a 10-minute
  transport deadline (`WORKTREE_DELEGATE_RPC_TIMEOUT_MS`) because they may
  wait for the session's tools before committing and merging.

### Tools
- `tools.list`
- `tools.execute`
- `tools.abort`
- `tools.output` notifications for ordered `stdout`/`stderr` chunks

`tools.abort` params are `{ sessionId, toolCallId, toolName? }`. Current
runtimes include `toolName`; an older caller may omit it and keeps the legacy
Bash cancellation behavior, while an active typed tool that currently holds the
call id can still be stopped. Host-core registers cancellation before permission
evaluation, so an abort for a pending approval or queued admission removes the
pending request and that tool cannot later start. Typed records are keyed by
session, call id and tool name, kept briefly so an abort that arrives before
`tools.execute` still cancels it, and cannot affect a different tool that
reuses the call id. Bash keeps its existing early-arrival tombstone. An
admitted background Bash task is not killed by `tools.abort`; only
`backgroundTasks.stop` or graceful Host shutdown ends it. A read-only
`Read`/`Glob`/`Grep` result that completes after cancellation is discarded.

### Shells
- `commandShells.list`
- `settings.set` with a partial settings object; omitted fields are preserved,
  and a changed effective `defaultCommandShell` is accepted only when every
  session has no active turn and no pending/queued/running Plan/Goal work

Tool execution starts only after admission. Shell spawn retries transient
resource exhaustion (`EAGAIN` / `WouldBlock`) with bounded backoff, never
retries a command after it has started, and reaps timed-out children before
releasing the execution slot.
Admitted `Read`, `Glob`, `Grep`, `Write`, and `Edit` calls run their
synchronous filesystem work, including the `rg` child wait, on Tokio's blocking
pool rather than on an async worker, so a long traversal cannot delay unrelated
RPCs. The read and mutation class limits above also bound those blocking
threads. Results and error codes are unchanged; a blocking task that panics
returns `INTERNAL` instead of dropping the response.

`session.appendMessage` is idempotent by message id. An id already indexed in
another session is remapped to `{sessionId}:{id}` before the JSONL write, and
a later replay of the original id is a no-op (D444). Electron main may keep
message appends in its application-owned outbox while host-core is restarting;
the outbox flushes in order after a successful handshake and treats
`UNIQUE constraint failed: messages.id` as an ack rather than pausing the
queue. A `PERMISSION_DENIED:` append is dropped the same way so a poison head
cannot stall the FIFO (D597). An append the outbox cannot classify is retried
on a bounded backoff and then quarantined to an application-owned dead-letter
file instead of holding that head, so one refused append cannot stall every
session's writes (D656). A missing sessions row is restored from the live JSONL (or created as a
stub under the same id when the file is gone) so a queued outbox can drain
(D318). `session.delete` drops that session's outbox entries. In-flight
checkpoints never go through the outbox: a checkpoint is only meaningful
against a live host, and replaying one after the final row would be wrong.

### Permissions
- `permissions.evaluate`
- `permissions.resolve`
- `permissions.pending` (D374: open requests as Host state)
- `permissions.listSessionGrants`
- `permissions.clearSessionGrants`

### Plugins
- `plugins.list`
- `plugins.loadDev`
- `plugins.installFromPath`
- `plugins.installFromPackage` — install a `.piplug` archive after checksum
  verification
- `plugins.enable`
- `plugins.disable`
- `plugins.uninstall`
- `plugins.getPermissions`
- `plugins.grantPermissions` / `plugins.revokePermissions` — change the
  granted set; the runtime enforces the intersection of declared and granted
- `plugins.setAutoUpdate`
- `plugins.setScope` — activation scope (ADR 0056)
- `plugins.resolveExecution` — resolve which plugin tools/skills/MCP servers
  are active for a session's project before a turn starts
- `plugins.settings.update({ pluginId, patch })` — internal Electron-to-Host
  settings persistence; the runtime supplies the loaded plugin id. Requires an
  installed plugin and an object patch; merges defaults, stored data and patch
  under the Host mutex and atomically writes its fixed `settings.json`.
  Returns `{ updated: true }`, never setting values. Corrupt, oversized and
  linked files fail without overwriting them. No new plugin/renderer RPC access.

### Marketplace
- `market.refresh` — fetch and cache the catalog from the configured URL
- `market.search` / `market.getDetail`
- `market.install` — download, verify (`PLUGIN_INTEGRITY`,
  `PLUGIN_MARKET_*`), and install one catalog release
- `market.checkUpdates` / `market.applyUpdates`

`market.install` and `market.applyUpdates` have no aggregate transport deadline.
Each package download enforces its own connection, low-speed and total limits;
progress and `market.cancelInstall` remain active throughout a slow transfer.
Other marketplace methods retain the default RPC timeout. See
`07-plugins/07-plugin-marketplace.md` for the download budgets.

### Providers and models
- `providers.list` / `providers.get` / `providers.create` /
  `providers.update` / `providers.delete`
- a plugin-owned row (`ownerPluginId`) is refreshed from its manifest on every
  load, so `providers.update` / `providers.delete` refuse it with a
  `PROVIDER_OWNED_BY_PLUGIN` error; only the owning plugin's lifecycle changes
  or removes it (ADR 0259)
- `providers.setSecret({ id, secretValue })` — stores or clears one provider's
  API key (`secret:provider:<id>:api_key` and the row's `secret_ref`). It is the
  write a plugin-owned row accepts: only the credential the declaration asks for
  changes, never a field the manifest owns. An empty or omitted `secretValue`
  deletes the stored key. Returns `{ provider }`, or `null` for an unknown id
- `providers.getSecret` — main/host only, never reachable from the renderer
- `providers.listModels` / `providers.cacheModels` — discovered model rows
  and their host-side cache (ADR 0027 / ADR 0134)
- `providers.testConnection`

### Agent capabilities (skills, subagents, MCP servers)
- `skills.list` / `skills.active` / `skills.read` / `skills.create` /
  `skills.update` / `skills.remove` / `skills.import` /
  `skills.setEnabled` / `skills.setScope` / `skills.transfer` — user skill
  documents (`SKILL_INVALID` on validation failure)
- `agents.list` / `agents.active` / `agents.read` / `agents.create` /
  `agents.update` / `agents.remove` / `agents.setEnabled` /
  `agents.setScope` — user subagent documents (`SUBAGENT_INVALID`)
- `mcp.list` / `mcp.active` / `mcp.upsert` / `mcp.remove` /
  `mcp.setEnabled` / `mcp.setScope` / `mcp.transfer` — user MCP server
  definitions (`MCP_INVALID`)

`skills.transfer` and `mcp.transfer` take `{ id, from, to }`, each end a
`{ level, projectPath? }` target (`projectPath` is required for the project
level), and return `{ skill }` / `{ server }` for the document where it landed.
A transfer moves the document between the two levels rather than copying it, so
the source level stops listing the entry. A destination that already owns the
same id gives the arriving document a `-2`/`-3` id suffix; one that owns the
same display name / label, compared case-insensitively, gives it a matching
` (2)`/` (3)` display suffix. The existing entry stays untouched. Enablement
travels with the document: the source level drops every state entry for the old
id, including its project overrides, and the destination stores the value the
source was showing (a project target keeps that project's state, a global
target the global default). Naming the source's own directory as the
destination is a no-op.

`*.active` returns the entries that apply to the given project after
activation-scope filtering (`CAPABILITY_INVALID` for an unknown scope).

### Bot home folders

A bot's home is `SOUL.md` (who it is), `MEMORY.md` (one dated fact per line),
`memory/<topic>.md` (detail) and `.history/` (one snapshot per write), under
`<data dir>/bots/<botSessionId>/`. host-core owns it; no renderer path builds
these files itself. `botSessionId` must name a live session whose role is `bot`,
otherwise every method answers `NOT_FOUND`. A write never reports success
without its bytes on disk: it snapshots the previous text, then replaces the
file through a temp file plus rename.

- `botHome.ensure({ botSessionId }) -> { path, soul, memory }` — create the
  folder and whichever starting file is missing; an existing file is never
  rewritten. SOUL.md starts from the profile's `duty` (or `Not set yet.`) with
  `## How I work` and `## Never`, and MEMORY.md starts empty.
- `botHome.read({ botSessionId }) -> { path, soul, memory, soulHash, memoryHash,
  topics }` — `topics` is `[{ name, lines, modifiedAt }]`, name order.
- `botHome.soul.replace({ botSessionId, text, expectedHash, byOwner? }) ->
  { soulHash }` — `expectedHash` is required and a stale one is `CONFLICT`; the
  panel reads the file before it opens its editor, so a write that did not read
  is refused rather than allowed to discard a change made in between. Without `byOwner`
  the `## Never` block must equal the stored one byte for byte, otherwise
  `INVALID_ARGUMENT`. Only the IPC surface passes `byOwner`: a tool call never
  can, so a bot cannot widen its owner's floor.
- `botHome.memory.add({ botSessionId, line }) -> { line, memoryHash }` — the
  host prefixes `YYYY-MM-DD `; a duplicate line, a multi-line value or a value
  over 500 characters is `INVALID_ARGUMENT`.
- `botHome.memory.forget({ botSessionId, line }) -> { removed, memoryHash }` —
  exact match on the words after the date prefix; `NOT_FOUND` when none.
- `botHome.memory.replace({ botSessionId, text, expectedHash }) ->
  { memoryHash }` — whole-file edit; `expectedHash` is required for the same
  reason, and the same line and byte ceilings apply.
- `botHome.topic.read({ botSessionId, name }) -> { name, text, hash }` —
  `NOT_FOUND` when absent.
- `botHome.topic.write({ botSessionId, name, text, expectedHash? }) -> { hash }`
  — `name` must be `[a-z0-9-]{1,40}`, so no separator, `..` or drive letter can
  be expressed; at most 100 topic files, 64 KiB each. `expectedHash` is required
  when the file exists and must be absent-or-correct when it does not: a new
  topic has nothing to overwrite, so requiring a hash there would make the first
  write of every topic impossible.
- `botHome.history.list({ botSessionId }) -> { snapshots }` —
  `[{ id, file, at, bytes }]`, oldest first, at most 30 per file.
- `botHome.history.restore({ botSessionId, snapshotId }) -> { file, text, hash }`
  — the current bytes are snapshotted first, so an undo is itself undoable. An
  id that names anything but a home snapshot is `INVALID_ARGUMENT`.

Credential-shaped text is refused with `MEMORY_CREDENTIAL_DETECTED` on every
method that writes, using the same detector `MemoryRemember` uses. MEMORY.md
holds at most 200 lines and 64 KiB; SOUL.md holds at most 64 KiB. A write logs
its method name and a byte count, never the text.

The model reaches the same folder through two tools, `BotSoul` and `BotMemory`,
which call these same functions with `byOwner` fixed to `false`. The renderer
reaches them through one IPC channel, `bot/home/call`, which forwards the host
method the caller names under a `botHome.` prefix; every write answers with a
`bot/home/event/changed` event so a mounted memory panel re-reads. The
`botHome.` prefix is absent from `HOST_PROXY_ALLOWED`, the plugin host-API
allowlist, the MCP control catalog and the RACP remote method table, because
`byOwner` may only come from a renderer."

### Bot item ledger

An item is one deliverable or one decision a bot owes its owner: the promise
behind "I will come back to you". host-core owns it (schema v47:
`bot_items`, `bot_item_links`, `bot_item_events`, `bot_item_questions`, plus
`tasks.item_id` and `tasks.worker_definition`), and `botSessionId` must name a
live session whose role is `bot` or every method answers `NOT_FOUND`.

Six states: `planned`, `working`, `waiting` (with the note saying what it waits
for), `needs_you` (with a question or a comment), `done`, `canceled`. Only
`close` reaches the last two. Every write that changes an item carries the
`version` it read; a stale one is `CONFLICT` and changes nothing.

- `botItems.list({ botSessionId, includeClosed?, cursor? }) -> { items, cursor }`
  — `items` is `[{ ...item, links, questions }]` in the panel's order, newest
  activity first; `questions` are the open ones so a row can draw its card
  without a second read. `cursor` is the last number, absent on the last page.
- `botItems.get({ botSessionId, number }) -> { item, links, timeline, questions,
  answered, liveTasks }` — the detail page in one read. `liveTasks` are the
  titles of the item's unarchived tasks, which is what the close guard refuses
  over.
- `botItems.add({ botSessionId, title, description?, doneMeans?,
  originSessionId? }) -> { item }` — numbers are per bot, allocated once and
  never reused.
- `botItems.set({ botSessionId, number, expectedVersion, status?, waitingNote?,
  comment?, asks? }) -> { item }` — one write may move the state, post a comment
  and open questions together, and they land in one transaction. `waiting`
  without a note, or `needs_you` with neither an ask nor a comment, is
  `INVALID_ARGUMENT`. A new `asks` array supersedes the item's unanswered
  questions and marks their notification rows read.
- `botItems.comment({ botSessionId, number, text, actor? }) -> { eventId }` —
  `actor` is `bot` for a tool call and `person` for the IPC surface; the host
  takes it from the transport, never from a tool argument.
- `botItems.answer({ botSessionId, questionId, text, optionIndex? }) -> { item }`
  — the person's answer. It settles the question, writes an `answer` event with
  `mail = 'owed'`, marks the question's notification row read, and returns the
  item to `working` when nothing else is open. **This method is unreachable from
  a model**: it is absent from the `Items` tool, from `HOST_PROXY_ALLOWED`, from
  the plugin host-API allowlist, from the MCP control catalog and from the RACP
  remote method table.
- `botItems.link({ botSessionId, number, kind, ref }) -> { item }` — `kind` is
  `pr` (a full pull-request URL) or `url`. A task link is written by
  `startWorker`, not by this method, because only a dispatch can name one.
- `botItems.close({ botSessionId, number, outcome, reason?, force? }) ->
  { item }` — `outcome` is `done` or `canceled`. An unarchived task under the
  item refuses the call with `1027 ITEM_HAS_LIVE_WORK` unless `force` and a
  reason are sent, which writes a `closed_forced` event by the person.
- `botItems.mail.owed({ limit? }) -> { batches }` — what Main must deliver:
  `[{ botSessionId, idempotencyKey, text, lines, eventIds }]`, one batch per bot,
  ordered by bot id. `idempotencyKey` is the host's own
  `item-mail:<newest event id>`; since slice 3 Main no longer sends it — the
  merged wake-up has its own key (`wake:...`, below) — so the field is the batch's
  identity, not the turn's. `text` is the fixed English template the host
  composes; `lines` is the same facts as data
  (`[{ number, title, kind, actor, text?, ask?, stage?, worker?, status?, note?,
  kindOfLink?, reference?, forced? }]`) so the panel can draw the card in the
  person's own language instead of showing a protocol message. The wake-up reads
  `lines` and `eventIds` only: the sentence a model reads is Main's composition.
- `botItems.mail.sent({ eventIds }) -> { settled }` — marks delivered events
  `sent` and answers how many moved. Delivery is at least once: an event left
  `owed` is composed again with identical bytes.
- `botItems.needsYou({ botSessionId? }) -> { count, bots }` —
  `bots` is `[{ botSessionId, count, questions, tasks }]` for the named bot, or
  for every bot with something waiting. The two sources are the unanswered
  questions and the bot's tasks at `person/answer` / `person/accept` that hang
  off no item, so a task with an item is counted once, in the item's row. The
  sidebar badge and the panel tab both read this method.
- `botItems.startWorker({ botSessionId, number, projectPath, title, spec,
  definition?, permission?, definitions }) -> { task, permissionMode, item }`
  — the dispatch, in one transaction. In order: the item must belong to this bot
  and not be closed (`ITEM_CLOSED`); `definition`, when given, must be one of the
  names in `definitions` (Main reads the subagent documents and passes the list,
  because only Main can — `NOT_FOUND` otherwise); the permission is computed as
  `min(permission or the bot's own mode, the bot's own mode, accept-edits)`, and
  pinned to `ask` when the **running turn's** `turns.origin` is `host`; the task
  and its session are created **at that computed mode**; the item gains a `task`
  link and moves to `working`; the timeline records the link as the host's act. A
  failure anywhere leaves no task and no link. The caller does not send the
  origin: `bot_items::start_worker::running_turn_origin` reads the row of the
  session's running turn, and answers `host` when that turn has no row or no
  origin — the narrowing direction, because a dispatch nobody can attribute is a
  dispatch the person did not ask for.

The waits a bot makes to come back by itself (ADR bot-home-items-waits §8):

- `botWaits.create({ botSessionId, title, prompt, on?, by?, itemNumber? }) ->
  { wait }` — one wait, `armed`. `on` and `by` are both optional but one is
  required: `by` is milliseconds and must land between one minute and ninety days
  out; an event-only wait expires after seven days. The first shape of `on` is
  `{ taskStage: { taskId, stages: [...] } }` for a task under this bot that is
  not archived; `{ signal: ... }` is reserved for v2.1 and answers
  `NOT_SUPPORTED`; any other shape is `INVALID_ARGUMENT`. `itemNumber` must name
  this bot's open item. A bot holds at most fifty armed waits
  (`LIMIT_EXCEEDED`), and `title`/`prompt` pass the credential check.
- `botWaits.list({ botSessionId, includeEnded? }) -> { waits }` — armed waits
  first by `expiresAt`, then the waits that ended in the last seven days.
- `botWaits.cancel({ botSessionId, id }) -> { wait, cancelled }` —
  `cancelled: false` is a real answer: the row fired a moment ago.
- `botWaits.due({ now }) -> { fired, checkedBack, bots }` — **Main's clock**.
  One transaction fires every armed row whose `expiresAt` has arrived
  (`fired_reason_json` is `deadline` when the row had a `by`, `expired` when an
  event-only wait ran out) and writes one `check_back` event for every `waiting`
  item with no armed wait and no activity for three days, deduped by
  `check-back:<itemId>:<lastActivityAt>`. `bots` is the ids that now have mail.
- `botWaits.mail.owed({ limit? }) -> { batches }` — `[{ botSessionId, waits,
  waitIds }]`, ordered by bot.
- `botWaits.mail.sent({ ids }) -> { settled }` — marks delivered waits `sent`
  and answers how many moved.

Main merges this ledger with `botItems.mail.owed` into one wake-up per bot
(`runtime/bot-wake.ts`): one queued turn with `origin: host`, a `bot-wake` data
block the card renders, and the idempotency key
`wake:<botSessionId>:<newest event id>:<newest wait id>`. Each side settles on
its own. The renderer never reaches these methods: `bot/items/call` forwards a
named allowlist, and `due` and both `mail.*` methods are not in it.

Item text is refused with `MEMORY_CREDENTIAL_DETECTED` when it looks like a
credential, on every field that writes: title, description, completion
standard, comment, waiting note and question. The renderer reaches all of this
through `bot/items/call`, which forwards the method the caller names under a
`botItems.` prefix and, on every write, answers with a `bot/items/event/changed`
event so a mounted panel, the sidebar badge and the notification centre all
re-read. `answer` additionally emits `notification/changed`.

The model reaches the ledger through one tool, `Items`, whose actions are
`list`, `show`, `add`, `set`, `comment`, `link`, `done`, `cancel` and
`startWorker` — no `answer`, for the reason above. `startWorker` resolves the
project it was told by name or path (a near miss is refused with the list of what
exists) and then makes one `botItems.startWorker` call; Main starts the worker's
first turn afterwards. `task.create` refuses an `itemId`: the item a task serves
is written by the dispatch and nowhere else, so no caller can attach a task
without the ownership check and the ceiling.

### Search, artifacts, keyboard
- `search.query` — legacy indexed-message hits; existing response and limit remain compatible
- `search.sessions({ query, offset? }) -> { hits, nextOffset }` — global session
  discovery with title/project metadata and indexed user/assistant text. Trimmed
  literal queries have a 500-character limit (`INVALID_ARGUMENT` above it).
  Each 30-session page includes `session`, `projectName`, `metadataMatch`, the
  full matching `messageCount`, and at most two `matches` containing
  `messageId`, `role`, `createdAt`, and a `snippet` containing the matching
  sentence or line. Long sentences are capped to a match-centered 180-character
  window, extended when needed to preserve the complete literal query.
  `nextOffset: null` marks the last page. Sort by updated time descending and
  session ID ascending; exclude soft-deleted sessions. Empty queries return no
  hits because the renderer owns its recent-session presentation.
- `search.context({ sessionId, messageId, query, direction? })` — resolve a
  stable message ID in the owning, non-deleted session's JSONL layout. Default
  `direction: "around"` returns up to 21 nearby message text projections;
  `"before"` / `"after"` returns up to 20 messages excluding the anchor. Return
  `messages`, `hasMoreBefore`, `hasMoreAfter`, `previousMatchId`, and
  `nextMatchId`. Adjacent matching IDs follow transcript sequence order and
  have no 100-message cutoff. Context comes from canonical JSONL and is capped
  at 64 Ki characters per message; the target is centered on the query. Tool
  bodies, thinking, and attachments are omitted. Missing/deleted targets return
  `NOT_FOUND`; invalid directions or identifiers return `INVALID_ARGUMENT`.
  See [ADR session-content-search](../../adr/session-content-search.md).
- `artifacts.list` — Plan/Goal checkpoint artifacts for a session
- `keyboard.setGlobalShortcut` — host-owned native fallback for the plugin
  launcher chord where Electron cannot register it

### Audit
- `audit.append`

### Notification (D117)
- `notification.list`
- `notification.markRead`
- `notification.markAllRead`
- `notification.clear`
- `notification.recordPrompt` (D663)

## 4a. Notification contracts (protocol v4)

```ts
type AppNotification = {
  id: string;
  kind:
    | "task.completed"
    | "task.failed"
    | "prompt.ask"
    | "prompt.permission"
    | "prompt.plan"
    | "plugin.alert"
    | "plugin.digest";
  sessionId: string | null;
  sessionTitle: string | null;
  turnId?: string;     // settled-turn rows
  requestId?: string;  // prompt rows; the runtime's id for the pending request
  toolName?: string;   // prompt rows that ask about one tool
  errorCode?: string;
  pluginId?: string;
  title?: string;
  body?: string;
  linkJson?: string;
  dedupeKey?: string;
  createdAt: string; // ISO-8601 UTC
  readAt?: string | null;
};

type NotificationRecordPromptParams = {
  sessionId: string;
  requestId: string;
  kind: "ask" | "permission" | "plan";
  toolName?: string;
  turnId?: string;
};

type NotificationRecordPromptResult = {
  notification: AppNotification | null; // null when replayed or rejected
};

type SessionEndTurnParams = {
  turnId: string;
  status: "completed" | "error" | "aborted";
  errorCode?: string;
  usage?: unknown;
  createNotification?: boolean; // default true; Electron supplies visibility decision
};

type SessionEndTurnResult = {
  ok: boolean; // false when the turn was missing/already terminal
  notification?: AppNotification; // omitted when no row was inserted
};

type NotificationListParams = {
  unreadOnly?: boolean; // default false
  limit?: number;       // default/max 200
};

type NotificationListResult = {
  notifications: AppNotification[]; // newest first
  unreadCount: number;               // global count, independent of filter
};
```

- `notification.markRead({ id, expectedCreatedAt? }) -> { ok }` is idempotent.
  If supplied, the timestamp must match the current row version; `ok=false`
  also covers a newer version. Without it, existing behavior is unchanged.
- `notification.markAllRead({ pluginRows? }) -> { ok: true }` marks session
  rows and matching plugin `{ id, createdAt }` snapshots in one transaction.
  Omitting `pluginRows` preserves the original all-row behavior; the snapshot
  is bounded to 200 entries.
- `notification.clear({}) -> { ok: true }` deletes inbox rows only.
- `notification.recordPrompt({ sessionId, requestId, kind, toolName?, turnId? })
  -> { notification }` records one interactive request as an unread
  `prompt.ask` / `prompt.permission` / `prompt.plan` row. `requestId` is the
  runtime's id and is unique, so a replayed renderer event inserts nothing
  (`notification: null`). The row stores the session-title snapshot and the tool
  name only — never the question or argument text. Unknown kinds, blank request
  ids, and unknown sessions are rejected rather than stored. Prompt rows share
  the 200-row retention budget and never produce a session outcome badge.
- Task and prompt ids retain their exactly-once replay semantics. A plugin may
  update the same id with a strictly newer `createdAt`; clients accept that
  new version while rejecting older or equal replays.
- No `notification.created` JSON-RPC server notification is emitted. Electron
  receives the inserted record directly from `session.endTurn`, avoiding a
  second ordering channel between terminal turn persistence and UI refresh.
- `createNotification=false` suppresses only inbox insertion; the running turn
  still reaches its requested terminal state in the same transaction. Missing
  or non-boolean values default to true so unknown/stale UI state cannot lose a
  notification.
- `sessionTitle` is the stable session-name snapshot for session rows. Their
  localized prose is derived by Electron/renderer. Plugin rows have null session
  fields and carry the plugin's own title, body and link data across host RPC.

## 5. Tool execute contract

### `tools.execute` params

```ts
type ToolsExecuteParams = {
  sessionId: string
  turnId?: string
  toolCallId: string
  toolName: string
  args: unknown
  /** Diagnostic/request context only; never used for authorization. */
  requestedMode?: "plan" | "goal" | "agent"
  expectedCommandShellId?: CommandShellId
  /** Bash only: dialect pinned by the same runtime turn. */
  expectedCommandShellDialect?: "powershell" | "cmd" | "posix"
  /** Bash only: host default 60000; accepted override 1000..21600000. */
  timeoutMs?: number
  /** Local Bash only; the foreground timeout does not apply. */
  runInBackground?: boolean
  /** Isolated `Write`/`Edit` delegate chain id; re-roots the call to that
   * delegate's worktree (ADR 0329). Omitted for every other call. */
  delegationId?: string
}
```

Authoritative mode and workspace resolution are session-scoped:

1. Host loads `sessionId` and resolves its persisted `project_id`/path.
2. Host reads the persisted `sessions.mode` and validates it as `plan | agent`.
   A conflicting `requestedMode` is ignored for authorization and recorded only
   as diagnostic data.
3. That path becomes the tool sandbox root for permission preview, execution,
   artifact paths, and audit context. A tool's explicit `path` may name an
   outside location only after the host applies the outside-path permission
   rule; successful external results retain an absolute canonical path.
4. The mutable `workspace.get` selection is not consulted for a valid durable
   session, so switching a retained project tab cannot redirect a background
   call.
5. A durable path-less session resolves no root and receives
   `WORKSPACE_REQUIRED` where the tool requires one. A selected project is not
   inherited.
6. Legacy calls whose session does not exist may temporarily fall back to the
   selected workspace; new renderer flows must always provide a valid
   `sessionId`.
7. A database/session-resolution error returns `INTERNAL` and fails closed;
   only a confirmed missing session may use the legacy fallback.

For `Read`/`Glob`/`Grep`/`Write`/`Edit`, the host classifies an explicit path
outside the workspace and scratch roots before the low-risk auto-allow rule.
`auto` executes it, while `ask` and `accept-edits` emit
`permissions.request`; denial or cancellation returns `TOOL_DENIED`
without executing the operation. Relative `..` and symlink escapes use the
same classification. Bash's working directory and implicit recursive walks do
not inherit this exception.

Before generic permission evaluation, host-core applies the mode policy:

- Plan and Goal allow `Read`, `Glob`, `Grep`, `BrowserPreview`, `Bash`, and the
  kind's submit tool (`SubmitPlan` / `SubmitGoal`) as applicable to the live
  planning state.
- Plan and Goal deny `Write`, `Edit`, every plugin tool, and unknown tools under
  all permission modes and grants. The host reads the session's **durable** mode
  for this check, so a sidecar claiming `agent` in `tools.execute` cannot widen
  it, and the `*_IN_PLAN` error codes are shared by both kinds.
- Plan and Goal `Bash` follows the resolved permission mode: `ask` and
  `accept-edits`
  emit `permissions.request`; `auto` executes without confirmation and may
  mutate. The host re-resolves the effective shell ID/dialect and requires the
  exact `expectedCommandShellId` and `expectedCommandShellDialect` before
  permission evaluation and again before spawn; it streams stdout/stderr
  separately. A configured shell may fall back to the first available platform
  shell before the turn pin is created, but execution never changes shell
  after the pin.
- Agent applies the normal registered-tool and permission policy.

The visible tool list is not the security boundary; a forged RPC call is
authorized by this host-side matrix.

### result

```ts
type ToolsExecuteResult = {
  toolCallId: string
  ok: boolean
  isError?: boolean
  content: unknown
  durationMs: number
  denied?: boolean
  errorCode?: string
  // Workspace Write/Edit results may include content.details.review. The
  // record is persisted with the tool message and is independent of Git.
  // Bash command failures preserve content.exitCode/stdout/stderr while
  // setting ok=false, isError=true, and errorCode=TOOL_FAILED.
  // The agent runtime forwards isError into the tool transcript without
  // dropping the structured content/details needed for recovery.
}
```

### 5.1 Plan and Goal submission and approval contracts

`SubmitPlan` and `SubmitGoal` are handled as host transitions before generic
tool execution. The host preserves the exact Markdown bytes in a new unique
artifact under the kind's directory before publishing the proposal.

```ts
// Identical shape for both kinds; the tool name selects the kind.
type SubmitPlanParams = {
  title: string;
  markdown: string;
  question: string;
};

type ProposalKind = "plan" | "goal";

type PlanningState = "inactive" | "planning" | "awaiting_approval";

type GlobalPermissionMode = "ask" | "accept-edits" | "auto";

type PlanApprovalAction = "approve" | "reject";

type PlanProposalStatus =
  | "pending" | "approved" | "rejected"
  | "expired" | "interrupted";

type PlanExecutionState =
  | "queued" | "running" | "completed" | "interrupted";

type PlanArtifact = {
  relativePath: string; // `.pi/plan/<unique-name>.md` or `.pi/goal/<unique-name>.md`
  sha256: string;
  sizeBytes: number;
};

type PlanProposal = {
  id: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  // Which contract this approval carries; rows written before the
  // discriminator existed read back as `plan`.
  kind: ProposalKind;
  plan: string;
  markdown: string;
  title: string;
  question: string;
  status: PlanProposalStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  resolvedAt?: string;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  errorCode?: string;
  artifact?: PlanArtifact;
  version: number;
  executionId?: string;
  executionState?: PlanExecutionState;
};

type PlanExecution = {
  id: string;
  proposalId: string;
  sessionId: string;
  // Which contract was approved; selects the sidecar's execution instruction.
  kind: ProposalKind;
  plan: string;
  title: string;
  question: string;
  artifact: PlanArtifact;
  targetPermissionMode: GlobalPermissionMode;
  state: PlanExecutionState;
};

type PlansPendingResult = {
  plans: PlanProposal[];
  state?: PlanningState;
  // The contract being negotiated: the pending row's kind, else the session's
  // own contract mode. Absent when nothing is being negotiated.
  kind?: ProposalKind;
};

type PlanResolveIdentity = {
  proposalId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  version?: number;
};

type PlanResolveRequest =
  | (PlanResolveIdentity & {
      action: "approve";
      targetPermissionMode: GlobalPermissionMode;
    })
  | (PlanResolveIdentity & { action: "reject" });

type PlanResolutionResult = {
  ok: boolean;
  proposal: PlanProposal;
  state: PlanningState;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  execution?: PlanExecution;
};
```

Host notifications:

```text
method: "plans.changed"
params: {
  sessionId: string
  state: PlanningState
  kind?: ProposalKind
  proposalId?: string
  proposal?: PlanProposal
  action?: PlanApprovalAction
  targetPermissionMode?: GlobalPermissionMode | null
  execution?: PlanExecution | null
}

type ToolsOutputParams = {
  sessionId: string
  toolCallId: string
  commandShellId: CommandShellId
  stream: CommandShellOutputStream
  chunk: string
}

method: "tools.output"
params: ToolsOutputParams
```

`plans.changed` is emitted for Plan or Goal entry, submission, resolution,
execution claim/finish, and abort. Its top-level params are exactly the fields
shown; fields not applicable to a transition are omitted, and `kind` names the
contract so the renderer can pick the right mode chip and approval copy without
inspecting the projected state. For `plans.resolve`, the
host emits `targetPermissionMode` and `execution` as JSON `null` when no value
exists. Electron forwards this notification unchanged through
the shared `IPC.event.plansChanged` renderer channel.

`plans.resolve` accepts only an authenticated, still-pending request whose
proposal, session, turn, tool-call, and version match. `approve` requires an
explicit permission mode and atomically commits the `plan_approvals` row to
`status = approved`, assigns `execution_id`, sets `execution_state = queued`,
sets `sessions.mode = agent`, and stores the selected
`sessions.permission_mode`; that selection is not written into app settings
as the next approval default. Ask remains the product default. The same Agent then receives a new provider
request with Agent tools.

`reject` records `rejected` and leaves the session in its contract mode (Plan or
Goal). The absolute
30-minute deadline records `expired` with `PLAN_APPROVAL_TIMEOUT`. Abort, host
restart, sidecar restart, or persistence failure records `interrupted`. Before
serving RPC after startup, the host transactionally interrupts prior pending
approvals and queued/running execution states. Pending, queued, and running
work is never replayed; queued/running interruption after approval leaves the
session in Agent. The process epoch is internal and is not a wire or database
field.

### 5.2 Shell catalog

```ts
type CommandShellId =
  | "windows-powershell"
  | "windows-pwsh"
  | "cmd"
  | "git-bash"
  | "bash";

type CommandShellOption = {
  id: CommandShellId;
  label: string;
  dialect: "powershell" | "cmd" | "posix";
  available: boolean;
  isDefault: boolean;
};

type CommandShellCatalog = {
  configuredId: CommandShellId | null;
  effective: CommandShellOption | null;
  fallback: boolean;
  choices: CommandShellOption[];
};

type CommandShellOutputStream = "stdout" | "stderr";
```

`commandShells.list` returns the host discovery result. Settings writes store
only a catalog ID and reject unknown, unavailable, or wrong-platform IDs with
`COMMAND_SHELL_INVALID`. If a persisted ID later becomes unavailable, the
catalog selects the first available platform shell and sets `fallback: true`.
A Bash request includes the pinned effective ID and dialect from the same turn;
host-core rejects a changed ID or dialect with `COMMAND_SHELL_CHANGED` before
permission evaluation and before spawn. Identity is not an executable path
hash.

## 6. Permission request notification

Host may emit:

```ts
method: "permissions.request"
params: {
  requestId: string
  sessionId: string
  toolCallId: string
  toolName: string
  risk: "low" | "medium" | "high"
  argsPreview: unknown
  reason: string
}
```

Electron/UI resolves via:

```ts
method: "permissions.resolve"
params: {
  requestId: string
  decision: "allow-once" | "allow-session" | "deny"
}
```

Local permission behavior (**D636 / ADR 0310**): an unresolved request remains
pending until an explicit decision, cancellation, or host/process shutdown.
The transport does not apply a deadline to `tools.execute`; tool-specific
execution budgets still apply after approval.

`permissions.pending` returns the open requests as Host state (D374/D375):
`{ requests: PendingPermission[] }`, oldest first, optionally scoped by
`sessionId`. Each entry carries the same fields as the `permissions.request`
notification plus `createdAt`. Requests remain listed until settled. A client
that attaches after the notification was emitted reads this list and answers through the unchanged
`permissions.resolve`; the notification path itself does not change.

## 7. Error codes

JSON-RPC errors carry a numeric `code` plus `data.errorCode`, the stable
string from [08-error-codes](08-error-codes.md). Several string codes share a
numeric slot; the string is the contract, the number is transport detail.

| code | errorCode | meaning |
|---|---|---|
| 1000 | INTERNAL | unexpected host failure |
| 1000 | CONFIG_SYNC_AUTH | sync authentication failed |
| 1000 | CONFIG_SYNC_DEPENDENCY | a dependency of the sync operation failed |
| 1000 | CONFIG_SYNC_IO | local sync file read or write failed |
| 1000 | CONFIG_SYNC_NETWORK | the sync transport failed before a status was available |
| 1000 | CONFIG_SYNC_RATE_LIMIT | the sync endpoint throttled the call |
| 1000 | CONFIG_SYNC_REDIRECT | the sync endpoint redirected the call |
| 1000 | CONFIG_SYNC_REMOTE | router backup object, authentication, quota, or availability failure |
| 1000 | CONFIG_SYNC_SERVER | the sync endpoint answered with a server fault |
| 1000 | CONFIG_SYNC_TIMEOUT | the sync call did not finish in time |
| 1000 | TURN_RUNNING | the session has a turn running; the history mutation is refused |
| 1001 | UNAUTHORIZED | missing/invalid handshake or capability |
| 1001 | HOST_SHUTTING_DOWN | the host is draining after EOF and refused the call |
| 1001 | CONFIG_SYNC_LOCKED | the local encrypted sync vault is not unlocked |
| 1002 | INVALID_PARAMS | schema validation failed |
| 1002 | MODEL_ALIAS_TOO_LONG | provider row alias exceeds 60 code points |
| 1002 | MODEL_BINDINGS_DEGRADED | stored model bindings are unreadable; explicit model-array replacement is refused |
| 1002 | LIMIT_EXCEEDED | an NDJSON request line over 64 MiB; Electron rejects the write before it reaches the pipe; if the host still sees it, the remainder of the line is drained, the reply keeps the request id when it can be peeked from the prefix, and the stdin reader keeps running |
| 1002 | INVALID_ARGUMENT | request schema/args invalid where the call has no narrower code |
| 1002 | SCHEDULE_NOT_DUE | the automation's next occurrence has not arrived |
| 1002 | SCHEDULE_ALREADY_RUNNING | this automation already has a run in flight |
| 1002 | TOOL_DISABLED_IN_PLAN | the tool is not available while a plan drives the turn |
| 1002 | SHELL_NOT_FOUND | no effective platform shell is available after catalog fallback |
| 1002 | CREDENTIAL_SLOT_NOT_DECLARED | the plugin manifest declares no such credential slot |
| 1002 | CREDENTIAL_INVALID | the stored or submitted credential value is malformed |
| 1002 | CREDENTIAL_INSTANCE_REQUIRED | a multi-instance slot needs the instance id |
| 1002 | CREDENTIAL_LIMIT | the slot already holds its ceiling of instances |
| 1002 | PROJECT_MEMORY_TOO_LARGE | merging the folders' pinned memory would pass the 32 KiB cap |
| 1002 | COMMAND_SHELL_INVALID | the requested command shell id is unknown |
| 1002 | CAPABILITY_UNAVAILABLE | the operation needs a capability this surface does not have |
| 1002 | CONFIG_SYNC_INVALID | invalid sync configuration, password, path, request, or approval input |
| 1002 | CONFIG_SYNC_LIMIT_EXCEEDED | encrypted sync state exceeded an entity, object, resource, archive, or decompression bound |
| 1002 | CONFIG_SYNC_UNSUPPORTED | the vault format or router backup conditional-write capability is unsupported |
| 1002 | CONFIG_SYNC_CRYPTO | authenticated encryption, object identity, or ciphertext validation failed |
| 1002 | CONFIG_SYNC_VERSION_SKEW | the vault or local state was written by a newer build; upgrade every device, retrying cannot help |
| 1002 | CONFIG_SYNC_SKIPPED_SYMLINK | the local target this write would replace is a symbolic link owned elsewhere, so the entity is left as it is |
| 1002 | CONFIG_SYNC_MAPPING_REQUIRED | imported project-scoped configuration needs an explicit local folder or group mapping |
| 1003 | NOT_FOUND | entity missing (legacy slot, kept for old callers) |
| 1004 | UNSUPPORTED | the operation has no implementation on this platform |
| 1004 | TOOL_DENIED | permission denied or forbidden by the session mode |
| 1006 | RATE_LIMITED | a per-caller budget window was exhausted |
| 1007 | NOT_FOUND | entity missing |
| 1007 | SESSION_NOT_FOUND | the named session does not exist; tool requests never fall back to the global workspace |
| 1007 | CREDENTIAL_NOT_CONFIGURED | the credential slot exists but holds no value |
| 1007 | PLUGIN_NOT_FOUND | the plugin id is not installed |
| 1008 | CONFLICT | busy/conflict state |
| 1008 | AGENT_BUSY | the session has a running turn |
| 1008 | MEMORY_REVISION_CONFLICT | a learned-memory update carried a stale `revision` |
| 1008 | MEMORY_DUPLICATE_CONTENT | a live memory in the scope already holds this content |
| 1008 | PLAN_CONFIGURATION_BLOCKED | the setting cannot change while a plan approval or run is open |
| 1008 | TOOL_TURN_CANCELLED | the turn that asked for the call is no longer running |
| 1008 | IDEMPOTENCY_CONFLICT | a queue or turn idempotency key was reused with different input |
| 1008 | TOOL_BUSY | a tool call with this id is already executing |
| 1008 | INVALID_STATE | the entity exists but is not in a state this call accepts |
| 1008 | MEMORY_UNDO_CONFLICT | the memory changed after the automatic pass |
| 1008 | MEMORY_UNDO_ALREADY_DONE | this curation batch was already undone |
| 1008 | CONFIG_SYNC_CONFLICT | remote head, vault identity, or approval digest conflict |
| 1009 | PLUGIN_INVALID | manifest/validation failure |
| 1010 | PLUGIN_LOAD_FAILED | enable/load failure |
| 1011 | PROTOCOL_MISMATCH | `app.handshake` protocol version mismatch |
| 1012 | PLUGIN_INTEGRITY | package checksum/signature mismatch |
| 1013 | PLUGIN_PERMISSION_DENIED | plugin lacks the permission the call needs |
| 1013 | PERMISSION_DENIED | the plugin lacks the declared permission the call needs |
| 1013 | CONFIG_SYNC_SECURITY | the sync transport refused the request: untrusted host, TLS, or authenticity |
| 1014 | PLUGIN_NETWORK | marketplace download/catalog fetch failed |
| 1015 | MCP_INVALID | user MCP server definition failed validation |
| 1015 | PLAN_* | every Plan/Goal checkpoint failure (`PLAN_APPROVAL_TIMEOUT`, `PLAN_APPROVAL_STALE`, `PLAN_APPROVAL_INTERRUPTED`, `PLAN_SESSION_NOT_FOUND`, `PLAN_WORKSPACE_REQUIRED`, …) shares this slot; the string code distinguishes them |
| 1016 | SKILL_INVALID | user skill document failed validation |
| 1017 | SUBAGENT_INVALID | user subagent document failed validation |
| 1018 | CAPABILITY_INVALID | agent capability root/scope setting failed validation |
| 1019 | PLUGIN_CANCELLED | the user cancelled a marketplace install while it was downloading |
| 1025 | WORKTREE_* | every isolated-session worktree failure (`WORKTREE_NOT_GIT`, `WORKTREE_CONFLICT`, `WORKTREE_PROJECT_DIRTY`, `WORKTREE_MISSING`, …) shares this slot; the string code distinguishes them |
| 1026 | MEMORY_TOMBSTONED | the memory was deleted; a tombstone blocks re-adding the same content |
| 1026 | MEMORY_PROVENANCE_REQUIRED | a preference or feedback entry must cite the user's own messages |
| 1026 | MEMORY_CREDENTIAL_DETECTED | the memory looked like it carried a credential |
| 1026 | MEMORY_INVALID_FIELD | a memory field carried a value outside its allowed set |
| 1026 | MEMORY_RATIONALE_TOO_LARGE | the memory rationale exceeded its byte ceiling |
| 1026 | MEMORY_CONTENT_TOO_LARGE | the memory content exceeded its byte ceiling |
| 1026 | MEMORY_EMPTY_CONTENT | the memory content was empty after trimming |
| 1027 | ITEM_HAS_LIVE_WORK | the item still has an unarchived task under it; `force` with a reason or archive the worker first |
| 1027 | ITEM_CLOSED | the item is already finished and only takes comments |
| -32029 | HOST_OVERLOADED | RPC dispatcher capacity exhausted |
| -32030 | HOST_RPC_TIMEOUT | the request exceeded its wall-clock budget |
| -32601 | — | unknown method |
| -32601 | METHOD_NOT_FOUND | unknown method on this surface |
| -32700 | — | unparseable request line |

Numbers 1020–1024 are retired with the external plugin center in
[ADR 0332](../../adr/0332-own-plugin-distribution-repository.md). They stay
empty and are never reassigned.


Tool outcomes (`TOOL_DENIED`, `TOOL_TIMEOUT`, `PATH_OUTSIDE_WORKSPACE`,
`WORKSPACE_PATH_DENIED`, `WRITE_DISABLED_IN_PLAN`, `SHELL_NOT_FOUND`,
`COMMAND_SHELL_CHANGED`, …) are not JSON-RPC errors: `tools.execute` returns
`ok: false` with `errorCode` in the result (§5).

## 8. Concurrency / ordering

1. Requests may be concurrent within the dispatcher cap. Read/search tools may
   run in parallel; `Write`/`Edit` are bounded and FIFO-ordered per session,
   with at most one mutation in flight for a session.
2. Different sessions may continue concurrently across retained project tabs;
   each resolves its own project root and grants
3. Notifications may arrive anytime after handshake
4. `tools.output` preserves stdout/stderr separation and notification order;
   it is scoped to its session/tool call and has no turn or ordering fields;
   final results remain bounded
5. Abort is idempotent. Typed `tools.abort` cancels a pending or queued tool
   before it starts, and a `Bash`/`GenerateImages` abort shuts down the complete
   child process tree; an admitted background task is not affected
6. Plan and Goal approval requests are proposal/session/turn/tool-call/version
   scoped;
   only one pending approval and one queued/running execution exists per
   session, and resolution is serialized by host-core
7. Startup transactionally interrupts pending approvals and queued/running
   execution states before RPC service. Late renderer responses fail closed;
   pending interruption keeps the session's contract mode and an
   already-approved queued/running interruption keeps Agent.
8. A session fork is one host-owned snapshot operation. The source transcript
   is never rewritten, and a handled child write/index failure leaves no
   visible session or orphan transcript file. A process crash follows D119's
   existing orphan-transcript recovery policy.
9. A message-scoped fork is identical except that the canonical snapshot ends
   inclusively at `throughMessageId`. It still remaps message/tool-call ids and
   creates no runtime or revision state, so later child reseed/cache state is
   isolated by the new session id.

## 9. Logging rules

- Never log API keys/secrets
- Tool args may be redacted in audit previews
- Every tools.execute gets trace id = `toolCallId`

## 10. Acceptance

1. Electron spawns host and completes handshake
2. health method returns ok
3. denied tool path returns `TOOL_DENIED`
4. an unresolved permission remains pending until an explicit decision or cancellation
5. switching the selected workspace from A to B does not change the tool root
   of a call issued by session A
6. Protocol v4 `session.endTurn` creates/returns exactly one notification for
   unseen completed/failed turns and none for visible-current, aborted, or
   repeated terminal updates
7. Notification list/unread/read-all/clear round-trip through host-core and
   remain bounded to the newest 200 durable rows
8. Forking an idle session produces an independently mutable child with the
   same active transcript and durable execution configuration while leaving
   the source and its regenerate revisions unchanged
9. Forking through a message excludes every later source row and rejects an
   unknown message without creating a child
10. A forged `requestedMode` cannot authorize a tool against the durable mode;
    Plan and Goal deny Write/Edit/plugin/unknown tools and apply permission
    prompts to Bash according to `ask`/`accept-edits`/`auto`
11. SubmitPlan and SubmitGoal write exact Markdown bytes to a unique
    `.pi/plan/*.md` or `.pi/goal/*.md` file with
    hash/size and structured title/question fields; only matching
    approve/reject responses can resolve the live `plan_approvals` row, and a
    submit tool run against the other kind fails with `PLAN_KIND_MISMATCH`
    without writing an artifact
12. Plan and Goal expiry, abort, crash, scheduled rejection, and stale responses
    produce the documented durable statuses and events
13. Bash validates the pinned shell ID/dialect, streams stdout/stderr, enforces
    the 60s default/bounded override, and shuts down the complete process tree

## Scheduled automation tools

Agent mode advertises on-demand ScheduledTaskList, ScheduledTaskCreate,
ScheduledTaskUpdate and ScheduledTaskDelete tools. They run through
`tools.execute`, including existing permissions and audit records, and reuse
the scheduled RPC domain handlers. List is low risk; mutations require normal
approval in Ask/Accept Edits. Plan/Goal deny all four even under Auto.

The Host rechecks durable session mode and derives project scope from the
calling session, never the foreground workspace or model-supplied paths.
Create binds that scope; list filters it; update/delete require matching scope.
Unknown fields, invalid cadence, empty title/prompt, invalid time and invalid
weekday selections are rejected before mutation. Delete refuses active runs.
Create requires title, prompt and cadence; automatic daily/weekly tasks require
a schedule. Update takes an existing ID and partial fields, preserving all
unspecified configuration. Exact local times remain supported despite the
UI's four period presets. No new DB schema or transport is introduced.

### Scheduled tasks: task-owned execution settings

Desktop create/update may save `workspacePath`, `permissionMode` and a paired
`providerId`/`modelId` on one task. Run now and automatic execution use those
values when present. Missing fields preserve legacy project capture, app-default
model resolution and permission behavior. Invalid permission values and partial
model pairs are rejected before mutation. Conversation tools do not expose these
fields and remain bound to the calling session's project. See ADR 0305.

Tasks also persist optional `thinkingLevel` using the existing session values
(including `off` and `omit`). The full Composer model/reasoning picker and
controller are reused with a task-draft configuration callback. Both manual and
automatic runs apply the saved level. Missing or cleared levels retain the
legacy `off` behavior; no database migration is required.

### Scheduled tasks: independent task dispatch

The Electron runner admits independent due tasks without awaiting another task's prompt setup. Local in-flight ownership is keyed by task ID and Host instance until setup settles; Host remains authoritative for enabled, due and overlap checks. A replaced Host's completion cannot clear its successor's local ownership. Stop prevents new polls; admitted work keeps the existing execution/failure lifecycle. Failures remain observable and the 90-second late policy is unchanged.
### Scheduled tasks: project removal and automations

Removing a project pauses its bound scheduled tasks without deleting their definitions, schedule, workspace binding or run history. Session references in history may become null when the project's conversations are removed. Already admitted task runs block removal even before a conversation turn starts. Tasks belonging to other projects and unbound legacy tasks are unaffected. Explicit resume or Run now may recreate a project from the preserved path; automatic polling cannot do so while paused.
### Scheduled tasks: legacy task maintenance

Agent tools allow title, prompt and pause updates on legacy automatic tasks without a schedule, including an echoed unchanged cadence. These edits do not arm the task or capture the foreground workspace. Explicit enabling, a cadence change or a supplied schedule still follows schedule validation. Resume requires an explicit valid schedule; Manual-to-Hourly retains its existing default interval behavior.
### Scheduled tasks: calendar intent

The optional config_json.calendarConfigured boolean distinguishes an explicitly configured Daily/Weekly calendar from Hourly's internal schedule placeholder. Without the key, legacy Daily/Weekly schedules are treated as configured; legacy Hourly schedules retain their values but require an explicit schedule when converting to Daily/Weekly. Known calendar intent survives Hourly and restart, including midnight. Clearing or replacing the calendar with a different non-calendar placeholder clears intent. This additive extension needs no table/schema migration; older versions ignore it and cannot enforce the new conversion guard. Metadata-only edits and Manual-to-Hourly remain unchanged.
### Scheduled tasks: workspace identity

Stored workspace bindings use the existing project canonicalization contract on both write and read. On Windows, slash direction, case, trailing separators and extended path prefixes do not hide a task from its own project's conversation. The distinction between missing legacy bindings and explicit null remains unchanged. Foreign-project tools cannot list or mutate bound tasks.

### Cloud configuration sync

The Host exposes the `configSync.getState`, `configSync.test`,
`configSync.configure`, `configSync.syncNow`, `configSync.pause`,
`configSync.unlock`, `configSync.approve`, `configSync.reject`,
`configSync.mapProject`, `configSync.listHistory`, `configSync.restore`,
`configSync.changePassword`, and
`configSync.disconnect` methods through the existing Electron Host bridge.
These methods operate on the Host-owned encrypted vault in the Minih Router
backend and explicit portable-domain adapters. Connection input is the vault
password, device label, `mode: "sync" | "backup"`, and category selections;
the destination is the connected `minih-router` account row, and the former
WebDAV and S3 connection fields are rejected. Responses contain no secrets or
vault keys.

`configSync.test` probes the connected Minih Router account's backup storage
with the server-side conditional-write self-test. It returns
`{ ok: true, conditionalWrites: true }` or an error, never an append-only
capability result. `configure` performs the same probe and creates or unlocks
the vault without applying remote settings.

`configSync.syncNow` runs the saved mode. Sync reconciles shared, observed and
remote state before conditional publication and local application. Backup
publishes only a local snapshot to its separate head. Publication precondition
failures restart from the latest head, never an unconditional overwrite.

`configSync.syncNow` has no aggregate request deadline: the Host owns the
multi-step operation, and renderer route navigation does not cancel it. A
reopened Settings page reads the Host's current `syncing` state. Individual
router requests remain bounded; Host shutdown is still the lifecycle boundary.

`configSync.listHistory` returns at most 30 indexed entries for the saved mode.
It returns metadata only, and is not broadcast as a `configSync.changed` state.
Sync `restore` requires `acknowledgePropagation: true` and publishes a new
shared revision. Backup restore is local only and leaves remote heads intact.
Both save a local recovery point and keep sensitive activation pending.
`changePassword` CAS-rewraps the same key; it does not revoke unlocked devices.

State responses and `configSync.changed` include `mode` and
`accountConnected`/`accountEndpoint` instead of S3 connection metadata.
Approval/rejection remain digest-bound. Only the router-account format is
supported; there is no old-data detection or migration. Disconnect removes
only the current account-bound configuration, keys and local sync
metadata/staging; the account token lives in the providers store, and
unrelated files and remote objects remain intact. See `22-config-sync.md`.

### Background tasks

The additive local RPC family is `backgroundTasks.list`, `backgroundTasks.output`,
and `backgroundTasks.stop`; `backgroundTasks.changed` notifies renderer relists.

- `list({})` returns `{ tasks, version }`. A summary contains `id`, `sessionId`,
  `command`, `commandShellId`, `state`, `elapsedMs`, and optional `exitCode`.
  States are `running`, `exited`, `failed`, and `stopped`.
- `output({ id })` returns `id`, `state`, nullable `exitCode`, bounded `stdout`
  and `stderr`, and `truncated`. An unknown id returns `NOT_FOUND`; a missing or
  invalid id returns `INVALID_PARAMS`.
- `stop({ id })` signals the owned tree and returns `{ ok: true, found }`.
  It is idempotent; an unknown or already stopping/finished task yields
  `found: false`. The terminal state is published after cleanup and output drain.
- `changed({ version })` carries the process-local monotonic change counter.
  A Host restart starts a fresh registry and counter; it never replays tasks.

Only an explicitly requested local Bash startup may use `runInBackground`.
Normal authorization and shell pin checks precede spawn. The call registers
typed cancellation before permission evaluation, so a turn Stop during the
approval phase cancels the request and starts no process; once a task has been
registered, turn abort cannot stop its owned process. The request budget bounds
startup/relay, not the background process lifetime.
Admission verifies an existing session and the separate 10-per-session / 64-total
running limits before spawn, including still-settling tasks. `list({})` remains
global; no session-scoped authorization or result-shape change is introduced.
Successful `session.delete` (including sidebar batch deletion) and `projects.remove`
signal only deleted sessions' tasks through the existing side-data cleanup owner.
Cleanup returns without awaiting process drain/reap; terminal notifications follow
supervision. Archiving and switching conversations do not stop tasks.
See [Bash rules](03-tools-and-permissions.md#background-bash-commands).
