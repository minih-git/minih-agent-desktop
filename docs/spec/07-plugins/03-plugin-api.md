# 03. Plugin API

## Theme variables

`pi.themes.setVariables(themeId, values)` requires `ui.theme`. The host accepts
only values for declared variables on one of the caller's themes, persists them
in private plugin settings, and refreshes an active theme without selecting a
new theme or reloading the renderer. It never accepts stylesheet text, URLs,
selectors, images, fonts, or arbitrary property names.

## 1. Design principles

1. Small and stable
2. Permission-driven
3. Async-first
4. Auditable
5. Do not expose host internal objects

## 2. Runtime-injected object

Inside the plugin runtime, a global is available:

```ts
declare const pi: PiPluginHostApi;
```

## 3. API overview (MVP)

> Status legend: every section below is **shipped** and enforced by
> `PluginRuntime` unless its heading or text says **Planned**. A planned
> surface is documented ahead of implementation so plugin authors can see the
> direction; it throws `UNSUPPORTED` until it lands (see §9 for the
> per-surface list).

### app
```ts
pi.app.getVersion(): Promise<string>
pi.app.getLocale(): Promise<string>
pi.app.getAppearance(): Promise<PluginAppearance>
pi.app.setTheme(themeId: "system" | "light" | "dark" | `plugin:${string}`): Promise<void>
```

`app.getAppearance` returns the appearance the host is currently showing so a
plugin (or its panel) can mirror the app's language and color mode exactly:

```ts
type PluginAppearance = {
  theme: string        // raw preference: "light" | "dark" | "system" | "plugin:<pluginId>:<themeId>"
  base: "light" | "dark" | "system"  // palette the preference resolves to
  locale: string       // active language tag (e.g. "en", "zh-CN")
  pluginTheme: { id: string; base: "light" | "dark"; css: string } | null
}
```

Panels read the same value through the bridge channel `app.getAppearance` and
receive live updates on the `appearance:changed` event (below). Plugin processes
receive the same event on `pi.events`. On hosts older than the channel, the call
rejects with `UNSUPPORTED`; panels should fall back to the OS preference and
their own in-panel choice.

`app.getLocale` is the same language tag as `getAppearance().locale`. Plugin-owned
UI (panels, views, widgets, settings destinations, toasts, runtime command titles)
localizes from this value. The host does not grow `{ en, "zh-CN" }` maps on more
contribution fields; generated `contributes.settings` titles stay plain strings
(ADR 0280). Host-owned identity (`manifest.i18n`) and already-shipped chrome
labels (`ui.title`, view titles, destinations) keep their existing contracts
(ADR 0267, ADR 0082).

`app.setTheme` (requires `ui.theme`, ADR 0260) applies the app theme
preference the Settings picker writes. It accepts a built-in preference or a
currently registered plugin theme id; unknown ids reject with
`INVALID_ARGUMENT`. The host persists `AppSettings.theme`, refreshes native
chrome / panel appearance, and emits `settingsChanged` to the renderer.

### themes (requires `ui.theme`)

Runtime registry for the calling plugin's own themes. Works in production
without unload/reload (ADR 0260).

```ts
pi.themes.upsert(input: {
  id: string;           // local id, same rules as contributes.themes[].id
  label: string;
  base: "light" | "dark";
  css: string;          // sanitized with sanitizeThemeCss
}): Promise<void>

pi.themes.remove(themeId: string): Promise<void>
pi.themes.list(): Promise<Array<{ id: string; themeId: string; label: string; base: "light" | "dark" }>>
```

- Full ids are namespaced `plugin:<pluginId>:<themeId>`.
- `upsert` of an existing id replaces label / base / css.
- There is no per-plugin theme count cap; the CSS size cap and sanitizer still apply.
- After upsert/remove the host emits `pluginChanged` (`reason: "themes"`) and
  refreshes panel appearance, so an updated **active** theme restyles immediately.

### plugin
```ts
pi.plugin.getId(): string
pi.plugin.getManifest(): PluginManifestV1
pi.plugin.getSettings<T=Record<string, unknown>>(): Promise<T>
pi.plugin.setSettings(partial: Record<string, unknown>): Promise<void>
pi.plugin.getDataPath(): Promise<string> // plugin-private directory
```

The installed Plugins page renders every `contributes.settings` field and
persists edits in the plugin's private settings file. Supported generated
controls are `string`, `number`, `boolean`, `select`, `model`, `json`, and
`shortcut`. A `model` field's options are the live ready-model list the host
reads when it builds the sheet (the same list `pi.models.list` answers with), so
a plugin declares no `enum` there and the empty value means "the app's default
model"; the plugin still receives whatever key was stored, and a key naming a
model that is momentarily unavailable is kept rather than reset.
Generated `title` / `description` / `enum[].label` are author-language strings;
the host does not resolve locale maps on them. A plugin that needs a localized
settings surface ships `settingsDestinations` and reads `pi.app.getLocale`
(ADR 0280). Shortcut settings are plugin-local: they invoke the declared
`command` only while the Minih-Agent-Desktop app window is focused and while the plugin's
activation scope matches the current project. They are never registered as
OS-global shortcuts in this release. The host emits `plugin:settingsChanged`
after a user edit so a plugin can refresh in-memory configuration.

### commands
```ts
pi.commands.register(def: {
 id: string
 title: string
 keywords?: string[]
 run: () => Promise<void> | void
}): Promise<void>

pi.commands.unregister(id: string): Promise<void>
```

### Composer text transforms (`composer.transform`)

A plugin may contribute explicit, user-invoked text actions through
`manifest.contributes.composerTransforms`. A non-empty contribution requires
the `composer.transform` permission. The host only lists actions from a loaded
plugin whose permission is currently granted; the manifest supplies the action
title and optional undo title.

```ts
type PluginComposerTransformInput = {
  id: string;
  text: string;
  modelKey?: string; // current Composer provider/model key; no credentials
};

type PluginModule = {
  onComposerTransform?: (
    input: PluginComposerTransformInput,
  ) => Promise<string> | string;
};
```

The callback receives only the draft text and optional model key. It does not
receive a session id, transcript, or separate attachment and file-reference
metadata. The host removes inline file-reference tokens before dispatch and
restores them after success.
The callback returns a string; input and output are each capped at 100,000
characters and the call uses the 110-second plugin-tool timeout. The host
rechecks the plugin load, declaration, and grant, and audits both outcomes.
Composer discards results that arrive after an edit, send, or session switch and
provides one-step undo after success. A plugin that makes a model request
separately declares the permissions required by that API, such as
`agent.complete` and `models.list`.

```json
{
  "permissions": ["composer.transform"],
  "contributes": {
    "composerTransforms": [
      {
        "id": "enhance",
        "title": { "en": "Enhance prompt", "zh-CN": "增强提示词" },
        "undoTitle": { "en": "Undo", "zh-CN": "撤销" }
      }
    ]
  }
}
```

### speech (`speech.adapter.register`)
```ts
pi.speech.registerAdapter(adapter: {
  protocol: string
  label: string
  roles: Array<"transcribe" | "synthesize">
  handle: (input) => Promise<{ kind: "text"; text: string } | { kind: "audio"; mimeType: string; data: string } | { kind: "http"; call: SpeechHttpCall }>
}): Promise<void>
pi.speech.unregisterAdapter(protocol: string): Promise<void>
```

The handle stays in the plugin process. Built-in protocol ids `openai_audio`
and `openai_chat_audio` are reserved. HTTP plans are executed by the host with
the bound provider key and must stay on that origin.

### ui

```ts
pi.ui.openPanel(options?: { title?: string }): Promise<void>
pi.ui.closePanel(): Promise<void>
pi.ui.showToast(message: string, level?: "info"|"warn"|"error"): Promise<void>
pi.ui.notify(input: { title: string; body?: string }): Promise<void>
pi.ui.getNotificationPermission(): Promise<PluginNotificationPermission>
pi.ui.requestNotificationPermission(): Promise<PluginNotificationPermission>
pi.ui.showNativeNotification(input: {
  title: string
  body?: string
}): Promise<{ shown: boolean; permission: PluginNotificationPermission }>
// Page-only jumps: a panel, view or widget page reaches them through
// `pluginBridge`; the plugin process is refused (see below).
pi.ui.openSession(input: { sessionId: string }): Promise<void>
pi.ui.openView(input: { viewId: string }): Promise<void>

type PluginNotificationPermission = "granted" | "denied" | "unknown" | "unsupported"
```

`ui.notify` remains an in-app Toast. Native delivery is opt-in through
`ui.showNativeNotification` and is guarded by the same manifest `notify`
permission. `requestNotificationPermission` performs the platform-native
permission probe by showing a short confirmation notification; Electron does
not expose a cross-platform read-only notification permission API, so
`unknown` is returned before the first probe and when the operating system does
not report a result. Native delivery is best-effort: an OS policy may suppress
the banner without changing the durable task notification inbox. Clicking a
delivered plugin notification restores and focuses the main window, but never
activates a session or creates a durable task notification.

`ui.openSession({ sessionId })` and `ui.openView({ viewId })` are the two jumps
a plugin page may ask for, and both stand for a click the person made in that
page: a panel window, a docked view, and a floating widget reach them through
`pluginBridge`, and the same name called from the plugin's own process — a
background service has nobody to navigate — is `PERMISSION_DENIED` with that
reason in the message. `openSession` requires `tasks.read` and accepts only a
conversation some task owns, any task and whoever started it; anything else is
`NOT_FOUND`, so a page cannot use the call to point at arbitrary conversations.
Its effect is the sidebar's: the project and conversation switch, and the
full-page view closes. `openView` requires `ui.view`, accepts a
`contributes.views[].id` or the namespaced `<pluginId>/<id>` form, and answers
`INVALID_ARGUMENT` for an id this plugin does not declare — including another
plugin's namespace, so "not yours" and "not there" read the same. A `sidebar`
view opens as its full page; a `panel` view opens as a work-panel tab, which
needs an active local conversation and reports that instead of opening a tab
nothing owns. Neither call creates a second navigation path: both end in the
renderer jump a `notify.center` link click already uses, resolved against the
views registered at that moment.

### project (requires `project.create`)

```ts
pi.project.create(input: { path: string }): Promise<{
  projectId: number
  path: string
  name: string
}>
```

This creates or reuses a durable host project record without changing the
active workspace. The returned `projectId` may be passed explicitly to
`pi.session.import()` or an item in `pi.session.importBatch()`. The plugin must
hold `project.create` when it supplies a project id. Omitting `projectId` keeps
the imported session unbound; `projectPath` remains historical source metadata
and never creates a project by itself.

### workspace / fs
```ts
pi.workspace.get(): Promise<{
  path: string;
  name: string;
  projectId?: string;
  roots?: Array<{ path: string; name: string; primary: boolean }>;
} | null>

pi.fs.readText(pathFromRoot: string): Promise<string>
pi.fs.stat(pathFromRoot: string, grantId?: string): Promise<{
  size: number;
  mtimeMs: number;
}>
pi.fs.readRange(
  pathFromRoot: string,
  byteOffset: number,
  length: number,
  grantId?: string,
): Promise<{ bytes: Uint8Array; totalSize: number }>
pi.fs.readPreview(pathFromRoot: string): Promise<{
  kind: "text" | "image" | "binary" | "tooLarge"
  content?: string     // UTF-8 when kind is "text"
  dataUrl?: string     // data URL when kind is "image"
  size: number
}>
pi.fs.openDefault(pathFromRoot: string): Promise<void>
pi.fs.reveal(pathFromRoot: string): Promise<void>
pi.fs.writeText(pathFromRoot: string, content: string): Promise<void>
pi.fs.glob(pattern: string): Promise<string[]>
pi.fs.list(pathFromRoot: string): Promise<Array<{
  name: string;
  path: string;        // root-relative, usable directly with readText / list
  isDirectory: boolean;
  size?: number;       // files only
  mtimeMs?: number;    // files only; Unix epoch milliseconds
}>>
pi.fs.remove(pathFromRoot: string): Promise<void>
pi.fs.requestDirectory(): Promise<{ path: string; name: string } | null>
pi.fs.saveAs(input: { suggestedName: string; data: Uint8Array; mimeType?: string })
  : Promise<{ path: string; name: string } | null>
```

**`pi.fs.saveAs`** is the one write outside the sandbox: the host opens the
native "save as" dialog and writes exactly the path the user picks, because that
choice *is* the authorisation — no `manifest.fs` scope applies. The permission is
`fs.write`. The plugin suggests a file name, which the host reduces to a single
path segment (no separators, no control characters, no leading dot, 180 bytes at
most, `attachment` when nothing usable is left); one file per call, 50 MiB at
most; the app's own data directory and a short list of system locations are
refused with `SAVE_AS_FAILED`. A cancelled dialog answers `null` and writes
nothing. The destination is not echoed to any other surface, and the audit row
records the byte count and whether a file was written, never the path. It is
reachable from the plugin process (`pi.fs.saveAs`) and from a panel over the same
implementation, and only one dialog per plugin may be open: a call while another
is open answers `SAVE_AS_BUSY`. On Windows the refused destinations are the app's
data directory, `%SystemRoot%`, `C:\Windows`, `C:\Program Files`,
`C:\Program Files (x86)` and `C:\ProgramData`, compared without case.

