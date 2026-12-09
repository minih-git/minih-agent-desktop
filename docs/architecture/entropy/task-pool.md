# Architecture entropy: task pool

The programme's scope, one item per duplication family. Status values: `done`,
`in progress`, `next`, `open`, `recorded`, `pending confirmation`.

Item 15 is the field test that closes the programme; items 4–14 are not started
in batches 1–3.

| # | Item | Status |
| --- | --- | --- |
| G0 | Canonical-implementation guard, generated table, `lint` wiring, CI test | done (batch 1) |
| D1 | Error-code readers → `rpcErrorCode` / `errorCodeOf` | done (batch 1) |
| B1 | Bugs the error-code copies were hiding | done (batch 1) |
| D2 | Learned-memory daily budget → one clamp in `packages/shared` | done (batch 2) |
| B2 | Budget disagreement between Settings and the jobs | done (batch 2) |
| D4 | Model key → `formatModelKey` / `parseModelKey` | done (batch 3) |
| B3 | Embeddings key with an empty part reached a provider | done (batch 3) |
| 4 | D3 Project path key + display name → shared project-path module (B4, B5) | done (batch 4) |
| 5 | S1 + S2 Size ratchet with per-file ceilings; `check-architecture.mjs` ENOBUFS | done (batch 5) |
| 6 | D5 Rust host error constructors; spec-table drift (B7) | done (batch 6) |
| 7 | D6 Rust RPC param readers ×3 (B6) | done (batch 7) |
| 8 | D7 Byte formatting ×7 (B9) | done (batch 8) |
| 9 | D8 Relative time ×3 in desktop (B10, B11) | done (batch 9) |
| 10 | D9 Rust `has_column` ×11 / `has_table` ×4 | done (batch 10) |
| 11 | D10 `isRecord` ×38 | done (batch 11) |
| 12 | S3 `any` ratchet | done (batch 12) |
| 13 | D11 Dead `usageTokenTotal`; `positiveTokenCount` ×3 | done (batch 8) |
| 14 | D12 Rust `now_ms` ×3 | done (batch 10) |
| 15 | Final field test (three fresh plans) | done (field test, see [report.md](report.md)) |

## Item 5 sub-items

- [x] Bring the combined AGENTS bytes to ≤32,768 (batch 5: 34,025 → **31,797**).
- [x] Give every `allowlist.json` entry a `maxLoc` ceiling so a grandfathered file
      cannot grow (batch 5).
- [x] Replace the stale §7 hotspot list with a pointer to `allowlist.json` (batch 1).
- [x] `check-architecture.mjs` runs `git ls-files -co` with no pathspec and no
      `maxBuffer`, so a large untracked directory made it die with `ENOBUFS`
      (batch 5: pathspecs + a 64 MiB buffer, proven on a fixture repo).

## Bugs found

### B1a — a routine Host teardown was logged as a stage-read failure

- **Who is affected:** anyone whose Host restarts while a task delivery settles.
  The sidebar's task rows are correct; the log fills with
  "Task stages could not be read back after a delivery changed" for an
  expected `HOST_UNAVAILABLE`, which is the noise that hides a genuinely stuck
  sidebar.
- **Repro:** `createTaskChangeAnnouncer` with `host.call("task.list")` rejecting
  `Object.assign(new Error("x"), { errorCode: "HOST_UNAVAILABLE" })`. The old
  `errorCode` helper in `services/task-changes.ts:41` read only a string `.code`,
  so the transient set never matched and `log` was called.
- **Fix:** the transient set is matched by `errorCodeOf`, which reads
  `data.errorCode`, `errorCode`, and the string `code`.
- **Test:** `apps/desktop/test/task-changes-transient-host.test.mjs` (3 of the 5
  cases failed on the old code).

### B1b — a numeric JSON-RPC slot reached the model and the MCP client as a code

- **Who is affected:** the model, through a refused built-in session tool
  (`SessionList` / `SessionSend` / `SessionCreate` / `SessionResult` reported
  `-32000`), and any external agent using the local MCP control plane, which
  reported `"-32000"`.
- **Repro:** `createSessionListTool` with `invokeBuiltin` rejecting
  `Object.assign(new Error("x"), { code: -32000 })`; and `McpControlServer`
  invoking a channel that throws the same object.
