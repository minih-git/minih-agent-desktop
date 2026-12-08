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