`workspace.get` answers with the primary root — `path` and its leaf `name`,
both unchanged — plus, when that folder belongs to a project group (ADR 0249),
`projectId` and `roots`: every registered folder of the group in its own order,
primary first, each `{ path, name, primary }` (ADR 0263). `workspace:changed`
carries the same object, and main answers both from the host-owned group
records, so the event and the pull cannot disagree. A host that cannot resolve
the group omits `projectId` and `roots` — the same `{ path, name }` a plugin
already handles — and reading this metadata needs no new permission and adds no
SDK method.

`fs.readPreview` classifies one existing readable file for in-app display. It
uses the same `fs.read` checks as `fs.readText`, rejects directories, and
returns `text` (capped at 512 KiB), `image` (capped at 5 MiB, as a data URL),
`binary`, or `tooLarge`. The plugin never receives an absolute path.

`fs.openDefault` opens one existing file with the operating system's default
associated application. It uses the same `fs.read` root, symlink, protected-path,
deny-list, and scope checks as `fs.readText`; directories are rejected. The host
audits the operation. A path is root-relative by default, and an absolute path is
accepted only by this action and `fs.reveal` (no other mode takes one) when it lies
inside a registered folder root of the open project — which then becomes the
containment base for the request (ADR 0249 §5, ADR 0264). That is the shape a view
uses to name a file in a project folder other than the primary one.

`fs.reveal` reveals one existing readable file in the operating system's file
manager and selects it when the platform supports that behavior. It uses the
same `fs.read` checks, rejects directories, and audits both success and failure.
It takes a path exactly as `fs.openDefault` does: root-relative by default, and
absolute when the file lies inside another registered folder root of the open
project (ADR 0264).

`fs.stat` returns the size and modification time of one existing readable file
without loading its contents. `fs.readRange` returns at most 8 MiB of bytes and
the total file size. Both use the same root, symlink, protected-path, deny-list,
scope, consent, and audit gates as `fs.readText`; offsets and lengths are
non-negative safe integers. An offset at or beyond EOF returns an empty byte
array. A `grantId` is only valid for a host-issued dropped-file grant and then
requires the matching absolute path.

Paths are relative to the mode's root — the workspace, or the directory the user
picked through `requestDirectory()` when the mode declares
`root: "userSelected"`. Which paths each mode may reach comes from `manifest.fs`;
anything outside it prompts the user, and the credential deny-list overrides both
(see [04-plugin-security.md](04-plugin-security.md) §6). `remove` is
non-recursive and moves the path to the OS trash.
Under the `workspace` root, paths are relative to the project of the tool session
that invoked the call, falling back to the visible workspace for a panel call,
which has no tool session (ADR 0266).

`list` returns one directory's entries, name-sorted, so a plugin can walk a tree
lazily instead of pulling a whole-repo `glob` and reassembling it. It applies the
same guards as `glob`, because a listing is a read: files outside the declared
read scope are omitted, denied names and protected paths are omitted, and heavy
directories (`node_modules` and friends) are skipped. Directories are always
returned so a narrow scope still yields a navigable tree, and at most 1000
entries come back per call.

### agent
```ts
pi.agent.registerTool(tool: {
 name: string
 description: string
 risk: "low"|"medium"|"high"
 schema: unknown
 execute: (args: unknown, ctx: ToolExecContext) => Promise<unknown>
}): Promise<void>

pi.agent.unregisterTool(name: string): Promise<void>
```

Registered plugin agent tools are Agent-only contributions. During Plan the
host filters them out of the model tool list and rejects direct execution with
`PLUGIN_DISABLED_IN_PLAN`, including when the manifest risk is `low`, the user
has an `allow-session` grant, or the session permission mode is `auto`. A
successful plan approval makes the same registered tools eligible again under
the selected Agent permission policy.

```ts
type ToolExecContext = {
 sessionId: string
 turnId?: string
 /** Executor model for this session, `providerId/modelId`. Configuration, not transcript. */
 modelKey?: string
 thinkingLevel?: ThinkingLevel
 signal?: AbortSignal
 log: (msg: string) => void
}
```

`turnId` is populated for host-driven turns and matches the `turnId` of the
corresponding `session:turnEnded` event (§5).

### models (requires `models.list`)
```ts
pi.models.list(input?: { kind?: "chat" | "embedding" | "all" }): Promise<PluginModelInfo[]>

type PluginModelInfo = {
  key: string                 // `${providerId}/${modelId}` — first slash splits
  providerId: string
  providerName: string
  modelId: string
  label: string
  kind: "chat" | "embedding"  // what the model is for
  supportsReasoning: boolean
  thinkingLevels: ThinkingLevel[]
}
```

Only enabled, authenticated provider rows are returned (API key, OAuth, or
`authKind: "none"`). No secrets. `models.list` is also a panel-bridge channel
so a picker page can populate itself. When the host transport is unavailable,
the call returns an empty list instead of warning (D080).

With no argument the call lists **conversation models only**, which is what it
returned before `kind` existed, so an existing plugin sees no change.
`{ kind: "embedding" }` lists the vector models and `{ kind: "all" }` lists
both. An unrecognized `kind` is `INVALID_ARGUMENT` rather than a silent fallback
to chat models.

### Provider entries in Add Service

The Host exposes unconfigured, manifest-declared API-key providers in Settings
→ Models → Add Service. This is a data-only projection of
`contributes.providers`; plugins do not register chooser entries at runtime and
receive no API key. `category` groups the entries and may be a plain string or
an `{ en, "zh-CN" }` label. The Host saves the key in its existing encrypted
provider secret store. A configured row remains in the provider list and is
hidden from Add Service. The `provider.register` grant is sufficient; there is
no additional permission or plugin API method.

Tiles show the provider name only. Optional `description` copy appears as a
single-sentence tooltip on hover or keyboard focus; search also checks the
description. The selected key form shows the endpoint and plugin name for a
final destination check before saving.

A provider may declare an empty `models` list only when it is API-key based and
has a `baseUrl`. After the user saves a key, the Host requests that endpoint's
model list and caches the answer. The cached models are available to the
plugin-owned row, whose manifest continues to own its endpoint and other
provider fields. If discovery returns no models, the key remains saved and the
user can retry from the provider's model controls. Provider count is not capped
per plugin; the package's existing size limit bounds the manifest.

### provider OAuth (requires `provider.oauth`)

An OAuth provider contribution needs both `provider.register` and
`provider.oauth`, a `baseUrl`, and an `onProviderOAuth` export from the plugin's
main module. The host invokes the hook only for a declared contribution:

```ts
type PluginProviderOAuthRequest = {
  operation: "login" | "refresh"
  providerId: string       // plugin-local contribution id
  loginId?: string         // login only; pass to prompt/notify
  credential?: PluginProviderOAuthCredential // refresh only; this provider's credential
}

type PluginProviderOAuthCredential = {
  accessToken: string
  refreshToken?: string
  expiresAt?: number       // Unix epoch milliseconds
  accountLabel?: string
  headers?: Record<string, string>
}

type PluginProviderOAuthContext = { signal: AbortSignal }

onProviderOAuth(request, { signal }): Promise<PluginProviderOAuthCredential>
```

During login, return the credential after the user authorizes it. During
refresh, the host passes the current credential to the same callback; return the
updated credential. The host encrypts it under the provider row's OAuth secret
reference and serializes refreshes. A callback can access only its own
contribution's credential. The host sends the resolved access token to the
Agent Runtime per request; refresh tokens never reach the renderer or Agent
Runtime. One account is stored for each provider contribution; sign out clears
that credential while the manifest-owned provider row remains.

The plugin can use host-owned login UI without opening its own window:

```ts
if (!request.loginId) throw new Error("loginId is required for sign-in")
const loginId = request.loginId

await pi.providers.oauth.notify(loginId, {
  kind: "deviceCode",
  userCode,
  verificationUri,
  intervalSeconds,
  expiresInSeconds,
})

const code = await pi.providers.oauth.prompt(loginId, {
  type: "secret",
  message: "Enter the verification code",
})
```

`prompt` supports `text`, `secret`, `select`, and `manual_code`. `notify`
supports non-secret `info`, `authUrl`, `deviceCode`, and `progress` events; the
host opens valid HTTP(S) authorization URLs and reports whether the browser
opened. The callback context signal is aborted when the user cancels, the plugin
unloads, or the host call times out. OAuth token requests still require
`net.fetch` and the manifest's `net.domains` when they use the host network API.
This permission does not grant a general host secret API. Plugin entry code is
not an OS sandbox and can use raw Node APIs, so grant it only to code you trust.

### session (requires `session.read`)
```ts
pi.session.getLlmContext(): Promise<PluginLlmContext>

type PluginLlmMessage = {
  role: "user" | "assistant" | "tool" | "system"
  content: string
  toolName?: string
}

type PluginLlmContext = {
  sessionId: string
  modelKey: string | null
  thinkingLevel?: ThinkingLevel
  messages: PluginLlmMessage[]
  truncated: boolean
}
```

The plugin cannot pass a session id. Identity is the in-flight `plugins.execute`
session (D333 / D336). Calling this outside a tool execution fails with
`INVALID_ARGUMENT`. Subagent rows are omitted. An in-flight call of the
plugin's own tool is stripped from the tail. A compaction summary replaces
pre-checkpoint history. Combined content is capped at 200k characters.

### session auto-title (requires `session.autoTitle`)

This capability is separate from `session.read`: it never exposes a transcript
window or arbitrary message lookup. It exists for plugins that generate a title
after a completed turn.

```ts
type PluginAutoTitleContext = {
  sessionId: string
  expectedTitle: string
  userPrompt: string // first user message, at most 1,000 characters
  assistantReply?: string // first assistant reply, at most 500 characters
  modelKey?: string // providerId/modelId from the session configuration
}

pi.session.getAutoTitleContext(input: {
  sessionId: string
}): Promise<PluginAutoTitleContext | null>

pi.session.setAutoTitle(input: {
  sessionId: string
  expectedTitle: string
  title: string
}): Promise<{ updated: boolean }>
```

Context is returned only for an active session whose title source is still
`default`. That source covers both a new session's placeholder and the
deterministic first-prompt fallback the core writes itself, so a plugin must
expect `expectedTitle` to be the current derived text rather than a localized
placeholder. The host does not return attachments, tool calls, later turns, or
the rest of the transcript. Title updates accept 1–80 Unicode code points and
use the exact `expectedTitle` as a compare-and-set; a manual rename or another
update makes the result `{ updated: false }`. Both methods require
`session.autoTitle`, which is high risk because the first-turn text can be sent
to a model by a plugin holding `agent.complete`.

With the additional high-risk `session.titleContext` grant,
`getAutoTitleContext` accepts `includeMaterial?: boolean` and
`summaryFingerprint?: string`; `setAutoTitle` also accepts the latter. These
options require explicit authorization; old calls and old grants keep their
original behavior. Invalid options fail with `INVALID_PARAMS`.

`includeMaterial: true` strips reference tokens from `userPrompt` and adds
`pastedMaterial?` (up to 3,000 code points from at most three session-owned paste
files, 2,000 per file) and `referencedFiles?` (six names, 60 code points each).
Only that session's pasted text is readable, following the existing directory
and symlink boundaries. Workspace files contribute names, never contents.

A `summaryFingerprint` requests compaction naming instead of first-turn naming.
Only the matching current summary is returned as `summary?` (1,500 code points)
with its `summaryFingerprint?`, current `expectedTitle`, session/model identity
and an empty `userPrompt`. Manual, legacy, missing or stale sessions return
null. A matching fingerprint on `setAutoTitle` rechecks the current checkpoint
and writes through the host's default/generated-title CAS; a stale checkpoint
or manual rename answers `{ updated: false }`. This is not a general transcript
read, and summary text is never included in lifecycle broadcasts.

Metadata-only events supporting title plugins:

- `session:promptSent`: `{ sessionId, turnId }` after a durable user message.
- `session:compacted`: `{ sessionId, summaryFingerprint }` after a successful
  summarized root checkpoint, excluding model switches. Requires a live plugin
  subscription; delivery has no replay or acknowledgement.

The official `minih.session-titles` plugin configures its model using a native
`type: "model"` setting and uses `agent.complete` without full session context.
The host has no built-in title completion engine.

### plugin-owned sessions (P0/P1; requires the matching permission)

Plugins may import and manage only sessions whose origin belongs to that same
plugin. The source must be declared in `manifest.contributes.sessionSources`;
the host supplies the localized source label and generates the durable session
and message ids. Imported sessions never bind a workspace, provider, or model;
they bind a project only when the caller supplies an existing `projectId`. The
original import values remain available in `get().history`.

