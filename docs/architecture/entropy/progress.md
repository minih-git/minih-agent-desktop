# Architecture entropy: progress

One entry per batch: what changed, the commit, and what was actually run. This
file is the audit trail; `task-pool.md` is the plan, and
`../../adr/0343-canonical-implementations-and-entropy-guards.md` is the decision.

## Batch 1 — canonical error code, guard, AGENTS budget (2026-12-08)

**Concept before → after.** "The code of a failed call" had ~27 extraction sites
in four incompatible precedence orders, and the renderer case (the string `code`
the IPC boundary sets) was read by no main-process caller and missed by two
renderer callers. After: `rpcErrorCode` (declared codes only: `data.errorCode`,
then `errorCode`) and `errorCodeOf` (adds the non-empty string `code`) in
`packages/shared/src/rpc-error.ts`; every caller reads one of them.

**Landed.**

- `packages/shared/src/rpc-error.ts`: `rpcErrorCode` and `errorCodeOf` exported;
  `rpcErrorToWire` / `rpcErrorFromWire` delegate; the wire shape is unchanged.
- `packages/shared/src/rpc-error.test.ts`: an 11-row precedence table over both
  readers (nested, flat, string code, numeric slot, errno, empty string,
  non-string, scalar payload, null).
- 24 call sites migrated: the four memory services, `runtime/plans.ts`,
  `runtime/session-launch.ts` (two), `runtime/host.ts`, `ipc/agent-ipc.ts`,
  `ipc/session-ipc.ts` (two), `ipc/error-code.ts`, `mcp-control.ts`,
  `plugin-credential-slots.ts`, `plugin-runtime.ts`, `plugin-renderer-extension.ts`,
  `services/task-changes.ts`, `services/session-collaboration.ts`,
  `services/session-messaging-tools.ts`, `services/plugin-services.ts`,
  `bootstrap/remote-hosts.ts` (two), `bootstrap/gateway-link.ts`,
  `remote/gateway-link/gateway-link-service.ts`,
  `remote/gateway-link/account-mode.ts`, `remote/gateway-link/racp-gateway-link-port.ts`,
  `remote/ssh-bootstrap.ts`, `live-voice/call-service-internals.ts`,
  `live-voice/call-service.ts`, `src/lib/remote-gateway-state.ts`,
  `src/lib/learned-memory-manager.ts`, `src/lib/learned-memory-curation.ts`,
  `src/lib/mcp-oauth-error.ts`, `src/lib/project-group-errors.ts`,
  `src/features/worktree/worktree-actions.ts`,
  `src/features/plugins/{usePluginUiActivation,install-progress}.ts`,
  `src/features/voice/live/live-call-controller.ts`,
  `src/features/chat/composer/hooks/useRemoteModelCatalog.ts`,
  `src/features/chat/transcript/MemoryRememberReceipt.tsx`,
  `src/components/ProjectDeleteDialog.tsx`, `packages/host-runtime/` (seven),
  `packages/agent-runtime/` (four), `packages/racp/` (three),
  `apps/agent-host-cli/src/cli.ts`.
- Deleted wrappers that only delegated: `memoryErrorCode`, `projectGroupErrorCode`,
  `worktreeErrorCode`, the `errorCode` helper in `session-collaboration.ts`.
- Live voice keeps its two own rules and delegates extraction: the controller's
  `DOMException` microphone mapping (`liveErrorCode`) and the service's live-code
  allow-list (`liveErrorOutcome`, renamed from `errorCode`).
- `pluginCallErrorCode` keeps its plugin-visible output, including the numeric
  passthrough (decision 2026-12-08, item P3); pinned by
  `apps/desktop/test/plugin-runtime-error-code.test.mjs`.

**Bugs found and fixed** (details in `task-pool.md`): B1a, B1b (two sites), B1c.
Each got a failing test on the old code first.

**Guard.** `scripts/check-canonical-implementations.mjs` +
`docs/architecture/canonical-implementations.{json,md}`. Batch 1 registers one
concept (`rpc-error-code`); the other two land with their batches.

- Proof the guard catches a violation: the fixture suite
  `scripts/check-canonical-implementations.test.mjs` (6 tests).
- One manual violation, run in this worktree:

  ```
  $ cp apps/desktop/src/lib/project-group-errors.ts /tmp/pge.bak
  $ printf '\nexport function probeErrorCode(error: unknown): string | undefined {\n  return (error as { data?: { errorCode?: string } })?.data?.errorCode;\n}\n' >> apps/desktop/src/lib/project-group-errors.ts
  $ node scripts/check-canonical-implementations.mjs ; echo exitCode=$?
  apps/desktop/src/lib/project-group-errors.ts:25: rpc-error-code: Declares a second error-code reader; extend or call the canonical one instead.
      export function probeErrorCode(error: unknown): string | undefined {
  apps/desktop/src/lib/project-group-errors.ts:26: rpc-error-code: Asserts an error-code shape; use the canonical reader's `unknown` parameter instead.
      return (error as { data?: { errorCode?: string } })?.data?.errorCode;
  apps/desktop/src/lib/project-group-errors.ts:27: rpc-error-code: Reads a declared code by hand; call rpcErrorCode or errorCodeOf from @minih-agent/shared.
      return (error as { data?: { errorCode?: string } })?.data?.errorCode;

  canonical-implementations: 3 violation(s). Use the canonical module, or record a reason in docs/architecture/canonical-implementations.json.
  exitCode=1
  ```

  Restored from the backup immediately; the guard then reported
  `1 concepts, no violations` and exit 0.
- A stale table also fails: `--write` is what regenerates the md, and the check
  compares it byte for byte.
- The scan reads `git ls-files -z` with the `apps`/`packages` pathspecs and a 64 MiB
  buffer, so untracked directories cannot overflow it (the `ENOBUFS` failure mode
  of `check-architecture.mjs`); `S2` in the task pool tracks that other script.

**AGENTS budget.** Combined policy bytes 34,046 → 34,074.

- §7's stale hotspot list (which named files no longer at their ceiling) is
  replaced by a pointer to `docs/architecture/allowlist.json`; §2 gains the
  canonical-table pointer; `apps/desktop/src/AGENTS.md` gains one line next to
  its primitive catalog.
- Net effect is +28 bytes, so the ratchet is set at the post-batch value (34,074)
  and the ≤32 KiB target stays open as item 5's sub-item. The check now fails any
  growth above the committed constant, proven by appending a line to `AGENTS.md`
  (34,072 → failure naming 34,072 bytes against the 34,074 cap is the passing
  direction; the probe run reported `34072 bytes ... above the 34026-byte ratchet`
  before the constant was raised to the final value).
- `check-agent-policy-sync.mjs` no longer requires the stale hotspot anchor; it
  requires `docs/architecture/allowlist.json` instead.

**Checks run.**

| Check | Result |
| --- | --- |
| `pnpm --filter @minih-agent/shared build` | pass |
| `vitest run src/rpc-error.test.ts` (shared) | 25 passed |
| `node --test test/task-changes-transient-host.test.mjs` | 5 passed (3 failed before the fix) |
| `node --test test/session-messaging-tool-error-code.test.mjs` | 4 passed (1 failed before) |
| `node --test test/mcp-control-error-code.test.mjs` | 4 passed (1 failed before) |
| `node --test test/learned-memory-renderer-conflict.test.mjs` | 3 passed (2 failed before) |
| `node --test test/plugin-runtime-error-code.test.mjs` | 7 passed |
| `node --test test/live-voice-outcome.test.mjs` | 4 passed |
| `node --test test/learned-memory-{manager,curation}.test.mjs test/project-memory-limit.test.mjs` | 14 passed |
| `node --test test/mcp-control.test.mjs` | 13 passed |
| `node --test scripts/check-canonical-implementations.test.mjs` | 6 passed |
| `node scripts/check-canonical-implementations.mjs` | exit 0 |
| `node scripts/check-architecture.mjs` | pass |
| `pnpm check:agent-policy` | pass |
| `tsc -p tsconfig.json --noEmit` (desktop) | pass |
| `tsc -p tsconfig.json` (shared, agent-host, racp, agent-runtime, host-runtime, plugin-sdk, voice-runtime, agent-host-cli) | pass |
| `pnpm lint` | pass (`biome lint` clean on 431 files, style tokens OK, canonical guard exit 0) |
| `pnpm --filter @minih-agent/desktop typecheck` | pass |
| `node --test test/*.test.mjs` (apps/desktop, after `electron-vite build`) | 5754 tests, 5749 pass, 0 fail, 5 skipped |
| `vitest run` (shared, racp, agent-runtime, host-runtime, agent-host, plugin-sdk, voice-runtime, i18n, remote-web, remote-gateway, agent-host-cli) | 2050 / 207 / 1922 / 238 / 103 / 466 / 52 / 33 / 1093 / 243 / 82 pass, 0 fail, 1 skipped |

Two existing source-contract tests asserted the old inline code and were updated
to assert the canonical call, not to relax the assertion:
`test/session-project-move.test.mjs` (`rpcErrorCode(error) === ErrorCodes.CONFLICT`)
and `test/project-delete.test.mjs` (`errorCodeOf(error) === ErrorCodes.CONFLICT`).
`test/learned-memory-manager.test.mjs` and `test/project-memory-limit.test.mjs`
lost the two local-wrapper assertions; the same facts are covered by
`test/learned-memory-renderer-conflict.test.mjs` and the canonical reader's own
table.

The `apps/desktop` suite needs a built renderer (`pnpm --filter @minih-agent/desktop
build`), because several tests load `out/renderer/index.html`. Without it, six
tests fail with `ENOENT` — an environment prerequisite, not a regression.

