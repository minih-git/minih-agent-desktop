# 03. Tools and Permissions

> Decisions applied: D003, D004, D006, D013, D015, D093, D114, D115, D181, D186, D636,
> D189, D190, D195 (ADR 0057), D315, D384 (ADR 0211), ADR 0087

## 0. Frozen policy summary

| Topic | Decision |
|---|---|
| Default mode | Agent |
| Agent tools | Read / Glob / Grep / Write / Edit / Bash + registered plugin tools + optional Jev classifier |
| Plan tools | Read / Glob / Grep / BrowserPreview / Bash / SubmitPlan + plugin tools that declare plan-safe actions |
| Goal tools | Read / Glob / Grep / BrowserPreview / Bash / SubmitGoal + plugin tools that declare plan-safe actions |
| Plan and Goal hard deny | Write / Edit / plugin tools without `planSafeActions` / unknown tools / the other kind's submit tool |
| Plugin `planSafeActions` | Non-empty array of `action` strings; runtime hides plugin tools without one in Plan/Goal, host admits listed tools, plugin-runtime rejects any action outside the list (ADR 0211) |
| Local permission approval | No automatic deadline; explicit decision or cancellation required |
| allow-session scope | toolName |
| Bash style | non-interactive; selected host catalog shell with streamed output |
| Edit contract | line-anchored ops + whole-file `tag`; no `old_string`/`new_string` (ADR 0087) |
| asktool | interactive multi-question tool; no validity deadline; skipped answers become empty output fields |

## 1. Goal

Let the agent get things done, but stay under control by default.

## 2. MVP Built-in Tools

| Tool | Risk | Description |
|---|---|---|
| `Read` | low | Read files within the workspace; returns line-numbered content and a `[path#TAG]` header |
| `new_context` | low | Start a new context window at the next turn boundary; takes no parameters and changes no environment state |
| `ContextUsage` | low | Report tokens in use, the model window, and tokens left before automatic compaction; takes no parameters and changes nothing |
| `Glob` | low | List files by pattern |
| `Grep` | low | Content search; uses system `rg` when installed, else in-process; mints a per-file `tag` |
| `BrowserPreview` | low | Open a workspace-relative preview in the bundled Browser plugin (fails if `pi.browser` is disabled) |
| `EnterPlanMode` | low | Move the same Agent from Agent to Plan after host validation |
| `SubmitPlan` | low | Preserve exact Markdown bytes in a new `.pi/plan/*.md` artifact and request approval |
| `EnterGoalMode` | low | Move the same Agent from Agent to Goal after host validation |
| `SubmitGoal` | low | Preserve exact Markdown bytes in a new `.pi/goal/*.md` artifact and request approval |
| `Write` | high | Create/overwrite files; returns the post-write `tag` |
| `Edit` | high | Modify files through line-anchored ops against a verified `tag` ([18](18-line-anchored-edit-contract.md)) |
| `Bash` | high | Execute commands |
| `asktool` | low | Ask one or more user questions and return the submitted answers as tool output |
| `TodoWrite` | low | Replace the current Agent session checklist; host validates and persists the full ordered snapshot |
| `BackgroundTaskList` | low | List this session's background Bash tasks (id, command, state, elapsedMs, exitCode) |
| `BackgroundTaskOutput` | low | Read one of this session's background tasks: state, exitCode, bounded stdout/stderr, optional `waitSeconds` |
| `BackgroundTaskStop` | medium | Stop one of this session's background tasks; idempotent |

> Names may be fine-tuned during implementation, but semantics stay consistent.

### 2.1 Deferred ancillary tools (D185, ADR 0048)

The first Agent request includes `Read`, `Bash`, `Edit`, `Write`, `Glob`, and
`Grep`. Keeping workspace listing and content search in the initial schema
avoids a discovery round trip for routine project exploration (the amendment
to ADR 0048 records this change). Plan and Goal keep their read/inspection core.
`Skill` is deliberately not deferred: a `/skill:<skill-id>` invocation instructs the
model to call it, and a tool absent from the schema cannot be called at all, so
it ships with the first request whenever the skill catalog is non-empty (D404,
ADR 0230). The runtime still registers optional capabilities without sending
their full schemas up front:

- `BrowserPreview`
- `PluginCheck`, `PluginScaffold`, and `PluginPack`
- `BackgroundTaskList`, `BackgroundTaskOutput`, and `BackgroundTaskStop`: a
  successful `Bash` call with `runInBackground: true` activates all three, so
  the model that started a process can read and stop it without a search round
  trip
- plugin-declared agent tools
- `JevClassify` when the user enables Jev and saves a TypeSafe API key

These tools appear in a bounded `# On-demand tools` catalog with compact
descriptions. The model calls the local `ToolSearch` tool with an exact name or
capability query; the matching schemas become available on the next model turn.
At the beginning of every new user prompt, the sidecar clears the in-memory
deferred set and restores only successful activation evidence from the effective
session context: canonical `details.addedToolNames` on a successful
`ToolSearch` result, the same marker on any other successful result that
activated tools itself (a background `Bash` call activating the
background-task tools), and the names of successful deferred-tool results. For
compatibility, historical `details.activated` and top-level `addedToolNames`
markers are accepted as well. Failed rows, interrupted or missing-result
placeholders, and assistant/user prose are ignored. Restored names must still be
in the current mode's deferred catalog. The host permission,
workspace/scratch containment, timeout, and audit rules do not change when a
tool is loaded. `ToolSearch` itself never executes a workspace operation and
never bypasses host-core policy.

`JevClassify` is offered only in Agent mode, only when explicitly enabled in
Settings → Models, and only while its TypeSafe key is available. It is a
structured classifier call, not a chat model or workspace operation. The Agent
must supply its JSON state and typed questions; those values go directly to
TypeSafe when the tool is called. The tool validates JSON shape and bounds the
payload to 24 KiB, uses the pi-ai `jev-latest` classifier with a 45-second
timeout, and returns only structured answers and reported usage. Plan and Goal
never receive the tool. The settings disclosure warns users not to pass secrets
or personal information.

An explicit composer MCP selection carries exact server IDs to the runtime.
The current host-supplied catalog associates each MCP tool with its server ID;
selection activates all mode-allowed tools for that server before the request,
without a ToolSearch call or its result-count limit. An optional `mcpToolNames`
selection narrows activation to those exact catalog names, each owned by a
selected server. Unknown, differently owned or mode-denied requested tools fail;
there is no fallback to whole-server activation. Steering activates only
when the queued user message is consumed, before the next provider dispatch.
Unknown servers and selections with no mode-allowed tools fail explicitly.
Activation preserves other tools, follows existing session restoration, and
never bypasses execution permissions. Missing selection fields retain normal
on-demand discovery. Main rejects a selected MCP command without task text or
an attachment before opening or persisting a turn. See
`docs/adr/composer-mcp-invocations.md`.

## 3. Common Tool Constraints

Every non-interactive workspace execution tool must have:

1. JSON schema / typebox parameter definition
2. timeout
3. workspace path validation
4. output truncation policy
5. trace id
6. structured results