```ts
type PluginSessionSourceContrib = {
  id: string
  label?: string | { en: string; "zh-CN": string }
}

pi.session.import(input: {
  source: string
  externalId: string
  title: string
  projectId?: number | null // explicit id from pi.project.create; omitted is unbound
  projectPath?: string | null
  modelId?: string | null
  providerId?: string | null
  createdAt: string // strict RFC3339
  updatedAt: string // >= createdAt
  messages: Array<{
    role: "user" | "assistant" | "tool"
    content: string
    createdAt: string // monotonic within the session
    modelId?: string
    providerId?: string
    toolName?: string
    toolCallId?: string
    toolStatus?: "success" | "error"
    toolArgs?: unknown
    toolResult?: unknown
  }>
}): Promise<{ sessionId: string; imported: boolean; skipped: boolean }>

pi.session.importBatch(input: {
  source: string
  sessions: Array<Omit<PluginSessionImportInput, "source">>
  mode?: "skip" | "fail"
}): Promise<PluginSessionBatchImportResult>

pi.session.list(input?: {
  limit?: number; cursor?: string; source?: string; updatedAfter?: string
}): Promise<PluginSessionListResult>
pi.session.get(input: { sessionId: string }): Promise<PluginSessionGetResult>
pi.session.listMessages(input: {
  sessionId: string; limit?: number; cursor?: string
  order?: "asc" | "desc"; contentLimit?: number
}): Promise<PluginSessionMessageListResult>
pi.session.rename(input: { sessionId: string; title: string }): Promise<{ updated: boolean }>
pi.session.delete(input: {
  sessionId: string; mode?: "trash" | "purge"
}): Promise<{ deleted: boolean }>
```

Import is idempotent on `(pluginId, source, externalId)`. `skip` batches
continue per item; `fail` batches validate and commit atomically. `trash` hides
the session while retaining its transcript and origin; `purge` removes both and
allows a later re-import. Reads, rename, and delete are ownership-scoped, and
undeclared sources fail with `PERMISSION_DENIED`.

When a session has an explicit project binding, `projectId` and
`bound.workspace` report that binding, and `get().projectPath` resolves the
bound project's current path. The original import `projectPath` remains in
`get().history`.

After a successful import, rename, or delete, Electron main emits one
host-owned `sessionsChanged` event for the affected mutation. The renderer
refreshes its authoritative session list and the Projects page refreshes its
durable project index from that list. Plugins do not emit or coordinate this
event themselves. A project created through this API is not automatically
opened as a sidebar tab, preserving the existing closed-project behavior.

The host enforces a 2,000-message/session, 100-session/batch, 512 KiB/message,
256 KiB/tool-value, 32 MiB/payload, and JSON-depth-8 limit. Import is limited
to 10 calls/minute plus 5 batch calls/minute per plugin; delete is limited to
20 calls/minute. Tool `__pi*` and `minihAgent.*` object keys are removed before
storage. P2/P3 operations (session create, message mutation, arbitrary re-binding,
provider/model binding, batch delete, and tags) are intentionally not part of
this contract.

### usage (requires `usage.read`)

Read-only completed-turn facts for the non-deleted sessions the user can
still see. The host serves one flat fact row per turn — counters and
identifiers only; no message body, no transcript projection, and no write
path. Deliberately **no dashboard shape**: streaks, heatmaps, per-model
shares, and top-session rankings are the plugin's own computation on top of
these rows, so changing a metric definition later is never a breaking SDK
change.

```ts
pi.usage.listTurns(input?: {
  fromMs?: number      // inclusive window start, epoch ms; default toMs - 30 days
  toMs?: number        // inclusive window end, epoch ms; default now
  projectId?: number | null
  sessionId?: string
  cursor?: string      // opaque page cursor from the previous nextCursor
  limit?: number       // 1..=500 rows; default 200
}): Promise<{
  turns: Array<{
    turnId: string; sessionId: string; sessionTitle: string | null
    projectId: number | null; providerId: string | null; modelId: string | null
    startedAt: number; endedAt: number
    inputTokens: number; outputTokens: number
    cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number
  }>
  nextCursor: string | null
}>
```

Semantics:

- Only completed turns of non-deleted sessions are listed. A session the
  user deleted leaves the listing.
- Rows are ordered by `endedAt` ascending with a keyset cursor, so paging is
  stable while the window fills; the ranking a dashboard shows is its own
  sort, not the host's.
- The window spans at most 365 days; `limit` is 1..=500 (default 200). The
  Electron side validates first, and the host RPC re-checks the same bounds.
  Absent and `null` bounds are equivalent; an empty session title is returned
  as `null`.
- A missing or malformed `usage_json` yields zero cache/reasoning counters —
  never a partial row.

### memory (requires `memory.read`)

`pi.memory.list` is a read-only, bounded projection of learned memory. It
returns active notes for the user scope or for one project path supplied by the
plugin; it never exposes the internal `MemoryEntryRecord` shape.

```ts
pi.memory.list(input: {
  scope: "user" | "project"
  path?: string      // required for project scope; an absolute, non-empty folder path
  kind?: "preference" | "feedback" | "fact" | "reference"
  limit?: number     // 1..=200, default 50
  offset?: number    // >= 0, default 0
}): Promise<{
  readEnabled: boolean
  entries: Array<{
    id: string
    scope: "user" | "project"
    kind: "preference" | "feedback" | "fact" | "reference"
    content: string
    rationale: string | null
    origin: "explicit" | "user_ui" | "extracted"
    evidence: "user_stated" | "verified" | "inferred"
    createdAt: number  // epoch ms
    updatedAt: number  // epoch ms
  }>
  nextOffset: number | null
}>
```

Semantics:

- The host filters `status = 'active'`. The response never includes suggested
  or archived notes, tombstones, `superseded_by`, `source_session_id`,
  `source_message_ids`, `fingerprint`, `revision`, `use_count`, or
  `last_used_at`.
- A project path is resolved with the existing learned-memory scope resolver.
  A stored project-group root maps to its group scope; other paths map to their
  canonical path. A path with no learned memory returns an empty list. The API
  does not enumerate projects or reveal scope keys.
- When `settings.learnedMemoryRead` is false, Electron main returns
  `{ readEnabled: false, entries: [], nextOffset: null }` without calling the
  `plugin.memory.list` host RPC. The switch defaults to on when absent.
- Listing has no side effects: it does not update `use_count` or
  `last_used_at` and does not record an index capture.
- Rows use manager order, `updated_at DESC, id ASC`. The host fetches one
  lookahead row; `nextOffset` is `offset + entries.length` when more rows exist,
  otherwise `null`.
- Electron main validates scope, absolute path, kind, and bounds. The host
  repeats validation and returns error code 1002 (`INVALID_PARAMS`) without
  echoing the invalid input.
- The existing plugin API audit records the call, result, and entry count,
  never note content.

### conversations (requires `conversation.read`)

`pi.conversations.*` is the read-only conversation archive (ADR
conversation-archive). The host projects the transcript in force into turns and
returns it redacted; a plugin never reads `pi.sqlite` or a JSONL file, and the
projection never carries thinking, tool results, attachments, or system
messages. Every call is also gated in Electron main by the device-local
`learnedMemory.archive` switch.

```ts
pi.conversations.changes(input?: {
  cursor?: string  // opaque `nextCursor` from the previous page
  limit?: number   // 1..=100, default 50
}): Promise<{
  enabled: boolean
  items: Array<{
    sessionId: string
    title: string
    createdAt: number  // epoch ms
    updatedAt: number  // epoch ms, the newer of the session row and its summary
    project: { name: string; path: string; gitRemote?: string } | null
    lastSeq: number            // highest message sequence the session holds
    summaryRevision: number | null  // null until the first summary is stored
    removed: boolean           // deleted, purged, or excluded from learning
  }>
  nextCursor: string | null
}>

pi.conversations.summary(input: { sessionId: string }): Promise<{
  revision: number
  coveredSeq: number
  summary: {
    goal: string
    decisions: string[]
    outcomes: string[]
    files: string[]
    openItems: string[]
    tags: string[]
  }
} | null>

pi.conversations.transcript(input: {
  sessionId: string
  fromTurn?: number  // 0-based first turn, default 0
  limit?: number     // 1..=200 turns, default 50
}): Promise<{
  turns: Array<{
    index: number
    startedAt: number  // epoch ms
    user: string
    assistant: string
    tools: Array<{ name: string; line: string; isError: boolean }>
    compaction?: string  // the checkpoint that applies from this turn onward
  }>
  nextTurn: number | null
  lastSeq: number
}>
```

Semantics:

- **Redacted projection only.** `user` and `assistant` come from text blocks;
  each tool call becomes one line — the tool name plus its key argument
  (`command`, `path`, `pattern`, `id`, or the first 160 characters of the
  argument JSON) and `✗` when it failed. A turn is bounded at 16 KiB. Thinking,
  attachments, `result` payloads, and system messages never appear. Every line
  passes the host's fragment credential redactor, which replaces a
  credential-shaped span with `[REDACTED:<kind>]`.
- **The switch is read at call time.** With `learnedMemory.archive` off,
  `changes` answers `{ enabled: false, items: [], nextCursor: null }` without
  calling the host, and `summary` / `transcript` refuse with
  `PERMISSION_DENIED` — a named session must not read "off" as "never
  archived". Absent means off. A failed settings read reads as off.
- **The feed pages forward.** `nextCursor` is opaque and derived from stored
  timestamps, so a plugin that restarts keeps its place. Sessions and removal
  notices share one ordered stream: the cursor is the position the caller has
  handled, and the answer contains everything after it, merged by
  `(updatedAt, sessionId)`.
- **No summary is not "nothing to write".** A session that has never been
  summarized is listed with `summaryRevision: null` and its current `lastSeq`,
  because the transcript does not depend on a model: write L3 now, and rewrite
  the summary when a later page reports a revision. This is what keeps L3
  available while the daily token budget is spent or a model call is failing.
- **A removal is delivered at least once.** Reading never deletes the
  content-free deletion record. A plugin that receives a page and then exits
  before deleting its files finds the same `removed: true` notice on its next
  request with the same cursor, so content the user deleted cannot live on in a
  synced folder. The record is cleared only when a request proves it was
  handled: its cursor has moved past the notice (a later read starts from that
  position), or the session id exists again and the live row speaks for itself.
  A record whose `deleted_at` equals the cursor position is therefore still
  delivered once more when the ids order after it, never skipped.
- **A session's identity is stable across computers.** `project.gitRemote` is
  `host/owner/repo` normalized from the `origin` URL, with any credential in the
  URL removed and a worktree's `.git` file followed to the main repository.
- **Transcript paging follows the transcript in force**, never a discarded
  regenerate branch, so `fromTurn` / `nextTurn` stay consistent with what the
  user sees.
- Electron main validates shape and bounds before dispatching; the host
  re-validates and answers `INVALID_PARAMS` (`1002`) or `NOT_FOUND` (`1007`)
  without echoing input.
- The audit records the call and its row count only, never content.

### session collaboration (requires `desktop.control`)

The official Session Orchestrator composes the reviewed desktop-control
catalog; this is not a second session API and it does not expose Electron
channels or the local MCP bearer token.

```ts
type SessionCollaborationOperation =
  | "session/collaboration/spawn"
  | "session/collaboration/send"
  | "session/collaboration/list"
  | "session/collaboration/status"
  | "session/collaboration/result"
  | "session/collaboration/cancel"

// All calls use pi.desktop.invoke({ operation, args: [input] }).
type SpawnInput = {
  task: string
  title?: string
  modelKey?: string
  notifyOnCompletion?: boolean
  idempotencyKey?: string
}
type SendInput = {
  sessionId: string
  content: string
  kind?: "task" | "message"
  notifyOnCompletion?: boolean
  idempotencyKey?: string
}
type ListInput = {}
type StatusInput = { sessionId: string }
type ResultInput = { sessionId: string; messageId?: string; turnId?: string }
type CancelInput = { sessionId: string; messageId?: string }
```

`spawn` returns a real durable target `sessionId` and host delivery
`messageId`. `send` addresses an existing Session ID in either direction and
reuses that session's project, model, context, and permission configuration;
`messageId` identifies one delivery and is never a worker identity. `status`
and `result` are bounded projections and do not load a full transcript.
`cancel` interrupts only the exact queued delivery or bound turn and retains
the target session and history.

A named `spawn` `modelKey` is an AI-driven delegation choice and needs that
model's own `ModelBinding.availableForSubagents` opt-in; the host answers
`PERMISSION_DENIED` for a model the user has not enabled, before creating a
worker. Omitting `modelKey` still inherits — the first enabled model, else the
default — and naming the default model's own key is that same inheritance
rather than a selection (ADR subagent-model-opt-in).

`list` returns at most 100 non-deleted Agent sessions that can receive a
message, including sessions created independently of Session Orchestrator. Each
entry contains only its Session ID, title, status, updated time, readable
provider/model labels, and bounded creation links; it does not include a
transcript, project path, credentials, or message previews. The caller can
pass the returned Session ID to `send`, and `status`/`result` remain the
authoritative detail reads.