- **Fix:** both read the declared code (`data.errorCode`, `errorCode`, then the
  string `code`); a failure with no declared code answers the documented
  `FAILED` (session tools) or `INTERNAL` (MCP envelope). A numeric slot is never
  cast to text.
- **Tests:** `apps/desktop/test/session-messaging-tool-error-code.test.mjs`,
  `apps/desktop/test/mcp-control-error-code.test.mjs`.
- **Fallbacks authorized:** `FAILED` for the session tools (their documented
  no-code answer) and `INTERNAL` for the MCP envelope (its documented no-code
  answer).

### B1c — a learned-memory conflict was never detected in the renderer

- **Who is affected:** anyone whose learned-memory edit or curation undo lost a
  race with another writer. The dialog showed a generic error instead of the
  "someone moved this, here is the reloaded list" notice.
- **Repro:** `editConflicted({ message, code: "MEMORY_REVISION_CONFLICT" })` and
  `undoConflict({ message, code: "MEMORY_UNDO_CONFLICT" })` — the shape
  `src/lib/api.ts:413` throws, because the IPC boundary replaces the
  main-process error with one carrying only the string `code`. Both readers
  looked for `errorCode` / `data.errorCode` and returned false.
- **Fix:** both read `errorCodeOf`.
- **Test:** `apps/desktop/test/learned-memory-renderer-conflict.test.mjs`
  (2 of 3 cases failed on the old code).

### B2 — Settings and the jobs disagreed about the same stored budget

- **Who is affected:** a user whose `learnedMemory.dailyTokenBudget` is in
  (0, 5000). The Settings field refuses that range, so the value arrives from a
  configuration sync, an older build, or a hand edit. The Settings page showed
  `200,000` and never said "paused"; the four background jobs spent the stored
  value instead, so the feature paused at an amount the page never showed.
- **Repro:** `dailyTokenBudget({ learnedMemory: { dailyTokenBudget: 4000 } })`
  returned `200000` while every job's own clamp returned `4000`; a counter of
  4,500 then read as "not exhausted" in Settings and as "exhausted" to the jobs.
  Measured on the old code before the fix:
  `renderer budget for stored 4000: 200000 / renderer paused at 4500 spent: false / job budget for stored 4000: 4000`.
- **Fix:** one clamp, `learnedMemoryDailyTokenBudget`, used by all five places.
  A value in (0, 5000) clamps up to 5,000, which is what the Settings page
  already claimed to enforce.
- **Tests:** `apps/desktop/test/learned-memory-budget.test.mjs` (the renderer and
  the shared module agree on every stored value) and
  `packages/shared/src/learned-memory-budget.test.ts` (the clamp table).

### B3 (batch 3) — an embeddings key with an empty part reached the provider

- **Who is affected:** a plugin calling `pi.embeddings.embed` with `/model` or
  `provider/`. The upstream check was `modelKey.includes("/")`, so both passed;
  the call then took everything after the first `/` and sent either an empty
  `providerId` upstream or an empty `model` to the provider.
- **Repro:** `normalizeEmbeddingsInput({ modelKey: "/bge-m3", texts: ["ok"] })`
  and `{ modelKey: "router/" }` were accepted; with the old validator restored,
  `test/plugin-embeddings.test.mjs` fails those two cases.
- **Fix:** validation and the model-id read both use `parseModelKey`, which
  refuses a key with an empty part. The refusal is the documented
  `INVALID_ARGUMENT`.
- **Test:** `apps/desktop/test/plugin-embeddings.test.mjs` (two new cases).

### B4 (batch 4) — one folder was several projects, and one folder changed colour