**Not run, and why.** No Rust changed, so no cargo gate. No E2E: nothing in this
batch changes a user path beyond the three bug fixes, each of which is pinned by a
node test, and every desktop test that exercises those paths was run.

## Batch 2 — the learned-memory daily budget (2026-12-08)

**Concept before → after.** "What a stored daily token budget spends" had five
decisions. The renderer clamped a positive value below 5,000 UP to 5,000 and
treated a missing value as the default; each of the four main-process jobs
(`memory-extraction`, `memory-curation`, `conversation-summary`,
`task-experience`) used `Math.min(Math.floor(budget), 10_000_000)` with the raw
value, and `EXTRACTION_DEFAULT_DAILY_BUDGET` (declared in the extraction service
and imported by the other three) was the only shared piece. After:
`packages/shared/src/learned-memory-budget.ts` holds the three bounds,
`learnedMemoryDailyTokenBudget`, and the accounting day
(`learnedMemoryBudgetDay`); all five places call it.

**Why the shared module and not a renderer export:** `AppSettings.learnedMemory`
belongs to `packages/shared`, so the rule about that stored value belongs beside
it. A renderer module cannot be imported by `electron/main`, and the jobs were
the ones disagreeing.

**Ordering decision (recorded because it was a choice):** `splitModelKey` ×3
stayed in batch 2's surface but was folded into batch 3's `parseModelKey`
instead of getting its own helper, so the model-key concept lands once.

**Bugs fixed.** B2 (below). Its failing test was written first.

**Guard.** The `learned-memory-budget` concept in the registry: a hand-rolled
`Math.min(Math.floor(budget), 10_000_000)`, a re-declared
`DEFAULT|MIN|MAX_DAILY_TOKEN_BUDGET`, a second `localDayOf`, or a local
`padStart(2, "0")` calendar-day formatter fails `pnpm lint`. Allow: the canonical
module and its test, plus `src/lib/learned-memory-extraction.ts` (the renderer's
own names for the shared functions, which delegate).

- Manual violation, run in this worktree:

  ```
  $ printf '\nfunction localDayOf(date: Date): string {\n  const pad = (value: number) => String(value).padStart(2, "0");\n  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;\n}\n' >> apps/desktop/electron/main/memory/task-experience-service.ts
  $ node scripts/check-canonical-implementations.mjs ; echo exitCode=$?
  apps/desktop/electron/main/memory/task-experience-service.ts:316: learned-memory-budget: Declares a second accounting-day formatter; use learnedMemoryBudgetDay.
      function localDayOf(date: Date): string {
  apps/desktop/electron/main/memory/task-experience-service.ts:317: learned-memory-budget: Re-implements the zero-padded calendar day; use learnedMemoryBudgetDay.
      const pad = (value: number) => String(value).padStart(2, "0");

  canonical-implementations: 2 violation(s). Use the canonical module, or record a reason in docs/architecture/canonical-implementations.json.
  exitCode=1
  ```

  Restored from a backup; the guard then reported `2 concepts, no violations`.

**Baseline tests before touching a hotspot.** `task-experience-service.ts` had no
test of its own; `test/task-experience-extraction.test.mjs` exercises it through
six behaviours (one archive extracted once, the off switch, a restart, the
three-attempt cap, no usable lesson, quit). That suite was run green before the
budget change and after it.

**Deleted.** `EXTRACTION_DEFAULT_DAILY_BUDGET` and its four importers; the four
`localDayOf` copies.

**Visible changes.** A stored budget in (0, 5,000) — reachable through a config
sync, an older build, or a hand edit, because the Settings field refuses it —
now reads 5,000 in Settings instead of 200,000, and the jobs spend up to 5,000
instead of the stored value. This is item B2's fix, and the ADR records it as an
Impact entry.

**Checks run.**

| Check | Result |
| --- | --- |
| `pnpm --filter @minih-agent/shared build` | pass |
| `vitest run src/learned-memory-budget.test.ts` (shared) | 6 passed |
| `vitest run` (shared, whole package) | 2062 passed |
| `node --test test/learned-memory-budget.test.mjs` | 7 passed (1 failed before the fix) |
| `node --test test/{memory-extraction-service,task-experience-extraction,memory-curation-service,conversation-summary-service,learned-memory-settings}.test.mjs` | 73 passed |
| `node --test test/*.test.mjs` (apps/desktop) | 5761 tests, 5756 pass, 0 fail, 5 skipped |
| `node --test scripts/check-canonical-implementations.test.mjs` | 6 passed |
| `node scripts/check-canonical-implementations.mjs` | exit 0 |
| `pnpm lint` | pass |
| `pnpm --filter @minih-agent/desktop typecheck` | pass |
| `node scripts/check-architecture.mjs` | pass (8 new TS/TSX files checked) |
| `pnpm check:agent-policy` | pass (bytes unchanged) |

One existing expectation changed because the fix is the point:
`test/learned-memory-settings.test.mjs` asserted that a stored `1` reads as
200,000; it now asserts 5,000, with the reason in a comment.

**Not run, and why.** No Rust. No E2E: the changed surface is a number clamp and
a day key, exercised end to end by the four service suites and the Settings test.

## Batch 3 — the model key (2026-12-08)

**Concept before → after.** "The `providerId/modelId` key" was formatted in 14
places and parsed in 11, each with its own rule about the separator. Three
`splitModelKey` copies in the memory services were byte-identical; two more
parsers (`parsePluginModelKey` in main, `modelKey` in remote-web) and
`subagentModelKey` in shared were the same rule under different names. After:
`formatModelKey` and `parseModelKey` in `packages/shared/src/model-key.ts`, one
rule — split at the first `/`, both parts non-empty, no trimming.