`spawn` and `send` are valid only during the plugin's active Agent tool
invocation. The broker injects `pluginId`, source `sessionId`, source `turnId`,
and an invocation identity; plugin arguments cannot supply or override those
values. A user-facing plugin panel may use `cancel` with its own plugin
identity, but cannot use that path to send or spawn work. The host enforces
the source permission ceiling, Agent-mode target, inbox and worker limits,
idempotency, and bounded autonomous hops. A requested completion callback is
a host-owned `completion` message linked to the source delivery and is created
at most once after the actual target turn settles.
The callback is session data, not a new user authorization, and completion
messages do not trigger another callback.

The renderer may read the separate sidebar collaboration projection, but a
plugin panel cannot invoke the mutation operations outside this gateway.

### agent.complete (requires `agent.complete`)
```ts
pi.agent.complete(input: {
  modelKey: string
  thinkingLevel?: ThinkingLevel
  system?: string
  messages?: Array<{ role: "user" | "assistant"; content: string }>
  includeSessionContext?: boolean
  maxOutputTokens?: number // integer 1..65,536; optional cap, still bounded by model limits
}): Promise<{
  text: string
  modelKey: string
  thinkingLevel?: ThinkingLevel
  usage?: MessageUsage
}>
```

The host resolves credentials and runs a one-shot completion with `tools: []`.
The plugin never receives a secret. The standalone prompt-enhancement plugin
uses this API from its `onComposerTransform` callback. `includeSessionContext: true` also requires `session.read` and an
in-flight tool session; the host serializes that context and, if `messages` is
empty, appends `Please respond to the request.` System prompt
≤ 32 KiB; combined messages ≤ 200k characters; eight calls per plugin per
rolling 60s (`RATE_LIMITED`); 90s budget (`TIMEOUT`). Provider 429 and other
transient provider failures are retried inside the same call under the shared
provider retry budget (ADR 0206) and a `Retry-After` header is honored. Empty
model output is `INVALID_ARGUMENT`.

`maxOutputTokens` is optional and preserves existing callers when omitted.
Invalid values fail with `INVALID_ARGUMENT` before dispatch. The title plugin
uses 128 to preserve the retired built-in generator's output budget.

When the call still fails, the plugin receives the host's classified code
rather than a single generic failure — `PROVIDER_RATE_LIMITED` once the retry
budget is exhausted, `PROVIDER_UNAUTHORIZED`, `CONTEXT_TOO_LARGE`,
`NETWORK_ERROR` — so it can pace itself and report the cause. The broker
answers with whichever code the failing service classified, in the same
`data.errorCode` → `errorCode` → `code` precedence every other host boundary
uses.

### clipboard / shell
```ts
pi.clipboard.readText(): Promise<string>
pi.clipboard.writeText(text: string): Promise<void>
pi.clipboard.getHistory(): Promise<ClipboardHistoryEntry[]>

type ClipboardHistoryEntry =
  | { type: "text"; text: string; capturedAt: string }
  | {
      type: "image"
      format: "png" | "jpeg" | "webp"
      data: Uint8Array
      width: number
      height: number
      capturedAt: string
    }
pi.shell.openExternal(url: string): Promise<void>
```

`openExternal` parses `url` and opens only `http:`, `https:`, and `mailto:`
hrefs (D330 / ADR 0168). Other schemes fail with `INVALID_ARGUMENT`.

### browser (requires `browser.cdp`)
```ts
pi.browser.reveal(): Promise<void>
pi.browser.openInPanel(input: { path: string }): Promise<{ path: string }>
pi.browser.navigate(input: { url?: string; path?: string }): Promise<BrowserState | null>
pi.browser.action(input: { action: "back" | "forward" | "reload" | "stop" }): Promise<void>
pi.browser.setBounds(hole: { x: number; y: number; width: number; height: number }): Promise<unknown>
pi.browser.setVisible(visible: boolean | { visible: boolean }): Promise<void>
pi.browser.getState(): Promise<BrowserState | null>
pi.browser.openExternal(): Promise<void>
pi.browser.snapshot(): Promise<{ tree: string; url: string; title: string }>
pi.browser.screenshot(input?: { fullPage?: boolean }): Promise<{ mimeType: string; data: string; path?: string }>
pi.browser.click(input: { uid: string }): Promise<void>
pi.browser.fill(input: { uid: string; text: string }): Promise<void>
pi.browser.evaluate(input: { expression: string }): Promise<unknown>
pi.browser.console(input?: { limit?: number }): Promise<{ messages: unknown[] }>
pi.browser.cdp(input: { method: string; params?: unknown }): Promise<unknown>
```

`navigate` returns when the current main-frame navigation commits, including
redirects; it does not wait for slow images or subframes. `browser:state` reports
loading immediately and optionally includes `loadError` for failed navigation.
Optional `sessionId` and `tabId` identify the host-owned work-panel destination;
plugins do not select these identities through navigation arguments.
With the high-risk `browser.cdp` permission, `navigate` may open an existing
local file through an absolute path or `file:` URL. Relative paths remain
workspace-scoped. A local file page may navigate to other existing local files;
web pages retain only the prior in-workspace file-navigation allowance.

`openInPanel` shows one existing local file in the work panel's Browser view
without needing the panel to be open and without a session of the caller's own:
the renderer opens the tab in the session the window is looking at, so a reply
card or a panel button — which are not tool calls — can hand a rendered page to
the user. The path must be absolute and resolve inside one of: the open project's
folder roots, a session scratch directory (`<dataDir>/scratch/...`), or the
calling plugin's own data directory; anything else fails with `INVALID_ARGUMENT`,
so a plugin cannot push arbitrary files from the disk into the user's panel.
Prefer this over `navigate` for local files: `navigate` requires the Browser view
to be the visible work-panel tab and a session of the caller's.

The current guest page is a host-owned `WebContentsView` (`persist:work-browser`).
Each resource tab retains its own page. A navigation for a background session is
queued for that session's last selected tab, or its first tab when none exists.
It does not navigate or return another session's visible page.
`setBounds` is content-relative to the calling plugin view and is clamped so
the guest cannot cover chat/composer. `cdp` is deny-by-default; cookie,
storage, target, and network-interception methods fail with
`PERMISSION_DENIED`. Session identity for agent calls comes from the in-flight
`plugins.execute` `sessionId`, not from plugin arguments (D333 / ADR 0170).
Page operations (`navigate`, `action`, `openExternal`, `getState`, snapshot,
screenshot, and CDP calls) are available only while the Browser view is
visible. `reveal()` asks the host to activate the Browser tab for the calling
session and resolves only after that session's view is visible. A background
session never takes focus; if it cannot become visible, `reveal()` fails with
`UNAVAILABLE`. The bundled Browser agent tool calls `reveal()` before each
operation. `BrowserPreview` remains the live-reloading workspace-file preview.

Full-page `screenshot` captures are proportionally scaled to no more than
1280×2048 output pixels. Viewport screenshots and raw `Page.captureScreenshot`
CDP calls retain their existing dimensions.

Screenshot captures, including raw `Page.captureScreenshot` CDP calls, have a
30-second host-side deadline. A capture that exceeds it fails with `TIMEOUT`;
the host detaches the stalled CDP session and releases that page's capture
queue so a later capture can reattach and proceed. Other CDP methods retain
their existing timeout behavior.

`getHistory` returns newest-first entries explicitly recorded by the host, with
text and images interleaved in capture order. Content written through
`writeText` and content supplied by the Composer's user-initiated `paste` event
are recorded; the host does not poll or reread the OS clipboard in the
background. Consecutive identical content is collapsed and refreshes its
timestamp. History is in-memory only and is bounded to 30 days, 500 entries,
and 256 MiB total payload; individual entries are limited to 100 KiB of UTF-8
text or 50 MiB of image bytes. Images are returned as PNG bytes with their
pixel dimensions. A copy that is never pasted is intentionally not captured.

### services (requires `background.service`)
```ts
pi.services.register(service: {
 id: string // must match a contributes.services[].id
 start: (ctx: { log: (msg: string) => void }) => Promise<void> | void
 stop?: () => Promise<void> | void
}): void

pi.services.unregister(id: string): Promise<void>
```

Registration is local bookkeeping: it records the handlers so the broker can
call them. The host calls `start` after `onLoad` and `stop` before unload, and
restarts a crashed plugin per [05-plugin-lifecycle.md](05-plugin-lifecycle.md).
`start` is idempotent within one process — a second start on an already-running
service is a no-op.

### bus (requires `bus.publish` / `bus.subscribe`)
```ts
pi.bus.publish(topic: string, payload?: unknown): Promise<void>
pi.bus.subscribe(
 pattern: string,
 handler: (message: PluginBusMessage) => void,
): Promise<() => Promise<void>> // resolves to unsubscribe
```

```ts
type PluginBusMessage = {
 topic: string
 from: string // publisher plugin id
 payload?: unknown
 at: string // ISO timestamp assigned by the host
}
```

`topic` must appear in `contributes.bus.publish`; `pattern` must appear in
`contributes.bus.subscribe`. A publisher is excluded from its own fan-out. Caps
and the threat model are in [04-plugin-security.md](04-plugin-security.md) §5.1.

### net
```ts
pi.net.fetch(input: {
 url: string
 method?: string
 headers?: Record<string, string>
 body?: string
 timeoutMs?: number
 redirect?: "follow" | "error" | "manual"
}): Promise<{ status: number; headers: Record<string, string>; bodyText: string }>
```


`redirect` is optional: omitted or `follow` preserves the existing policy (up to
five followed 3xx responses with Location, relative to the current URL, each
checked against the granted egress policy). Existing method/header/body handling
is unchanged; this is not a promise of browser Fetch redirect rewriting.
`manual` returns the first response's status, headers (including Location) and
body without visiting its target. `error` rejects **any 300–399 response** with
`REDIRECT_DISALLOWED`, even without Location; it never visits the target. Other
statuses, including 429, remain normal responses. In follow mode a 3xx without
Location is returned unchanged; a loop exceeds the five-hop cap with
`UNAVAILABLE`. One timeout covers the whole chain and response body (`TIMEOUT`).
Invalid redirect values fail with `INVALID_ARGUMENT` before network I/O.

The host owns redirect handling for both the default and injected single-hop
transport. Every followed hop still passes the existing permission/egress
checks; these modes grant no additional network access. Policy refusals are
audited without response bodies or headers.

Before using the option on a potentially older host, query
`pi.net.getCapabilities(): Promise<{ fetchRedirectModes: string[] }>` and require
the desired mode. This read-only query needs no network permission and performs
no network I/O. A missing method, rejected query, or absent mode means
unsupported: do not send the request. Older hosts may silently ignore unknown
fetch options, so passing `redirect` alone is **not** capability detection.
This API is unreleased; released 0.17.0 and older do not advertise it.
No same-origin-only mode is introduced by this change.

`fetch` answers with the upstream response unchanged — `status`, `headers`, and
`bodyText` — so a `429` is data your plugin can read, `Retry-After` included,
rather than an error the host hides. The host does not retry, throttle, or
re-issue the request: retry and backoff after a `429` are your plugin's own
policy, and the response headers are the only backoff signal you get. A failed
call (`status >= 400`) is audited as `ok: false`, together with the
`retryAfter` it advertised when the response states one (§7).

```ts
pi.net.websocket.connect(input: {
  url: string
  headers?: Record<string, string>
  protocols?: string[]
  timeoutMs?: number
}): Promise<{ socketId: string }>

pi.net.websocket.send(input: { socketId: string; data: string | Uint8Array }): Promise<void>
pi.net.websocket.close(input: { socketId: string; code?: number; reason?: string }): Promise<void>
```

Requires `net.websocket`. `connect` is confined to `manifest.net.domains`
exactly like `fetch`, and `connect` / `close` are audited. Frames arrive as host
events: `net:websocket:open`, `net:websocket:message`, `net:websocket:close`,
`net:websocket:error`, each carrying the owning `socketId`, subscribed to with
`pi.events.on`. Only the owning plugin receives them.

The host owns the socket, so a plugin cannot exceed four sockets, send or
receive a frame above 1 MiB, or queue more than 4 MiB of unsent data; each of
those is refused (`LIMIT_EXCEEDED`) or closes the connection rather than growing
the host's memory. A connect carries `headers` and `protocols`, so an endpoint
that authenticates per connection works without exposing the credential to
plugin code. Refusals name the reason: `INVALID_ARGUMENT` for a non-`ws(s)` URL
or a malformed protocol token, `TIMEOUT` when the handshake does not finish,
`CONNECT_FAILED` when it fails, `NOT_FOUND` for a socket this plugin does not
hold, and `PERMISSION_DENIED` when the host is not in the allowlist.

### desktop control (requires `desktop.control`)

```ts
pi.desktop.listOperations(): Promise<Array<{
  id: string
  description: string
  risk: "read" | "write" | "dangerous"
}>>

pi.desktop.invoke(input: {
  operation: string
  args?: unknown[]
  confirm?: boolean
}): Promise<unknown>
```

The reviewed catalog includes `session/open(sessionId)` for a plugin UI to
open an existing durable session. Plugin-originated `session/create` and
`agent/prompt` calls refresh session state without changing the active
renderer session; `session/open` is explicit navigation.