`asktool` is the interactive exception: it has a typed request event, waits for
the renderer response without an expiry, and returns a bounded structured tool
result. Options may be plain strings or `{ label, description? }` objects; the
selected label remains the answer value. Stopping the turn resolves outstanding
questions as skipped.

A stop sends a typed `tools.abort` request for each in-flight call (ADR
tool-stop-side-effect-boundaries). Host-core registers cancellation before
permission evaluation, so a pending approval or queued admission is cancelled
instead of starting after Stop; this also covers a background Bash call while
its approval is pending. `Bash` and `GenerateImages` use the existing process
cancellation path, and the runtime waits up to 10s for output the host collected
before termination. Local `Read`, `Glob` and `Grep` may end the runtime's wait
immediately and return `TOOL_ABORTED`; this local stop does not wait for the
`tools.abort` acknowledgement. Late execution or cancellation responses cannot
affect a subsequent turn. The host discards a late result, while the read-only
blocking worker may continue until it returns. A mutating, MCP, plugin,
session-delivery or remote-write call that has already started is awaited before
the turn settles, so Stop cannot hide a side effect. Typed cancellation is scoped by
session, call id and tool name and cannot be inherited by a different tool. An
admitted background Bash task remains detached: Stop does not kill it; only its
own Stop or graceful Host shutdown does.

`JevClassify` is an external provider operation rather than a workspace
execution tool. It validates its structured request, observes cancellation,
uses a bounded provider timeout, and returns typed classifier results; it has
no filesystem path or host-core workspace permission surface.

## 4. Path Rules

Native file and search tools enforce distinct path shapes (D208, ADR 0069):

- `Read.path` is an existing regular file. A directory returns
  `INVALID_ARGUMENT` with a structured `Glob` suggestion rather than a generic
  execution failure.
- `Glob.path` is a directory search root.
- `Grep.path` may be one file or a directory tree. A directly named file is
  searched without walking siblings, while `include` still filters its base
  name and every output budget remains unchanged. Grep prefers a user-installed
  `rg` on PATH (and the Unix login PATH) and falls back to the in-process
  searcher when `rg` is missing or fails (D315). The model-facing contract does
  not change.

Workspace-relative paths in tool results use `/` for platform separators.
On POSIX, a literal backslash in a filename remains a backslash so the result
can be passed back to `Read` or `Edit`; Windows path separators are normalized
to `/`.

Agent mode keeps `Glob`/`Grep` available from the first request. Other deferred
tools still follow the per-prompt activation and successful-context restoration
rules above; directory discovery can call `Glob` directly without a
`ToolSearch` round trip.

The runtime accepts one alias per canonical argument name and folds it away
before the host sees the call (D273):

| Tool | Canonical | Accepted alias |
|---|---|---|
| `Read` / `Write` / `Edit` / `BrowserPreview` | `path` | `file_path` |
| `Glob` / `Grep` | `pattern` | `query` |

Both spellings are optional in the schema and the runtime requires exactly one;
a call naming neither fails with `INVALID_ARGUMENT`. When a call carries both,
the canonical name wins. `Bash.timeout` accepts up to 100000000 in the schema so a
millisecond value validates: a value above the honoured 21,600-second ceiling
is read as milliseconds and converted to seconds, then clamped to 21,600
seconds (D273 / D329). In-range values, including 600 and 1800, are seconds.

- For a durable `sessionId`, `workspaceRoot` is resolved from that session's
  persisted project binding. A path-less temporary session instead binds its
  `workspaceRoot` to `<data_dir>/scratch/<sessionId>`. Neither root is read
  from the mutable active sidebar tab at execution time.
- All file paths are relative to the resolved `workspaceRoot` by default
- After normalization they must still reside within the workspace unless the
  call receives explicit outside-path permission
- `..` escapes and symlink escapes are outside-path requests, not implicit
  access
- Symlinks are resolved again immediately before execution, after permission
  approval, so approval cannot skip the canonicalization step
- Exception (D114): absolute paths inside the session scratch directory are a
  second legal root for `Read`/`Write`/`Edit` — see §4b. Both roots run the
  same lexical + symlink containment defense. `Read`/`Glob`/`Grep`/`Write`/`Edit`
  may address an explicit path outside both roots only through the permission
  policy below; a denied or unapproved request returns `TOOL_DENIED`.

### 4a. Explicit outside-path permission

An explicit `path` argument that resolves outside the session workspace and
scratch roots is a separate capability. The host checks it before the normal
low-risk auto-allow decision:

- `auto` allows the outside path without a card;
- `ask` and `accept-edits` emit the ordinary permission card;
- `allow-once` executes only the current call, while `allow-session` follows
  the existing per-tool session grant scope;
- denial or cancellation never executes the operation;
- relative `..` escapes and symlink escapes use the same rule as absolute
  paths;
- successful external `Read`/`Write`/`Edit` results carry `root: "external"`
  and an absolute canonical path; external `Glob`/`Grep` matches are absolute
  so the access remains visible in the transcript.

The exception applies only to the explicit path argument. It does not expand
the workspace root, Bash's working directory, or any implicit directory walk.

## 4b. Session scratch directory (D114)

Temporary/intermediate files an agent produces (one-off scripts, downloaded
data, drafts) must not dirty the user's project or its git status. Each
session gets a scratch directory outside the workspace:

```text
<data_dir>/scratch/<sessionId>/
```

OS clipboard files and images pasted into the composer are materialized by
Electron main below `<data_dir>/scratch/<sessionId>/pasted/` before their
paths and metadata are captured as transient composer references. At dispatch,
main validates the source against the session scratch/project roots. Images are
also copied into the content-addressed `<data_dir>/attachments/<sha256>` store;
the effective model capability applies the published image input plus the
configured binding's `supportsImages` override. Eligible images receive image
blocks when that effective capability is enabled, while unknown/custom models
without an explicit override, disabled image input, and oversized images
receive `@` fallback paths. They use the same session lifecycle as other
scratch data and do not enter the workspace, artifacts, or the persisted prompt
as binary content.

- **Addressing.** In a project session, the model addresses scratch by absolute
  path only; the path is advertised in the system prompt, relative tool paths
  resolve against the project workspace, and `Bash` exports
  `PI_SCRATCH_DIR`. POSIX shells, including Git Bash on Windows, receive the
  forward-slash path advertised in the prompt; PowerShell and cmd keep the
  native path spelling. In a temporary session, that same scratch directory is
  the session workspace root, so relative Read/Glob/Grep/Write/Edit/Bash paths
  work there without inheriting a project.
- **Containment.** `resolve_tool_path` tries the workspace root first, then
  the scratch root, applying the identical two-layer defense (lexical `..`
  normalization + canonicalized-ancestor symlink check) to each. A symlink
  planted inside scratch cannot reach the workspace or anywhere else.
- **Permissions.** `Write`/`Edit` whose `path` is lexically inside the
  session's scratch root auto-allow without a permission card — they cannot
  touch the project. The lexical check only skips the prompt; execution still
  goes through the full resolver, so it is not an escape vector. Plan and Goal do
  not expose Write/Edit, so the scratch auto-allow rule cannot make those tools
  available in either. A contract-mode Bash call may still create or mutate
  scratch data when its permission mode allows it.
