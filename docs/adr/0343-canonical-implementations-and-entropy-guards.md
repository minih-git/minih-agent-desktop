# ADR 0343: Canonical implementations and entropy guards

- Status: Accepted
- Date: 2026-12-08
- Deciders: Minih-Agent-Desktop core
- Related: `AGENTS.md` §6, §7, §12, `docs/architecture/README.md`,
  `docs/architecture/canonical-implementations.md`,
  `docs/architecture/entropy/progress.md`,
  `docs/architecture/entropy/task-pool.md`

## Context

A business concept that appears in five places drifts into five behaviours, and
the drift is invisible until a user meets it. Three examples found in this
repository's current code:

- "the error code of a failed call" was re-implemented in about thirty places,
  in four different precedence orders. The renderer's shape (a string `code`)
  was read by two renderers and no main-process caller; two renderers missed it.
- The learned-memory daily budget was clamped in five places, and one of them
  clamped up while another fell back to the default, so the Settings page and
  the background job disagreed about the same stored number.
- The `providerId/modelId` key was formatted in fourteen places and parsed in
  eleven, each with its own rule about the separator and empty parts.

`AGENTS.md` already said "look a helper up before writing one", and
`docs/architecture/canonical-implementations.md` did not exist to look in. The
policy was memory, and memory is what this repository's own constitution
(`AGENTS.md` §19) forbids as the mechanism for a repeated mistake.

## Decision

1. **One concept, one canonical implementation, one entry in a registry.**
   `docs/architecture/canonical-implementations.json` records, per concept: the
   canonical module, its exports, the rule it implements, the source patterns
   that mean "a second copy was written here", and the paths allowed to carry
   those patterns together with the reason. `docs/architecture/canonical-implementations.md`
   is generated from it and is what a person or an agent reads before writing a
   helper.

2. **Machines enforce it.** `scripts/check-canonical-implementations.mjs` scans
   the tracked sources under `apps/` and `packages/` and fails on any violation
   the registry does not allow. It runs as the last step of the root `lint`
   script, which CI (`.github/workflows/ci.yml`) and the release workflow both
   run, and its own fixture test runs beside it. A stale generated table also
   fails, so the two views cannot drift.

3. **The policy files have a byte ratchet.** Combined bytes of
   `AGENTS.md`, `apps/desktop/src/AGENTS.md`, and `docs/plugin-plan/AGENTS.md`
   may not exceed the value committed in `scripts/check-agent-policy-sync.mjs`,
   which is the size at the moment the ratchet was introduced. A change that
   shrinks the files lowers the constant; no change raises it. The target is
   32,768 bytes.