This is the first-party plugin gateway to the reviewed operation catalog shared
with the opt-in local MCP control plane (ADR 0203 / D370). The two catalogs
differ only for operations marked plugin-only: the six
`session/collaboration/*` operations are callable through this gateway but are
deliberately absent from the MCP-visible catalog (`tools/list`,
`minih_control_describe`, and the `minih_agent_invoke` enum), because they require
an authenticated plugin invocation context and no renderer mutation channel
exists for them. The returned catalog omits Electron channel names and the
plugin never receives the MCP bearer token. Invocation reuses the controller,
IPC handler, lifecycle checks, completion event, and audit boundary; a plugin
cannot reach arbitrary Electron IPC.

A `dangerous` operation (session delete, permission-mode change, tool
approval) needs two answers. `confirm: true` is the plugin's acknowledgement
and is required first (`CONFIRMATION_REQUIRED` otherwise). The host then asks
the user in a native dialog that names the catalog operation id, its catalog
description, and an argument preview; the dialog never shows plugin- or
model-authored text, so a prompt-injected transcript cannot relabel
`session/delete` as something benign. A dismissed dialog, a declined dialog,
or a host without a dialog service all fail with `PERMISSION_DENIED` before
the controller is reached. Calls are logged with the plugin id, operation,
risk, and result status; argument values are not copied into the audit entry.

### microphone panels (requires `ui.microphone`)

An isolated panel may request microphone audio through the browser media API
only when the manifest declares and the user grants `ui.microphone`:

```ts
navigator.mediaDevices.getUserMedia({ audio: true })
```

The host permission handler allows the `media` permission for that panel and
continues to deny camera and every other device permission. The plugin does
not receive a native microphone handle or a host secret; browser speech
recognition and speech synthesis remain page-owned. A panel should provide a
text fallback and announce permission or recognition failures through its
accessible status.

## Scenic Settings contribution

`contributes.scenicThemes` is a declarative presentation contribution, not a
plugin page API. It provides localized card metadata for same-plugin themes and
declared preview assets. The host owns the Settings DOM, styles, selection,
focus behavior, slider draft, and Apply action. The plugin receives no Settings
bridge, renderer DOM access, arbitrary CSS, JavaScript, navigation, or actions.

The host persists Apply through the existing typed theme-variable boundary and
only for the declared `--nexus-backdrop-blur` variable. `ui.panel` windows and
`contributes.views` retain their independent native-view implementation.

Theme assets declared for scenic cards may be package-relative, in which case
the host resolves them inside the installed plugin package before rewriting the
matching CSS `url()` or card preview to `plugin-asset:`. Absolute declared
assets retain the external-path route. Neither route grants a plugin arbitrary
filesystem access (ADR 0288).

### audio (requires `audio.capture.background` / `audio.playback.background`)

**Callable, but the device backend is not implemented in this branch.**
`pi.audio` is present in the plugin host process and exposes exactly the ten
methods below. Each one keeps its permission requirement: the six capture
methods (`getInputDevices`, `openInput`, `closeInput`, `getCaptureState`,
`onInputFrame`, `offInputFrame`) require `audio.capture.background` and the
four playback methods (`openOutput`, `writeOutput`, `stopOutput`,
`closeOutput`) require `audio.playback.background`. Without the grant the call
is refused with `PERMISSION_DENIED` and audited under the permission name,
exactly like every other gated API. With the grant the host still has no device
backend, so every call is answered with a coded `UNSUPPORTED` refusal: the
message is `host api not available: audio.<method>` and the audit entry is
`{ api: "audio.<method>", ok: false, errorCode: "UNSUPPORTED" }`. The eight
asynchronous methods reject with that error; `onInputFrame` / `offInputFrame`
are synchronous registration helpers that cannot reject, so they throw an
`Error` carrying the same `code: "UNSUPPORTED"` instead of registering a
handler that could never fire. Nothing touches a device and no frame is ever
produced. `onInputFrame` registers a callback — it is not an event name — and
the frame shape is `PluginAudioInputFrame` in
`packages/plugin-sdk/src/index.ts`. When the device service lands, the
permission and this surface stay as they are and only the refusal is replaced
by real behaviour: the host owns the device, a plugin exchanges PCM16 frames
and never receives a device handle, `MediaStream`, OS device path, or Node
stream, one input stream per plugin is allowed, and disable, unload, or crash
stops capture and drops queued playback.

```ts
pi.audio.getInputDevices(): Promise<PluginAudioInputDevice[]>
pi.audio.openInput(options?: PluginAudioOpenInputOptions): Promise<PluginAudioInputSession>
pi.audio.closeInput(streamId: string): Promise<void>
pi.audio.getCaptureState(): Promise<PluginAudioCaptureState>
pi.audio.onInputFrame(handler: (frame: PluginAudioInputFrame) => void): void
pi.audio.offInputFrame(handler: (frame: PluginAudioInputFrame) => void): void
pi.audio.openOutput(options: PluginAudioOpenOutputOptions): Promise<PluginAudioOutputSession>
pi.audio.writeOutput(input: { streamId: string; data: Uint8Array }): Promise<void>
pi.audio.stopOutput(streamId: string): Promise<void>
pi.audio.closeOutput(streamId: string): Promise<void>
```

### keyboard (requires `keyboard.globalShortcut`)

```ts
pi.keyboard.registerGlobalShortcut(input: {
  id: string
  accelerator: string
  command: string
}): Promise<PluginGlobalShortcut>

pi.keyboard.unregisterGlobalShortcut(id: string): Promise<void>
pi.keyboard.listGlobalShortcuts(): Promise<PluginGlobalShortcut[]>

type PluginGlobalShortcut = {
  id: string
  accelerator: string
  command: string
  registered: boolean
  error?: string
}
```

The host, not the plugin, owns Electron's `globalShortcut`. A plugin maps an
accelerator to one of its own commands, and the host registers, conflict-checks,
triggers, and releases it; no keyboard hook, `before-input-event`, raw input
device, or key event stream is ever exposed, and a trigger runs exactly one
command belonging to that plugin.

`command` must already be registered by the calling plugin; anything else fails
`INVALID_ARGUMENT`. An accelerator reserved by the operating system, one
Minih-Agent-Desktop itself currently spends (by default `Alt+Space` opens the plugin
launcher and `Alt+Shift+W` shows or hides the window; once the user rebinds one of
them, the freed accelerator is available again), or one held by another plugin
is refused rather than taken over, and a refused re-registration leaves the
previous binding in place.
Refusals are returned, not thrown: `registerGlobalShortcut` resolves with
`registered: false` and an `error` of `SHORTCUT_CONFLICT`, `SHORTCUT_UNAVAILABLE`
(platform refusal), `INVALID_ACCELERATOR`, or `LIMIT_EXCEEDED` (at most 8
entries per plugin). `UNSUPPORTED` and `INVALID_ARGUMENT` are thrown.
Registering an `id` again replaces that entry's accelerator.

Every `contributes.globalShortcuts` entry that declares a `default` is
registered by the host after the plugin's load, but only when its command
actually registered; an entry without a `default` waits for a
`registerGlobalShortcut` call. `unregisterGlobalShortcut` drops one entry and
does nothing for an unknown id; `listGlobalShortcuts` lists what the host
currently holds for the calling plugin. Everything is released on disable,
unload, and crash, and register / unregister are audited.

### Host capabilities (phase 2B)

Six capability groups let the host hold resources on a plugin's behalf. The
credential API mediates use without directly returning stored values to plugin
code; this is not an OS sandbox. See
[ADR plugin-host-capabilities](../../adr/plugin-host-capabilities.md) and
[04-plugin-security.md](04-plugin-security.md) §8.3.

**Implementation status.** `pi.net.tcp`, `pi.credentials.list` /
`requestAdd` / `requestRemove`, `pi.notify.center`,
`pi.inbound.getReceivers`, `inbound:webhook`, `schedule:fire` and `pi.tasks.*` are
implemented. Plugin tasks run at most at `accept-edits`; explicit `auto` requests
are denied until action-based approval is available. `pi.net.fetch`,
`pi.net.websocket.connect` and `pi.net.tcp.connect` inject `credentialRef`, the
last one only for an `imap` slot. `pi.mail` remains registration only; plugins
must check for unavailable methods before calling (§8).

```ts
// credentials.use: the host injects a user-filled slot; only status, the
// instance ids and the non-secret field values are readable.
pi.credentials.list(): Promise<Array<{
  id: string;
  configured: boolean;
  /** Present only for a slot that declares `multiple`. */
  multiple?: true;
  /** The bound the manifest declared; absent when it declares none. */
  max?: number;
  /** The host's own ceiling for one slot; `CREDENTIAL_LIMIT` at this count. */
  limit?: number;
  /** Present only for a slot that declares `multiple`; oldest first. */
  instances?: Array<{
    instanceId: string;                    // opaque, host-issued
    label: string;                          // the slot's `labelField` value
    publicFields: Record<string, string>;   // non-secret fields only
    configured: true;
  }>;
}>>
// The host's own form collects the values; the plugin only learns the id.
pi.credentials.requestAdd(slotId: string): Promise<{ instanceId: string } | { cancelled: true }>
pi.credentials.requestRemove(
  slotId: string,
  instanceId: string,
): Promise<{ removed: true } | { cancelled: true }>
pi.net.fetch(input: { …; credentialRef?: string })
pi.net.websocket.connect(input: { …; credentialRef?: string })

// net.tcp (requires `net.tcp`, and the endpoint must be in manifest.net.tcp
// unless the credential names a user-typed server — see 02 §5.5.2)
pi.net.tcp.connect(input: {
  endpoint?: { host: string; port: number }
  credentialRef?: string   // an `imap` slot; needs `credentials.use` too
  timeoutMs?: number
}): Promise<{ connectionId: string; authenticated?: true; protocol?: "imap" | "pop3" }>
pi.net.tcp.send(input: { connectionId: string; data: string | Uint8Array }): Promise<void>
pi.net.tcp.close(input: { connectionId: string }): Promise<void>
// events: net:tcp:open | net:tcp:data | net:tcp:close | net:tcp:error

// inbound.webhook — no method opens the port; the host owns it.
pi.inbound.getReceivers(): Promise<Array<{ id: string; url: string; enabled: boolean }>>
// event: inbound:webhook { webhookId, method, headers, bodyText, sourceIp, receivedAt }

// scheduler — no method arms the timer; the host owns the clock.
// event: schedule:fire { scheduleId, firedAt, missed: number }

// mail.draft — drafting only; it never sends.
pi.mail.draft.create(input: {
  to: string[]; cc?: string[]; subject: string; bodyText: string
}): Promise<{ draftId: string }>

// mail.send — the host dials, logs in and delivers; the plugin gets the outcome.
pi.mail.send(input: {
  credential: { slot: string; instanceId?: string }
  endpoint?: { host: string; port: number } // a declared manifest.net.tcp entry
  envelope: { from: string; to: string[]; cc?: string[]; bcc?: string[] }
  mime: Uint8Array
  timeoutMs?: number
}): Promise<{ accepted: string[]; rejected: string[]; messageId?: string }>

// notify.center — one durable inbox row, not a toast.
pi.notify.center(input: {
  kind?: "alert" | "digest"   // plugin.alert (default) or plugin.digest
  title: string; body?: string
  link?: { view: string } | { command: string } // plugin-local declared target
  dedupeKey?: string          // re-posting the same key updates the row
}): Promise<{ id: string }>

// tasks
pi.tasks.roster(): Promise<{ employees: Array<{
  employeeId: string; name: string; duty?: string; projectId: number | null
  permissionMode: "ask" | "accept-edits" | "auto"
  busy: boolean; openTasks: number; waitingOnYou: number
}> }>
pi.tasks.list(input?: { limit?: number; cursor?: string }): Promise<{
  tasks: Array<{
    taskId: string; title: string; stage: string
    origin: "steward" | "direct"; pluginId: string | null
    sessionId: string; employeeId: string; projectId: number | null
    createdAt: number; archivedAt: number | null
  }>
  nextCursor: string | null
}>
pi.tasks.create(input: {
  employeeId: string; title: string; prompt: string
  projectId?: number
  maxPermission?: "ask" | "accept-edits" | "auto"
}): Promise<{ taskId: string; sessionId: string }>
pi.tasks.get(input: { taskId: string }): Promise<{ task: … }> // one row of list
pi.tasks.send(input: { taskId: string; prompt: string }): Promise<void>
pi.tasks.stop(input: { taskId: string }): Promise<void>
```

Semantics:

- **Host-mediated credentials.** `credentialRef` names a declared slot. The
  request needs `credentials.use` and the relevant network permission; its
  target must be in both the slot's `scope.domains` and `manifest.net.domains`
  even with `net.anyHost`, or the host refuses it (`PERMISSION_DENIED`) before
  transport. Invalid or undeclared references return `INVALID_ARGUMENT`; an
  unconfigured slot returns `CREDENTIAL_NOT_CONFIGURED`. The checks keep this
  order on every path: permission → egress allowlist → slot → `scope ∩ net` →
  value.