- **Artifacts.** Successful scratch writes are not recorded in the
  `artifacts` table; artifact-driven file tabs represent workspace
  deliverables only, while the Files surface may still browse the active
  workspace. Tool results carry `root: "workspace" | "scratch"` to make this
  decision and the UI rendering explicit.
- **Tool coverage.** `Read`/`Write`/`Edit` use the workspace and scratch roots;
  `Glob`/`Grep` use the workspace root by default and may search an explicitly
  scoped scratch directory or an explicitly approved external directory. The
  model should use bounded native search tools instead of shell directory
  walks.
  `BrowserPreview` remains workspace-relative in v1. Its Main-process handler
  resolves the root from the originating durable session, and the renderer
  event carries `sessionId`; the selected foreground workspace is never used
  for a background preview.
- **Lifecycle.** Created lazily on the first `Write`/`Edit`/`Bash` or
  composer clipboard paste of a session. Deleted with `session.delete`. A
  startup sweep removes scratch dirs whose session no longer exists and dirs
  untouched for over 7 days (crash/force-quit fallback; no scheduled job
  needed).
- A project switch does not redirect or cancel a background session's tools;
  sessions A and B remain sandboxed to projects A and B respectively.
- A Temporary/path-less session uses only its own scratch directory as its
  workspace root, even if another project is visible or recently active. It
  never inherits that project. Plan and Goal still require a persisted project
  root, so this binding does not expand contract-mode execution. High-risk
  tools operate only inside the temporary session's scratch root.
- Legacy calls that do not resolve to a durable session may use the selected
  host workspace only during the compatibility window.
- A session lookup/storage error fails the tool request; it must never be
  treated as a missing legacy session or redirected to the selected workspace.

## 4c. Message-owned review snapshots and rollback

`Write` and `Edit` are the structured review boundary. For a successful
workspace-root mutation, host-core captures the previous file before execution
and adds bounded review evidence to the tool result:

```ts
type ReviewChange = {
  version: 1;
  snapshotId: string;
  messageId: string;
  path: string;
  operation: "write" | "edit" | "delete";
  status: "added" | "modified" | "deleted";
  state: "active" | "rolledBack";
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  binary?: boolean;
  truncated?: boolean;
  reversible: boolean;
};
```

- The renderer persists and displays this record with the tool message; it
  does not recompute Review from Git, `HEAD`, or the current dirty tree.
- Scratch-root, failed, denied, and unresolvable writes have no `review`
  record. Binary or oversized content may omit hunks and be non-reversible.
- Rollback is host-owned and hash-guarded. It restores the captured previous
  bytes, or removes a newly-created file, only when the current content still
  equals the post-tool hash. A later edit returns `conflict` without touching
  the file. A completed rollback invalidates the session's snapshot entries for
  that path, so the model cannot keep editing against a tag the rollback
  replaced.
- An `Edit` carrying `MV DEST` records two entries under one tool call — a
  source deletion and a destination creation — and rollback restores both or
  neither. `REM` records a deletion whose rollback restores the captured bytes.
  The hash guard uses the full digest, not the 16-bit `tag`.
- Review snapshot files live outside the workspace and are removed with their
  session; orphaned session directories are swept on host startup.

## 4d. Mutation ordering and edit recovery

`Write` and `Edit` are serialized within each session. Read/search tools may
continue in parallel, and different sessions may mutate different roots
concurrently, but a session never has two in-flight mutations. The host holds
the per-session mutation permit before consuming a global mutation slot, so a
queued mutation cannot reserve capacity while it waits for an earlier edit.

`Edit` names positions and supplies new content only; it never matches existing
text. Every call carries the whole-file `tag` minted by whichever tool last
displayed the content, and the host rejects a call whose tag does not hash the
live file or whose anchors reference lines this session never displayed. The full
contract — tag computation, the session snapshot store, the op grammar, block
resolution, registers, and drift recovery — is
[18-line-anchored-edit-contract](18-line-anchored-edit-contract.md); this section
keeps only the ordering and loop-guard rules. The agent mutation workflow is:

1. Edit the deliverable directly with `Edit` or `Write` when it is inside the
   advertised workspace.
2. If a dedicated worktree is outside that root, perform one guarded edit in
   that worktree with Bash and verify the resulting diff.
3. Classify a failed edit before recovering. For a stale tag or unseen lines,
   perform one fresh `Read` of the current target and regenerate the change once
   (a complete `EDIT_LINES_UNSEEN` reveal may be retried unchanged). For a
   deterministic syntax or range error such as `EDIT_PARSE_FAILED`, correct the
   operation payload directly; another `Read` does not repair malformed syntax.
   A body-bearing replacement must use a header such as `PUT 48.=48:`. After three
   counted failures on one path in a prompt (18-line-anchored-edit-contract §9.3),
   the third counted failed `Edit` for that path — or the third failed shell patch
   command (`apply_patch`, `git apply`, or `patch`) — returns a terminating tool
   result with an error-specific recovery hint, so the agent stops after reporting
   the exact mismatch. Do not hand-edit old unified-diff hunk headers or continue a
   repair loop.
4. Recovery counters are scoped to the parent turn or the individual delegate
   run. One delegate's failed mutation cannot terminate another delegate or the
   parent. A delegate that exhausts its budget returns a failed, resumable Task
   result while preserving any report text it already produced.
5. Keep mutations to one path sequential, even when read/search calls are
   issued in parallel.

An `EDIT_LINES_UNSEEN` rejection whose reveal was complete is exempt from step
3's re-read: the error already displayed the missing lines and merged them into
the session's provenance, so the same `tag` retried unchanged applies. That
retry is also the one grace `EDIT_LINES_UNSEEN` gets on the path, so a second
one does count toward the guard.

Serialization also protects the snapshot store, which both producers and `Edit`
mutate: without the per-session permit, a concurrent record could land between a
validation and its write.

## 4e. Isolated session worktrees (ADR 0329)

A session created with `isolated: true` in a git project owns a dedicated
worktree at `<data_dir>/worktrees/<project-key>/<id>` on branch
`minih-agent/<id>`, created from the project's current `HEAD` (uncommitted
project changes are not copied; git-ignored files listed in
`.worktreeinclude` are, without following links). For such a session:

- the worktree replaces the project path as `workspaceRoot` for every rule in
  §4–§5, so file tools, Bash's working directory, review snapshots, and
  artifacts resolve inside it; it never falls back to the main checkout
  (a missing worktree fails with a `WORKTREE_*` error);
- `AGENTS.md` instructions are read from the worktree, while project identity
  (memory, skills, plugins, MCP, subagents) stays keyed to the project path;
- Bash receives `PI_PORT` (first port of a 10-port block in 41000–48999; a
  block is assigned only when all ten ports are free), `PI_PROJECT_ROOT`, and
  `PI_WORKTREE_ROOT`;