- **Who is affected:** anyone on Windows, or with a path stored by an older
  build. The session-project list kept `C:/` as `C:/` but the sidebar's other
  copies stripped it to `C:`; the extended-length spelling `//?/C:/app` was
  stripped in the sidebar and kept in the session-project list. One folder
  therefore showed as one sidebar row and two Projects rows, and the recent
  list could give the same folder two colours (`C:\` and `C:/` hashed
  differently).
- **Repro (measured before the fix):**
  `collectSessionProjects([//?/C:/Users/mi/app, C:/Users/mi/app, C:\Users\mi\app\])`
  → 2 rows; `activation.normalizeProjectPath("//?/C:/Users/mi/app")` →
  `"//?/C:/Users/mi/app"`; `projectColor("C:\\")` ≠ `projectColor("C:/")`.
- **Fix:** one key (`projectPathKey`, mirroring the Rust authority) behind every
  copy, and the recent list dedupes by it. The colour *input* was left alone so
  no existing project is repainted.
- **Tests:** `apps/desktop/test/project-path-key.test.mjs` (2 of 5 failed before
  the fix).

### B5 (batch 4) — a whitespace-only project name blanked the topbar

- **Who is affected:** a project whose saved name is spaces only (hand-edited
  preferences, or a name field that once accepted them).
  `ChatSurface.projectName` and `ConversationTopbar.projectName` used
  `if (name) return name`, so `"   "` won and rendered an empty label, while the
  other five copies trimmed and showed the folder.
- **Repro:** `legacyLabel("/Users/mi/app", "   ")` → `"   "`.
- **Fix:** `projectDisplayName` trims a saved name and falls back to the last
  segment.
- **Test:** `apps/desktop/test/project-display-name.test.mjs`, which carries the
  pre-fix label rule inline and compares against it.

## G0 hardening — done (batch 13)

Recorded as follow-ups after batches 1–3 and closed by batch 13.

1. **Allow entries are whole-file globs** — done: an entry may carry `match` and
   then exempts only the lines it names; no non-canonical, non-test entry is
   whole-file any more, and a whole-file entry over a clean file now fails as dead.
2. **The renderer's budget aliases** — done: `DEFAULT_/MIN_/MAX_DAILY_TOKEN_BUDGET`
   are deleted and the component plus both desktop tests read the shared
   `*_LEARNED_MEMORY_DAILY_TOKEN_BUDGET` names.
3. **The `as \{[^}]*errorCode` pattern was too broad** — done: it now requires the
   assertion to close a statement or expression, so a producer that only *builds*
   the shape needs no allow.

## Follow-ups

The programme is complete; what it deliberately did not do is listed in
[report.md](report.md) § Follow-ups (inline Rust parameter reads, inline TS `.code`
casts, the learned-memory run gate, directory-exists checks, a missing spec row for
`task.archive`, the baseline-flaky tests, and a local Windows cross-check).

## Recorded, not doing

- `redact` ×3 (cold, identical text): no drift, no caller.
- The `instanceof Error ? .message : String()` idiom: no drift, and a shared
  helper would only rename three tokens.
- `console.log` probes in `bootstrap/window.ts`: they are the E2E stdout
  protocol, not debug leftovers.
- Turn total tokens vs context occupancy: different concepts by ADR.
- RACP types: already shared (`packages/agent-runtime` and `apps/remote-web`
  import `@minih-agent/racp`).
- i18n parity: covered by `packages/i18n/test`.

## Decided

### P1 — Rust numeric wire codes contradicting the spec table (decided 2026-12-08)

Correct the numeric slot to the one the spec table documents; the string
`errorCode` never changes. `crates/host-core/src/rpc/mod.rs:4088` wrote
`1001` for `INVALID_ARGUMENT` (documented as `1002`), and
`plugin_tasks_rpc.rs:296` wrote `1003` for `PERMISSION_DENIED` (documented as
`1013`); both use the documented slot now. Undocumented pairs
(`INVALID_ARGUMENT` on `1002`, and the 33 others batch 6 found) are *added* to
the spec table. Landed in batch 6 with `errors_tests.rs` comparing the Rust
table and §7 in both directions.

### P2 — Project path key case sensitivity (decided 2026-12-08)

No change. Project-path keys stay case-sensitive; only scope matching
(`packages/shared/src/activation.ts`) stays case-insensitive. Item 4 keeps them
as two separate functions with two separate tests, and the shared module will not
fold them together.

### P3 — `pluginCallErrorCode` output (decided 2026-12-08)

Keep the current plugin-visible output, including the numeric passthrough. The
Plugin SDK contract is backward-compatible by default, so a plugin that already
branches on a slot keeps working. The characterization test
(`apps/desktop/test/plugin-runtime-error-code.test.mjs`) and the documented
allow entry in `docs/architecture/canonical-implementations.json` carry the
reason "plugin-visible contract, frozen by decision 2026-12-08".

## Pending confirmation

None open. Any item that would remove a feature, migrate data, change external
behaviour, or add a dependency is recorded here before it is started.