- **Instances.** A slot that declares `multiple` is addressed as
  `"<slotId>#<instanceId>"`. Naming the slot alone returns
  `CREDENTIAL_INSTANCE_REQUIRED`; an instance that is not stored returns
  `CREDENTIAL_NOT_CONFIGURED`; a `#instances` suffix on a single-value slot is
  `INVALID_ARGUMENT`. `credentials.list` reports `instances` so the plugin can
  tell its accounts apart, and each instance's `publicFields` carries the slot's
  non-secret fields only — a `secret` field is never part of any answer.
- **Host-owned dialogs.** `requestAdd` and `requestRemove` ask the *host* to show
  its own form; the value the user types goes renderer → main → host-core and
  never through this process. `requestAdd` answers the new `instanceId`,
  `requestRemove` answers `removed: true`, and both answer `{cancelled: true}`
  when the user closes the form. Refusals: `CREDENTIAL_LIMIT` at
  `multiple.max`; `CREDENTIAL_DIALOG_BUSY` while this plugin already has a dialog
  open, and for 30 seconds after the user dismissed one (a modal covers the app,
  so an immediate retry loop would take the window away from the user);
  `CREDENTIAL_DIALOG_UNAVAILABLE` while the app window is not in front, so a
  background plugin cannot interrupt the user. A dialog the user answered — saved
  or confirmed — starts no cooldown. A store refusal (an invalid or
  duplicate label) comes back as a coded error, never as text from the host.
- Field keys are `username` / `password` for `basic`, `token` for `bearer`,
  `name` / `value` for `header`, and `accessToken` for `oauth2`. OAuth refresh
  is not implemented. `imap` is refused for HTTP and WebSocket. Users replace a
  whole slot in Settings; values are never redisplayed. `credentials.list`
  returns only ids and configured booleans.
- A credential-bearing fetch refuses a cross-origin redirect and does not send
  a second request. HTTP responses exclude `Authorization`, `Proxy-Authorization`
  and the injected header name. The host does not filter response bodies,
  WebSocket frames or the TCP stream after an IMAP login; a remote service or
  mailbox server may echo credentials there. Plugin entry code is not
  sandboxed; install only trusted plugins.
- **`net.tcp` endpoints are literal.** The `endpoint` must appear in
  `manifest.net.tcp` (host and port are compared after the manifest's own
  normalization), or the call fails `PERMISSION_DENIED`. `tls` comes from the
  manifest entry, never from the call. TLS always verifies the certificate and
  uses the endpoint host for SNI. At most **eight connections** per plugin may
  exist at once, including connecting and closing sockets; the next `connect`
  is refused with `LIMIT_EXCEEDED`. The bound was raised from four for mailbox
  plugins, which keep one idle IMAP connection per account (ADR
  plugin-host-capabilities §4); the buffer, timeout, and TLS rules are
  unchanged. `send` and `close` on an unknown or closed
  `connectionId` return `NOT_FOUND`. The connection deadline defaults to 15 s
  and is capped at 60 s; established connections have no idle timeout. The
  write buffer is capped at 1 MiB. TCP bypasses the user's HTTP proxy.
  The `open`, `data`, `close`, and `error` events go only to the owner; data
  carries `{ type: "data", connectionId, data: Uint8Array }`. Binary data uses
  the same structured-clone IPC encoding as WebSocket; strings sent by the
  plugin are encoded as UTF-8. TCP is a byte stream, not a framed protocol.
  Connections close on unload, disable, crash, reinstall, and app exit;
  `connect` / `close` are audited.
  Traffic is accumulated by endpoint and local calendar day, flushed on close
  and every 60 seconds, and removed on plugin uninstall. During quit the final
  flush has a three-second budget; a failed or timed-out flush is audited and
  unpersisted counters can be lost when the process exits.
- **A TCP `credentialRef` is one IMAP login the host performs.** Only an `imap`
  slot may be named here: the four HTTP kinds are `INVALID_ARGUMENT` on TCP,
  and `imap` stays refused by `fetch` and `websocket.connect`. The call needs
  `credentials.use` beside `net.tcp`, and the endpoint must be a declared
  `manifest.net.tcp` entry whose host is also inside the slot's
  `scope.domains`; a slot with no scope authorizes nothing. Failing either is
  `PERMISSION_DENIED` before a socket exists; an undeclared slot, or one
  missing `username` / `password`, is `INVALID_ARGUMENT`, an unfilled slot is
  `CREDENTIAL_NOT_CONFIGURED` as above, and a value the login cannot encode
  (CR, LF, NUL) is `CREDENTIAL_REJECTED`.
  The host speaks IMAP and nothing else, and only over implicit TLS: the
  manifest entry must carry `tls: true`, the host never writes `STARTTLS` and
  never upgrades a plain connection, so a `credentialRef` against a `tls: false`
  endpoint is `PERMISSION_DENIED`. There is no SMTP path and no SASL mechanism
  beyond PLAIN and the `LOGIN` command (no XOAUTH2). Once the verified socket
  is up the host reads the greeting (`* PREAUTH` finishes the login without
  sending anything; a greeting that is not `* OK` is refused), takes
  `[CAPABILITY …]` from the greeting or asks with `CAPABILITY`, then sends
  `AUTHENTICATE PLAIN` as one SASL-IR line when the server advertises
  `AUTH=PLAIN` and `SASL-IR`, as `AUTHENTICATE PLAIN` plus a base64
  continuation line when only `AUTH=PLAIN` is advertised, and otherwise
  `LOGIN "user" "pass"`. A `LOGINDISABLED` server, or a username or password
  outside ASCII when only LOGIN is available, is `CREDENTIAL_REJECTED`.
  `connect` resolves only after the tagged `OK`, and then carries
  `authenticated: true`. The login is host-owned: no `data` event reports the
  greeting, the capability reply or the login exchange, and host-generated
  events, errors and audit entries carry neither the value nor the transcript.
  A `NO`, `BAD`, `BYE`, malformed greeting or login line above 64 KiB is
  `CREDENTIAL_REJECTED`, and the connection is dropped instead of being handed
  over half-open; a TLS failure is `TLS_CERTIFICATE` or `TLS_FAILED` and a socket
  failure is `CONNECT_FAILED`, each with a fixed message rather than the peer's
  text. The one `timeoutMs` deadline covers the dial, the TLS handshake and the
  login (default 15 s, capped at 60 s), and expiry is `CONNECT_FAILED`. A
  connecting socket still spends one of the four
  connections. Login bytes count into the same per-endpoint daily totals as
  plugin traffic, and the audit entry records the endpoint, the slot id, the
  `imaps` scheme and the outcome — never the value or the transcript.
  Post-login TCP stays transparent: once `connect` resolves, the plugin's
  writes and the server's bytes are passed through unchanged and unfiltered,
  exactly like a connection without a credential. The mailbox server received
  the account password, so it can echo that value — or anything else it holds —
  back in the authenticated stream, and the host neither inspects nor redacts
  it; plugin code that logs or forwards the stream can leak it too.
  Transparency is the contract, so the protection is that the credential is
  never handed to the plugin, not that the peer stays silent.
- **STARTTLS, POP3, and a server the user typed.** A slot that declares
  `userEndpoint` stores the server with the account, and the host dials that one
  (02 §5.5.2): `endpoint` may be omitted, and an endpoint the plugin does supply
  must match the stored host and port. `security: "tls"` keeps the flow above;
  `security: "starttls"` starts on the plaintext port, reads the greeting,
  requires `STARTTLS` in the capabilities (IMAP) or `STLS` in `CAPA` (POP3),
  sends the command and requires the agreement before upgrading with
  certificate verification and SNI. A server that does not advertise the upgrade,
  or advertises it and then refuses the command, is `STARTTLS_UNAVAILABLE` — the
  host never falls back to plaintext — and a byte that arrives after the
  agreement is `TLS_FAILED`. A credential a login line cannot carry (a line break
  or a NUL) is refused before the connection is dialed, over either transport, so
  a STARTTLS session never ends up upgraded and unauthenticated. The plaintext
  capabilities are discarded and read again over TLS, so a hostile pre-upgrade
  answer cannot pick a weaker login. POP3 authenticates with `AUTH PLAIN` when
  `CAPA` advertises `SASL PLAIN` and with `USER`/`PASS` otherwise; both
  protocols answer `CREDENTIAL_REJECTED` for a refused credential, and `connect`
  reports `protocol: "imap" | "pop3"` for a user-typed server. A connection
  without a `credentialRef` never reaches one.
  **Failure codes.** A `net.tcp.connect` that fails after the request is accepted
  reports one of these five names and nothing else, so a plugin can show one
  message per case: `CONNECT_FAILED` (the TCP connection could not be made, or
  the deadline expired), `TLS_CERTIFICATE` (expired, untrusted, or issued for
  another name), `TLS_FAILED` (the TLS phase failed for any other reason,
  including an upgrade that never started and bytes that arrived before the
  handshake), `STARTTLS_UNAVAILABLE` (the server does not advertise the upgrade,
  or refuses it; the host never falls back to plaintext), and
  `CREDENTIAL_REJECTED` (the server refused the login, or the stored value
  cannot be used for a login at all). Everything decided before a connection is
  attempted keeps its own code: `INVALID_ARGUMENT`, `PERMISSION_DENIED`,
  `CREDENTIAL_NOT_CONFIGURED`, `CREDENTIAL_INSTANCE_REQUIRED`,
  `CREDENTIAL_INVALID`, `CREDENTIAL_LIMIT`, `LIMIT_EXCEEDED`, `NOT_FOUND`. Two
  more names belong to the account's proxy: `PROXY_FAILED` (the proxy could not be
  reached, its handshake failed, or it refused the tunnel) and
  `PROXY_AUTH_FAILED` (it refused the proxy credential). Both carry constant text
  and never quote the proxy's reply or a credential.
- **A proxy the user configured for one account.** A slot that declares
  `userProxy` (02 §5.5.3) stores the proxy inside the account, and the host dials
  it only for a connection carrying that instance's `credentialRef`: the proxy,
  like the custom server, is unreachable without one. It changes *how* the
  authorised endpoint is reached, never *which* endpoint it is — the manifest and
  scope checks for a preset endpoint, or the stored endpoint for a user-typed one,
  are decided exactly as before. There is no fallback: if the account has a proxy
  and the proxy fails, the connection fails. HTTP opens a `CONNECT host:port`
  tunnel (optional `Proxy-Authorization: Basic`, any 2xx accepted, 407 is
  `PROXY_AUTH_FAILED`); SOCKS5 offers no-auth and, when the account has a login,
  username/password (RFC 1929), then `CONNECT` with the address as a name
  (`ATYP 0x03`) unless the account stored an IP literal. The mail host's **name is
  sent to the proxy** and never resolved locally, and any byte the proxy's reply
  carried past its own length is treated as the mail server's — for STARTTLS that
  is the greeting, so nothing is lost between the two stages. TLS is unchanged:
  implicit TLS verifies the certificate against the *mail* host's name (never the
  proxy's), and STARTTLS negotiates on the tunnelled plaintext socket. One
  deadline covers the proxy handshake, the TLS handshake and the login, the
  connection counts against the same per-plugin ceiling while it is in flight, and
  the audit entry records the proxy type, host and port — never its credential.
  Note the protocol property this does not hide: a proxy login travels
  unencrypted to the proxy hop, which is why this is meant for the user's own or
  their LAN's proxy.
- **Inbound webhooks deliver, they do not answer.** The host listens on port
  37124, or a persisted fallback port if occupied, only while an enabled and
  granted receiver exists. LAN and local-only bindings and source filtering are
  defined by [ADR plugin-webhook-listener-boundary](../../adr/plugin-webhook-listener-boundary.md).
  It returns `403` for a disallowed source, `404` for an unknown path, `405`
  for a non-POST method, `401` for a missing or wrong token, `413` for an
  oversized body and `429` for an exceeded rate. An accepted request is stored
  before `202`; the plugin cannot control the response. The host removes the
  token header, lowercases names, retains at most 64 headers and truncates each
  value to 4096 characters. The host-owned `body_ref` file contains method,
  headers and UTF-8 body, not the token. After all plugin listeners complete,
  the host marks the row delivered. An unconfirmed delivery is replayed on
  restart or reload, so delivery is at least once; data is retained seven days.
  `getReceivers` returns only receiver IDs, URLs and enabled flags, never tokens.