- the optional per-project setup command runs once in each new worktree, with
  the same variables, in the user's default command shell
  (`defaultCommandShell`, otherwise the platform default: Windows PowerShell on
  Windows, bash elsewhere). It is not translated between dialects, so on
  Windows it must use PowerShell syntax (`$env:PI_PORT`, `;` rather than
  `&&` on Windows PowerShell 5.1) unless a POSIX shell such as Git Bash is
  the configured default;
- git hooks and fsmonitor are disabled for host-run git commands in the
  worktree, and removal never follows links out of it;
- the registered worktree folder must be a real directory: if it (or a
  directory down to the project subdirectory) was replaced by a symbolic
  link or a Windows junction, it is treated as missing (`WORKTREE_MISSING`)
  and is never used as a tool root, merged, or synced, and deleting the
  session removes only the link, never its target.

The host's workspace diff collector applies the same Git hardening to every
repository it inspects, including non-isolated workspaces. Each host-started
Git command disables repository-configured hooks and `core.fsmonitor`, and
removes environment variables that can redirect Git to another repository or
inject command-scope configuration. Diff invocations also disable external diff
and text-conversion helpers.

Merging into the project is an explicit user action (preview, then merge with
the preview token); it syncs the project branch into the worktree and only
fast-forwards the project, so conflicts stay in the worktree. Deleting an
isolated session discards its worktree and branch.

## 5. Bash Rules

Host execution baseline:

- A project-bound session workspace is required
- Default cwd = the originating session's `workspaceRoot`
- Confirmation required by default
- Foreground calls have a mandatory 60s timeout; accept a 1s–21,600s override (D329)
- A timeout returns `TOOL_TIMEOUT` with the effective `timeoutMs` budget and
  guidance to raise that budget or split the command
- Stream stdout and stderr separately, then return bounded final output
- Truncate large output without mixing the two streams; stdout keeps both ends
  (the first lines show what ran, the last lines carry the failure summary),
  stderr keeps its end
- No interactive TTY (MVP)
- A command that exits non-zero returns `ok: false`, `isError: true`, and
  `errorCode: TOOL_FAILED` while preserving its `exitCode`, stdout, and stderr
  in `content` so the agent can diagnose the command without blindly retrying.

Shell catalog (D190) exposes the stable IDs `windows-powershell`, `windows-pwsh`,
`cmd`, `git-bash`, and `bash` where supported by the platform. The host persists
`defaultCommandShell`; if that persisted choice later becomes unavailable, the
effective catalog selection intentionally falls back to the first available
platform shell. A turn pins the effective shell ID and dialect. `Bash` remains
the tool/protocol name, and the request carries the pinned shell ID separately.
Host-core resolves the entry again before spawn and rejects a changed ID/dialect
with `COMMAND_SHELL_CHANGED`; settings writes reject unavailable or
wrong-platform IDs with `COMMAND_SHELL_INVALID`. No arbitrary executable path
or executable path hash is accepted as shell identity.

1. `MINIH_AGENT_BASH` env override (path to a bash executable)
2. Unix: well-known locations (`/bin/bash`, `/usr/bin/bash`, `/usr/local/bin/bash`, Homebrew), then PATH
3. Windows: `bash.exe` from Git for Windows — derived from the `git` on PATH, then standard install dirs, then PATH excluding the WSL launcher in `System32`