4. **Copying is not merging.** Two copies with no behavioural drift are recorded
   in the registry (or in the task pool's "Recorded, not doing"), not merged.
   Semantically different concepts get a rename, not a shared helper. An
   abstraction that would push no complexity onto callers when deleted is not
   created.

5. **A hotspot without tests gets tests before it is touched.**

## Impact

### Batch 1 (2026-12-08)

**Concept changed.** "The error code of a failed call": ~27 extraction sites and
four precedence orders → `rpcErrorCode` and `errorCodeOf` in
`packages/shared/src/rpc-error.ts`.

**Visible behaviour changes, each a fixed bug or a recorded consequence:**

1. `services/task-changes.ts` no longer logs "Task stages could not be read back"
   for a routine `HOST_UNAVAILABLE` (the code arrives on `errorCode`, and the
   reader only looked at the string `code`). Item B1a.
2. A refused built-in session tool reports its declared code instead of `-32000`,
   the numeric JSON-RPC slot; a slot-only failure reports `FAILED`. Item B1b.
3. The local MCP control plane's failure envelope reports the declared code
   instead of `"-32000"`. Item B1b.
4. A learned-memory edit or curation undo that another writer invalidated now
   reaches the dialog as `MEMORY_REVISION_CONFLICT` / `MEMORY_UNDO_CONFLICT` — the
   conflict notice plus the reload — instead of the generic error path. Item B1c.
5. Precedence differences that disappeared, listed because each could be
   observed:
   - `live-call-controller` used to read `.code` before `errorCode`; it now reads
     `data.errorCode`, then `errorCode`, then the string `code`.
   - `learned-memory-manager` and `learned-memory-curation` used to read
     `errorCode` before `data.errorCode`; the nested code now wins.
   - `live-work/coordinator` and `src/lib/remote-gateway-state` used to ignore
     `data.errorCode`; they now see it (pinned for the coordinator's family by
     `apps/desktop/test/live-voice-outcome.test.mjs` for the live boundary).
   - `live-voice/call-service-internals` used to read only `errorCode`; it now
     also sees `data.errorCode`, still filtered by its own live-code allow-list.
6. `pluginCallErrorCode` output is **byte-identical to the pre-canonical
   implementation**, including a numeric slot staying a number (`{ code: -32000 }`
   → `-32000`, not `"-32000"`) and an empty declared code staying `""`. That is a
   decision, not an oversight: the Plugin SDK contract is backward-compatible by
   default (decision 2026-12-08, item P3). The proof is
   `apps/desktop/test/plugin-runtime-error-code.test.mjs`, which carries the
   `origin/main` body as `legacyPluginCallErrorCode` and asserts `Object.is`
   equality on 12 shapes plus 2 direct assertions. An earlier revision of this
   ADR claimed the output was unchanged while the code had stringified the slot
   and skipped an empty code; the review caught it and both the code and this
   entry were corrected.
7. `ipcErrorCode` keeps its own rule: the declared code, then only a `code` that
   is registered in `ErrorCodes`, then `INTERNAL`. It delegates the declared
   part.
8. `apps/desktop/electron/main/ipc/minih-router-ipc.ts` is untouched: its
   `errorCode` is a field of the Minih Router HTTP response body, a different
   concept, and it is allowed with that reason.

**Deleted because they only delegated:** `memoryErrorCode`,
`projectGroupErrorCode`, `worktreeErrorCode`, the `errorCode` helper in
`services/session-collaboration.ts`, and the local `errorCodeOf` in
`services/session-messaging-tools.ts` (inlined as
`errorCodeOf(error) ?? "FAILED"`).

**Renamed to say what they are:** `errorCode` → `liveErrorOutcome` in
`live-voice/call-service-internals.ts`; `errorCode` → `liveErrorCode` in
`live-call-controller.ts`; `withErrorCode` → `promoteHostLinkFailure` in
`racp-gateway-link-port.ts` (it promotes a `HostLinkError.code` into the declared
shape; it reads nothing).

**Empty-string codes, audited call site by call site.** `rpcErrorCode` counts only
a non-empty string, so an empty `data.errorCode` can no longer shadow a real
`errorCode`. The measured differences are exactly these:

| Old reader shape | Call sites | Empty-string difference |
| --- | --- | --- |
| `code` → `errorCode`, both strings | `features/worktree/worktree-actions.ts`, `lib/project-group-errors.ts`, `features/chat/composer/hooks/useRemoteModelCatalog.ts` | an empty `code` or `errorCode` now reads as "no code" (was `""`), so the caller takes its own default instead of matching an empty key; nothing matched `""` before either. |
| `errorCode` only, typed | `bootstrap/gateway-link.ts`, `remote/gateway-link/{account-mode,gateway-link-service}.ts`, `src/lib/mcp-oauth-error.ts`, `remote/ssh-bootstrap.ts`, `agent-runtime/{native-pi-session,sidecar}.ts`, `host-runtime/{launch-resolver,turn-persistence}.ts`, `services/plugin-services.ts`, `runtime/session-launch.ts` (`isHostUnavailable`), `agent-host-cli/src/cli.ts` | an empty `errorCode` now reads as `undefined` (was `""`), and a nested `data.errorCode` is additionally seen. Comparisons were against non-empty constants, so both sides are unchanged. |
| `errorCode` → `data.errorCode`, typed | the four memory services, `ipc/agent-ipc.ts`, `runtime/session-launch.ts` (memory index), `host-runtime/{host-catalog-reads,plan-dispatch}.ts`, `agent-runtime/runtime.ts` | the nested code now wins; an empty code on either layer falls through to the other, which is the intended fix, not a regression. |
| `data.errorCode` only, compared to `CONFLICT` | `ipc/session-ipc.ts` (×2), `src/components/ProjectDeleteDialog.tsx` | additionally reads a flat `errorCode`; empty strings never matched `CONFLICT`. |
| `data.errorCode` only, stringified | `mcp-control.ts` | was `String(… ?? "INTERNAL")`; an empty code now reads `INTERNAL` instead of `""`. Authorized with B1b. |
| `data` → `errorCode` → `code`, no fallback | `services/session-messaging-tools.ts` | an empty code now reads `FAILED` instead of `""`. Authorized with B1b. |
| `data` → `errorCode`/`code`, skip empty | `plugin-credential-slots.ts` (`hostErrorCode`) | no difference on any empty-string shape. |
| `code` only then `errorCode` | `services/task-changes.ts` | empty `code` now reads as no code, and a nested `data.errorCode` is now seen. Authorized with B1a. |
| `code` then `errorCode` order | `features/voice/live/live-call-controller.ts` | precedence follows the canonical order; both sides default to `LIVE_NETWORK_ERROR`. |
| `errorCode` only, allow-listed | `live-voice/call-service-internals.ts` (`liveErrorOutcome`) | an empty `errorCode` now falls to the live fallback instead of `""`; the allow-list never contained `""`. |

No other migrated call site changes output for an empty-string code.

**Not changed:** every string `errorCode` value, IPC shapes, moved persisted
data, the process model.

**The wire shape is unchanged for every producer-emitted shape, with one
recorded edge case.** Tightening `rpcErrorCode` to ignore an empty string means an
internally inconsistent input — a blank `data.errorCode` next to a non-empty
`errorCode` — now carries the flat code instead of the blank nested one:

```
input  Object.assign(new Error("m"), { data: { errorCode: "" }, errorCode: "X" })
before { code: -32000, message: "m", data: { errorCode: "" } }
after  { code: -32000, message: "m", data: { errorCode: "X" } }
```

`rpcErrorFromWire` on the same shape now yields `errorCode: "X"` where it
previously yielded none, copying `data` as the peer sent it. No producer in this
repository emits a blank `errorCode`, so no real message changes; both rows are
pinned in `rpc-error.test.ts` so the difference stays deliberate rather than
rediscovered later.

**Frozen wire surfaces deliberately left on their old readers.** `RACP` is a
frozen external shape (AGENTS § 4), so `packages/racp/src/jsonrpc.ts`
(`errorObjectFrom`), `packages/racp/src/client.ts` (`toRacpError`) and
`packages/racp/src/operations.ts` (the pairing catch) keep their original
precedence — flat `errorCode`, then a string `code`, else `INTERNAL` — instead of
the canonical reader, which would have let a nested `data.errorCode` win and
changed the code a peer receives. `packages/racp/src/wire-error-code.test.ts`
pins the wire code for every producer shape, including `ENOENT` and an empty
declared code; swapping the canonical reader back in fails 2 of its 7 cases.

### Batch 2 (2026-12-08)

**Concept changed.** "What a stored learned-memory daily budget spends": five
decisions (one renderer clamp, four job clamps) → `learnedMemoryDailyTokenBudget`
and `learnedMemoryBudgetDay` in
`packages/shared/src/learned-memory-budget.ts`.

**Visible behaviour change (item B2).** A stored budget in (0, 5,000) — reachable
through a configuration sync, an older build, or a hand edit, because the
Settings field refuses that range — now reads 5,000 in Settings instead of
200,000, and the four background jobs spend up to 5,000 instead of the stored
value. The Settings page and the jobs finally describe the same limit.

**Deleted:** `EXTRACTION_DEFAULT_DAILY_BUDGET` and its four importers; the four
`localDayOf` copies.

**Not changed:** the default 200,000, the 10,000,000 ceiling, the accounting-day
key format, and the host-side ledger that enforces the total.

### Batch 3 (2026-12-08)

**Concept changed.** "The `providerId/modelId` key": 14 format sites and 11
parse sites, including three byte-identical `splitModelKey` copies, two more
same-rule parsers, and `subagentModelKey` → `formatModelKey` and `parseModelKey`
in `packages/shared/src/model-key.ts`.

**Visible behaviour change (item B3).** A plugin embeddings call with `/model`
or `provider/` is refused with `INVALID_ARGUMENT` instead of being sent with an
empty provider id or an empty model id. Every other migration was mechanically
equivalent.

**Deleted:** `parsePluginModelKey`, `splitModelKey` ×3 with their
`MODEL_KEY_SEPARATOR` constants, shared `subagentModelKey`, remote-web's
`modelKey` wrapper.

**Also changed:** `providerAlias` in `packages/agent-runtime` is exported and
`runtime.ts` uses it instead of four inline copies of the same expression
(identical semantics, same package).

**Not changed:** `findSubagentProviderSource`, the seven different concepts that
merely contain a slash split (`model-config-import.ts`, `plugin-view-host.ts`,
`remote-web settings-view.ts`, `vendor-live-models.ts`, `work-panel-tabs.ts`,
`html-page.ts`, `host-runtime session-media.ts`), and the plugin-sdk doc comment.

**Residual risk, recorded:** the guard's parse pattern needs the identifier to
contain `modelKey`, so a generic `key.indexOf("/")` that happens to parse a model
key is not caught mechanically.



- **Split `pluginCallErrorCode` into the canonical reader and let the plugin see
  `INTERNAL` instead of `-32000`.** Rejected: it changes plugin-visible output
  for no operator benefit, and the Plugin SDK is backward-compatible by
  default.
- **Merge the live-voice readers with the IPC boundary's.** Rejected: the live
  boundary owns a live-code allow-list and a `DOMException` mapping; the IPC
  boundary owns a registry filter. Sharing the extraction is the whole overlap.
- **A one-line rule in `AGENTS.md` instead of a guard.** Rejected for exactly
  the reason the drift happened: a rule nobody can execute is a rule nobody
  follows.
- **Prune `AGENTS.md` down to 32 KB in this batch.** Deferred: the hotspot list
  removal is the only stale block, and cutting further would have rewritten
  policy unrelated to this change. The ratchet prevents growth in the meantime,
  and the target stays an open item.

### Batch 4 (2026-12-08)

**Concept changed.** "A project path key and the label a project is shown by":
seven key copies and seven label copies (plus three under other names) →
`projectPathKey` and `projectDisplayName` in
`packages/shared/src/project-path.ts`. The key mirrors host-core's
`normalize_project_path`; both implementations read
`packages/shared/fixtures/project-path.fixture.json`, so neither can drift alone.

**Visible behaviour changes (fixed bugs).**

1. B3: one folder is one project. A Windows drive root kept its separator in the
   session-project list and lost it in the sidebar, and the extended-length
   spelling `//?/C:/app` was stripped on one side only, so a folder could be one
   sidebar row and two Projects rows. Both sides now use the shared key.
2. B3: the recent-project list dedupes by that key, so re-opening one folder
   through two spellings replaces the row instead of adding a second.
3. B4: a saved project name that is only whitespace no longer blanks the label;
   it falls back to the folder name, which is what the other five copies already
   did.

**Deliberately not changed.**

- `projectColor` still hashes exactly the string it is given. Keying it would
  repaint every existing project, which is visible and was not asked for; the
  call sites pass the raw path as before, and a legacy-comparison test pins the
  palette and the hash.
- `activation.ts` keeps returning `""` for a blank path (its scope comparison
  depends on that) and keeps its case-insensitive compare as a separate function;
  it delegates the rule. `sidebar-preferences.ts` keeps returning `null`.
- `host-core`'s `project_display_name` (which answers `workspace`) stays a Rust
  concern; the renderer's label rule does not replace it.

**Guard.** The `project-path` concept covers a hand-rolled "separators then
trailing strip", the drive-root-guard regex, and a second project-label
declaration. `normalizeWorkPanelFilePath`, `fs-policy`, `workspace-files`,
`session-media`, `theme-css` and `project-instructions` are different concepts
and needed no allow once the patterns were narrowed from a 66-site first draft.

### Batch 5 (2026-12-08)

**Concept changed.** The size ratchet was a list of reasons: an allowlisted file
could grow freely, so "SHRINK OR STAY STABLE" was a comment rather than a limit.
`docs/architecture/allowlist.json` entries now carry `maxLoc`, recorded from each
file as it stands, and `scripts/check-architecture.mjs` fails when a file grows
past it. An entry without `maxLoc` fails too, so the free pass cannot be
recreated by adding one.

**New ceilings.** Four historical God modules that predate the new-file rule are
now listed with a ceiling and the reason "historical God module; shrink or stay
stable": `packages/agent-runtime/src/runtime.ts`,
`apps/desktop/electron/main/plugin-runtime.ts`,
`apps/desktop/src/components/Sidebar.tsx`, `apps/desktop/src/lib/api.ts`.

**Unchanged behaviour.** No file was split or moved in this batch, so no ceiling
is above the current LOC of any file; the check passes at `0 over`.

**S2 fixed.** `git ls-files -co --exclude-standard` now runs with the measured
roots as pathspecs and a 64 MiB buffer. The failure mode is pinned, not narrated:
the fixture test asserts the old invocation raises `ENOBUFS` on a repo with a
large untracked directory and that the fixed invocation passes.

**Policy budget reached.** The three AGENTS files total 34,025 → 31,797 bytes,
inside the 32,768 target, and the ratchet constant is lowered to match. The
removed text and the reason each removal is not a policy loss are listed in
`docs/architecture/entropy/progress.md`; two candidate cuts were reverted after
checking that nothing else states them (the §16.1 E2E record template and the
§17 commit body/column rule).

### Batch 6 (2026-12-08)

**Concept changed.** "Which numeric slot an `errorCode` travels on" had no
single implementation. `rpc_err(<number>, …)` was written at 683 call sites,
four local factories (`config_sync_rpc_err`, `session_collaboration_rpc_err`,
`plugin_session_rpc_err`, `plugin_tasks_rpc::map`) each inlined their own
number table, and `plan_rpc_err` / `worktree_rpc::to_rpc` hard-coded 1015 and
1025. `crates/host-core/src/rpc/errors.rs` now holds the one `SLOTS`/`FAMILIES`
table plus typed constructors; call sites name only the string, and `rpc_err`
is deleted.

**Spec table is the authority, mechanically.** `rpc/errors_tests.rs` parses §7
of `docs/spec/03-runtime/06-host-rpc-protocol.md`, asserts every documented pair
has the same slot here, every registered slot is documented (or a member of a
documented `PLAN_*` / `WORKTREE_*` family), and the en and zh-CN tables agree row
for row. 33 pairs host-core already emitted but the table never listed were added
to §7 in both languages, so the table became complete rather than partial.

**Wire impact (numeric only; every string is unchanged).** Fifteen call sites
moved to their documented slot — the table in
`docs/architecture/entropy/progress.md` lists each one: two `NOT_FOUND` reads off
the legacy 1003, four unknown-entity answers off `-32601`, `PERMISSION_DENIED`
off 1003 onto 1013, `PLUGIN_INVALID` off `-32602`/`-32000` onto 1009,
`PLUGIN_NOT_FOUND` off `-32602` onto 1007, `INTERNAL` off `-32000` onto 1000,
`INVALID_PARAMS`/`INVALID_ARGUMENT` off `-32602` onto 1002, and `INVALID_ARGUMENT`
off 1001 onto 1002. No TypeScript consumer reads a host numeric code; the
registry test matches strings and still passes.

**Decisions inside the batch.** `INVALID_STATE` keeps its string (the plugin SDK
documents it; renaming would change a plugin-visible value, which P1 forbids) and
is registered on the conflict slot. `NOT_FOUND` keeps its legacy 1003 row for old
callers while the live table answers 1007, and `errors_tests` exempts exactly that
pair. `plugin_webhook_rpc`'s `not_found`/`conflict` keep returning
`anyhow::Error`: they are domain failures inside a transaction, not RPC answers.

**Guard.** The registry gained the `host-rpc-error-slot` concept and
`SCAN_PATHSPECS` now includes `crates`, so a new numeric slot at a call site
fails `pnpm lint`. Proved by a probe file that the check rejected and by its
removal restoring a clean run.

**Equivalence.** Every numeric `rpc_err` pair was extracted per file before and
after. Nineteen pairs differ and each is either a correction above or a pair that
moved from a computed expression to a named constructor; nothing else changed.

### Batch 6 follow-up — the dynamic paths (2026-12-08)

**The batch-6 proof had a blind spot.** It compared literal `rpc_err` call sites,
which is 654 of them and every one of the 24 corrections. It could not see the ten
sites where the slot or the code is computed, nor the helpers that derive a code
from a domain `CODE: message` string — and `host_error` was replacing an
unregistered code's string with `INTERNAL`. Every `CONFIG_SYNC_*` failure and the
retract reply's `TURN_RUNNING` therefore started reporting `INTERNAL` where they
used to report their own name. That is a change to a frozen value, so it is a
defect, not a design choice.

**Decision.** `host_error` and `host_error_with_data` never rewrite the string. An
unregistered code keeps its string and takes the `INTERNAL` slot, which is the
transport detail a code without a documented slot gets; it is logged so the gap
stays visible. Registering the code is the fix, and a machine check enforces it.

**Registered because they reach the wire with their own string.**
`CONFIG_SYNC_AUTH`, `_DEPENDENCY`, `_IO`, `_NETWORK`, `_RATE_LIMIT`, `_REDIRECT`,
`_REMOTE`, `_SERVER`, `_TIMEOUT` on 1000 (each was already the slot that path
chose), and `TURN_RUNNING` on 1000. `CONFIG_SYNC_SECURITY` moved 1003 → 1013:
1003 is the legacy NOT_FOUND slot, 1013 is the permission-denied slot. Both
languages of §7 carry every row, and `errors_tests` keeps them equal.

**Kept as INTERNAL, explicitly.** A translator that replaced the code before the
reply was built keeps that shape. `errors_tests` records each such code, and each
one a helper merely forwards without a documented slot, in
`UNREGISTERED_ALLOWED` with what happens to it: `HEADERS_INVALID`,
`MANDATE_REQUIRED`, `NOT_STORED`, `PLUGIN_MARKET_{INVALID,UNTRUSTED_HOST,YANKED}`,
`PLUGIN_CREDENTIAL_PURGE_FAILED`, `PLUGIN_HOST_TOO_OLD`, `PROVIDER_INVALID`,
`PROVIDER_OWNED_BY_PLUGIN`, `SKILL_IO`, `SKILL_LIMIT_EXCEEDED`,
`PROJECT_ARCHIVE_{CONFLICT,INVALID,IO,LIMIT_EXCEEDED}`,
`MODEL_SYSTEM_PROMPT_TOO_LONG` are replaced by a boundary code, so their strings
never reach a caller. A code a helper forwards with no documented slot keeps its
string on 1000 and carries a `SLOTS` row instead.

**Two paths now report a documented slot instead of the generic one.** The retract
reply answered 1000 for `PERMISSION_DENIED`; it answers 1013. The tool-cancellation
registry answered 1000 for `HOST_SHUTTING_DOWN` and `TOOL_BUSY` through the bash
path; they answer 1001 and 1008. These are corrections, listed in
`DECIDED_CORRECTIONS` in `errors_tests.rs` alongside the reason.

**Guard.** `every_domain_error_prefix_is_registered` scans the crate for
`"CODE: message"` literals and fails when a code is neither registered nor in
`UNREGISTERED_ALLOWED`. It found 27 real gaps on its first run.

**Lesson recorded for the remaining batches.** A before/after proof must cover
every path that can produce the value, not only the paths that spell it literally.
A computed code and a domain prefix are the same kind of input as a literal, and a
fallback that rewrites a frozen value is a defect the compiler will not catch.

### Batch 7 (2026-12-08)

**Concept changed.** "Read one typed parameter out of an RPC `params` object" had
five copies: three full readers (`conversation_archive/rpc.rs`,
`rpc/memory_rpc.rs`, `rpc/plugin_tasks_rpc.rs`) and two identical single-string
helpers (`task_rpc::param`, `worktree_rpc::str_param`). `rpc/params.rs` is now the
one reader, with a per-shape function and the bound as a parameter.

**One copy disagreed in a way that lost data (B5).** `memory_rpc::required_str`
validated the trimmed text and returned the untrimmed one, so an id sent as
`"  mem_01J  "` was looked up with its spaces and read as missing. Every required
read now returns what it validated, pinned by
`rpc/params_tests.rs::a_required_string_comes_back_trimmed`.

**Visible changes.** Two, both intended: the refusal message is
`"{key} is required"` everywhere (it was `"{key} required"` in three copies), and
`memory_rpc` now trims identifiers before using them. The bounded reads kept their
256-code-point ceiling by passing it, not by keeping a second function.

**Two optionals stay distinct.** `optional_str` returns the value as sent, because
`Some("")` is how an update clears a stored field; `optional_text` is the bounded
identifier reader. Folding them together would have silently changed what an
update does.

**Guard.** The `rpc-param-reader` concept fails a sixth declaration anywhere under
the scanned roots; `task_stage.rs` and `plugin_sessions.rs` are allow entries with
the reason "domain layer, `anyhow::Error` rather than a JSON-RPC answer".

### Batch 8 (2026-12-08)

**Concept changed.** "Render a byte count for a person" had seven copies. They
agreed on the 1024 base and disagreed on two things: whether zero has a reading,
and whether a value past a gigabyte steps up. The second was a bug — three copies
printed `1024.00 MB`, `1024.0 MB` and `2097152 KB` for the same 2 GiB value.

**Canonical.** `packages/shared/src/byte-size.ts` exports `formatByteSize`. Six of
the seven call it; the seventh is allowed for a reason, below.

**Options are caller-driven, not invented.** `zero` (sync progress knows its count;
a catalog size does not), `locale` (the storage card formats with the user's
language), `maximumFractionDigits` (one decimal above a megabyte on three
surfaces) and `units: "iec"` (the storage card says KiB). No other knob exists,
and a surface that needs none of them passes nothing.

**Units are unchanged where they were already right.** The binary base stays, and
KB/MB/GB stay KB/MB/GB on six surfaces; only the storage card says KiB, as it did.

**Visible change: only the unit the old copies could not reach, plus the KB
clamp.** A count below the largest unit a surface had a branch for reads exactly as
it did, including a trailing zero and the `0 B` an empty file always showed.
`packages/shared/src/byte-size-legacy.test.ts` replays five of the deleted
implementations over `0, 1, 500, 1023, 1 KiB, 1536, 10 KiB, 1 MiB, 1.5 MiB, 5 MiB`
and asserts equality for every value; each surface then records its own step-up:

| Surface | Before | After |
| --- | --- | --- |
| plugin catalog | `1024.00 MB` | `1.00 GB` |
| file viewer, tool chips | `1024.0 MB` | `1.0 GB` |
| remote composer | `1024 KB`, `2048 KB` | `1 MB`, `2 MB` |
| sync progress | `1.00 GB` | `1.00 GB` (unchanged) |
| storage card | `1 GiB`, `1.0 GiB` above | `1 GiB`, `1.0 GiB` (unchanged) |

The first correction to this batch was a defect, not a fix: forcing a minimum
fraction count printed `500.0 B`, `1.0 KiB` and `1.0 GiB` where the surfaces had
said `500 B`, `1 KiB` and `1 GiB`. Bytes now always read as whole numbers, and the
locale path sets a ceiling without a floor, which is what `Intl.NumberFormat` did
for the storage card before. The file viewer, the tool chips and the remote
composer also pass `zero: "zero"`: an empty file is a known size, not an unknown
one, and all three said `0 B` before this batch.

**`plugin-devkit` keeps its copy.** The published CLI declares only
`@minih-agent/plugin-sdk` and cannot resolve `@minih-agent/shared` at runtime
(`MODULE_NOT_FOUND`, checked), so the allow entry records that reason rather than
smuggling a dependency into a published binary.

**Item 13.** `usageTokenTotal` had no production caller and is deleted. The three
`positiveTokenCount` helpers stay: the desktop and `message-usage` ones answer
`0`, `model-catalog`'s answers `undefined` to mean "unset", so they are not the
same function.

## Batch 10 — schema probes and the clock (2026-12-08)

**One probe.** `crates/host-core/src/db/schema_probe.rs` holds `has_column` and
`has_table`. Fifteen copies existed, answering either `Result<bool>` (a migration
step inside a transaction) or `bool` (a test that unwraps). The canonical functions
answer `Result<bool>` and take `&Connection`, so `Deref` carries a `Transaction`
into them; a test that wants the old bare answer unwraps, which is also what it
wants when the probe itself fails. Two probes the batch missed —
`data_relocation.rs`'s hand-walked `PRAGMA table_info` and `db/tests.rs`'s
`sqlite_master` count — were found by the new guard and migrated.

**Two clocks, not one.** `clock::wall_ms() -> i64` names a stored timestamp or a
wire deadline; `clock::monotonic_ms() -> u64` measures an interval, because a wall
clock can move backwards and a minimum-interval report would then never fire
again. Collapsing them to one integer would have been the defect, not the fix.

**Impact: none on stored data or on the wire.** Every migrated probe asks the same
two SQL questions with the same bound parameters, and
`db/schema_probe_tests.rs` asserts that equality against SQL written out by hand on
a real temp SQLite file. The clock change keeps each function's return type and its
source: `db::now_ms` still returns what `chrono::Utc::now().timestamp_millis()`
returned, and `clock_tests.rs` compares the two directly.

**Three names stay, as recorded delegations.** `db::now_ms` (`i64`, stored rows),
`easytier_net::tun_runner::now_ms` (`u64`, the status snapshot's shape), and
`ProgressNotifier::now_ms` (`u64`, a private helper measuring its own intervals).
Each is an allow entry stating that it delegates and reads no clock itself.

**Guard precision, measured.** The first `clock-read` pattern also forbade
`Instant::now()` and `Utc::now()`, which matched 89 legitimate sites. It was
narrowed to the declaration shape, and the two surviving probes were proved to
fail on the real tree before the batch was committed.

## Batches 11–13 — the record guard, the `any` ratchet, and a narrower allow (2026-12-08)

**Batch 11 — one record predicate.** Thirty-two modules spelled "is this an object
with named fields" and four spellings were in use. `packages/shared/src/record.ts`
exports `isRecord` and `asRecord`; thirty-five copies are gone.

Two copies answered a *different* question by omitting the array test: the agent
runtime's tool-call de-dupe and the main process's RACP event bridge both read named
fields off a value without deciding it is a record. Both are renamed `isObjectLike`
and pinned by a test asserting `isRecord([]) === false` while the caller still walks
the array. `agent-messages.ts`'s `isJsonObject` narrows a `JsonValue`, not an
`unknown`, and stays with a recorded reason; so does remote-web's `asRecord`, which
answers `undefined` because its callers destructure the result.

**Batch 12 — the `any` ratchet.** AGENTS § 11 asked for no `any` and nothing measured
it. 194 escapes existed outside tests. `check-architecture.mjs` now counts them per
package over the files it already reads, with the baseline in the allowlist file it
already reads; a package over its count fails, an unrecorded package is held to zero,
and a removal needs no baseline edit. Per package, not per file, so moving a cast
next door does not satisfy it.

**Batch 13 — the guard got stricter in both directions.** An allow entry may carry a
`match` pattern and then excuses only the lines it names, so the 7,384-LOC plugin
runtime is exempt for two lines instead of in full. An entry that excuses nothing —
its file gone, or its line since replaced by a canonical call — now fails. The Rust
`UNREGISTERED_ALLOWED` list gained the mirror check: a code that has since been
registered contradicts its own "not registered" entry.

**Nothing was hunted.** Batch 12 removed no `any` it did not already have to touch,
and no copy was migrated beyond the record predicate the batch names.

## Batch 13 follow-up — deadness covers a whole-file entry too (2026-12-08)

The first version of `findDeadAllows` treated a whole-file entry as live while its
file existed. That made it blind to the commonest rot of all: an exemption whose
call site was rewritten months ago, which now exempts nothing while still reading
like a considered decision. Thirteen entries were in exactly that state, across
three concepts.

A whole-file entry is now dead by the same rule as a scoped one: it must cover at
least one line the concept's patterns match. `the file still exists` is not
evidence that anything needs the entry.

**The two legitimate whole-file entries are marked, not inferred.** `canonical:
true` names the module the concept lives in — it matches its own patterns because
that is what it is — and `tests: true` names a behaviour table, which builds the
shapes a boundary must read rather than a second implementation. The generated
table shows both markers (`[canonical]`, `[tests]`, `[line: …]`), so a reader can
tell a real exemption from a table of contents.

**After this change no non-canonical, non-test entry is whole-file.** Twenty-three
entries were converted to `match`-scoped allow lists naming the exact lines they
cover, and thirteen were deleted.

**The frozen RACP readers shed two allow entries and keep one.**
`packages/racp/src/jsonrpc.ts` and `packages/racp/src/client.ts` stopped matching
even the pre-narrowing patterns once the `as { … errorCode … }` pattern required the
assertion to close a statement, so their entries were dead and are gone: those
readers need no exemption. `packages/racp/src/operations.ts:236` still matches and
keeps a line-scoped entry. What protects all three is not an allow entry but
`packages/racp/src/wire-error-code.test.ts`, which compares each reader's answer
against the frozen wire vocabulary case by case; the ADR records that division so a
later reader does not mistake the absent entry for an oversight.

## Outcome (2026-12-09)

The programme is complete: batches 1–13 landed as PRs #321–#325, and a field test of
three fresh plan-only sessions found the canonical module for every requirement
without being told which one to use. Per-concept before/after, the bug list with
IDs, the machine check behind each concept, and the follow-ups this programme
deliberately did not take are recorded in
[the final report](../architecture/entropy/report.md); this decision record does not
restate them.

## Consequences

- A new helper that duplicates a registered concept fails `pnpm lint`, with the
  file, the line, and the canonical alternative in the message.
- A concept's behaviour changes in one place or not at all.
- The registry is a reviewable artifact: adding a concept is a small JSON diff
  plus its canonical module and test.
- The guard's precision is a function of its patterns. A pattern that is too
  broad forces allow entries that will look arbitrary later; the fixture test
  and the allow reasons are what keep that honest.

## Batch 9 — relative time (2026-12-08)

**One rule, four options.** `apps/desktop/src/lib/relative-moment.ts` is the only
relative-time formatter in the renderer. The options are the four things the three
copies actually disagreed about: the word for a gap under 45 s, the finest unit a
count uses, whether the future is describable at all, and whether a date past a
week carries its clock. The rounding, the unit steps and the week boundary are the
same for every caller.

**Impact: one visible change, and it is a fix.** The row and the schedule rounded
the signed gap, so a past 90 minutes read "1 hour ago" while "in 2 hours"
described the same distance; JavaScript rounds a half-step toward positive
infinity, so every past half-step was one smaller than its mirror. The canonical
rule rounds the size of the gap, so the pair now agrees. The row also stops being
able to say "60 minutes ago". Nothing else about a reading changed:
`relative-moment-legacy.test.mjs` replays all three deleted implementations over a
sampled range in three locales and asserts equality everywhere else.

**The wording each surface keeps is the option it passes.** The row keeps its
translated "just now", the archive keeps "this minute" and its never-label, and the
schedule keeps seconds and its date-with-clock. Those are the caller's choices, not
modes invented in the module.

**`apps/remote-web` is recorded, not merged.** Its `formatRelativeTime` returns
compact `5m`/`2h`/`4d` tokens, has no locale, has no future direction, and leaves
its two words to the caller's translation. It is a different contract in a
different app, so the allow entry records that reason instead of forcing a shared
wording that would change what its users see.

**Two delegating wrappers stay, and say so.** `formatUpdated` and
`scheduled-format`'s `formatRelativeMoment` keep their names for their callers;
each is argument adaptation with no phrasing of its own, and the allow entries
name them as such rather than leaving a bare allow list.

## Decisions recorded for later batches (2026-12-08)

Recorded so a later batch does not have to re-ask.

- **P1 — Rust numeric wire codes.** Where a Rust host RPC writes a numeric slot
  that contradicts `docs/spec/03-runtime/06-host-rpc-protocol.md`, the slot is
  corrected to the documented one and the string `errorCode` never changes;
  undocumented-but-real pairs are added to the spec table. Landed in batch 6.
- **P2 — Project-path key case sensitivity.** No change: keys stay
  case-sensitive and only scope matching stays case-insensitive. Item 4 keeps
  them as two functions.
- **P3 — `pluginCallErrorCode`.** Its plugin-visible output, including the
  numeric passthrough, is frozen by this decision. Batch 1 keeps it and pins it
  with a characterization test instead of normalizing it.