- **Timers spend no quota.** `schedule:fire` fires for a declared
  `contributes.schedules[].id` with no model turn involved. `missed` reports
  how many ticks were skipped since the last fire; the host collapses a backlog
  into one event instead of replaying it. A timer does not fire while the plugin
  is disabled or unloaded, and one that keeps failing is paused by the host
  after a bounded number of attempts (`plugin_schedules.paused`) until the user
  or a new plugin load resumes it — the failure does not silently retry forever.
  An `every` timer with no previous attempt is due immediately after load with
  `missed: 0`; an unrun cron first waits for the next matching local time. The
  host writes `last_run_at` when an actual attempt starts, then derives its next
  tick from that timestamp. A restart during the first attempt therefore retains
  its real start time. An idle timer waits until system idle time reaches 60
  seconds; ticks accumulated while waiting are coalesced. The host awaits all
  `schedule:fire` handlers for at most five minutes, counts an exception or
  timeout as failure, and ignores a late result. Five consecutive failures
  pause the timer. Explicit resume or a plugin reload clears that failure count;
  an application restart alone does not clear the paused state. Manual runs use
  the same accounting and do not require user idle. Cron uses the local time
  zone, with conventional day-of-month/day-of-week OR semantics when both are
  restricted. The host polls at most every 15 seconds while active.
  With no eligible loaded schedules the host does not start the polling clock;
  a confirmed quit cancels polling and outstanding deadlines, and timer handles
  do not keep the process alive. Cancelling the quit leaves the scheduler running.
- **`mail.draft` never sends.** The draft lands in the host's list, where the
  user reviews it; sending is the separate `mail.send` grant below, which a
  plugin without it cannot reach.
- **`mail.send` is a host-performed session.** The plugin names an account
  (`credential.slot`, plus `instanceId` for a multi-instance slot) and a message;
  the host decides the endpoint, dials it, logs in with that account's own
  password and delivers. Only the outcome comes back: no password, no socket, no
  connection handle and no server text — a refusal carries a code and, for
  refused recipients, the addresses the plugin itself named.
  - `endpoint` must be a literal `manifest.net.tcp` entry that the slot's
    `scope.domains` admits; `tls: true` means implicit TLS and `tls: false` means
    STARTTLS, which has to succeed. An account that stores its own outgoing
    server (`userSend`) must omit `endpoint`: naming one is `INVALID_ARGUMENT`.
    An account that stores its own **incoming** server is refused entirely until
    it also stores an outgoing one, because its password is bound to the mailbox
    the user typed and belongs to no manifest endpoint. Neither configured is
    `MAIL_SEND_NOT_CONFIGURED`.
  - `envelope.from`, the message's `From:` and any `Sender:` must be the
    account's own address (`MAIL_FROM_MISMATCH`). A `Bcc:` header is refused
    (`MAIL_BCC_HEADER`): blind recipients go in `envelope.bcc`, which travels in
    the SMTP envelope instead of the headers.
  - At most 50 distinct recipients after deduplication, 25 MiB of message, and 30
    sends per plugin in a rolling hour (`MAIL_RATE_LIMITED`). The counter lives
    in memory; a restart clears it, which the ADR states.
  - The session spends the plugin's connection budget like any other connection,
    and dies with the plugin (unload, disable, reload, crash) as well as with
    `timeoutMs`, which the host caps.
  - 8-bit content is refused when the server does not advertise `8BITMIME`
    (`MAIL_EIGHT_BIT_UNSUPPORTED`) rather than being silently rewritten.
  - `messageId` is the queue id the server named, when it named one; the host
    never invents an identifier.