**Ordering note (recorded in batch 2's entry too):** `splitModelKey` was folded
here rather than into a batch-2 helper, so the concept lands once.

**Landed.**

- `packages/shared/src/model-key.ts` + `model-key.test.ts` (5 tests: round trip,
  a model id containing `/`, the rejected shapes, no trimming, format does not
  validate).
- Format sites migrated: `runtime/host.ts`, `runtime/sidecar.ts`,
  `plugin-completion-service.ts`, `plugin-prompt-enhancement-migration.ts`,
  `follow-up-suggestion-service.ts`, `plugin-agent-complete.ts`,
  `ipc/session-ipc.ts`, `completion-models.ts`,
  `src/features/chat/composer/hooks/useComposerTransforms.ts`,
  `settings/SubagentEditorSheet.tsx` (two),
  `services/session-create-target.ts` (an error message that printed the key),
  `packages/agent-runtime/src/runtime.ts` (two error messages),
  `packages/agent-runtime/src/compaction-model.ts`,
  `packages/shared/src/subagent-definition.ts`, and
  `apps/remote-web/src/lib/model-choice.ts`.
- Parse sites migrated: the memory services ×3, `plugin-agent-complete.ts`,
  `completion-models.ts`, `runtime/sidecar.ts`, `services/session-create-target.ts`,
  `packages/shared/src/subagent-definition.ts` (manifest validation, error text
  kept), `settings/subagent-models.ts` (called with `pin.trim()`, `providerPart`
  naming kept), and `packages/agent-runtime/src/runtime.ts` (both override
  checks; only the provider part is read there, so an empty model id never
  matched before either).
- Deleted: `parsePluginModelKey`, `splitModelKey` ×3 (+ `MODEL_KEY_SEPARATOR`
  ×3), shared `subagentModelKey`, remote-web `modelKey` and its three callers'
  imports, local `modelKey` wrapper.
- Provider-alias normalization: `providerAlias` in
  `packages/agent-runtime/src/subagent-definitions.ts` was private; it is now
  exported and `runtime.ts` uses it instead of four inline copies of the same
  expression. Semantics are identical (same package, same expression), and a
  test pins the alias rule. `findSubagentProviderSource` is untouched.

**Bug B3 — an empty model id could reach an embeddings provider.** `plugin-embeddings.ts`
validated its key with `includes("/")` (upstream, line 70) and then took
everything after the first `/` (line 206), so `/bge-m3` sent an empty
`providerId` upstream and `router/` sent an empty `model` to the provider. Both
now fail `parseModelKey` with the documented `INVALID_ARGUMENT`. The fix was
first written as a failing test: with the old validator restored, the two new
cases fail.

**Different concepts, deliberately untouched** (recorded, not model keys):
`model-config-import.ts:894`, `plugin-view-host.ts:386`,
`remote-web settings-view.ts:143`, `vendor-live-models.ts:287`,
`work-panel-tabs.ts:245`, `html-page.ts:33`, `host-runtime session-media.ts:85`.

**Guard.** The `model-key` concept: a hand-built
`${providerId}/${modelId}` and a `…modelKey….indexOf|split("/")` fail
`pnpm lint`. Allow: the canonical module and its test, the plugin-sdk doc
comment (that package cannot import desktop code, and it builds nothing), and
`**/*.test.*` fixtures.

- Manual violation, run in this worktree:

  ```
  $ printf '\nexport function probeModelKey(providerId: string, modelId: string): string {\n  return `${providerId}/${modelId}`;\n}\n' >> apps/desktop/electron/main/services/session-create-target.ts
  $ node scripts/check-canonical-implementations.mjs ; echo exitCode=$?
  apps/desktop/electron/main/services/session-create-target.ts:273: model-key: Builds a model key by hand; call formatModelKey.
      return `${providerId}/${modelId}`;

  canonical-implementations: 1 violation(s). Use the canonical module, or record a reason in docs/architecture/canonical-implementations.json.
  exitCode=1
  ```

  Restored; the guard then reported `3 concepts, no violations`.

- **Residual risk, recorded:** the parse pattern only catches a `/` split
  reached through an identifier containing `modelKey`. A generic
  `key.indexOf("/")` in a file that also splits a model key is not caught; the
  registry's rule sentence and code review carry that case.

**Visible changes.** One user-visible fix (B3: a malformed embeddings key is
refused instead of being sent with an empty part) and no other behaviour change:
every other migration was a mechanically equivalent rewrite, verified by the
existing suites.

**Checks run.**

| Check | Result |
| --- | --- |
| `pnpm --filter @minih-agent/shared build` | pass |
| `vitest run src/model-key.test.ts` (shared) | 5 passed |
| `node --test test/plugin-embeddings.test.mjs` | 7 passed (the B3 case failed with the old validator restored) |
| `node --test test/plugin-complete.test.mjs` | 12 passed |
| `node --test test/*.test.mjs` (apps/desktop) | 5761 tests, 5756 pass, 0 fail, 5 skipped |
| `vitest run` (shared, agent-runtime, host-runtime, agent-host, racp, plugin-sdk, i18n, voice-runtime, remote-web, remote-gateway, agent-host-cli) | 2072 / 1922 / 238 / 103 / 207 / 466 / 33 / 52 / 1093 / 243 / 82 pass, 0 fail, 1 skipped |
| `tsc` (shared, agent-host, agent-runtime, host-runtime, racp, plugin-sdk, voice-runtime, plugin-devkit, remote-web, remote-gateway, agent-host-cli, desktop `--noEmit`) | pass |
| `pnpm lint` | pass |
| `node scripts/check-architecture.mjs` | pass (11 new TS/TSX files checked) |
| `pnpm check:agent-policy` | pass (bytes unchanged) |
| `node --test scripts/check-canonical-implementations.test.mjs` | 6 passed |

One intermittent failure appeared and did not reproduce:
`plugin-tcp-imap-runtime.test.mjs` ("unloading while the credential is being
resolved cannot create a late socket") failed once in a full parallel run and
passed four times in isolation and in the final full run. It exercises a
socket-close race, not a model key, and the file is untouched by this batch; it
is reported here rather than "fixed" by loosening anything.

**Not run, and why.** No Rust. No E2E: the batch is a mechanical rewrite plus one
input validation, all covered by the suites above.

## Batch 1–3 review fixes (2026-12-08, fourth commit)

Review verdict was CHANGES REQUESTED. The three batch commits are unamended; this
entry records what the review found and what changed.

**Review item B1 (blocker): the docs gate failed.** `docs/scripts/check-docs.test.mjs`
requires every ADR file to have an index row. ADR 0343 had none, because the
`docs` package's tests were never run. Fixed: a `0343` row in
`docs/adr/README.md`, and `pnpm -r test` now includes the docs package.

**Review item B2 (blocker): P3 was violated, and the characterization test was written from
the new code, not the old.** On `origin/main`, `pluginCallErrorCode` returned the
raw value:

- `{ code: -32000 }` → the **number** `-32000`; my version returned the string
  `"-32000"`, so `postMessage` carried a different type to plugins.
- `{ data: { errorCode: "" }, errorCode: "", code: "INVALID_PARAMS" }` → `""`; my
  version returned `"INVALID_PARAMS"`.

Fixed: the function is restored to the origin/main body (nullish chain on raw
values, return type `unknown`). The test is now derived from the old code: it
carries `legacyPluginCallErrorCode` (the origin/main body, verbatim) and asserts
`Object.is` equality on 12 shapes plus 2 direct assertions (14 tests). Proof the
comparison bites: putting the batch-1 implementation back fails 6 of the 14.
ADR 0343 item P3's claim was corrected and the mistake recorded in the entry.

**Review item B3 (blocker): an unrecorded change on a frozen surface.** `packages/racp/src/jsonrpc.ts`
(`errorObjectFrom`) had started preferring `data.errorCode` and skipping empty
strings; `client.ts` (`toRacpError`) and `operations.ts` (the pairing catch) had
started reading `data.errorCode` too. RACP wire codes are frozen, so all three
are restored to their origin/main bodies verbatim (comments added only) — the
option that leaves every producer's output identical rather than the option of
pinning a changed one. `packages/racp/src/wire-error-code.test.ts` (7 tests) pins
the wire code for the real producer shapes: a Host failure whose nested code
differs from its flat code, `rpcErrorFromWire(rpcErrorToWire(x))`, a plain
`Error` with a string `code`, `ENOENT`, an empty declared code, a numeric slot,
and a `RacpError`. Proof: re-applying `errorCodeOf` fails 2 of the 7 with
`expected 'SOMETHING_ELSE' to be 'HOST_UNAVAILABLE'` and
`expected 'INVALID_PARAMS' to be ''`. The three files carry a reasoned allow entry
in the canonical registry.

**Review item B4 (also required): empty-string audit, and one real tightening.** Measuring
every old/new reader pair on nine empty-string shapes showed the empty nested code
was being treated as a code, which let it shadow a real flat one. `rpcErrorCode`
now counts only a **non-empty** string on either layer; `errorCodeOf` already did.
`rpc-error.test.ts` gained two rows for the case (29 tests). Every migrated call
site's empty-string difference is listed in ADR 0343's Impact table with the
reader shape and the consequence; the two authorized fallback changes
(`session-messaging-tools` → `FAILED`, `mcp-control` → `INTERNAL`) and B1a's are
the only ones that alter a reported value, and `plugin-credential-slots`'s
`hostErrorCode` has no difference at all.

**Review item B5 (also required): the AGENTS bytes went up.** The combined total was 34,074,
28 above the pre-batch 34,046, though the brief required a net decrease. The two
added pointers are now one sentence each; the total is **34,025**, below the
pre-batch value, and `AGENTS_BYTE_BUDGET` is lowered to 34,025. Proof the ratchet
still bites: appending one line reports `34032 bytes, above the 34025-byte
ratchet`.

**Follow-ups recorded, not implemented** (task-pool "G0 hardening"): allow entries
are whole-file globs, so a new copy inside an allowed file passes — plan is
symbol- or line-scoped allows and a narrower `as { … errorCode` pattern; and the
renderer's `DEFAULT/MIN/MAX_DAILY_TOKEN_BUDGET` aliases fail the deletion test.

**Gates run after the fixes.**

| Gate | Result |
| --- | --- |
| `pnpm --config.verify-deps-before-run=false build:js` | pass (includes the docs site build) |
| `pnpm … --filter @minih-agent/desktop typecheck` | pass |
| `pnpm … --filter @minih-agent/desktop build` | pass (renderer bundle, 6.0s) |
| `pnpm … lint` | pass (biome 431 files, style tokens, canonical guard 3 concepts / 0 violations) |
| `node scripts/check-architecture.mjs` | pass |
| `pnpm … check:agent-policy` | pass (34,025 bytes, ratchet 34,025) |
| `pnpm … -r --no-bail --if-present test` | 1 failure: `packages/racp/src/hostlink-devices.test.ts` "queues a revocation made while the link is down and re-offers it on the next link" — the baseline-flaky one the reviewer named. Isolated reruns: failed 1 in 4, then 3 in 3 passed; one more full-suite run of `packages/racp` passed 214/214. Reverting `client.ts` to its origin/main body does not change the result (3/3 passed in that state), and the test's file is untouched by this branch. Every other package passed, including `docs` (13 tests) and `apps/desktop` (5768 tests, 5763 passed, 5 skipped, 0 failed). |
| `node --test apps/desktop/test/plugin-runtime-error-code.test.mjs` | 14 passed; with the batch-1 body restored, 6 fail |
| `vitest run src/wire-error-code.test.ts` (racp) | 7 passed; with `errorCodeOf` restored, 2 fail |
| `vitest run src/rpc-error.test.ts` (shared) | 29 passed |

### Blank-code wire edge case (2026-12-08, fifth commit)

Re-review verified blockers 1–3 and items 4–5, and found one gap: the empty-string
tightening in `rpcErrorCode` changes `rpcErrorToWire` output for one shape, while
ADR 0343 still said the wire shape was untouched.

- Measurement, both versions run side by side on
  `Object.assign(new Error("m"), { data: { errorCode: "" }, errorCode: "X" })`:
  before → `{"code":-32000,"message":"m","data":{"errorCode":""}}`,
  after → `{"code":-32000,"message":"m","data":{"errorCode":"X"}}`.
  `rpcErrorFromWire` on the same wire value: before → no `errorCode`; after →
  `errorCode: "X"`, with `data` copied as the peer sent it.
- Every other shape (blank flat only, blank nested only, a normal host error, a
  flat-only code, scalar data) is byte-identical.
- No producer in this repository emits a blank `errorCode`, so the tightening
  stays; it is now pinned instead of implied.
- `packages/shared/src/rpc-error.test.ts` gained 3 tests (32 total): the `toWire`
  row, the `fromWire` row, and a row asserting the other five shapes are unchanged
  by the tightening.
- ADR 0343's "Not changed" sentence was corrected and the edge case recorded with
  the before/after wire text.

**Gates.** `vitest run src/rpc-error.test.ts` → 32 passed; `docs` package tests →
13 passed; `pnpm lint` → pass (canonical guard 3 concepts / 0 violations).

## Batch 4 — the project path key and the project label (2026-12-08)

Branch `refactor/entropy-governance-2` from `e285c6ccc`; new worktree
`.worktree/entropy-governance-2`.

**Concept before → after.** "Which project is this path, and what is it called"
was seven key copies and seven label copies:

- keys: `src/lib/sidebar-preferences.ts`, `src/lib/sidebar-session-groups.ts`
  (byte-identical), `packages/shared/src/activation.ts` (answered `""`, never
  stripped `//?/`), `src/lib/recent-projects.ts` and `src/lib/session-projects.ts`
  (`/\/+$/` turned `C:/` into `C:`), and `samePath` in both project dialogs;
- labels: `ChatSurface.tsx`, `ConversationTopbar.tsx` (no trim, so a
  whitespace-only name won), `Sidebar.tsx`, `extensions/ScopeControl.tsx`,
  `settings/AgentCapabilityLayout.tsx`, `scheduled/ScheduledExecutionSettings.tsx`,
  `lib/session-projects.ts`, plus `folderNameFromPath`, `projectNameOf` and
  `projectBasename` under other names.

After: `projectPathKey` and `projectDisplayName` in
`packages/shared/src/project-path.ts`. The key mirrors host-core's
`normalize_project_path`; both implementations read
`packages/shared/fixtures/project-path.fixture.json`, so the authority and the
mirror cannot drift.

**Bugs found and fixed.** B4 and B5 (below), each with a failing test first.

**Guard.** The `project-path` concept: a hand-rolled
"separators then trailing strip", the drive-root-guard regex, and a second
`projectName`/`projectLabel`/`projectBasename`/`projectNameOf` declaration fail
`pnpm lint`. The first two patterns were narrowed after the first run: an earlier
version flagged 66 sites, because stripping a trailing slash from a *URL* is not
this concept. Two `replace`-pair sites that survived the narrowing are allowed
with reasons (`pi.file-manager`'s plugin `main.js`, and
`agent-runtime/prompt-templates.ts`, which normalises a template name).
`normalizeWorkPanelFilePath`, `fs-policy`, `workspace-files`, `session-media`,
`theme-css` and `project-instructions` were checked and are different concepts;
they need no allow after the narrowing.

- Manual violation: appending `probeProjectPath` (trim → separators → trailing
  strip) to `src/lib/session-projects.ts` reported
  `session-projects.ts:37: project-path: Normalises a project path by hand…` and
  exit 1; restored, then `4 concepts, no violations`.

**Not merged, deliberately.** `host-core`'s `project_display_name` (which answers
`workspace` when a path has no segment) stays Rust-side and separate from
`projectDisplayName`: one names a stored row, the other labels a renderer row.

**Colour input unchanged.** `projectColor` still hashes exactly the string it is
given. The recent list now dedupes and keys by `projectPathKey`, but the colour
argument at every call site is what it was, so no existing project changes
colour. A legacy-comparison test (`test/project-path-key.test.mjs`, palette and
hash copied from `origin/main`) pins that.

**Checks run.**

| Check | Result |
| --- | --- |
| `vitest run src/project-path.test.ts` (shared) | 25 passed (19 fixture rows + 6 rules) |
| `cargo test -p host-core normalize_project_path` (rustc 1.95.0) | 2 passed — incl. `normalize_project_path_matches_the_shared_fixture_table` |
| `node --test test/project-path-key.test.mjs` | 5 passed (2 failed before the fix) |
| `node --test test/project-display-name.test.mjs` | 4 passed (baseline body compared inline) |
| `node --test test/*.test.mjs` (apps/desktop) | 5777 tests, 5773 passed, 0 failed, 4 skipped |
| `vitest run` (shared, agent-runtime, host-runtime, agent-host, racp, plugin-sdk, i18n, voice-runtime, plugin-devkit, remote-web, remote-gateway, agent-host-cli) | 2136 / 1924 / 238 / 103 / 214 / 466 / 33 / 52 / 52 / 1093 / 243 / 82 passed, 0 failed, 1 skipped |
| `pnpm --filter @minih-agent/docs test` | 13 passed |
| `pnpm … build:js`, `--filter @minih-agent/desktop build`, `typecheck` | pass |
| `pnpm … lint` | pass (canonical guard: 4 concepts, 0 violations) |
| `node scripts/check-architecture.mjs` | pass |
| `pnpm … check:agent-policy` | pass (34,025 bytes) |

Notes on the environment: `cargo` on this host is 1.90 by default and the pinned
`easytier` needs 1.95, so the Rust check ran under `rustup run 1.95.0 cargo`;
`--config.verify-deps-before-run=false` was used for every `pnpm` command, and
`apps/desktop/test/import-groups.test.mjs` was updated to assert
`projectDisplayName` (its `projectNameOf` wrapper was deleted).

## Batch 5 — size ratchet, ENOBUFS, AGENTS budget (2026-12-08)

**Concept before → after.** `docs/architecture/allowlist.json` was a list of
*reason strings*: an allowlisted file could double in size and the check still
passed, so the "grandfathered, shrink or stay stable" claim was a comment. After:
every entry carries `maxLoc`, and `scripts/check-architecture.mjs` fails when the
file grows past it.

- `allowlist.json` migrates all 23 entries to `{ maxLoc, reason }`, with `maxLoc`
  recorded from the file as it is today.
- Four unlisted giants now have a ceiling and a reason ("historical God module;
  shrink or stay stable"): `packages/agent-runtime/src/runtime.ts` (10,733),
  `apps/desktop/electron/main/plugin-runtime.ts` (7,383),
  `apps/desktop/src/components/Sidebar.tsx` (3,060),
  `apps/desktop/src/lib/api.ts` (2,401). They predate the new-file rule, so
  nothing had ever looked at them.
- An entry without a ceiling now fails too, so a future "just add it to the
  allowlist" cannot recreate the free pass. The summary line reports
  `Allowlist ceilings: 23 files, N over`.

**S2 (ENOBUFS).** `trackedSourceFiles()` ran `git ls-files -co --exclude-standard`
with no pathspec and no `maxBuffer`. The fixture proves both halves: a throwaway
repo with 6,000 long untracked paths makes the old invocation fail with
`ENOBUFS` (asserted in the test, not narrated) and the fixed one pass.

**AGENTS budget: 34,025 → 31,797 bytes, under the 32,768 target.** The ratchet
constant is lowered to 31,797. What was removed, and why it is not a policy loss:

| Removed | Bytes | Why it is safe to remove |
| --- | --- | --- |
| §12 "Surface / Typical checks" table | 350 | Every command in it is executed by `scripts/pre-push-gate.mjs` and `.github/workflows/ci.yml`, which the section now names as the authority. |
| §2 "Placement beyond § 4 / § 8" paragraph | 231 | Restated § 4's ownership table and `docs/spec/02-architecture/03-repo-structure.md`, which §2 already links. Replaced by two lines pointing at them. |
| §15 PR-intake body (root-cause bullets, retain rules, landing blockers, two validation stages) | 1,606 | `docs/spec/06-delivery/03-ai-development-workflow.md` R6/R6.1 is the authoritative text for the same bar; AGENTS keeps the decision-shaped summary (verify the root cause, preserve the contributor's work, do not merge a draft) and names R6. |
| §17 message-format detail | trimmed to cite §4.1 | The Conventional Commits type table lives in `06-delivery/03-ai-development-workflow.md` §4.1; the subject/blank-line/body rule and the 72-column wrap stay here because nothing else states them. |
| §16.1 record template | **kept** | Checked: no spec file specifies this record shape, so removing it would lose the only statement of it. |
| §17 "single-line commits are rejected" | **kept** | Checked: not stated anywhere else, and no commit-msg hook enforces it. |

Two candidate cuts were reverted after checking them: the §16.1 record template and
the §17 body/column rule have no second source, and the brief says not to drop a
policy that is not enforced elsewhere.

**Checks run.**

| Check | Result |
| --- | --- |
| `node --test scripts/check-architecture.test.mjs` | 5 passed — growth fails, a ceiling-less entry fails, a rust ceiling fails, the old invocation is shown to raise ENOBUFS, the fixed one passes |
| `node scripts/check-architecture.mjs` | pass (`Allowlist ceilings: 23 files, 0 over`) |
| `pnpm … check:agent-policy` | pass at 31,797; appending one line fails with `31804 bytes, above the 31797-byte ratchet` |
| `pnpm … lint` | pass (canonical guard: 4 concepts, 0 violations) |
| `pnpm … -r test`, docs package, desktop suite | unchanged from batch 4's run plus the new script test — full re-run recorded in the report |

**Environment notes.** Rust needs `rustup run 1.95.0` on this host (the default
1.90 cannot build the pinned `easytier`); every `pnpm` command used
`--config.verify-deps-before-run=false`.

## Batch 4–5 review fixes (2026-12-08, third commit)

Two blockers from the review, plus the rebase it asked for.

**Rebase.** `refactor/entropy-governance-2` was rebased onto `3f571b053` (main
with PR #321 merged). The two batch commits replayed cleanly:
`efdf49b50` (batch 4) and `7c99b31ab` (batch 5).

**R1 (blocker): `cargo fmt --all -- --check` failed.** `db/tests.rs` had two
lines over the limit. Formatted with `rustup run 1.95.0 cargo fmt --all`; the
check now passes. Ran the two gates that had been skipped too:
`cargo clippy -p host-core --all-targets --locked` exits 0 (warnings only, all
pre-existing), and the full `cargo test -p host-core --locked` runs.

**R2 (blocker): §15 pruning removed policy with no other source.** The review
grepped R6 and found no equivalent for the landing-blocker list or the two
validation stages, and §5 and §16.2 still cited "§ 15" for the integration
candidate. Fixed by moving the policy into the document AGENTS names as the
authority, then repointing the references. Every removed sentence, and where it
now lives:

| Sentence removed from AGENTS §15 | Now lives at |
| --- | --- |
| "Landing blockers: build, typecheck, relevant test, or required E2E failure; merge conflict; PR head lacks the latest `origin/main`; data corruption risk; security violation; secret leakage; privilege / sandbox bypass; unresolved incompatible protocol change; root cause not actually fixed; larger than the smallest coherent fix without a stated reason. A sound idea does not override a failing landing gate." | `docs/spec/06-delivery/03-ai-development-workflow.md:190` ("Landing blockers" — all eight items, plus "a sound idea does not override a failing landing gate") |
| "Two validation stages: Task Candidate Validation (request worktree, latest `origin/main` incorporated), then PR Integration Validation of the code about to land (PR merge ref, merge queue candidate, equivalent synthetic merge commit, or another trusted candidate from current target `main`). E2E never requires merging into local `main`. A PR head equals an integration candidate only if both yield the same executable tree against target `main`; if `main` moved since, the old result alone does not prove it." | `docs/spec/06-delivery/03-ai-development-workflow.md:202` ("Two validation stages" — both stages enumerated, the candidate kinds, the equal-executable-tree rule, and the no-local-main-merge sentence) |

Reference repair: AGENTS §5 "Refresh and PR base" and §16.2 now cite R6 instead
of the deleted "§ 15", and §15's closing sentence names R6 as the holder of the
blocker list and the validation stages. AGENTS bytes 31,797 → **31,790**, so the
ratchet constant stays at 31,797.

**R3: the ratchet caught the fmt change, as designed.** Formatting
`db/tests.rs` split two long lines, so the file went 2,757 → 2,761 LOC and
`check-architecture.mjs` failed with "grew past its allowlisted ceiling of 2757
LOC". This is the ratchet working: the ceiling was raised to 2,761 in the same
diff, with the reason recorded in the entry ("cargo fmt split two long lines in
the shared-fixture test; the LOC count rose, no test was added").

**Gate notes.** `cargo clippy -p host-core --all-targets --locked` exits 0
(warnings only, all pre-existing); full `cargo test -p host-core --locked` is
1823 passed / 0 failed / 1 ignored plus a second binary 8 passed. `pnpm lint`
needed one environment repair: the primary checkout's `node_modules/.bin/biome`
and `pi-plugin` shims had absolute paths baked in that pointed at the removed
`entropy-governance` worktree; the two shims were regenerated by stripping the
stale path (no repository file touched), after which `biome` reports version
2.5.13 and `pnpm lint` passes.

## Batch 6 — one table for a host RPC error's slot (2026-12-08)

**Concept before → after.** "Which numeric slot an `errorCode` travels on" had
no single home: `rpc_err(<number>, …)` was written at 683 call sites, four local
factories (`config_sync_rpc_err`, `session_collaboration_rpc_err`,
`plugin_session_rpc_err`, `plugin_tasks_rpc::map`) each carried its own inlined
number table, `plan_rpc_err` hard-coded 1015, and `worktree_rpc::to_rpc`
hard-coded 1025. After: `crates/host-core/src/rpc/errors.rs` holds one
`SLOTS`/`FAMILIES` table plus typed constructors, every call site names only the
string, and `errors_tests.rs` parses §7 of the protocol spec and asserts the two
tables are equal in both directions. `rpc_err` itself is deleted, so the numeric
door no longer exists.

**Drift the diff found and corrected.** Each was a numeric slot that contradicted
the spec table for the string it carried. The string never changed.

| Site | Before | After | Why |
| --- | --- | --- | --- |
| `rpc/mod.rs:1844` (`plugin_err`, `PLUGIN_NOT_FOUND`) | 1003 `NOT_FOUND` | 1007 `NOT_FOUND` | 1003 is the legacy slot; the live table puts `NOT_FOUND` on 1007 |
| `rpc/mod.rs:5616` (`unknown executionId`) | 1003 `NOT_FOUND` | 1007 `NOT_FOUND` | same |
| `rpc/mod.rs:4048`, `:4088` (`search.sessions` context) | 1001 `INVALID_ARGUMENT` | 1002 `INVALID_ARGUMENT` | 1001 is the handshake slot |
| `easytier_rpc.rs:122`, `worktree_rpc.rs:207`, `mod.rs:6308`, `plugin_credentials_rpc.rs:135` | `-32601` `NOT_FOUND` | 1007 `NOT_FOUND` | an unknown entity was reported on the JSON-RPC method slot |
| `plugin_schedules_rpc.rs:173`, `plugin_tasks_rpc.rs:296`, `:307` | 1003 `PERMISSION_DENIED` | 1013 | `PERMISSION_DENIED` belongs on the plugin-permission slot |
| `plugin_settings_rpc.rs:21`, `:39` | `-32602`/`-32000` `PLUGIN_INVALID` | 1009 | manifest/validation failure |
| `plugin_settings_rpc.rs:26`, `plugin_tcp_usage_rpc.rs:232`, `plugin_notification_rpc.rs:245` | `-32602` `PLUGIN_NOT_FOUND` | 1007 | an entity slot, not a parameter slot |
| `plugin_credentials_rpc.rs:147`, `plugin_tcp_usage_rpc.rs:108` | `-32602` `INVALID_PARAMS` | 1002 | the host's own parameter slot |
| `plugin_notification_rpc.rs:113`, `:136` | `-32602` `INVALID_ARGUMENT` | 1002 | same |
| `plugin_tcp_usage_rpc.rs:239`, `:350`, `:387`, `:402` | `-32000` `INTERNAL` | 1000 | the host's own internal slot |

Wire impact: these are numeric changes only, on surfaces whose consumers match
the string (`pluginNotification.*`, `plugin.tcpUsage.*`, `plugins.settings.*`,
`plugins.credentials.*`, `pluginTasks.*`, `pluginSchedules.*`, `easytier.*`,
`worktree.*`, `search.sessions`, and the plan-execution lookup). No TypeScript
consumer reads a host numeric code; `apps/desktop/test/error-code-registry.test.mjs`
matches `errorCode` strings and still passes.

**Unregistered pairs registered instead of moved.** `INVALID_ARGUMENT` on 1002
(eighteen sites), `COMMAND_SHELL_INVALID`, `SHELL_NOT_FOUND`,
`CAPABILITY_UNAVAILABLE`, the four `CREDENTIAL_*` refusals,
`PROJECT_MEMORY_TOO_LARGE`, `SCHEDULE_NOT_DUE`, `SCHEDULE_ALREADY_RUNNING`,
`TOOL_DISABLED_IN_PLAN`, `CREDENTIAL_NOT_CONFIGURED`, `PLUGIN_NOT_FOUND`,
`TOOL_DENIED`/`UNSUPPORTED` on 1004, the seven `MEMORY_*` refusals on 1026,
`PLAN_CONFIGURATION_BLOCKED`, `TOOL_TURN_CANCELLED`, `IDEMPOTENCY_CONFLICT`,
`TOOL_BUSY`, `INVALID_STATE`, `MEMORY_UNDO_*`, `PERMISSION_DENIED` on 1013,
`METHOD_NOT_FOUND` on -32601, and `HOST_RPC_TIMEOUT` on -32030 were already
emitted but undocumented. Each got its row in §7 (en and zh-CN), so the table is
now the complete authority instead of a partial one.

**Decisions recorded.**

- `INVALID_STATE` keeps its string. It is the code the plugin SDK documents for
  "exists, wrong state"; renaming it to `CONFLICT` would change a
  plugin-visible value, which P1 forbids. It is registered on the conflict slot
  instead.
- `NOT_FOUND` keeps its legacy 1003 row. Nothing in the crate answers 1003: the
  legacy row is documented for old callers and `errors_tests` exempts exactly
  that one pair from the slot comparison.
- `plugin_webhook_rpc`'s `not_found`/`conflict` return `anyhow::Error`: they are
  domain failures inside a transaction, not RPC answers, so they stay.

**Guard.** `docs/architecture/canonical-implementations.json` gained the
`host-rpc-error-slot` concept, and `SCAN_PATHSPECS` now includes `crates`, so a
new `rpc_err(<number>, …)` anywhere under `crates/` fails `pnpm lint`. Proved by
writing such a call into a probe file: the check reported
`crates/host-core/src/rpc/guard_probe.rs:1: host-rpc-error-slot: Writes a numeric
JSON-RPC slot at a call site`, and passed again once the file was removed.

**Equivalence proof.** Every numeric `rpc_err(<slot>, <message>, "<CODE>")` pair
before and after was extracted per file and diffed. Nineteen pairs differ, and
each one is a row of the correction table above (or a pair that moved from a
dynamic expression to a named constructor). No other pair changed.

**Checks run.** `cargo fmt --all -- --check` clean;
`cargo clippy -p host-core --all-targets --locked` exit 0 (warnings only, all
pre-existing); `cargo test -p host-core --locked` 1828 passed / 1 ignored,
`errors_tests` 6 passed, and the one failure
(`session_worktrees::lifecycle::tests::the_setup_command_runs_once_and_its_failure_does_not_block`)
is the known concurrent flake: it passes 3/3 in isolation, before and after this
batch, and it does not touch RPC errors. `node scripts/check-architecture.mjs`
passes, `node scripts/check-canonical-implementations.mjs` reports 5 concepts and
no violations, `check:agent-policy` passes, `apps/desktop/test/error-code-registry.test.mjs`
passes, and `packages/shared` + `packages/racp` vitest are 1068 and 213 passing
(the one `racp` failure is `browser-entry.test.ts` failing to resolve `esbuild`
from this worktree, an environment gap unrelated to this change).

**Environment note.** This worktree has no `node_modules` of its own, so
`pnpm lint`, `pnpm build:js`, and `tsc` cannot resolve workspace packages there.
Temporary symlinks into the primary checkout's `node_modules` were created to run
the targeted checks and removed afterwards; no repository file was touched and
nothing was installed.

## Batch 7 — one reader per parameter shape (2026-12-08)

**Concept before → after.** "Read one typed parameter out of an RPC `params`
object" had five siblings. `conversation_archive/rpc.rs`, `rpc/memory_rpc.rs`, and
`rpc/plugin_tasks_rpc.rs` each declared their own `required_str`, `optional_str`,
and `optional_i64`; `rpc/task_rpc.rs` had `param` and `rpc/worktree_rpc.rs` had
`str_param`, both byte-identical to each other. After: `rpc/params.rs` is the one
reader, and the guard's `rpc-param-reader` concept fails a sixth.

**The copies disagreed, and one disagreement was a live bug (B6).**

| Copy | `required_str` | What it did to a caller |
| --- | --- | --- |
| `conversation_archive` | trims, returns trimmed | correct |
| `plugin_tasks` | trims, returns trimmed, bounds to `MAX_ID_CHARS` | correct, bounded |
| `task_rpc`, `worktree_rpc` | trims, returns trimmed | correct |
| `memory_rpc` | **validates** `trim().is_empty()` but **returns the untrimmed** text | an id sent as `"  mem_01J  "` was looked up with the spaces still in it and read as missing |

The batch removed the untrimmed path: every required read now returns what it
validated. `rpc/params_tests.rs` pins it (`a_required_string_comes_back_trimmed`,
`a_whitespace_only_required_string_is_refused`).

**Messages unified.** `"{key} is required"` was `"{key} required"` in three of the
five copies and `"{key} is required"` in two. Every reader now answers the latter,
which is the shape `conversation_archive` already had. A refusal a caller can
read is worth more than preserving four spellings of one sentence.

**Two optionals, kept apart on purpose.** `optional_str` returns the value as
sent, because an update uses `Some("")` to clear a stored field and folding that
into `None` would turn "clear this" into "leave it alone". `optional_text` is the
bounded identifier reader: absent stays absent, present is trimmed, blank is
refused, and the ceiling is a parameter rather than a second function. The only
two callers that needed the bounded form (`pluginTasks.list`'s `cursor`,
`pluginTasks.create`'s `maxPermission`) keep their 256-code-point ceiling.

**Behaviour changes, all visible.** The `"{key} required"` → `"{key} is required"`
wording above, and `memory_rpc`'s trimmed identifiers. No other output changed: the
`plugin_tasks` cursor and `maxPermission` reads still trim, still refuse blank
values, and still bound at the same ceiling, which is why they moved to
`optional_text` instead of `optional_str`.

**Left alone on purpose.** `task_stage.rs` and `plugin_sessions.rs` have their own
`required_text`, but they read a job payload and a manifest field inside a
transaction and answer `anyhow::Error`, not a JSON-RPC response. Different layer,
different error type, so they are allow entries with that reason rather than
migrations.

**Guard.** `docs/architecture/canonical-implementations.json` gained the
`rpc-param-reader` concept, whose pattern matches a sixth declaration of
`required_str`/`required_text`/`optional_str`/`optional_text`/`optional_i64`/
`optional_bool`/`str_param`/`param`. Proved by a probe file that the check
rejected and by its removal restoring a clean run.

**Checks run.** `cargo fmt --all -- --check` clean; `cargo check -p host-core`
without a warning from the touched modules; `cargo test -p host-core --locked`
1839 passed / 1 ignored (the whole suite, not a filtered subset);
`params_tests` 10 passed; `node scripts/check-canonical-implementations.mjs` 6
concepts and no violations.

## Batch 6 fix — the first equivalence proof missed the dynamic paths (2026-12-08)

**What went wrong.** The batch-6 equivalence proof extracted literal
`rpc_err(<slot>, <message>, "<CODE>")` call sites and compared them before and
after. That covers 654 sites and it is why the 24 corrections were exactly the
decided ones. It does **not** cover the ten sites where the code is computed —
`rpc_err(n, msg, &code)` — nor the helpers that derive a code from a domain
`CODE: message` string. Those were where the damage was.

`host_error` answered the complete `INTERNAL` pair for a code it did not know,
replacing the string. So every domain code that was not in `SLOTS` started
reporting `errorCode: "INTERNAL"` where it used to report its own name:
`CONFIG_SYNC_*` (every config-sync failure), `TURN_RUNNING` (a retract during a
running turn), and whatever else a translator forwarded.

**The fix is structural, not a list of patches.**

1. `host_error` and `host_error_with_data` never rewrite the string. An
   unregistered code still travels as itself and lands on the `INTERNAL` slot,
   which is the transport detail a code without a documented slot gets. It is
   logged so the gap stays visible.
2. `SLOTS` and the §7 table (en + zh-CN) gained the codes a dynamic helper can
   put on the wire with their own string: the ten `CONFIG_SYNC_*` codes that
   `config_sync_rpc_err` forwards, and `TURN_RUNNING`, which the retract reply
   forwards. `CONFIG_SYNC_SECURITY` moved 1003 → 1013 because 1003 is the legacy
   NOT_FOUND slot and 1013 is the permission-denied slot.
3. Codes without a table row are listed in `UNREGISTERED_ALLOWED` with what
   actually happens to each, in two shapes. *Replaced*: the translator rewrote
   the code to a boundary code before this batch and still does, so the string
   never reaches a caller — `HEADERS_INVALID`, `MANDATE_REQUIRED`, `NOT_STORED`,
   `PLUGIN_MARKET_*`, `PLUGIN_CREDENTIAL_PURGE_FAILED`, `PLUGIN_HOST_TOO_OLD`,
   `PROVIDER_INVALID`, `PROVIDER_OWNED_BY_PLUGIN`, `SKILL_IO`,
   `SKILL_LIMIT_EXCEEDED`, `PROJECT_ARCHIVE_*`,
   `MODEL_SYSTEM_PROMPT_TOO_LONG`. *Forwarded*: the helper keeps the string; that
   shape has a `SLOTS` row on 1000 instead, so it needs no allow entry.

**Legacy-comparison tests, one per dynamic helper.** `errors_tests.rs` now pastes
the `main` version of `config_sync_rpc_err`, `plugin_session_rpc_err`, the
plugin-task `map`, and the retract mapper, runs both over every code its domain
emits plus an unknown code, and requires identical `(slot, errorCode)` output
except the recorded corrections:

```text
DECIDED_CORRECTIONS = [
  (1003, "CONFIG_SYNC_SECURITY",   1013),
  (1003, "PERMISSION_DENIED",      1013),   # plugin_tasks::map
  (1000, "PERMISSION_DENIED",      1013),   # retract reply
  (1000, "HOST_SHUTTING_DOWN",     1001),   # tool-cancellation registry
  (1000, "TOOL_BUSY",              1008),   # tool-cancellation registry
]
```

`plugin_tasks::map` also regained its allow-list: a code outside the nine this
surface documents answers `INTERNAL`, exactly as before, instead of forwarding an
unknown domain code it never used to forward.

**Prefix guard.** `errors_tests::every_domain_error_prefix_is_registered` scans
`crates/host-core/src` for `"CODE: message"` literals that look like machine codes
and fails when one is neither in `SLOTS`/`FAMILIES` nor in `UNREGISTERED_ALLOWED`. A URL
scheme (`FILE://…`) is excluded because a code is always followed by a space. It
found 27 real gaps on first run. Proved by writing
`anyhow!("ANOTHER_NEW_CODE: …")` into a new file: the check reported
`left: ["ANOTHER_NEW_CODE"]` and passed again once the file was removed.

**Checks run with the worktree's own dependencies**
(`sh link-worktree-deps.sh <worktree>`, no `pnpm install`):
`cargo fmt --all -- --check` clean; `cargo clippy -p host-core --all-targets
--locked` exit 0; `cargo test -p host-core --locked` 1844 passed / 1 ignored with
only the known `the_setup_command_runs_once_and_its_failure_does_not_block` flake
(3/3 in isolation); `biome lint` 431 files clean; `check-canonical-implementations`
6 concepts and no violations; `check-architecture` passes; `check:agent-policy`
passes; every JS package builds; `apps/desktop` builds and typechecks clean;
`apps/desktop` tests 5773 passed / 0 failed (including
`error-code-registry.test.mjs` and `plugin-runtime-error-code.test.mjs`, which
needed the real dependency graph and now pass); `packages/racp` including
`browser-entry.test.ts` passes. `apps/remote-gateway`'s
`device-relay.test.ts` "relays a revocation made while the Host was offline" fails
~1 run in 3 in isolation, which is the flake the reviewer already recorded.

## Batch 8 — one byte count, one reading (2026-12-08)

**Concept before → after.** "Render a byte count for a person" had seven
implementations, and they disagreed on two things:

| Surface | Zero | Past 1 GiB |
| --- | --- | --- |
| `features/plugins/model.ts` | `—` | **`1024.00 MB`** |
| `features/settings/config-sync-progress.ts` | `0 B` | `1.00 GB` |
| `lib/tool-presentation.ts` | `0 B` | **`1024.0 MB`** |
| `components/workpanel/FilesTab.tsx` | `0 B` | **`1024.0 MB`** |
| `features/settings/StorageSettingsSection.tsx` | `0 B` | `1.0 GiB` |
| `apps/remote-web/.../ChatComposer.tsx` | `0 B` | **`2097152 KB`** |
| `packages/plugin-devkit/src/cli.ts` | `0 B` | **`1024.00 MB`** |

After: `packages/shared/src/byte-size.ts` exports `formatByteSize`, and six of
the seven call the one implementation.

**Bug B9, reproduced before it was fixed.** A 2 GiB value printed
`2048.00 MB`, `2048.0 MB` and `2097152 KB` on the three surfaces with no GB
branch. Every copy now steps up, and `byte-size.test.ts` pins
`1024 ** 3 → "1.00 GB"`, `2 * 1024 ** 3 → "2.00 GB"` and `1024 ** 4 → "1.00 TB"`.

**Options, and only the ones a caller needs.** Three, each with a caller:

- `zero: "zero"` — sync progress always knows its count, so a phase that moved
  nothing reads `0 B`; a catalog or file size does not, so the default stays `—`.
- `locale` — the storage card formats with the user's language.
- `maximumFractionDigits` — the tool chip, the file viewer and the storage card
  kept one decimal above a megabyte; MB and above otherwise default to two.
- `units: "iec"` — the storage card prints KiB/MiB/GiB because the user compares
  it against a disk utility that does.

**Units unchanged where they were already right.** The binary base (1024) is what
every copy used, and KB/MB/GB stay KB/MB/GB: renaming them to KiB on six surfaces
would be a visible change nobody asked for. Only the storage card says KiB, as it
already did.

**Visible changes, all of them the bug fix.** A count past a gigabyte now reads in
GB on the plugin catalog, the plugin task-usage card, tool chips, the file viewer,
the plugin detail sheet and remote-web's composer. Nothing else about a reading
changed.

**`plugin-devkit` keeps its copy, with a recorded reason.** The published CLI
declares only `@minih-agent/plugin-sdk`; `@minih-agent/shared` does not resolve
from that package (`MODULE_NOT_FOUND`, checked), so importing the canonical
formatter at runtime would break the published binary. The allow entry carries
that reason.

**Item 13.** `usageTokenTotal` in `apps/desktop/src/lib/context-usage.ts` had no
production caller — only the test file imported it — so it is deleted and the
two cases that exercised it are gone with it. The three `positiveTokenCount`
helpers stay, because their semantics differ: the desktop and `message-usage`
ones answer `0`, while `model-catalog`'s answers `undefined` to mean "unset".

**Guard.** The `byte-size` concept fails a new
`formatBytes`/`formatSize`/`formatFileSize`/`humanBytes` declaration outside the
canonical module, with `plugin-devkit` allowed for the runtime reason above.

**Checks run.** `apps/desktop` builds and typechecks clean; its tests are 5771
passed / 0 failed. `apps/remote-web` and `packages/plugin-devkit` typecheck and
pass. `packages/shared` builds and its 9 new cases pass. `biome lint` 431 files
clean; `check-canonical-implementations` 7 concepts, no violations and its test 6
passed; `check-architecture` passes.

## Batch 8 correction — what the one reading actually changed (2026-12-08)

The reviewer ran each surface's old copy against the new formatter and found the
batch's claim ("nothing else about a reading changed") was false on three
surfaces. Forcing a minimum fraction count printed `500.0 B` where the copy said
`500 B`, `1.0 KiB` where the storage card said `1 KiB`, and `1.0 GiB` for a whole
gigabyte. The file viewer, the tool chips and the remote composer had also lost
the `0 B` an empty file shows, because they were left on the unknown-size default.

Fixed in `packages/shared/src/byte-size.ts`: a whole byte always reads with no
fraction, whatever ceiling the caller set, and the locale path sets
`maximumFractionDigits` without a matching minimum, which is what
`Intl.NumberFormat` did for the storage card. The three surfaces that know their
size now pass `zero: "zero"`.

`packages/shared/src/byte-size-legacy.test.ts` replays five deleted
implementations over a sampled range and asserts equality for every value below
each surface's old ceiling; the four remaining visible changes are each asserted
by name (the GB step-up on three surfaces, the MB step-up on the composer).

## Batch 9 — one relative moment, one wording (2026-12-08)

**Concept before → after.** "Say how long ago or how far ahead a moment is" had
three implementations in the desktop renderer, and each had a different answer to
three questions:

| Surface | Under 45 s | Finest unit | Future |
| --- | --- | --- | --- |
| `components/NotificationRow.tsx` | translated "just now" | minute | described |
| `features/scheduled/scheduled-format.ts` | a second count | second | described |
| `lib/project-archive.ts` | "this minute" | minute | clamped to zero |

After: `apps/desktop/src/lib/relative-moment.ts` exports `formatRelativeMoment`,
and all three call it. The clock is a parameter, so every case is testable
without waiting.

**Options, and only the ones a caller needs.** Four, each with a caller:

- `justNow` — the row says the user's own word under 45 s. A caller that passes
  no phrase gets no window, which is what a countdown needs.
- `smallestUnit: "second"` — a schedule's next run counts seconds, because the
  countdown is the point; everything else floors at minutes.
- `pastOnly` — a project or session row only ever describes what happened, so a
  moment ahead of the clock reads as the current instant instead of a countdown.
- `absolute: "date-and-time"` — past a week a row prints `Jan 10` and a schedule
  prints `Jan 10, 2026, 12:00 PM`, because a next run without its hour answers
  nothing.

**Two bugs found while diffing the copies.**

- B8: the row and the schedule rounded the *signed* gap, so a past 90 minutes read
  "1 hour ago" while "in 2 hours" described the same distance. The archive got it
  right. JavaScript rounds a half-step toward positive infinity, so every past
  half-step was one smaller than its future mirror. The canonical rule rounds the
  size of the gap, and `relative-moment-legacy.test.mjs` records the case.
- B9: the row's own minute branch could reach "60 minutes ago" before the hour
  branch took over. A count that rounds up to a whole next unit now steps up.

**Wording changes, all of them consequences of one rule.** The row keeps its
translated "just now" and gains the step-up at half-steps; the archive keeps "this
minute" and its never-label; the schedule is unchanged. The one visible change
that is not a wording option is the half-step rounding above.

**`apps/remote-web` keeps its own formatter, with a recorded reason.** It returns
compact `5m`/`2h`/`4d` tokens with no locale and no future direction, and its
`justNow`/`yesterday` words are translated by the caller. Joining the renderer's
locale-driven wording would change its visible output for no shared gain.

**Guard.** Two patterns: a second `formatRelativeTime`/`formatRelativeMoment`/
`formatUpdated`/`relativeTimeAgo`/`relativeTimeText` declaration, and any
`new Intl.RelativeTimeFormat` outside the canonical module. Proved on a real
violation in this worktree: appending a probe to `lib/tool-presentation.ts`
reported 2 violations at lines 841–842 and exited 1; restoring the file returned
`8 concepts, no violations` and exit 0.

**Legend for the two delegating wrappers.** `formatUpdated` and
`scheduled-format`'s `formatRelativeMoment` keep their names because their own
callers and two test files reference them; both are argument adapters with no
phrasing of their own, and the allow entries say so.

**Checks run.** `apps/desktop` typechecks clean; `relative-moment.test.mjs` 8 cases
pass, `relative-moment-legacy.test.mjs` 9 pass, and the touched surfaces'
suites (`project-archive`, `scheduled-workspace`, `composer-session-target-flow`,
`settings-project-archive`) pass.

## Batch 10 — one schema probe, one clock (2026-12-08)

**Concept before → after.** Two questions had many spellings each:

| Question | Copies | After |
| --- | --- | --- |
| "does this column/table already exist?" | 15 (11 `has_column`, 4 `has_table`) | `db/schema_probe.rs` |
| "what time is it?" | 3 | `clock.rs`, two reads |

The probe is generic over `&Connection`, so a migration's `Transaction` reaches it
by deref: there is no `_tx` variant and no second query string. `has_column` and
`has_table` return `Result<bool>`; the three test-only copies that answered a bare
`bool` now `.unwrap()` at the call site, which is what a test wants when the probe
itself fails.

Two probes the guard found that the batch had missed, both real:
`data_relocation.rs` walked `PRAGMA table_info` by hand, and `db/tests.rs` counted
`sqlite_master` rows. Both now call the canonical probe.

**The clock is two functions because it answers two questions.** `wall_ms`
(`i64`, epoch) is what a stored timestamp, a wire deadline, or an approval expiry
names; `monotonic_ms` (`u64`) is what an interval an interface waits out must use,
because a wall clock can jump backwards and silence a report forever. Unifying
them into one integer would have been the bug this batch exists to prevent.

Three names stay, each an allow entry with its reason:

- `db::now_ms() -> i64` keeps its name because every stored row and approval
  deadline in the crate already holds `i64`; it delegates to `clock::wall_ms`.
- `easytier_net::tun_runner::now_ms() -> u64` keeps its name because the status
  snapshot's own shape asks for `u64`; it delegates to `clock::wall_ms`.
- `config_sync::progress::ProgressNotifier::now_ms() -> u64` is a private
  associated function of the notifier whose intervals it measures; it delegates to
  `clock::monotonic_ms`, which is the other question.

**Guard.** Two concepts, both scanned in `crates/` (since batch 6):

- `schema-probe` fails a `has_column`/`has_table`/`column_exists`/`table_exists`
  declaration, and a hand-written `PRAGMA table_info(`.
- `clock-read` fails a `now_ms`/`now_epoch_ms`/`current_time_ms`/`monotonic_ms`
  declaration outside the canonical module.

A first attempt at the clock pattern also forbade `Instant::now()` and
`Utc::now()` anywhere. That matched 89 legitimate sites — every `Instant::now()`
in a timeout, every `Utc::now().to_rfc3339()` — so it was narrowed to the
declaration shape, which is what a duplicate actually looks like.

**Guard proof, run in this worktree.** Appending a `PRAGMA table_info` probe and a
`now_ms` declaration to `artifacts.rs` reported one violation each (lines 122 and
121) and exited 1; restoring the file returned `10 concepts, no violations` and
exit 0.

**Checks run.** `cargo fmt --all -- --check` clean after one formatting pass;
`cargo clippy -p host-core --all-targets --locked` reports only the 29 pre-existing
warnings, none in a file this batch touched; `cargo test -p host-core --locked`
1852 passed / 1 failed / 1 ignored, the failure being the known
`the_setup_command_runs_once_and_its_failure_does_not_block` flake (3/3 in
isolation); `biome lint` 431 files clean; `check-canonical-implementations`
10 concepts, no violations, its test 5 passed; `check-architecture` passes with
its test 5 passed; `check:agent-policy` passes; `docs` tests 13 passed;
`apps/desktop` and `apps/remote-web` typecheck clean; `pnpm -r --no-bail test`
green except the known `packages/racp` `hostlink-devices` flake (3/3 in isolation).

## Batch 11 — one reading of "an object with named fields" (2026-12-08)

**Concept before → after.** Thirty-two modules spelled the same predicate:

| Spelling | Copies | Same answer? |
| --- | --- | --- |
| `typeof value === "object" && value !== null && !Array.isArray(value)` | 22 | yes |
| `!!value && ...` | 2 | yes |
| `Boolean(value) && ...` | 1 | yes |
| `value !== null && typeof value === "object" && ...` | 1 | yes |
| `value !== null && typeof value === "object"` (no array test) | 2 | **no** — accepts an array |

After: `packages/shared/src/record.ts` exports `isRecord` and `asRecord`. Thirty-five
copies are gone; every call site imports the shared pair.

**The two array-accepting predicates are a different question, and now say so.**
`packages/agent-runtime/src/tool-call-dedupe.ts` and
`apps/desktop/electron/main/remote/remote-event-bridge.ts` both read named fields
off a value without deciding it is a record — a tool-call block and a RACP event
payload are objects, and the protocol allows an array payload. Both are renamed
`isObjectLike` and both are pinned by a test that asserts
`isRecord([]) === false` while the caller still walks the array.

**`asRecord` came in three shapes and only one is canonical.** Nine copies answered
`Record<string, unknown> | null`; `apps/remote-web/src/lib/timeline-items.ts`
answers `| undefined` because its callers destructure the result, so it keeps its
own with a recorded reason.

**One narrowing is not this predicate.** `agent-messages.ts`'s `isJsonObject`
narrows a `JsonValue` to a `JsonObject`; the input type is the contract, so it
stays, with an allow entry saying so.

**Guard.** `record-guard` fails a `isRecord`/`asRecord`/`isPlainObject`/
`isJsonObject` declaration outside the canonical module. Proved on a real probe
appended to `lib/project-archive.ts`: one violation at line 410, exit 1; restoring
the file returned `11 concepts, no violations`, exit 0. A second pattern that
flagged `Array.isArray(x) ? (x as T) : []` was dropped — it matched six array
casts, not record casts, and a guard that cries wolf is worse than none.

**Checks run.** `packages/shared`, `agent-runtime`, `host-runtime`, `apps/remote-web`
and `apps/remote-gateway` typecheck clean; `pnpm build:js` builds every package;
`biome lint` 431 files clean; `canonical` 11 concepts, no violations; `pnpm -r
--no-bail test` green except the known `packages/racp` `hostlink-devices` flake.

## Batch 12 — an `any` ratchet (2026-12-08)

AGENTS § 11 asks new code to avoid `any`, and nothing measured whether it did. The
repository holds 194 escapes in non-test sources, concentrated in two packages:

| Package | Escapes |
| --- | --- |
| `apps/desktop` | 145 |
| `packages/agent-runtime` | 35 |
| `packages/host-runtime` | 6 |
| `packages/voice-runtime` | 4 |
| `apps/remote-web` | 3 |
| `apps/remote-gateway` | 1 |

`scripts/check-architecture.mjs` now counts `as any`, `: any`, `<any>` and `any[]`
per package over the same file set it already scans for size, and fails when a
package exceeds its recorded count. The baseline lives in
`docs/architecture/allowlist.json` under `typeEscapes`, which is the one file this
check already reads — no second script, no second data file.

**Per package, not per file.** A per-file ceiling invites the cheapest possible
evasion: move the cast to a neighbouring file in the same package. A package count
cannot be satisfied that way, and it is the number a reader actually wants.

**A package nobody recorded is held to zero**, so a new package cannot introduce
the first escape without the baseline diff a reviewer sees. Removing an escape is
always allowed and needs no baseline edit; the summary line prints every package's
count, so the numbers are visible without opening a file.

**Fixture tests** (`scripts/check-architecture.test.mjs`, 4 new cases) prove the
failure direction on throwaway repositories: growth fails and prints the count, a
removal passes, an unrecorded package fails at its first escape, and a test file's
own cast is not counted.

**Nothing was hunted.** The batch removed no `any` it did not already have to
touch, because a drive-by cleanup of 194 casts is a separate, reviewable change.

## Batch 13 — the guard answers for a line, and dies with its reason (2026-12-08)

Three weaknesses of `scripts/check-canonical-implementations.mjs`, all recorded in
`task-pool.md` as G0 follow-ups.

**(a) An allow entry may name a line.** A whole-file glob was a permanent pass, and
the newest copy of a concept almost always lands in a file that already has one.
`apps/desktop/electron/main/plugin-runtime.ts` — 7,384 LOC — was exempt in full for
two lines that need it (`pluginCallErrorCode`'s precedence, decision P3). Its entry
now carries `{ glob, match }` naming exactly those two lines, so a third copy
anywhere else in that file fails.

**(b) A dead allow fails.** An entry went stale two ways — the file was deleted, or
the code it excused was replaced by a call to the canonical module — and in both
cases it stayed in the registry looking like a considered decision. `findDeadAllows`
now reports it, naming the concept, the glob, and the pattern.

**(c) Rust's `UNREGISTERED_ALLOWED` self-check.** An entry says "this code is not
registered, and here is what happens to it instead". Once the code gains a `SLOTS`
row, the entry describes a past state.
`no_unregistered_allow_entry_names_a_registered_code` fails in that direction, and
was proved by adding `HEADERS_INVALID` to `SLOTS`: the test reported
`HEADERS_INVALID has a slot row in SLOTS but is still listed in UNREGISTERED_ALLOWED`
and failed, then passed again when the row was removed.

**(d) The `as { … errorCode }` pattern was narrowed.** It matched a producer that
merely declares the shape it builds, which forced an allow entry for code that reads
nothing; the pattern now requires the assertion to close a statement or expression.

**(e) The three renderer budget aliases are gone.**
`DEFAULT_/MIN_/MAX_DAILY_TOKEN_BUDGET` re-exported the shared names under a second
spelling; the component and both desktop test files read
`*_LEARNED_MEMORY_DAILY_TOKEN_BUDGET` directly.

**Fixture tests.** `scripts/check-canonical-implementations.test.mjs` gained five
cases (11 total): a match-scoped allow exempts its line and not the next copy in the
same file; a whole-file allow still covers the whole file; a match that no longer
matches is dead; a match still in use is live; a whole-file allow whose file is gone
is dead.

**Guard proved on the real tree.** Appending a hand-written code reader to
`lib/tool-presentation.ts` reported one violation at line 836 and exited 1; restoring
the file returned `11 concepts, no violations`.

**Checks run.** `cargo fmt --check` clean; `cargo test -p host-core` 1,853 passed /
1 failed / 1 ignored, the failure being the known
`the_setup_command_runs_once_and_its_failure_does_not_block` flake (3/3 in
isolation); `cargo clippy` adds no warning (the two in `errors_tests.rs` are on the
base branch too); `biome lint` 431 files; `check-architecture` and its 9 tests;
`check-canonical-implementations` and its 11 tests; `check:agent-policy`; docs 13;
`build:js` builds every package; desktop typecheck clean and 5,790 tests pass;
`packages/shared` 2,186, `agent-runtime` 1,925, `host-runtime` 238, `plugin-sdk` 466,
`remote-web` 1,093, `remote-gateway` 243 pass; `packages/racp` fails the known
`hostlink-devices` flake (3/3 in isolation).

## Batch 13 follow-up — a whole-file allow over a clean file is dead (2026-12-08)

The reviewer's catch: `findDeadAllows` treated a whole-file entry as live while its
file existed, so the check could not see the commonest dead entry of all. Thirteen
whole-file allows exempted zero violating lines.

**Fixed.** A whole-file entry is dead by the same rule as a scoped one — it must
cover at least one line the concept's patterns match. `canonical: true` and
`tests: true` mark the two legitimate kinds explicitly, so neither is inferred from
a path or a name.

| Action | Count |
| --- | --- |
| Deleted (exempted nothing) | 13 |
| Converted to `match`-scoped, keeping the reason | 23 |
| Marked `canonical` / `tests` | 26 |

After this, **no non-canonical, non-test entry is whole-file**.

**The frozen RACP readers.** `jsonrpc.ts` and `client.ts` no longer match any
pattern, so their entries were dead and are deleted; `operations.ts:236` still
matches and keeps a line-scoped entry. All three stay protected by
`wire-error-code.test.ts`, which compares each reader against the frozen wire
vocabulary case by case — the ADR says so, so the missing entry does not read as an
oversight.

**Fixture tests** (14 total, 3 new): a whole-file allow over a file with no
violation is dead; a marked canonical module and behaviour table are exempt from
deadness; an unmarked entry can never be excused by existing alone.

**Checks run.** `check-canonical-implementations` 11 concepts, no violations, its
14 tests pass; the dead-allow audit across every concept reports no remaining
whole-file exemption outside the marked kinds; a probe appended to
`lib/tool-presentation.ts` still reports one violation at line 836 and exits 1.

## Field test (item 15)

Three plan-only sessions on `main`, each given a recent-style requirement that named
no canonical module, all found the right modules and passed. The outcome, the
before/after table, the bug list with IDs B1a–B11, and what the programme
deliberately left undone are in [report.md](report.md).
