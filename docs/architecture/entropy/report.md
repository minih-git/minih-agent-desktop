# Architecture entropy programme: final report

Programme run 2026-12-08 / 09. Baseline `597510f6f`; landed through PRs #321–#325
(`main` = `a1f0b768e` after #325). Decision record: ADR 0343. Batch log:
[progress.md](progress.md). Item list: [task-pool.md](task-pool.md). Where to find
each canonical module: [../canonical-implementations.md](../canonical-implementations.md).

## Before / after

| Concept | Before (copies, drift) | Now (canonical) | Machine check | Visible change |
| --- | --- | --- | --- | --- |
| Error code of a failed call (TS) | ~27 readers, 4 precedences; some read only `.code`, some returned the numeric JSON-RPC slot | `packages/shared/src/rpc-error.ts` `rpcErrorCode` / `errorCodeOf` | canonical guard `rpc-error-code` | session tools answer `FAILED`, MCP envelope `INTERNAL` instead of `-32000`; learned-memory conflicts now detected |
| Learned-memory daily budget + accounting day | 5 clamps (renderer: <5,000 → 200,000; jobs: raw value), 5 `localDayOf` | `packages/shared/src/learned-memory-budget.ts` | `learned-memory-budget` | a stored value in (0, 5,000) reads and spends 5,000 everywhere |
| Model key `provider/model` | 14 formatters, 11 parsers with different validation | `packages/shared/src/model-key.ts` | `model-key` | embeddings keys like `/x` / `x/` are refused instead of reaching the provider |
| Project path key + project label | 7 key copies (`C:/`→`C:`, `//?/` handled in 2), 7 label copies (trim differed) | `packages/shared/src/project-path.ts` (mirrors host-core `normalize_project_path`; shared JSON fixture read by TS and Rust) | `project-path` + Rust fixture test | one folder is one project/recent row; whitespace-only name falls back to the folder name |
| Host RPC error slot (Rust) | ~680 hand-written `rpc_err(n, …)`; 24 literal + 4 dynamic pairs contradicted the spec table; spec missed 33 emitted codes | `crates/host-core/src/rpc/errors.rs` (one table; spec §7 parsed and compared both ways; unregistered codes keep their string) | `host-rpc-error-slot`, Rust table/spec test, prefix guard | numeric slots now follow the spec (string codes unchanged; list in ADR 0343) |
| RPC parameter readers (Rust) | 5 copies; `memory_rpc.required_str` returned untrimmed ids | `crates/host-core/src/rpc/params.rs` | `rpc-param-reader` | ids with surrounding whitespace are found |
| Byte size | 7 copies; no GB in 4 (`1024.0 MB`), KB-only in remote-web | `packages/shared/src/byte-size.ts` (plugin-devkit keeps one copy: published CLI cannot depend on shared) | `byte-size` + legacy-comparison test per surface | ≥1 GiB reads in GB; remote-web composer steps to MB/GB |
| Relative time | 3 desktop copies; signed-delta rounding, "60 minutes ago" | `apps/desktop/src/lib/relative-moment.ts` (remote-web keeps its compact `5m` formatter: different concept) | `relative-moment` + legacy replay test | past/future round alike; a unit rolls over at its boundary |
| Schema probe + clock (Rust) | 15 `has_column`/`has_table` + a hand-written `PRAGMA table_info`; 3 `now_ms` (i64/u64) | `crates/host-core/src/db/schema_probe.rs`, `crates/host-core/src/clock.rs` (`wall_ms` i64, `monotonic_ms` u64) | `schema-probe`, `clock-read` | none |
| `isRecord` / `asRecord` | ~38 copies; 2 accepted arrays | `packages/shared/src/record.ts` (array-accepting ones are `isObjectLike`) | `record-guard` | none |
| File size budgets | allowlisted files had no ceiling; 4 historical giants unguarded; `check-architecture` died with ENOBUFS | `docs/architecture/allowlist.json` `maxLoc` per file + `typeEscapes` per package | `scripts/check-architecture.mjs` + fixture tests | none |
| `any` escapes | 194, unguarded | per-package baseline in `allowlist.json` `typeEscapes` | `check-architecture.mjs` | none |
| AGENTS budget | 34,046 bytes (> 32 KiB), stale hotspot list | 31,790 bytes; removed policy moved to spec R6 | `check-agent-policy-sync.mjs` byte ratchet | none |
| The guard itself | — | `scripts/check-canonical-implementations.mjs` + generated table; line-scoped allows; dead allows fail; scans `apps/`, `packages/`, `crates/` | `pnpm lint`, CI step, fixture tests | none |

## Bugs found

Each was reproduced by a test that failed on the old code before the fix.

| ID | Bug | Who is affected | Fix (batch) |
| --- | --- | --- | --- |
| B1a | Routine Host teardown (`HOST_UNAVAILABLE`) logged as a task-stage read failure | anyone whose Host restarts while a delivery settles (log noise hiding real failures) | `errorCodeOf` (1) |
| B1b | Numeric slot `-32000` reported as the error code by session tools and the MCP control plane | the model; external MCP clients | declared code or `FAILED` / `INTERNAL` (1) |
| B1c | Learned-memory edit/undo conflict never recognised in the renderer (renderer errors carry `.code`) | users editing a memory changed elsewhere | `errorCodeOf` (1) |
| B2 | Stored budget in (0, 5,000): Settings showed 200,000 while jobs stopped at the stored value | users with a synced / old / hand-edited value | one clamp, floor 5,000 (2) |
| B3 | Embeddings key with an empty provider or model id reached the provider | plugins calling embeddings | `parseModelKey` (3) |
| B4 | One folder was several projects (`C:\` vs `C:/`, `//?/` prefix) in session/recent lists | Windows users | `projectPathKey` (4) |
| B5 | Whitespace-only project name blanked the topbar and chat surface | users with such a saved name | `projectDisplayName` trims (4) |
| B6 | `memory_rpc.required_str` validated the trimmed id but returned the untrimmed one | callers passing ids with whitespace | `rpc/params.rs` (7) |
| B7 | Host RPC numeric slots contradicted the spec table (e.g. `1001 INVALID_ARGUMENT`, `1003 PERMISSION_DENIED`) | any client matching numeric codes (none in-repo) | `rpc/errors.rs` table (6) |
| B8 | `HOST_RPC_TIMEOUT` emitted but missing from `ErrorCodes` and the error catalogue | TS consumers switching on codes | registered (6) |
| B9 | Byte sizes ≥ 1 GiB read `1024.0 MB`; remote-web read `1048576 KB` | all size surfaces | `formatByteSize` (8) |
| B10 | Relative time rounded the signed delta (past 90 min = "1 hour ago", future = "2 hours") | notifications, scheduled tasks, project archive | `relative-moment` (9) |
| B11 | "60 minutes ago" instead of "1 hour ago" at the boundary | same | `relative-moment` (9) |

Review-caught regressions (introduced by an intermediate commit, fixed before merge): plugin-visible error output changed (restored, legacy test); RACP wire precedence changed (restored); unregistered dynamic codes rewritten to `INTERNAL` (fixed structurally); byte-size decimals forced on bytes / KiB (fixed); Windows-only import missing (fixed, CI Windows job).

## Agent field test (item 15)

Three fresh plan-only sessions, given recent-style requirements that never named a
canonical module, reading only `main`:

| Requirement | Canonical modules the plan reused | Result |
| --- | --- | --- |
| A — plugin task rows show archive size and "archived … ago" | `formatByteSize` (incl. `zero` option), `formatRelativeMoment`, `rpc/params.rs`, `rpc/errors.rs` | pass; also noted the guard would block a second formatter |
| B — `task.archive` Host RPC with busy / not-found / invalid errors | found the method already exists; `rpc/errors.rs` constructors (no numeric literals), `rpc/params.rs` (proposed one new reader there instead of inline parsing), `errorCodeOf`, `clock` via `now_ms` | pass |
| C — daily per-project label job | `parseModelKey`, `learnedMemoryDailyTokenBudget`, `learnedMemoryBudgetDay`, `projectPathKey`, `projectDisplayName`, `rpcErrorCode`; respected the `Sidebar.tsx` / `api.ts` LOC ceilings | pass |

Every plan found the table through the AGENTS pointer. Gaps the field test exposed
are follow-ups below; none was a canonical module the agents missed.

## Follow-ups (not done; candidates for a next programme)

1. **Inline Rust parameter reads**: 63 `params.get("x").and_then(…)` sites in `rpc/`
   (53 in `rpc/mod.rs`) bypass `rpc/params.rs`; e.g. `task.archive` `discard`
   treats `"yes"` / `1` as `false`. The guard matches declarations only.
2. **Inline TS `.code` casts**: 45 sites across 28 non-test files cast a value to a
   shape declaring `code` and then read it (53 casts when a cast that is never read
   is counted too). Most read Node errnos (`ENOENT`, `EADDRINUSE`, a different
   concept), a few read application codes and should use `errorCodeOf`
   (`plugin-runtime.ts` OAuth/credential paths,
   `features/bots/TaskArchiveButton.tsx`). Needs case-by-case review, not a regex.
3. **Learned-memory job gate**: the switch + model + budget gate is still inlined in
   four memory services (each now calls the shared clamp); field test C proposed one
   `learnedMemoryRunGate`.
4. **Directory-exists check**: private copies in `ipc/workspace-ipc.ts`,
   `ipc/app-ipc.ts`, `storage/startup-recovery.ts`.
5. **`task.archive` missing from** `docs/spec/03-runtime/06-host-rpc-protocol.md`.
6. **Baseline-flaky tests** (fail intermittently on `main`, pass in isolation): racp
   `hostlink-devices` revocation re-offer, remote-gateway `device-relay` offline
   revocation, desktop `npm-executable` under load, host-core
   `the_setup_command_runs_once…` under load.
7. **Windows cross-check locally**: `cfg(windows)` code is verified only by CI.