- **`notify.center` writes the durable inbox.** The row's kind is
  `plugin.alert` (default) or `plugin.digest`, with the plugin's own title and
  body, so it appears in the notification center next to turn outcomes, counts
  in the unread badge, and is visible to the user without a toast. `alert` is
  one event the user should see now; `digest` is one row standing for a batch
  the plugin rolled up. `dedupeKey` makes a repeated post update the same row
  instead of adding another. `link` is a host-checked activation target (a
  plugin view or one of the plugin's commands), never an arbitrary URL. The
  inbox's 200-row cap, the mark-read and clear actions and the uninstall cleanup
  all apply unchanged; `notify` stays the transient banner with no storage.
  The title must be non-empty and at most 200 Unicode code points; body is at
  most 2,000. A supplied dedupe key must be non-empty, at most 256 Unicode
  code points and not the reserved overflow key; encoded links are at most
  4,096 UTF-8 bytes. Invalid input and undeclared or foreign targets are
  `INVALID_ARGUMENT`. A repeat updates the row and marks it unread again.
  A panel-placed view needs an active local session; when none is available,
  activation reports the reason instead of silently claiming it opened.
  `level` is not supported: schema v43 has no level column, and this API was
  not released with that field. The host rate limit is specified in §8.3 of
  [04-plugin-security.md](04-plugin-security.md).
- **What the redacted row carries.** Every `roster`, `list` and `get` answer is
  a host projection: no prompt, no transcript, no report, no mandate. Eight
  fields are the card's, and each is bounded host-side. `stageChangedAt` is when
  the stage last moved (a row from a build without the column reads as its
  creation). `waiting` is the open questions — `{ question, options }` only,
  at most 8 entries, 500 characters and 4 options each, re-bounded on read
  because a row written before those bounds existed still has to fit; a
  permission request names a tool and a reason, which is the conversation's
  business, so it is not reshaped into a question. `blocker` is a code —
  `stopped`, `delivery`, `error`, or `blocked` when the employee reported the
  trouble in its own words — never that prose. `result` is
  `{ summary }` at most 1,200 characters, present only at `person/accept`, which
  is the stage a delivery is settled into; a new turn clears it, and accepting or
  archiving keeps the stage.
- **Tasks are scoped twice.** `tasks.read` provides sanitized `roster` and
  `list` projections without prompts, conversations or credentials. `get`,
  `create`, `send` and `stop` require `tasks.manage`; `get`, `send` and `stop`
  address only tasks created by the caller. Other tasks return `NOT_FOUND`.
  The effective mode is `min(requested ?? accept-edits, manifest ceiling ??
  accept-edits, employee mode, accept-edits)`. Explicitly requesting `auto`
  returns `PERMISSION_DENIED`; a manifest may declare it, but installation and
  update explain the current ceiling without a separate confirmation checkbox.
  `auto` is deferred until action-based approval is available. The host applies
  the task execution policy to the task session and all descendants: except for
  built-in low-risk reads and workspace-contained Write/Edit in `accept-edits`,
  each tool call requires individual approval. Plugin-declared risk, delegated
  scope and persistent or session grants cannot relax this rule. Workspace edits
  include overwriting and clearing content; deletion through commands or external
  tools and external operations require individual approval. `tasks.stop` uses
  the same stop path as the user's stop button.
  A `tasks:changed` event carries `{ taskId, stage, stageChangedAt }` and nothing
  else. It reaches two kinds of recipient: the plugin that created the task,
  whatever else it holds (the surface `tasks.manage` always had), and every
  loaded plugin holding `tasks.read`, for **every** task — that list is what its
  read capability already answers, and the event makes it live instead of
  polled. Both are handed the same three facts; no title, question or transcript
  travels with them. An unloaded plugin is not a recipient, and a disabled one
  holds no grant.
  Each plugin may hold ten unarchived tasks and create twenty per rolling hour,
  in addition to the employee's limit; `manifest.tasks.manage.maxOpenTasks`
  (up to 50) and `maxCreatesPerHour` (up to 100) raise those two quotas, and the
  host clamps anything larger. `tasks.archive` ends one of the caller's own
  tasks at `failed`, at `person/accept` — accepting it on the way out, exactly
  as the person's own accept does — or on a task the person stopped. Anything
  still running is `INVALID_STATE`, another plugin's task is `NOT_FOUND`, and
  the archive runs the person's own path, so a workspace still holding unpushed
  work refuses it. A `tasks:changed` event carries
  `{ taskId, stage, stageChangedAt }` and nothing else. The host writes one localized
  inbox announcement per task without using `notify.center` quota. Its session
  target is host-owned and checked against the task ledger; ordinary plugin
  notifications cannot provide session links. Uninstall leaves tasks intact but
  removes plugin access and events.

## 3.x Every declared method is reachable from the plugin process

A method is part of this API only when a plugin can actually call it. Three
places have to agree, and a change to any one of them is a change to the
contract:

1. the `PluginHostApi` type in `packages/plugin-sdk` — what a plugin may write;
2. `HOST_API_ALLOWLIST` in `plugin-runtime.ts` — what the broker will dispatch;
3. `buildApi()` in `plugin-host-process.mjs` — the `pi` object the forked plugin
   process actually receives.

The third is the only one a plugin touches, and it is built inside the child
process, so no broker test can see it: an API declared and served but missing
from `buildApi()` is an API no plugin can ever call. `apps/desktop/test/plugin-host-process-api.test.mjs`
forks the real host process and fails when any name in the devkit's
permission → API map — or any selector payload such as `models.list({ kind })` —
does not reach the broker.

## 4. Error model

```ts
type PluginApiError = {
 code:
 | "PERMISSION_DENIED"
 | "NOT_FOUND"
 | "INVALID_ARGUMENT"
 | "TIMEOUT"
 | "UNSUPPORTED"
 | "INVALID_STATE" // the task exists but is not in a state this call accepts
 | "LIMIT_EXCEEDED" // a per-plugin cap is full (e.g. bus subscriptions)
 | "RATE_LIMITED" // a rolling window is exhausted (e.g. bus publishes)
 | "CONFIRMATION_REQUIRED" // a dangerous desktop operation without confirm: true
 | "INTERNAL"
 message: string
}
```

All API failures throw an error carrying a `code`.

## 5. Events (host -> plugin)

```ts
pi.events.on(event, handler)
pi.events.off(event, handler)
```

The host pushes events to the plugin process as one-way frames. `pi.events`
is not a separate channel: it is an alias over the same per-plugin bus stream
that `pi.bus.subscribe` consumes (`plugin-host-process.mjs`), so an `on`
handler sees every frame the host delivers to this plugin and nothing else.
Delivered today:

- `bus.message` — a bus delivery, with the `PluginBusMessage` as the single
  argument. `pi.bus.subscribe` is the normal way to receive these; `events.on`
  sees the raw stream of every subscription the plugin holds.
- `workspace:changed` — payload is the `workspace.get()` object or `null`,
  sent when the cached workspace path changes: the primary `path` and `name`,
  plus `projectId` and `roots` when the folder belongs to a project group
  (ADR 0263). The first workspace of a run may arrive once without the folders
  and repeat once with them, because the group records are read after that
  first push.
- `plugin:settingsChanged` is delivered after edits from the generated Plugins
  settings UI.
- `credentials:changed` — payload `{ slotId }`, sent when an instance of that
  slot was added, removed, or replaced, whether from the Settings sheet or from a
  host dialog. The plugin cannot read a value, so this event is how it learns to
  re-read `credentials.list`.
- `appearance:changed` — payload is `PluginAppearance`, sent whenever the app
  palette or language changes, so a plugin process can relabel live the same way
  an open panel does (ADR 0280). A `system` preference — or a `plugin:` id whose
  theme is no longer registered — also repaints when the OS appearance changes,
  so the payload arrives on a macOS light/dark switch with its new `base`.
- `session:modelChanged` — `{ sessionId, modelKey, thinkingLevel }`, sent after
  a successful `session.configure` that changes provider, model, or thinking
  level.
- `session:turnEnded` — payload is
  `{ sessionId: string; turnId: string; reason: "completed" | "aborted" | "error" }`,
  sent once per host turn at the end of its teardown, after the durable
  `session.endTurn` attempt. A turn is the one `session.beginTurn` created: a
  user submission, an approved plan execution, or a scheduled run, and a queued
  item that never started produces no event. `completed`, `aborted`, and
  `error` are the three terminal reasons. The event carries the `turnId` the
  terminal runtime event identified, not whichever turn happens to be active,
  so a late event from an earlier turn cannot settle a newer one. Delivery is
  fire-and-forget: there is no ack and no replay, so a plugin that is alive and
  subscribed receives it once, and a delivery that races a plugin crash,
  reload, or host quit is not guaranteed. Receiving it does **not** mean every
  in-flight tool of that turn has exited — late results can still arrive — so a
  plugin must serialise or otherwise scope its cleanup by `turnId`. The event
  also needs no new permission: it travels on the existing event channel, and
  subscribing to an unknown event name does not error. No published host emits it
  yet — 0.14.8 does not include it — so a plugin that depends on it must require
  the release that actually ships it rather than assume 0.14.7 or 0.14.8.

A throwing handler is logged and does not affect other listeners or the plugin.

Planned events:
- `session:activated`

## 6. Panel bridge API

The Panel UI does not get the full `pi` directly; instead:

```ts
window.pluginBridge.invoke(channel, payload?)
window.pluginBridge.on(event, handler)
```

The same bridge serves both plugin surfaces: a detached `ui.panel` window and a
`contributes.views` surface (ADR 0104). The channel list, the permission gate,
and the preload are identical, so one HTML entry works in either placement. The
only differences are chrome and the view `location` below: a contributed view
has no window-control capsule and no drag band, and its
`--pi-plugin-titlebar-height` is `0px` rather than `46px`.

A contributed view is placed by its `placement`. The default, `panel`, docks it
in the right work panel as a launcher row and tab. `sidebar` instead draws one
host-rendered entry near the top of the left sidebar and opens the same isolated
page in the main content area: no chat session, no work-panel tab, and the page
owns the whole center pane while it is open. Opening it is user-invoked, so a
`sidebar` view is never auto-opened by loading the plugin, changing projects, or
restoring a session, and it disappears with its entry when the plugin is
disabled, reloaded, crashes, or leaves the active project.

Detached panel pages using the current chrome contract declare
`<meta name="pi-plugin-chrome" content="v2">` and use the published variable
for normal-flow top spacing. The host preserves that page-owned spacing. A
page without the marker remains supported through the legacy additive offset.

### 6.1 Floating widgets

A manifest may declare `"ui": { "shape": "widget" }`. The panel then opens as a
floating widget: the same sandboxed, permission-gated page in a transparent,
frameless window with no 46px drag band, no control capsule, and no rectangular
native shadow. The page owns its whole rectangle and normally paints a
silhouette smaller than it — a round orb, for instance — so the host must not
draw a frame around that silhouette.

- `--pi-plugin-titlebar-height` is `0px`, and the legacy additive top offset is
  not applied either, whatever chrome marker the page declares.
- The placement is published before page scripts run as
  `document.documentElement.dataset.piPluginPanelShape`: `panel`, `widget`, or
  `view`.
- Dragging uses a whole-window drag map: empty space moves the window, while
  standard controls (`button`, `input`, `a`, `[tabindex]`, …) and every element
  marked `data-pi-plugin-no-drag` stay clickable.
- A widget has no capsule, so the host owns an equivalent menu behind the
  surface's own context menu: close, minimize, and always on top. A plugin may
  still close its own widget through `ui.closePanel()`.
- `ui.width` / `ui.height` are honoured down to 120×120 (a panel's minimum stays
  360×280). `ui.alwaysOnTop` pins a widget above other windows, and
  `ui.resizable` defaults to `false` for a widget and `true` for a panel.
- Nothing else changes: same preload, same `pluginBridge` channels, same
  permission gate, same session partition and egress policy.

A docked view may also be given one subject to show. The `location` a work-panel
tab already carries is delivered to any contributed view — not only
`pi.browser`, whose address bar keeps its own navigation channel: on creation it
travels as the view entry URL's `piViewOpen` query parameter, and once the
document has finished loading it arrives as the `view:open` event. A location
that reaches the host before the first load restarts the load instead, and a
view that is already loaded is never navigated, so unsaved work inside a plugin
is not discarded; re-opening the same location does nothing. The payload is
opaque to the host — each plugin decides what its `location` means — and it
needs no permission and adds no SDK method.

The host-owned preload forwards only fixed channels to the plugin runtime:

| Channel | Required permission |
|---|---|
| `ui.showToast`, `ui.closePanel` | None beyond the loaded panel |
| `ui.notify` | `notify` |
| `ui.getNotificationPermission`, `ui.requestNotificationPermission`, `ui.showNativeNotification` | `notify` |
| `plugin.getSettings`, `workspace.get`, `app.getAppearance` | None |
| `app.setTheme`, `themes.upsert`, `themes.remove`, `themes.list` | `ui.theme` |
| `models.list` | `models.list` |
| `fs.readText`, `fs.stat`, `fs.readRange`, `fs.readPreview`, `fs.openDefault`, `fs.reveal`, `fs.glob`, `fs.list` | `fs.read` |
| `fs.writeText` | `fs.write` |
| `clipboard.readText`, `clipboard.getHistory` | `clipboard.read` |
| `clipboard.writeText` | `clipboard.write` |
| `shell.openExternal` | `shell.openExternal` |
| `net.fetch` | `net.fetch` |

`plugin.setSettings`, `fs.remove`, and arbitrary Electron IPC are not exposed. A
channel the host does not implement itself is forwarded to the plugin's
`onPanelInvoke(channel, payload)`, so a plugin may define its own panel ↔ main
channels; a plugin that exports no `onPanelInvoke` gets `UNSUPPORTED` from its own
process. The host-supported channels include `skill.list`, `skill.read`,
`skill.create`, `skill.update`, `skill.remove`, and `skill.setEnabled`.

### Panel events (host -> panel)

`window.pluginBridge.on(event, handler)` receives host-pushed events. The host
sends the same events to detached panel windows and to docked work-panel views.
Delivered today:

- `appearance:changed` — payload is the `PluginAppearance` above, sent whenever
  the app's palette or language changes, so a panel can restyle and relabel live.
  Under a `system` preference (or a `plugin:` id whose theme is no longer
  registered) an OS light/dark switch sends it too, with the re-resolved `base`.
- `workspace:changed` — payload is the `workspace.get()` object or `null`,
  sent when the open project changes: the primary `path` and `name`, plus
  `projectId` and `roots` when the folder belongs to a project group
  (ADR 0263).
- `view:open` (docked work-panel views only; a detached `ui.panel` window never
  receives it) — payload is `{ path: string }`, the location the host asked this
  view to show. A view created with a location already carried it in its entry
  URL; this event delivers a later one.
- `session:turnEnded` — the same payload as the plugin-process event in §5,
  sent when a host turn reaches a terminal state.

## 7. Call auditing

Any of the following calls must be logged for audit:

- fs.writeText
- fs.stat, fs.readRange, fs.remove, fs.requestDirectory, and every refused fs call (with its path and
  `errorCode`), plus each consent answer and why it was asked (`scope` / `rate`)
- fs.openDefault (with its root-relative path and whether the OS open succeeded)
- fs.reveal (with its root-relative path and whether the file manager reveal succeeded)
- fs.readPreview (with its root-relative path and classified `kind`)
- execute after agent.registerTool (including tools discovered from a plugin's
  MCP servers)
- net.fetch
- shell.openExternal
- clipboard.read/write (may be sampled)
- clipboard.getHistory (with the returned entry count)
- bus.publish / bus.subscribe / bus.unsubscribe (with the topic and fan-out size)
- browser.navigate / evaluate / cdp / openExternal
- service start / stop / restart
- models.list (returned row count)
- session.getLlmContext (session id, message count, truncated flag — never transcript text)
- agent.complete (model key, sizes, usage — never prompt or completion text)
- provider.oauth (plugin id, declared provider id, operation, result/error code — never credential contents)

Log fields:
- pluginId
- api
- ts
- sessionId?
- ok / errorCode
- status / retryAfter (`net.fetch`: the upstream status of a completed call, and
  for a failed one the `Retry-After` it stated — never the header set or body)

## 8. Versioning strategy

- The API surface is managed by `apiVersion`
- MVP `apiVersion = 1`
- A deprecated API is retained for at least one major version cycle


## 9. Implementation status

The desktop plugin runtime now implements the MVP host API surface used by local and marketplace plugins:

- `app.*`, `plugin.*`, `commands.*`, `ui.*`, `workspace.*`
- `fs.readText` / `fs.stat` / `fs.readRange` / `fs.readPreview` / `fs.openDefault` / `fs.reveal` /
  `fs.writeText` / `fs.glob` / `fs.list` / `fs.remove` / `fs.requestDirectory`,
  bounded by `manifest.fs` (ADR 0088)
- `agent.registerTool` / `unregisterTool` / `agent.complete`
- `speech.registerAdapter` / `unregisterAdapter` (`speech.adapter.register`)
- `models.list`, `session.getLlmContext`
- `onProviderOAuth` and `pi.providers.oauth.prompt` / `notify` (`provider.oauth`)
- `clipboard.*`, `shell.openExternal`, `net.fetch`
- `browser.*` (guest CDP; `browser.cdp`)
- `services.register` / `unregister`, `bus.publish` / `subscribe`, `events.on` / `off`
- `keyboard.registerGlobalShortcut` / `unregisterGlobalShortcut` / `listGlobalShortcuts`
  (`keyboard.globalShortcut`; the host owns Electron `globalShortcut`)
- `net.websocket.connect` / `send` / `close` (`net.websocket`; host-owned
  sockets, allowlist-confined, bounded, released with the plugin)
- `net.tcp.connect` / `send` / `close` (`net.tcp`; host-owned sockets, literal
  endpoint allowlist, bounded, released with the plugin), where `credentialRef`
  makes the host perform the IMAP login for an `imap` slot
- `pi.credentials.list` / `requestAdd` / `requestRemove`, `pi.notify.center`,
  `pi.inbound.getReceivers`, `inbound:webhook`, `schedule:fire` and `pi.tasks.*`;
  plugin tasks are capped at `accept-edits` and cannot request `auto` until
  action-based approval exists
- `credentialRef` for fetch and WebSocket, and for TCP with an `imap` slot

`pi.audio.*` is present in the plugin host process and callable: all ten
methods are gated by `audio.capture.background` / `audio.playback.background`,
and this branch ships no device backend, so an authorized call is answered with
a coded `UNSUPPORTED` refusal under the method's own audit entry
(`audio.<method>`, `ok: false`); `onInputFrame` / `offInputFrame` throw the same
code synchronously because they cannot reject. No device is opened.

Native plugin notifications use the Electron main-process notification surface;
they do not create durable rows in the task notification inbox and do not
activate a session on click.

Declarative contributions have no `pi.*` counterpart on purpose: skills, themes,
and MCP servers are read from the manifest by the host, so a plugin cannot add
one at runtime.

All high-risk entry points assert declared+granted permissions and emit audit log lines.
Plugin panels no longer receive the full `pi` object; they use `window.pluginBridge.invoke`.

Renderer ES modules may import `react/jsx-runtime` or
`react/jsx-dev-runtime` for automatic JSX. The host import map exposes both of
its runtimes alongside `react`, `react-dom`, and `react-dom/client`, before
evaluating plugin entries. This keeps compiled JSX, hooks and context on the
host React instance in production and development builds.

## 10. Session cache keep-warm

`pi.session.keepWarm({ sessionId })` asks the host to refresh one idle session's
provider prompt cache without joining the conversation (ADR 0339). It requires
the `session.keepWarm` permission, which is granted at install: it is the one
plugin API that spends the user's money on something the conversation never
shows.

The host is authoritative. The answer is one of:

- `{ status: "warmed", usage, cacheReadRatio }` — a real request went out and
  the provider reported its usage;
- `{ status: "skipped", reason }` — nothing was sent and nothing was spent.
  The reasons are listed in `docs/plugin-plan/host-api/session.keepWarm/`;
- `{ status: "failed", reason: "provider_error" | "aborted" }`.

A plugin may poll it as often as its own schedule needs; the host neither
retries nor queues, and a real turn aborts a request in flight. The spend is
recorded in `keep_warm_usage` and counted into the usage history, never into a
turn.

Keep-warm replays the latest successfully settled context from a compressed,
in-process snapshot, including its original message order and learned-memory
sections. Idle runtime reclamation and later learned-memory writes do not by
themselves stop warming. A new real prompt invalidates the snapshot until it
finishes successfully. Model, thinking, mode, provider, tools, skills and
instruction configuration changes still refuse warming. Snapshots expire with
the provider cache lifetime, are released on session disposal, and never survive
an app/sidecar restart or create persisted conversation copies.

## 11. Embeddings (requires `embeddings.run`)

`pi.embeddings.embed` turns text into vectors with one of the user's own
embedding models (ADR plugin-embeddings). The permission is **high risk**: the
text leaves the machine and spends the user's provider quota, which is what the
install review states.

```ts
pi.embeddings.embed(input: {
  modelKey: string     // `${providerId}/${modelId}` of a ready model whose kind is "embedding"
  texts: string[]      // 1..=64 entries; each at most 8 KiB; 256 KiB in total
  dimensions?: number  // optional, passed through to endpoints that support it
}): Promise<{
  vectors: number[][]              // one vector per text, in the same order
  modelKey: string
  dims: number                     // length of every returned vector
  usage?: { inputTokens?: number }
}>
```

- The host makes the request; the plugin never receives a provider credential,
  and no key appears in a returned value, an error message, or a log line.
- Only an OpenAI-compatible provider serves it: `POST <baseUrl>/embeddings` with
  `{ model, input, encoding_format: "float", dimensions? }`. A vendor-account
  OAuth provider or a native adapter (Anthropic, Gemini, Codex) answers
  `UNSUPPORTED_PROVIDER`.
- Every bound is checked before the provider is called. The per-plugin pace is
  120 calls a minute and the timeout is 60 seconds.
- The audit row records the model key, the text count, the character count, the
  vector width and the token usage — never the text and never a vector.

Error codes:

| Code | Meaning |
| --- | --- |
| `INVALID_ARGUMENT` | The request is malformed or exceeds a bound. |
| `MODEL_NOT_FOUND` | No ready model answers this `modelKey`. |
| `MODEL_NOT_EMBEDDING` | The model is not marked as an embedding model. |
| `UNSUPPORTED_PROVIDER` | The provider cannot serve embeddings (OAuth, native adapter). |
| `PROVIDER_UNAUTHORIZED` | The provider rejected the stored credential. |
| `PROVIDER_RATE_LIMITED` | The provider is rate limiting this account. |
| `NETWORK_ERROR` | The provider could not be reached, or its answer was unusable. |
| `RATE_LIMITED` | The plugin exceeded its own per-minute pace. |
| `TIMEOUT` | The request exceeded the 60-second budget. |