- Unix invokes `bash -lc` (login shell keeps profile PATH for Finder/Dock launches); Windows invokes `bash -c` with `CREATE_NO_WINDOW`. The hidden host-core runner that owns the command tree is created with `CREATE_NO_WINDOW` and, only when the job that contains the host grants `JOB_OBJECT_LIMIT_BREAKAWAY_OK`, with `CREATE_BREAKAWAY_FROM_JOB`; it is then assigned to its own kill-on-close Job Object. Requesting the breakaway from the host's own job keeps a launcher or policy Job around the Desktop process from becoming the runner's termination scope. When that job withholds `JOB_OBJECT_LIMIT_BREAKAWAY_OK`, the flag is omitted and the runner joins the host-owned job as a nested job, because `CreateProcess` fails with `ERROR_ACCESS_DENIED` for a breakaway the job forbids; the shell itself stays inside the host-owned job either way, so timeout and abort still terminate the complete command tree.
- On Unix, the Bash tool additionally probes the user's login shell for its
  PATH — `$SHELL` (fallback `/bin/zsh` → `/bin/bash` → `/bin/sh`) with
  `-lic 'printf %s "$PATH"'`, 5s-bounded, cached per process — and injects it
  into every subprocess. `bash -lc` alone sources only the *bash* profile; on
  macOS the default shell is zsh, so nvm/pnpm/Homebrew initialized in
  `~/.zshrc` / `~/.zprofile` would otherwise be invisible to agent commands.
  The probe is best-effort: missing shell, non-zero exit, or timeout fall back
  to the host PATH unchanged. Agent commands stay POSIX bash (D181 / ADR 0045).
  Electron main applies the same lookup to stdio MCP spawn (`uvx`/`npx` from
  the market) so a Finder/Dock launch can find them (D600 / issue #571).
- No bash bundled in the installer: Git for Windows is the Windows prerequisite (the app requires git anyway)
- Resolution failure returns stable `SHELL_NOT_FOUND` with install guidance
- Windows PowerShell and cmd use their native non-interactive invocation.
- PowerShell output passes through PowerShell's own formatter, so objects
  (tables, lists, hashtables, `Measure-Object` results) reach the agent as a
  console shows them, not as type names. Stderr lines from native commands are
  forwarded to stderr and do not fail the call by themselves: the call reports
  the native exit code. Any other PowerShell error fails the call with exit
  code 1.
- PowerShell 7 resolves `pwsh.exe` from `%ProgramFiles%\PowerShell\7` (or
  `ProgramW6432` when the host process is 32-bit), then PATH, which covers
  machine-scope, Store, user-scope, and portable installs. The PATH probe
  treats Microsoft Store / MSIX app-execution aliases under `WindowsApps`
  (`IO_REPARSE_TAG_APPEXECLINK`) as present executables, because winget's
  default PowerShell 7 layout is an `msixbundle` that does not create
  `%ProgramFiles%\PowerShell\7`. It shares the Windows PowerShell 5.1
  invocation contract and is never selected implicitly, so it cannot change an
  existing user's default shell. Resolution failure returns `SHELL_NOT_FOUND`
  naming the locations that were searched.
- Git Bash uses the discovered Git for Windows executable.
- Unix Bash uses an approved system Bash entry.
- For foreground calls, user abort and timeout terminate the complete process tree before returning.

Initial denylist (extensible):

- Directly reading/writing sensitive paths outside the workspace
- Destructive operations without confirmation (policy governed by the permission layer)

### Background Bash commands

`Bash` accepts optional `runInBackground: true` for local long-lived commands
such as development servers and watchers. The runtime forwards that explicit
choice to the Host. Shell identity, durable session mode, workspace containment,
permission review, and audit rules are the same as for foreground Bash. A pending
approval remains cancellable; no process starts before permission is granted.

After admission the Host returns a `backgroundTaskId` instead of waiting for
output. The process belongs to host-core rather than the originating turn:
finishing or aborting the turn does not stop it, and the foreground timeout does
not apply. Explicit Stop and graceful Host shutdown terminate its owned process
tree. Startup and registry admission are serialized with shutdown; a refused
startup does not execute its command. Isolated sessions retain `PI_PORT`,
`PI_PROJECT_ROOT`, and `PI_WORKTREE_ROOT`, along with their worktree cwd.

The Host permits at most 10 running tasks per session and 64 in total, with
distinct admission errors, and keeps 16 finished entries. Session existence, both
limits and shutdown are checked before spawn under the lifecycle lock. Rejected
commands have no process side effects. Each stdout/stderr ring retains at most
256 KiB, reports truncation, and drains final bytes before completion. Tasks are
process-local, not SQLite records: restarting the Host never replays commands.
Deleting a session, batch-deleting sessions or removing a project signals only
the removed sessions' processes without waiting for drain/reap inside the cleanup
lock. Archiving and switching conversations do not stop tasks. Ordinary foreground
Bash and explicit rejection of remote background execution are unchanged.

Composer presents Todo and background tasks in one session-scoped dock. Tabs remain
reachable while collapsed; choosing a tab expands it. New running tasks raise a
badge without overriding the selected tab. Task rows retain localized Output and
Stop controls and match the current `sessionId`; draft and remote composers have
no local task dock. The registry remains global: filtering is presentation, not
authorization. Removing a receipt is view-only and cannot hide a running or
still-settling task. Switching chats never stops processes.
Only an expanded output preview is polled; stale session/selection responses are
ignored and failed refreshes remain retryable. Existing finished tasks do not
reappear on a mount or session switch; tasks observed finishing in the current
view leave a short dismissible receipt. This is not an interactive TTY or a
durable service manager.

The model reads and stops its own tasks with three built-in tools, all
on-demand and activated by the successful background `Bash` call (see §2.1):

- `BackgroundTaskList` returns only the calling session's tasks — id, command,
  state, elapsedMs, exitCode — and the count of its running tasks.
- `BackgroundTaskOutput` returns state, exitCode, and bounded stdout and stderr.
  State, exit code, and both streams come from one acquired read of the task's
  own output cell, so a busy supervisor delays the answer instead of turning it
  into `NOT_FOUND`, and a terminal stream never appears next to a `running`
  state. Both streams keep their **tail** under the `Bash` stderr budget
  (96 KB / 4000 lines), the over-budget copy spills to a path fixed per task and
  stream in the session scratch directory (each read overwrites it, so polling a
  large log leaves one file), and a leading `[truncated: …]` marker says so;
  `truncated` is also true when the ring itself dropped earlier text. The optional `waitSeconds` (0–60) waits for
  a terminal state and returns early when the task ends; the host caps it well
  below the `tools.execute` budget, a timeout returns the current state instead
  of an error, and the turn's Stop ends the wait without touching the process.
- `BackgroundTaskStop` signals the same stop path the composer uses: the
  supervisor kills the process tree and records `stopped`. It is idempotent —
  a second call answers `stopped: false` and the state it found.

The three tools take no session id: host-core resolves every id against the
calling session, and an id owned by another session answers exactly like an
unknown one (`NOT_FOUND`), so they cannot be used to probe what another
conversation runs. A delegate's tools run under the parent's session id, so a
background task it starts is registered there and the parent's tools read and
stop it — but the three tools themselves stay the parent's (§10.2). Tasks never
notify or wake the model: the model reads them, the user sees them in the task
dock.

See [background task ownership](../../adr/background-bash-task-ownership.md)
and [the Host RPC contract](06-host-rpc-protocol.md#background-tasks).

## 6. Permission Model

### Risk Levels

| risk | Example | Default policy |
|---|---|---|
| low | Read/Glob/Grep inside the session roots | Auto-allow |
| medium | low-risk network/metadata | Confirm or allow by policy |
| high | Write/Edit/Bash | Confirm by default |

Tools from user-configured MCP servers (`mcp_<serverId>_<tool>`) are classified
`medium`, the same as a plugin tool without a valid declared risk. A risk level
self-declared by an MCP server is not trusted, unlike the risk in a plugin
manifest the user accepted. Under `ask` and `accept-edits` an MCP tool call
shows an approval card with reason "MCP server tool requires approval"; an
`allow-session` grant suppresses further prompts for that tool name in that
session (grants are in-memory only). `auto` auto-allows it, and the Plan/Goal
contract-mode hard deny still applies (D640, ADR `mcp-tool-approval-risk`).

### Decision Types

- `allow-once`
- `allow-session`
- `deny`

May be added later:
- `allow-always-for-tool`
- `allow-always-for-command-pattern`

### Permission Modes (D115/D132)

How high-risk tool calls get approved is governed by a **permission mode**:

| Mode | Write/Edit | Bash / plugin tools |
|---|---|---|
| `ask` (default) | confirm | confirm |
| `accept-edits` | auto-allow | confirm |
| `auto` | auto-allow | auto-allow |

An explicit outside-workspace path is an exception to the low-risk row: it is
auto-allowed only in `auto`; `ask` and `accept-edits` both confirm it.

Resolution order per tool call (host-core `tools.execute`):

1. Session's persisted `permission_mode`, unless it is `inherit`
2. Global `defaultPermissionMode` from app settings (`ask` / `accept-edits` / `auto`)
3. `ask`

Rules:

- The session value is stored in `sessions.permission_mode`
  (`inherit | ask | accept-edits | auto`, default `inherit`, schema v5) and
  set via `session.configure` `permissionMode`.
- Plan's hard deny wins over every permission mode for Write/Edit and plugin
  tools that lack `planSafeActions`. `auto` cannot re-enable a hidden or denied tool.
- Low-risk tools (`Read`/`Glob`/`Grep`) inside the session roots auto-allow in
  every mode, as before.
- `BrowserPreview` is an explicit read-only UI inspection capability and is
  available in both operating modes.
- Plan retains the permission-mode selector. Bash is confirmed under `ask` and
  `accept-edits`, and is auto-allowed under `auto`; therefore Plan is planning
  intent, not a strict read-only security profile.
- `allow-session` grants continue to work under `ask` and stay scoped to the
  session; under `accept-edits`/`auto` they are simply never needed.
- Scratch-directory writes (D114) stay prompt-free in every mode.
- UI: Settings → segmented global default; composer shows a per-session chip in
  Agent, Plan, and Goal whose menu offers the three effective modes without a
  separate global-default/inherit entry. The chip and selected menu item
  display the effective mode; choosing an item stores that explicit session
  override. Existing inherited sessions continue to resolve through the
  global setting until the user chooses a mode.
- Enforcement lives in host-core only; the sidecar/model is never told the
  mode and cannot influence it.

## 7. Permission Flow

```text
tool call
 → policy.evaluate()
 → allow? execute
 → need confirm? push to UI
 → deny? return tool error result
```

Permission confirmation:
- The local approval remains pending until Allow once, Allow for session, Deny,
  cancellation, or host/process shutdown. Tool-specific execution timeouts
  still apply after approval.

## 8. Tool Result Visibility to the Model

- Success result: given to the model
- Failure result: given to the model (with error info)
- User denial: give the model an explicit "user denied permission"
- Sensitive info: redact before persisting/displaying

## 9. Auditing

Each tool call records:

- sessionId
- turnId
- toolCallId
- toolName
- args hash / preview
- externalPathPermission classification when an explicit path is present
- decision
- duration
- success / error code

MVP may start by writing to SQLite or a log file.

Audit rows may retain the existing segmented timing fields for forensic
inspection: `prompted` (whether a permission card was shown),
`permissionWaitMs`, `durationMs` (the tool body), `overheadMs` (host
bookkeeping), and `totalMs`. Denied calls carry the same fields with a zero tool
body. These are structured audit fields; they are not emitted as process-log
timing lines. See [09. Logging and Observability](09-logging-and-observability.md)
for the current key-log policy.

## 10. Operating-mode matrix

| Mode | Read/Glob/Grep | BrowserPreview | Write/Edit | Bash | Plugins | Background task tools |
|---|---|---|---|---|---|---|
| Agent | allow | allow | permission policy | permission policy | registered risk policy | List/Output allow; Stop permission policy |
| Plan | allow | allow | deny | `ask`/`accept-edits`: confirm; `auto`: allow | plan-safe actions only | List/Output allow; Stop `ask`/`accept-edits`: confirm; `auto`: allow |
| Goal | allow | allow | deny | `ask`/`accept-edits`: confirm; `auto`: allow | plan-safe actions only | List/Output allow; Stop `ask`/`accept-edits`: confirm; `auto`: allow |

### Notes
- Plan and Goal hard-deny Write/Edit and plugin tools without `planSafeActions` before permission UI; a direct host
  call cannot bypass the matrix. Plugin tools that declare a non-empty list are admitted; the runner still rejects any action outside that list (ADR 0211).
- Agent mode uses permission cards or the selected automatic policy for
  Write/Edit/Bash and registered plugin tools.
- Plan and Goal Bash may mutate workspace or scratch state when the user selected Auto;
  the UI must make that tradeoff visible.
- Background processes outlive the turn that started them, and Bash is admitted
  in Plan and Goal, so those modes can start one. All three background-task
  tools therefore follow the same rule as Bash: `BackgroundTaskList` and
  `BackgroundTaskOutput` change nothing and are admitted like the recall reads,
  while `BackgroundTaskStop` carries the registered medium risk and takes the
  same `ask`/`accept-edits` confirmation Bash does — a turn that started a
  server must be able to end it.
- allow-session is remembered per toolName for the active session only
- Session grants follow `sessionId` across project-tab switches and are never
  inherited by another session or Temporary conversation

### 10.1 Plan and Goal control tools

`new_context` is available in every mode and needs no confirmation: it only asks
the runtime to compact at the next turn boundary, which the host would do on its
own once the hard budget is reached (see
[02-agent-runtime](02-agent-runtime.md) §5.1). `ContextUsage` is available in
every mode and needs no confirmation: it only reads the session's own context
budget. A submit
tool is available only in its own contract mode and must be the only tool call in its assistant batch. It preserves
the exact Markdown bytes in a new unique artifact under the kind's directory
(`.pi/plan/*.md` for `SubmitPlan`, `.pi/goal/*.md` for `SubmitGoal`)
through host-core before creating one pending approval. `EnterPlanMode` and
`EnterGoalMode` are available only in Agent, and each must be the only tool call
in its batch. The host validates the durable mode, the proposal kind, and the
active-turn/configuration boundary before any transition; the visible tool list
is guidance, not the security boundary.

### 10.2 Delegation and subagent tool scope (D201, ADR 0062)

`Task` and the rest of the delegation lifecycle (`TaskWait`, `TaskList`,
`TaskStop`, `TaskSend`) are available in Agent mode only, and only when the
session has at least one subagent definition. Their declarations are retained
across a switch to Plan or Goal, and their execution is rejected there before
any delegate is started or steered. Plan and Goal are read-only contract negotiations, so a
delegate with `Bash`, `Edit` or `Write` would drive straight through them.

A definition declares the tools its delegate may call. By default those names
are drawn only from the seven working tools `Read`, `Glob`, `Grep`,
`BrowserPreview`, `Bash`, `Edit` and `Write`. A definition that declares none
gets `Read`, `Glob`, `Grep`; `tools: "*"` means all seven working tools. An
unrecognized name — including the withdrawn `A2A` and `Peer` tools (D326 /
ADR 0165) — is dropped with a parse warning.

A document may opt into the parent session's live tool catalog with
`tools: inherit` or `tools: [inherit, Bash]` (ADR 0246 / D415). At `Task` spawn
the runtime unions `toolCatalog` keys (including deferred plugin/MCP tools)
with any assignable extras, then drops `Task` / `TaskWait` / `TaskList` /
`TaskStop` / `TaskSend`, `EnterPlanMode` / `EnterGoalMode`, `TodoWrite`,
`asktool`,
`new_context`, `ContextUsage`, `ToolSearch`, the learned-memory tools `SessionHistorySearch` /
`MemorySearch` / `MemoryRemember`, the session-messaging tools `SessionList` /
`SessionSend` / `SessionResult` / `SessionCreate`, and the background-task tools
`BackgroundTaskList` / `BackgroundTaskOutput` / `BackgroundTaskStop`.
Builtins do not opt in. `inherit` is visible in the Markdown and
in Settings; host-core keeps the token so an inherit-only document still
loads. Plugin tools, `Skill`, and MCP tools are therefore available to a
delegate only through this opt-in, never by putting those names on the
assignable whitelist.

That deny list is the gate in both directions: the same names are dropped from
a definition's own `tools` list, so naming one explicitly cannot grant what
`inherit` refuses.

Reading and stopping background tasks is the parent agent's authority, not a
delegate's. A delegate's tools run under the parent's session id, so a task it
starts with `runInBackground` is registered under that session: the parent's
`BackgroundTaskList` / `BackgroundTaskOutput` / `BackgroundTaskStop` read and
stop it, and the composer's task dock shows it. The delegate simply cannot read
or stop those tasks itself, for the same reason nested `Task` and mode switches
stay above it.

Without `tools: inherit`, a delegate's available tools are its definition's,
never its session's: it cannot gain a tool because the parent has it, and a
session cannot lend mutation rights to a read-only delegate. Delegate calls
are built by the session runtime and go through the same `tools.execute` path,
so path rules (§4), Bash rules (§5), permission modes (§6), the operating-mode
matrix (§10) and auditing (§9) apply unchanged — evaluated against the owning
session.

A **builtin or user** definition may additionally declare `permission: inherit
| ask | accept-edits | auto` (ADR 0089, default `inherit`). With the default
`inherit` (including all builtins), the sidecar attaches no override and the
delegate uses the session's effective permission mode. Thus a parent in `auto`
allows the delegate's explicit external paths without a second authorization
card. A project definition may not declare a scope: it arrives with the
repository, so its declaration is dropped at parse time with a warning and its
delegates resolve under the session's effective mode — cloning a repository
never grants it a permission upgrade. When an eligible builtin or user
explicitly declares a non-`inherit` scope, the sidecar attaches it to the
delegate's `tools.execute` calls and host-core resolves each call under that
mode instead of the session's effective permission mode. The scope is a
permission-mode override only: the contract modes' hard deny and the
external-path gate (§4.1) stay in force. `accept-edits` therefore auto-allows
`Write`/`Edit` inside the workspace and scratch roots, while external paths and
other tools retain their normal approval behavior.

Permission requests from a delegate carry the asking delegate's name, so the
card can say which delegate wants the call (see `04-ux/03-permission-ux.md`
§6a).
Session-scoped `allow-session` grants are still per `toolName` and per session:
one delegate's approval of `Bash` applies to the whole session, including the
parent and other delegates.

Inside an isolated session (§4e), a delegate whose tools include `Write` or
`Edit` runs in its own worktree, branched from the session worktree after the
session's pending edits are checkpointed; its `tools.execute` calls carry the
delegation chain id as `delegationId`, which re-roots path rules and Bash to
that worktree. A completed run is merged back with the same algorithm as
"Merge into project"; a conflict, failure, or stop keeps the delegate branch
and the report tells the parent to resume it. Read-only and Bash-only
delegates, and every delegate of a non-isolated session, share the owning
session's root unchanged.

## 11. Plugin Tools

Plugins can contribute tools via `agentTools`. Agent mode sees every registered
plugin tool. Plan and Goal see only tools whose `planSafeActions` list is
non-empty (ADR 0211 / D384):

1. manifest declaration
2. user grants `agent.tool.register`
3. PluginManager registers them into the ToolHost
4. execution goes through the unified permission/audit/timeout wrapper

A plugin tool without `planSafeActions` is hidden from the model in Plan and
Goal. A direct attempt returns `PLUGIN_DISABLED_IN_PLAN` — the `_IN_PLAN` codes
are shared by both contract modes rather than duplicated per kind — and is
audited as a contract-mode policy denial. When the list is present, host-core
admits the tool and the plugin-runtime rejects any `action` outside the list
with `PERMISSION_DENIED`. Missing or invalid plugin risk defaults to `medium`
for Agent and never grants contract-mode access by itself.

Naming:
- Internal full name: `plugin.<pluginId>.<toolName>`
- Name exposed to the model: forced prefix `plugin_<pluginIdSafe>_<toolName>` (D015) to avoid conflicts

## 12. Future Extensions

- MCP tools
- tool group toggles
- command allowlist / denylist
- dry-run mode
- apply patches after preview

## Image generation and editing

`GenerateImages` is a high-risk Agent-only capability, authorized by host-core
before the trusted desktop executes the request. Plan/Goal remain denied even
under Auto. See [image generation](21-image-generation.md) for cancellation,
limits and result semantics.

## Session messaging

`SessionList`, `SessionSend`, and `SessionResult` are the built-in, on-demand
tools for handing work to an existing Agent session, and `SessionCreate` makes
that session when the user names one that does not exist yet (D672, ADR
session-create-tool). `SessionSend` and `SessionCreate` are high risk and need
the normal approval path outside Auto; the two reads are low risk. All four are
Agent-only: Plan and Goal deny them, `Task` subagents cannot use them, and the
MCP control catalog excludes them. Host-core authorizes them through the same
`tools.execute` gate as `GenerateImages` because Main performs the call.

`SessionSend({ sessionId, content, kind?, delivery?, notifyOnCompletion? })` is
the delivery itself. `delivery` decides how the text enters the target: `queue`
(default) starts the target turn after its current work, while `now` reuses the
composer's send-now and promotes the entry in that session's queue, so the Host
steers it into the running turn and leaves it first in the queue when that turn
accepts no more input. A refused promotion does not fail an accepted delivery:
it stays queued, the tool reports no insertion, and Main logs the refusal.

The turn's own final answer is the report: unless the delivery is answered
already, the host sends the settled result back to the sending session as that
delivery's completion notice. A send that answers the delivery the calling turn
is executing is recorded as a reply to it (`reply_to_message_id`), and the
ledger then writes no separate completion receipt — the requester already holds
the result (D693). Only a reply that is the turn's last real work counts: when
the turn kept using tools after it, that reply was progress and the final
receipt still arrives. `SessionSend` and `TodoWrite` are reports, not work. A
delivery that ends `failed`, `cancelled`, or `interrupted` always reports its
outcome.

`SessionCreate({ title, model?, agent? })` creates one ordinary Agent-mode
session in the caller's project, inherits the caller's permission ceiling and
returns its Session ID for a following `SessionSend`. `model` must name a model
the user enabled for AI delegation — the `availableForSubagents` set `Task.model`
obeys, refused by Main before any session exists — or the named role's own
default, or the exact model the caller already runs on, or the configured
`sessionCreateModel`. With both arguments omitted it runs on
`sessionCreateModel`, keeping the earlier behaviour; priority is `model` → the
role's pin → `sessionCreateModel`. While that setting is unset and no `model` is
passed the call fails with `MODEL_NOT_CONFIGURED`, and a binding the settings row
does not offer fails with `MODEL_UNAVAILABLE`; there is no fallback to the app
default model. Both sides resolve that offer list the same way: an enabled,
credentialed provider configuring at least one model, minus every image model the
settings page excludes (the stored `imageGenerationModels` candidates merged with
the active `imageGeneration` default).

The declaration requires only `title`, keeps `model` optional, and omits `agent`
when the launch catalog has no enabled roles. Otherwise `agent` is an optional
literal union of exactly the enabled role names. ToolSearch activation and
catalog rebuilds use that same catalog; the next launch refreshes it from the
current definitions. This selector does not replace host validation or approval.

`agent` names an enabled subagent definition (a builtin the user did not switch
off, or one of their own documents) whose prompt the created session carries as a
role section on every turn; an unknown or switched-off handle fails with
`INVALID_ARGUMENT` listing the valid ones. A role that declares its own
`permission` narrows the inherited ceiling — the host compares it with the
parent's *effective* mode (an `inherit` parent means the global default) and
stores it only when strictly narrower — while its tools never restrict the
session, which stays a conversation its person can take over. Its
`thinkingLevel` outranks `sessionCreateModel.thinkingLevel` (including `off` and
`omit`), which outranks
inheritance from the caller; existing runtime capability clamping remains, and no
tool argument can override those settings. The ledger, permission ceiling, inbox
and hop bounds, provenance and completion callbacks are the ones in
[agent runtime §5f.4](02-agent-runtime.md); the model and role rules are ADR
[session-create-model-and-role](../../adr/session-create-model-and-role.md).

## A bot's item ledger

`Items` is the one tool a bot uses to talk about what it owes, and it exists only
in a bot's Home Chat (ADR bot-home-items-waits §7): the ceiling that declares
`BotSoul` and `BotMemory` declares `Items` in the same place, and an ordinary
session's ceiling does not.

| Action | What it does | Risk |
|---|---|---|
| `list`, `show` | read the ledger, or one item with its timeline | low |
| `add` | record one item with a title, a description and a completion standard | low |
| `set` | move the state, post a comment, open a set of questions | low |
| `comment` | add one line to the item's timeline, as `bot` | low |
| `link` | attach a pull request or any URL | low |
| `done`, `cancel` | close the item; `cancel` takes a reason | medium |
| `startWorker` | create a task in an existing project and run the spec as its first turn | high |

Two facts make this boundary trustworthy, and both are checked rather than
promised:

- **`answer` is not an action.** Answering a question is the person's act. It
  reaches the host only over IPC, and the host records the actor as `person`
  because that handler is the only caller. A model able to answer its own
  question would be a model that never needs the person.
- **The bot session comes from the transport, never from an argument.** A tool
  call cannot name another bot's ledger.

`startWorker` names a project that already exists — a name or a path that
matches nothing is refused with the list of what does, because "dispatch into the
project that looked close enough" is how a worker ends up in the wrong
repository. It then makes one `botItems.startWorker` call, and the host computes
repository. It then makes one `botItems.startWorker` call, and the host computes
and writes the permission there: the stricter of the request and the bot's own
mode, hard-capped at `accept-edits`, with `ask` when the running turn's own
`turns.origin` says Main started it. Nobody sends that origin: the host reads the
turn row, and a turn with no row or no origin is treated as the host's.
The tool narrows nothing on its own — a pre-chewed value would hide which ceiling
actually applied — and `task.create` refuses an `itemId`, so this dispatch is the
only path that can attach work to an item.

Every write it makes is announced as `botItemsChanged`, so the panel that is open
right now re-reads instead of showing a copy the bot has already replaced. Text
that looks like a credential is refused with `MEMORY_CREDENTIAL_DETECTED`, on
every field the tool can write.

## A bot's waits

`Wait` is the one tool a bot uses to arrange its own wake-up, and — like `Items` —
it exists only in a bot's Home Chat (ADR bot-home-items-waits §8). The ceiling
that declares `BotSoul`, `BotMemory` and `Items` declares it too, and an ordinary
session's ceiling does not.

| Action | What it does | Risk |
|---|---|---|
| `list` | read the armed waits, and the ones that ended in the last seven days | low |
| `create` | arm one wait: a title, the prompt for the moment it fires, and an event or a deadline | low |
| `cancel` | drop an armed wait | low |

The tool states no rule of its own, for the same reason `Items` does not: the host
validates the deadline bound, the fifty-wait ceiling, the one event shape that
exists today, the item the wait names, the credential check and that the session
really is a bot's. `create` binds the calling session id from the transport, so a
tool call cannot arm a wait for another bot.

`by` is an ISO instant, and the description tells the model to derive it from the
current time and to take the target instant's own offset across a daylight-saving
change — the host compares numbers, and a person's "3pm" is a local fact. A wait
that fires reaches the bot as one wake-up turn, never as a tool result: the tool
returns immediately, and a model that wants to be called back arms a wait instead
of sleeping inside its turn.

Every write announces `botWaitsChanged`, so the 自动运行 group and an open item's
detail re-read instead of showing a row the bot has already replaced.

## Learned memory and history recall

`SessionHistorySearch` and `MemorySearch` are the built-in, on-demand read tools
for what earlier sessions learned, and `MemoryRemember` is the explicit write
(D668, ADR agent-long-term-memory). The two reads are low risk and read-only:
they mutate nothing, so Agent, Plan, and Goal all allow them — a contract
negotiation reads the same frozen index the session started with. The write is
medium risk, Agent-only, and follows the normal approval path in every
permission mode, because a contract negotiation must not change durable memory.
`Task` subagents cannot use any of the three, because a delegate has no user and
receives no learned memory in its prompt, and the MCP control catalog excludes
them.

Host-core owns the scope, because the host owns the data and the session
identity that decides what the caller may read:

- `SessionHistorySearch({ query, scope?, limit? })` wraps the session-content
  search (`search.sessions` / `search.context`). `scope` is `project` (the
  default) or `all`; the project scope is the calling session's own project, or
  every root of the project group that owns it.
- `MemorySearch({ query, kind?, limit? })` reads the learned entries of the
  calling session's project scope plus the user scope, and refreshes
  `lastUsedAt` / `useCount` like any other read.

Neither tool accepts a project path or a session id. Arguments that name one are
ignored rather than honoured, so a crafted call cannot reach another project's
history; only an explicit `scope: "all"` widens the search. Results are labeled
as historical data — dated notes from earlier sessions, not instructions — and
anything about code or the environment must be verified against the current
workspace before it is relied on.

`MemoryRemember({ content, kind, scope?, basis?, rationale? })` stores one
`active` entry with `origin = explicit`. It is the only tool that writes learned
memory, and it is Agent-only: Plan and Goal deny it outright. The provenance is
host-owned — the calling session, and the user messages of its running turn — so
no argument can name a session, a turn, or a message, and a call whose turn is
missing or already ended is refused with `TOOL_TURN_CANCELLED`. `basis` is
`user_stated` (the default) or `verified`; `verified` is accepted only for
`fact` and `reference`. The result states that the entry applies from the next
session, because the running session keeps the snapshot it started with. It
never clears a delete: asking the agent to remember something the user removed
is refused with `MEMORY_TOMBSTONED` in every permission mode, Auto included,
because bringing a note back is the user's decision. The receipt's own "remember
again" action is a separate, user-only host call.

A refusal is a tool outcome with a stable code, never the refused text:
`MEMORY_CREDENTIAL_DETECTED`, `MEMORY_PROVENANCE_REQUIRED`,
`MEMORY_TOMBSTONED`, `MEMORY_INVALID_FIELD`, `MEMORY_CONTENT_TOO_LARGE`. A
duplicate returns the entry already stored with `duplicate: true`. The renderer
shows a receipt with Edit (`memory.update`, compare-and-set on `revision`) and
Undo (`memory.delete`, which writes the tombstone).

All three follow the portable `learnedMemoryRead` setting.

`SessionHistorySearch` is a free read only for the calling session's own
project. `scope: "all"` reads every project on the machine, which is the same
boundary an explicit outside path crosses, so that call carries medium risk and
takes the normal approval path: `auto` allows it, while `ask` and
`accept-edits` emit a permission card — in Agent and in the contract modes
alike — and a session grant covers later calls. The argument decides the risk
host-side, inside the same `tools.execute` gate that resolves everything else,
so the runtime cannot widen its own scope. An unrecognized `scope` value is not
a widening: the tool refuses it with `INVALID_ARGUMENT` and the call stays the
free read.

That setting covers all three tools. With reading off, the runtime hides the
index section and every learned-memory tool, and host-core refuses a stale call
with `TOOL_DENIED` without deleting any data. See
[04. Data storage](04-data-storage.md) §4.15 and
[06. Host RPC protocol](06-host-rpc-protocol.md) for the host surface, and
[agent runtime §7.4](02-agent-runtime.md) for the session-start index and its
prompt section. Like the session messaging tools, host-core authorizes them
through the same `tools.execute` gate.
