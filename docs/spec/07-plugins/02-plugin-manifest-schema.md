# 02. Plugin Manifest Schema

## Appearance extensions

`contributes.themes[].variables` declares typed custom properties that the same
plugin may change at runtime. A declaration has a safe custom-property name and
exactly one type: `length` (`unit: "px"`, numeric `min`, `max`, and `default`),
`number` (finite default and optional range), `color` (hex default), or `select`
(fixed safe `values` and default). Host-reserved prefixes are refused. Values
are not CSS fragments.

`contributes.scenicThemes` declares a data-only host-rendered Settings entry:
a stable `id`, localized label and description, `palette` icon token, localized
keywords, and one to twelve ordered cards. Every card names a same-plugin
theme, localized name/description, and a relative image asset declared by that
theme. It requires both `ui.settings` and `ui.theme`. Plugins provide neither
Settings HTML nor CSS or JavaScript: the host renders the Extensions entry,
cards, range control, and Apply action in its normal React tree.

## 1. Purpose

Freeze the plugin manifest fields to guarantee:

- The host can validate
- Developers can depend on it
- Future versions can migrate

Schema Version: `1`

## 2. Root object

```ts
type PluginManifestV1 = {
 schemaVersion: 1;
 id: string; // ^[a-z0-9]+(\.[a-z0-9_-]+)+$
 name: string;
 version: string; // semver
 description?: string;
 author?: string | { name: string; url?: string; email?: string };
 homepage?: string;
 /**
  * Display strings per locale, shown in place of `name`/`description` when the
  * shell's language matches one of the declared locales (see §3.1). The flat
  * fields stay the author's own language and remain the fallback.
  */
 i18n?: {
   [locale: string]: {
     name?: string;
     description?: string;
     safetyNotes?: string;
   };
 };
 repository?: string;
 icon?: string; // relative path
 main?: string; // plugin runtime entry
 renderer?: string; // module the host evaluates to mount UI slots (§3.2)
 rendererActions?: string[]; // actions a renderer component may dispatch, at most 16
 rendererCallMethods?: string[]; // onRendererCall methods plugin.call may reach, at most 32
 ui?: PluginUiConfig;
 contributes?: PluginContributes;
 permissions?: PluginPermission[];
 fs?: PluginFsPolicy; // which paths each file permission may touch (§5.2)
 net?: { domains?: string[] }; // egress allowlist (§5.3)
 engines?: {
 minihAgent?: string; // semver range
 piDesktop?: string; // upstream PI-Desktop alias; normalized into minihAgent by validateManifest
 };
 entrypoints?: {
 onInstall?: string;
 onLoad?: string;
 onEnable?: string;
 onDisable?: string;
 onUnload?: string;
 onUninstall?: string;
 };
 activationEvents?: string[]; // e.g. onCommand:xxx / onStartup
 /**
  * First-registration default for bundled plugins. Omitted means enabled.
  * Marketplace and development installs still enable after the user grants
  * permissions.
  */
 enabledByDefault?: boolean;
};
```

## 3. UI config

```ts
type PluginUiConfig = {
 panel?: string; // html entry
 width?: number;
 height?: number;
 resizable?: boolean;
 title?: string | {
   en: string;
   "zh-CN": string;
 }; // localized native panel identity; both locales are required for an object
};
```

### 3.1 Localized labels (`i18n`)

`name`, `description`, and `safetyNotes` are display text, so a plugin may
declare them per locale in a top-level `i18n` block. The Extensions page, the
plugin launcher, and the marketplace (which reads the same block from a catalog
entry) show the entry matching the **app language** rather than the author's own
language:

```json
{
  "name": "小清新待办",
  "description": "作者原话",
  "i18n": {
    "en": { "name": "Todo List", "description": "A calm todo list" },
    "zh-CN": { "name": "小清新待办", "description": "轻盈的待办清单", "safetyNotes": "只写自己的数据" }
  }
}
```

Rules:

1. `en` and `zh-CN` are the contract locales. Every Chinese shell locale
   (`zh`, `zh-CN`, `zh-Hans`, `zh-SG`) reads `zh-CN`; every other locale reads
   `en`. A plugin is not required to translate itself into the other shipped
   shell locales, so `zh-TW` reads English rather than half a `zh-CN` guess
   (ADR 0182).
2. Both locales and all three fields are required by the plugin repository's
   validator, but the host is permissive: a missing locale, a missing field, or
   an empty string falls back per field to the other contract locale, and from
   there to the author's flat `name` / `description`.
3. Resolution happens in the host, against the language the desktop shell
   pushes down (`settings.language`, or the OS locale while it is `auto`). The
   stored row keeps the author's strings, so a language change only changes what
   is read and never rewrites the registry.
4. The block is display metadata. A malformed one (not an object of locale →
   object) fails manifest validation; unknown locales and unknown fields inside
   an entry are ignored.
5. The block is identity only (`name`, `description`, `safetyNotes`). Plugin-owned
   copy — panels, views, widgets, toasts, runtime command titles — is not
   translated here. The host publishes the active language
   (`pi.app.getLocale`, `appearance:changed`); the plugin localizes itself
   (ADR 0280).
6. The exception is a generated `contributes.settings` row: its `title`,
   `description`, and `enum[].label` accept the same `{ en, "zh-CN" }` map, which
   the host resolves to the app language before the sheet renders (ADR 0340). A
   plain string is the author's own language and is shown as written, so every
   manifest written before this rule keeps rendering identically.

### 3.2 Renderer module (`renderer`)

`renderer` names an ES module inside the package that the host evaluates in its
own window to mount UI slot components:

- `composerControl` — additive controls in the composer toolbar
- `composerTrigger` — the item list behind one of the composer's trigger
  symbols `@`, `#` or `/` (data, not a component: the host draws the list).
  The host's own group for that symbol always lists first — for `#` the session
  targets (D673) — and the plugin's rows follow under its name, exactly as they
  already do for `@` files (see `04-ux/08-component-spec.md` §11.8)
- `userAction` / `assistantAction` — additive items on a message's action bar
- `entryExtra` — an additive block below an assistant reply
- `toolCard` — the card for calls of one of the plugin's own Agent tools
- `blockRenderer` — the renderer for a fenced block tagged `<pluginId>:<lang>`

`pi.slots.register` returns a disposer, and every registration is withdrawn when
the plugin unloads. A self-drawn dialog is not a slot: the plugin opens a layer
with `pi.ui.openLayer` and draws into it (`docs/plugin-plan/ui/`).

The module runs in the host's own realm, so this is a contract and not a sandbox
boundary; the two whitelists are what keeps a component inside its own plugin.
`rendererActions` lists the actions a component may dispatch, capped at 16, from
the fixed vocabulary `plugin.call`, `composer.insertText`, `composer.readDraft`,
`composer.replaceDraft`, `attachments.add`, `attachments.list`,
`attachments.remove` — a word outside it is refused as `PLUGIN_ACTION_UNKNOWN`,
and a word the manifest does not list as `PLUGIN_ACTION_UNDECLARED`.
`rendererCallMethods` lists the method names the plugin's `onRendererCall`
answers for `plugin.call`, capped at 32; the host adds the calling plugin's id,
so a component only ever reaches its own plugin.

```json
{
  "permissions": ["renderer.extension"],
  "renderer": "renderer/index.mjs",
  "rendererActions": ["plugin.call", "composer.insertText"],
  "rendererCallMethods": ["openWorkspace"]
}
```

Slot names, props and the caps are in `packages/plugin-sdk/src/renderer.ts`
(`PLUGIN_RENDERER_SLOTS`, `PLUGIN_RENDERER_ACTIONS`, `PLUGIN_SLOT_POSITIONS`),
and a worked example is `examples/plugins/ui-slots-lab`.

## 4. contributes

```ts
type PluginContributes = {
 commands?: PluginCommandContrib[];
 agentTools?: PluginAgentToolContrib[];
 skills?: Array<string | PluginSkillContrib>; // relative paths, or metadata overrides
 agentExtensions?: string[]; // ExtensionAPI modules run in the agent sidecar; needs `agent.extension` (spec 16)
providers?: PluginProviderContrib[]; // Host-owned provider rows; needs `provider.register`; OAuth also needs `provider.oauth` (spec 13)
 settings?: PluginSettingContrib[];
 themes?: PluginThemeContrib[];
 scenicThemes?: PluginScenicThemesContrib;
 windowAppearance?: PluginWindowAppearanceContrib; // native window background and Windows corner request; needs `ui.window.appearance`
 composerTransforms?: PluginComposerTransformContrib[]; // explicit Composer text actions; needs `composer.transform`
 mcpServers?: PluginMcpServerContrib[];
  services?: PluginServiceContrib[];
  bus?: PluginBusContrib;
  views?: PluginViewContrib[];
  sessionSources?: PluginSessionSourceContrib[];
  globalShortcuts?: PluginGlobalShortcutContrib[]; // needs `keyboard.globalShortcut`
  /** Credential slots the user fills in Settings; needs `credentials.use` (§5.5). */
  credentials?: PluginCredentialContrib[];
  /** Host-owned inbound receivers; needs `inbound.webhook` (§5.5). */
  webhooks?: PluginWebhookContrib[];
  /** Plugin-owned timers; needs `scheduler` (§5.5). */
  schedules?: PluginScheduleContrib[];
};

type PluginCommandContrib = {
 id: string; // plugin-local or fully-qualified
 title: string;
 keywords?: string[];
 category?: string;
 icon?: string;
 requires?: PluginPermission[]; // extra per-command perms
};

type PluginAgentToolContrib = {
 name: string; // tool name exposed to agent
 description: string;
 risk: "low" | "medium" | "high";
 schema: Record<string, unknown>; // JSON schema object
 timeoutMs?: number;
 permissions?: PluginPermission[];
};

type PluginComposerTransformContrib = {
 id: string; // plugin-local; [A-Za-z][A-Za-z0-9_-]{0,63}
 title: string | { en: string; "zh-CN": string };
 undoTitle?: string | { en: string; "zh-CN": string };
};

type PluginSettingContrib = {
 key: string;
 /** Author language, or a locale map the host resolves (ADR 0340). */
 title: string | { en: string; "zh-CN": string };
 /** Same rule as `title`. */
 description?: string | { en: string; "zh-CN": string };
 type: "string" | "number" | "boolean" | "select" | "json" | "shortcut";
 default?: unknown;
 enum?: Array<{
   label: string | { en: string; "zh-CN": string };
   value: string | number | boolean;
 }>;
 /** Required for shortcut settings; invokes a declared plugin command. */
 command?: string;
 /** Fixed to plugin for now; global shortcut registration is not supported. */
 scope?: "plugin";
 secret?: boolean;
};

type PluginViewContrib = {
 id: string; // ^[a-zA-Z][a-zA-Z0-9_-]{0,63}$, unique within the plugin
 title: string | { en: string; "zh-CN": string };
 icon?: string; // token from the host icon set; unknown tokens draw a letter tile
 entry: string; // relative path to the view's HTML entry
  order?: number; // ascending sort key in the plugin-views menu group, default 0
  /**
   * Where the host offers this view. `panel` (default) is a launcher row and tab
   * in the right work panel; `sidebar` is an entry near the top of the left
   * sidebar that opens the same isolated page in the main content area, with no
   * chat session behind it. An unknown value is invalid, not a silent `panel`.
   */
  placement?: "panel" | "sidebar";
};

type PluginSessionSourceContrib = {
  id: string; // ^[a-zA-Z][a-zA-Z0-9._-]{0,63}$, unique within the plugin
  label?: string | { en: string; "zh-CN": string };
};

/** One system-wide accelerator a plugin declares (`keyboard.globalShortcut`). */
type PluginGlobalShortcutContrib = {
 id: string; // ^[a-zA-Z][a-zA-Z0-9._-]{0,63}$, unique within the plugin
 command: string; // must be declared in contributes.commands
 default?: string; // accelerator the host registers after load; omitted means `pi.keyboard` registers it later
};

type PluginThemeContrib = {
 id: string; // ^[a-zA-Z][a-zA-Z0-9_-]{0,63}$
 label: string;
 path: string; // relative `.css` file
 base?: "light" | "dark"; // palette the overrides layer on, default `dark`
 assets?: string[]; // package-relative or absolute png/jpg/jpeg/webp/avif/svg/woff2, 4 MB summed;
                    // relative paths resolve inside plugin root; traversal/node_modules are rejected;
                    // each matching `url()` is rewritten to `plugin-asset://`
};

type PluginScenicThemesContrib = {
 id: string;
 label: { en: string; "zh-CN": string };
 description: { en: string; "zh-CN": string };
 keywords?: Array<{ en: string; "zh-CN": string }>;
 icon: "palette";
 themes: Array<{
   themeId: string;
   label: { en: string; "zh-CN": string };
   description: { en: string; "zh-CN": string };
   previewAsset: string;
 }>;
};

type PluginWindowAppearanceContrib = {
 backgroundColor?: { light?: string; dark?: string }; // #rrggbb | #rrggbbaa
 cornerRadius?: number; // integer 0..24 DIP, Windows main window only; default 12
};

`cornerRadius` belongs to the contributing plugin and applies while any of its
declared themes is selected. It does not change macOS/Linux native corners.
Removing the theme or its `ui.window.appearance` grant restores the Windows
main-window default of 12 DIP (`--radius-md`). Invalid or fractional values
reject the manifest. On Windows build 22000 and later, 0 requests square
corners and every positive value requests the same native DWM rounded
preference; Windows chooses the exact radius. Earlier Windows builds retain the
requested DIP radius. On Windows 11, an 8-digit background is composited over
the resolved built-in theme color so the top-level window remains opaque.

type PluginSkillContrib = {
 id?: string; // defaults to the file name without its extension
 path: string; // relative path to the skill document
 name?: string; // overrides the front-matter `name`
 description?: string; // overrides the front-matter `description`
};

type PluginMcpServerContrib = {
 id: string; // ^[a-zA-Z][a-zA-Z0-9_-]{0,63}$
 label?: string;
 transport: "stdio" | "http";
 // stdio only
 command?: string; // bare PATH name, or plugin-relative executable
 args?: string[];
 env?: Record<string, string | { setting: string }>;
 // remote HTTP transport
 url?: string; // absolute http(s) endpoint; HTTP may target a trusted LAN host
 headers?: Record<string, string | { setting: string }>;
};

type PluginServiceContrib = {
 id: string; // ^[a-zA-Z][a-zA-Z0-9_-]{0,63}$
 label?: string;
 autoRestart?: boolean; // default true
};

type PluginBusContrib = {
 publish?: string[]; // concrete topics, e.g. `build.done`
 subscribe?: string[]; // patterns, e.g. `build.*` / `build.**`
};

type PluginProviderContrib = {
 id: string; // ^[a-zA-Z][a-zA-Z0-9_-]{0,63}$, unique within the plugin
 name: string; // display name in the native provider list
 category?: string | { en: string; "zh-CN": string }; // Add Service group; defaults to plugin name
 vendorKey?: string; // models.dev vendor key, default `custom`
 baseUrl?: string; // absolute http(s) URL
 apiStyle?: PluginProviderApiStyle; // wire style, default `chat_completions`
 authKind?: "api_key" | "none" | "oauth"; // default `api_key`
 oauth?: { loginLabel?: string; isSubscription?: boolean }; // only with `authKind: "oauth"`
 models: PluginProviderModelContrib[]; // 1..64 entries
};

type PluginProviderApiStyle =
 | "chat_completions"
 | "opencode_go"
 | "responses"
 | "anthropic_messages"
 | "google_generative_ai"
 | "openai_codex_responses"
 | "pi_messages";

type PluginProviderModelContrib = {
 id: string; // 1..256 characters, unique within the provider
 name?: string; // display label for the model binding
 contextWindow?: number;
 maxTokens?: number;
 supportsImages?: boolean;
 /** Canonical thinking levels offered by this model, in declaration order. */
 thinkingLevels?: string[];
 /** New sessions use this level when it is present in `thinkingLevels`. */
 defaultThinkingLevel?: string;
};
```
To materialize these fields, the Host trims entries, drops unknown canonical
names, removes duplicates, and preserves the remaining declaration order. An
absent or unusable list becomes an empty binding. `defaultThinkingLevel` is kept
only when it names a normalized level in that model's list; otherwise it is
dropped and normal binding normalization selects the first available level.
Manifest validation rejects a non-array `thinkingLevels`, any non-string entry, or
an explicitly non-string `defaultThinkingLevel`; unknown string names are
accepted and dropped during normalization.

## 5. permissions enum

```ts
type PluginPermission =
 | "ui.panel"
 | "ui.view"
 | "ui.theme"
 | "ui.window.appearance"
 | "clipboard.read"
 | "clipboard.write"
 | "notify"
 | "fs.read"
 | "fs.write"
 | "fs.delete"
 | "agent.tool.register"
 | "agent.prompt.inject"
 | "agent.complete"
 | "composer.transform"
 | "renderer.extension"
 | "provider.register"
 | "provider.oauth"
 | "net.fetch"
 | "net.anyHost"
 | "shell.openExternal"
 | "mcp.server.local"
 | "mcp.server.remote"
 | "background.service"
 | "bus.publish"
 | "bus.subscribe"
 | "browser.cdp"
 | "desktop.control"
 | "ui.microphone"
 | "project.create"
 | "session.import"
 | "session.read.own"
 | "session.update.own"
 | "session.delete.own"
 | "usage.read"
 | "session.keepWarm"
 | "memory.read"
 | "conversation.read"
 | "embeddings.run"
 | "audio.capture.background"
 | "audio.playback.background"
 | "speech.adapter.register"
 | "keyboard.globalShortcut"
 | "net.websocket"
 // Host capabilities (phase 2B): net.tcp, inbound.webhook, notify.center
 // and scheduler are implemented; see 03-plugin-api.md for the rest.
 | "credentials.use"
 | "net.tcp"
 | "inbound.webhook"
 // Drafting writes into the host's list and never sends. Sending is its own
 // grant, and `contributes.credentials[].userSend` answers to it.
 | "mail.draft"
 | "mail.send"
 | "notify.center"
 | "scheduler"
 | "tasks.read"
 | "tasks.manage";
```

Unknown permission = validation failure.

`fs.read.workspace`, `fs.write.workspace` and `fs.delete.workspace` are the
pre-scope names. They still validate, and the host rewrites them on load to the
minimum safe equivalent (§5.2); new manifests must not use them.

## 5.2 fs — which paths a file permission may touch

```ts
type PluginFsPolicy = {
 read?: PluginFsRule;
 write?: PluginFsRule;
 delete?: PluginFsRule;
};

type PluginFsRule = {
 root?: "workspace" | "userSelected"; // default `workspace`
 scope?: string[]; // globs relative to the root
 own?: boolean; // delete only: paths this plugin wrote
};
```

A permission answers "may this plugin touch files"; this answers "which files".
Globs use `*` for one segment and `**` across separators, matched
case-insensitively against the root-relative path.

```json
{
 "permissions": ["fs.read", "fs.write", "fs.delete"],
 "fs": {
 "read": { "root": "workspace", "scope": ["**/*"] },
 "write": { "root": "workspace", "scope": ["docs/**", "*.md"] },
 "delete": { "own": true, "scope": ["dist/**"] }
 }
}
```

- An absent `fs` block, an absent mode, or an empty `scope` is valid and means
  **no standing reach**: every access falls to a runtime confirmation, so saying
  nothing grants nothing
- `root: "userSelected"` needs no scope — the directory the user picks through
  `pi.fs.requestDirectory()` is the grant, it lives in memory only, and it dies
  with the plugin process
- `own` is accepted on `delete` only

## 5.3 net — egress allowlist

```ts
type PluginNetDomains = string[]; // "api.example.com" or "*.example.com"
```

Every host-owned outbound path — the panel session, `pi.net.fetch`, and remote
HTTP MCP endpoints — is confined to these hostnames. An omitted, empty, or
malformed list means no egress at all, whatever `net.fetch` says. Entries are
bare hostnames: no scheme, no port, no path, and no bare `*`. A leading `*.`
covers the domain and its subdomains.

`pi.net.websocket` answers to the same list (`net.websocket`,
[03-plugin-api.md](03-plugin-api.md) §3). The permission is implemented: a
connect is confined to `manifest.net.domains`, and a host that is not declared
is refused before the transport is asked to open anything.

### 5.3.1 net.anyHost — the escape hatch

`"net.anyHost"` lifts the allowlist for a plugin whose endpoints the user types
in (a self-hosted server, a personal domain no manifest written ahead of time
can name). With the grant, every egress path above admits any host over
http(s)/ws(s) — except cloud metadata endpoints (`169.254.169.254` and peers),
which the grant never reaches: their answers are instance credentials. A host
declared in `net.domains` keeps today's behavior, so existing manifests are
unaffected; a plugin without the grant sees no change either. The grant is
an install-time permission like any other: the user sees it in the review
dialog and nothing prompts at request time.

### 5.3.2 net.tcp — literal raw endpoints (phase 2B)

```ts
type PluginTcpEndpoint = {
  host: string   // bare hostname, no wildcard
  port: number   // 1..65535, literal
  tls: boolean   // required: the host neither upgrades nor downgrades
};
// manifest.net = { domains?: PluginNetDomain[]; tcp?: PluginTcpEndpoint[] }
```

A permission cannot bound "connect somewhere on the network" and a hostname
allowlist does not describe a database or a mail server, so `net.tcp` is a
second literal list next to `net.domains`. It answers to the `net.tcp`
permission the way `net.domains` answers to `net.fetch`: the permission is the
switch, the list is the range, and **an absent or empty list means no raw
socket at all**.

- `host` is a bare hostname (`db.example.com`, `192.168.1.10`): no scheme, no
  port suffix, no path, no `*`, and no port range. A wildcard fails validation
  because an endpoint the author cannot name in advance is not an endpoint a
  reviewer can approve
- `port` is an integer from 1 to 65535, and `tls` is required; a duplicate
  `host:port` fails validation
- **The list has no size limit; the host admits at most four open connections
  per plugin.** The four bounds the host's descriptors and buffers, which is the
  resource that actually runs out, so an author with ten servers declares ten
  rather than falling back to Node's own `net` module
- `net.anyHost` does not cover raw sockets (unless the grant is extended to
  them): the answer for a host the user types in is a manifest update, not a
  blanket grant
- `mail.send` may use the same entries. There `tls: true` means implicit TLS and
  `tls: false` means **STARTTLS is required**: the upgrade is negotiated before
  any credential, the capabilities are re-read over TLS, and a server that does
  not offer it fails the send. A declared endpoint is therefore never used in the
  clear, even though `net.tcp.connect` would accept the same `tls: false` entry
  as a transparent plaintext stream.
- See [03-plugin-api.md](03-plugin-api.md) §3 for the connection contract and
  [04-plugin-security.md](04-plugin-security.md) §8.3 for the enforcement

## 5.1 Bus topic grammar

Topics are dot-separated segments matching `[a-zA-Z0-9][a-zA-Z0-9_-]*`, at most
8 segments and 128 characters. `contributes.bus.publish` lists concrete topics;
`contributes.bus.subscribe` lists patterns where `*` matches exactly one segment
and `**` matches one or more trailing segments (final segment only).

```json
{
 "bus": {
 "publish": ["build.done"],
 "subscribe": ["build.*", "deploy.**"]
 }
}
```

## 5.4 providers — provider rows the plugin declares

`contributes.providers` declares provider rows that the Host materializes in
the native provider list, owned by the plugin ([ADR 0259](../../adr/0259-plugin-declared-providers.md)). There is no per-plugin provider-count cap; the existing 50 MiB plugin package limit remains the outer size bound:

- the declaration `id` matches `[a-zA-Z][a-zA-Z0-9_-]{0,63}` and is unique
  within the plugin; the row id is `plugin:<pluginId>:<declaredId>`
- `name` is required and is what Settings shows
- `category` is optional Add Service group metadata. It accepts a non-empty
  plain string or both localized labels (`en` and `zh-CN`); each label is at
  most 128 characters. When omitted, the plugin name is the group label.
- `description` is an optional short introduction shown in an Add Service
  tooltip on hover or keyboard focus. It accepts a non-empty string or both
  localized labels (`en` and `zh-CN`), each at most 280 characters.
- `baseUrl` is optional, but must be an absolute `http(s)` URL
- `apiStyle` is optional and defaults to `chat_completions`; the accepted values
  are the provider-config styles except `auto`
- `authKind` is optional: `api_key` (default), `none`, or `oauth`
- OAuth providers require `baseUrl`, the `provider.oauth` permission, and an
  `onProviderOAuth` module export. Optional `oauth.loginLabel` is a
  non-empty string of at most 128 characters; `oauth.isSubscription` is a
  boolean. The host stores one encrypted credential per provider contribution.
- `models` accepts up to 64 entries with unique ids of 1..256 characters. An
  empty list is valid only for an API-key provider with `baseUrl`; after the
  user saves a key, the Host discovers and caches that endpoint's models and
  exposes the cached models for the plugin-owned row.

`thinkingLevels` is optional. The Host trims entries, drops unknown canonical
names, removes duplicates, and preserves the remaining declaration order. An
absent or unusable list becomes an empty binding. `defaultThinkingLevel` is kept
only when it names a normalized level in that model's list; otherwise it is
dropped and normal binding normalization selects the first available level.

A non-empty `contributes.providers` needs the high-risk `provider.register`
permission ([13-plugin-permissions-matrix.md](13-plugin-permissions-matrix.md)).
The declaration is re-read on every plugin load and is authoritative for its own
fields; disabling the plugin keeps the rows and turns them off, while dropping a
declaration or uninstalling the plugin deletes the row with its stored
credentials.

An API-key provider with a `baseUrl` appears in the Host's **Add Service**
chooser while its plugin is loaded with `provider.register` and the provider has
no saved key. Entries are grouped by `category`, or by plugin name when it is
omitted. Selecting an entry opens the Host-owned key form and saves through the
existing provider secret path. Once configured, the provider stays in the
provider list and is omitted from Add Service so the same row is not offered as
a second add action. OAuth and no-auth contributions do not appear in this
chooser. Existing plugin-owned row reconciliation and credential retention are
unchanged; category is display metadata only and does not grant a capability.

OAuth contributions use the host-owned vendor-account UI. `onProviderOAuth`
handles `login` and `refresh`; `pi.providers.oauth.prompt` and `.notify` provide
host-rendered interaction. The callback can read only the credential for its
own provider contribution and only when `provider.oauth` is granted. Its model
requests receive the access token through the ordinary Host auth resolver; the
refresh token never enters the renderer or Agent Runtime. Egress still requires
`net.fetch` and the declared network domains when the callback uses the Host
network API. Plugin entry code is not an OS sandbox and can use raw Node APIs;
grant the permission only to code you trust. See
[03-plugin-api.md](03-plugin-api.md) and
[13-plugin-permissions-matrix.md](13-plugin-permissions-matrix.md).

## 5.5 Host-capability fields — credentials, webhooks, schedules, tasks

Four fields describe a resource the host holds on the plugin's behalf. All four
are validated at install, all four fail closed when absent, and each requires
its permission ([ADR plugin-host-capabilities](../../adr/plugin-host-capabilities.md)).
`contributes.webhooks` has host behavior and `contributes.schedules` drives
host-owned timers; the implementation status of the other declarations is
recorded in [03-plugin-api.md](03-plugin-api.md).

```ts
type PluginCredentialContrib = {
  id: string;                                   // [a-zA-Z][a-zA-Z0-9_-]{0,63}
  title: string | { en: string; "zh-CN": string };
  kind: "basic" | "bearer" | "header" | "oauth2" | "imap";
  fields: Array<{
    key: string;                                // same grammar as id
    label: string | { en: string; "zh-CN": string };
    secret?: boolean;                           // never returned to the plugin
    /** Input control; defaults from `secret` (password) else text. */
    type?: "text" | "password" | "select";
    /** `type: "select"` only; a secret field may not be a select. */
    options?: Array<{ value: string; label: string | { en: string; "zh-CN": string } }>;
  }>;
  /** Hosts the slot may be injected into; absent means injected nowhere. */
  scope?: { domains: PluginNetDomain[] };
  /**
   * The slot holds up to `max` (1..5) separate instances. Absent keeps the
   * single-value slot: same storage key, same `credentials.list` answer.
   */
  multiple?: { max: number };
  /** Non-secret field whose value names an instance (an address, a login). */
  labelField?: string;
};

type PluginWebhookContrib = {
  id: string;
  title: string | { en: string; "zh-CN": string };
  maxBodyBytes?: number;                        // 1..262144, default the cap
  ratePerMinute?: number;                       // 1..120, default the cap
};

type PluginScheduleContrib = {
  id: string;
  title: string | { en: string; "zh-CN": string };
  every?: string;                               // "<n><s|m|h|d>", at least one minute
  cron?: string;                                // five fields, no seconds
  runWhen?: "always" | "idle";                  // default "always"
};

type PluginTasksContrib = {
  manage?: {
    /** Ceiling for a task this plugin creates; omitted means accept-edits. */
    maxPermission?: "ask" | "accept-edits" | "auto";
    /** Open tasks this plugin may hold at once; omitted means 10, clamped to 50. */
    maxOpenTasks?: number;
    /** Tasks this plugin may create per rolling hour; omitted means 20, clamped to 100. */
    maxCreatesPerHour?: number;
  };
};
// manifest.tasks
```

- A credential slot the Settings sheet cannot render is refused: `kind` and at
  least one `fields` entry are required, field keys are unique, and a `scope`
  with no domain is invalid. The value is user-entered, never declared here
- `multiple.max` is an integer from 1 to 5. `labelField` must name a declared
  field that is not `secret`: that value is what `credentials.list` reports for
  each instance, so a label read from a secret would publish the secret. A field
  whose `type` is `select` needs a non-empty `options` list with unique values,
  and may not be `secret`; `options` on any other control is refused
- A slot that declares `multiple` holds several accounts (§5.5.1). Every
  `credentialRef` then spells `"<slotId>#<instanceId>"`, and a reference without
  an instance is refused with `CREDENTIAL_INSTANCE_REQUIRED`
- `scope.domains` uses the same grammar as `net.domains`, and an injection must
  also be inside `net.domains`, so a slot can only narrow egress, never widen it
- A webhook may lower `maxBodyBytes` (256 KiB) and `ratePerMinute` (120) and
  cannot raise either; the receiver defaults to loopback and the local network,
  and its token is host-generated, not a manifest field
- A schedule declares **exactly one** of `every` / `cron`. Declaring both would
  leave the host picking one while the author believes the other
- `tasks.manage.maxPermission` accepts only the three known modes. An unknown
  word is refused rather than read as `accept-edits`, and `auto` is never
  implied: the install review asks for it separately from the permission list
- `tasks.manage.maxOpenTasks` and `tasks.manage.maxCreatesPerHour` are positive
  integers. Omitted keeps the host default (10 open tasks, 20 per rolling hour);
  a declared number above the host ceiling (50 / 100) is clamped, not refused,
  and the install review shows the effective number rather than the wish
- The capability permissions (`credentials.use`, `inbound.webhook`,
  `scheduler`, `tasks.manage`) and raw TCP (`manifest.net.tcp`, §5.3.2) are the
  four switches that must be declared alongside the field that uses them

### 5.5.1 Multi-instance credential slots

A slot that declares `multiple` holds separate values — mailboxes, tenants, or
accounts — under one declaration. `max` is optional: omitting it means the
manifest sets no limit of its own and the host's ceiling applies, which is what
an account list wants. A declared `max` is an integer from 1 to 100 and keeps its
released meaning. The host holds at most **100** instances per slot and answers
`CREDENTIAL_LIMIT` at that count; `credentials.status` / `credentials.list`
report the manifest's own bound as `max` (absent when it declared none) and the
host ceiling as `limit`. The host issues every instance an
opaque id (`acc_` plus eight hex digits); a plugin names neither the id nor how
many instances exist, and learns both from `credentials.list`
([03-plugin-api.md](03-plugin-api.md) §3.x).

- Storage stays inside the encrypted secret store, so no database migration:
  one blob per instance under `plugin:<pluginId>:cred:<slotId>#<instanceId>`,
  and the instance list (id, label, non-secret field values, creation time) in
  the per-plugin credential index. `<slotId>` is a contribution id and can never
  contain `#`, so the separator is unambiguous.
- `labelField` names a non-secret field, and its value is the instance's label.
  That value — and only the non-secret fields — travels to the plugin:
  `credentials.list` reports `publicFields`, never a `secret` field. This is the
  single place a plugin reads something a user typed, and it exists because a
  plugin cannot address an account it cannot identify. Every secret field stays
  unreadable, exactly as for a single-value slot.
- A slot that turns an existing single value into instances keeps that value:
  the first read of the new shape copies the stored blob to the first instance
  and only then removes the original, so at every moment at least one copy
  exists. The migrated id is derived from the slot, so a retry after a partial
  failure finishes the same migration instead of adding a second instance.
- The reverse — a manifest that drops `multiple` — keeps the first instance's
  values as the slot's single value, removes the rest, and writes one audit row
  naming the ids it removed. Both directions are audited by id and never with a
  field value.
- A plugin may also ask the host to collect or drop an instance
  (`credentials.requestAdd` / `requestRemove`); the host's own form is what
  collects the values, never the plugin process
  ([04-plugin-security.md](04-plugin-security.md) §8.3).
- A manifest that adds a **non-secret** field later does not invalidate an
  account saved before it existed: the value is simply absent from
  `publicFields` and from what the host injects, and the user picks it on the next
  save. A **secret** field added later is different — nobody entered it, so the
  account reports `configured: false` and is refused instead of being injected
  half-filled. Saving still requires every declared field, so the first save after
  such an upgrade fills them all.
- Editing one account replaces **that** account: `credentials.set` with an
  `instanceId` keeps its id and creation time, refuses a label another instance
  of the same slot already uses, and announces the change like an add does. The
  Settings sheet edits through this path — removing and re-adding would mint a new
  id, and whatever the plugin stored for the account would be lost.
- **An empty secret on an edit keeps the saved one.** A stored secret never goes
  back to any surface, so the edit form shows an empty box for it, and the host
  reads that empty box as "keep" rather than "clear"; a value the user does type
  replaces it. Only declared `secret` fields and the proxy login are merged —
  every other value is authoritative in the submission, so the servers a save
  records are the ones the user just typed, and a saved password follows the
  account to a server the user names in the host's own form. A new account has
  nothing to keep and still requires every secret. The merge happens in the host,
  between the submission and validation: no stored value travels over IPC, none
  reaches the plugin, and `publicFields` still carries no secret
  ([ADR plugin-host-capabilities](../../adr/plugin-host-capabilities.md), "an edit keeps the secret it did not ask for").

### 5.5.2 A user-typed mail server (`userEndpoint`)

An `imap` slot may declare `userEndpoint: { protocols: ("imap" | "pop3")[] }`
(non-empty, no duplicates; any other kind is refused at install). It lets the
user name their own mail server for each account
([ADR plugin-host-capabilities](../../adr/plugin-host-capabilities.md) §5).

- The declaration reserves four **non-secret** field keys for the host:
  `server`, `port` (`1..65535`), `protocol` (one of the declared protocols) and
  `security` (`tls` | `starttls`). A slot that also declares a field with one of
  those keys is refused at install, so the plugin's own form cannot write them.
- They are stored inside the account's own blob, next to the address and the
  password, and the host logs in with that account's password at that endpoint
  and nowhere else. For such an account the manifest allowlist and the slot
  `scope` are replaced by the binding; `net.tcp.connect` may omit `endpoint`,
  and one it does supply must equal the stored host and port or the call is
  `PERMISSION_DENIED`. A connection without a `credentialRef` still needs
  `manifest.net.tcp` and can never reach a user-typed endpoint.
- A blank `server` means no custom server: the account keeps the preset path,
  and the other three values are dropped rather than stored.
- `credentials.list` reports the four values in `publicFields`.

## 6. activationEvents (optional)

Examples:

- `onStartup`
- `onCommand:demo.hello.say`
- `onAgentMode`
- `onWorkspaceOpen`

MVP may implement only:
- `onStartup`
- `onCommand:*`

## 7. Validation rules

1. `schemaVersion` must be `1`
2. `id` / `name` / `version` are required
3. Whether a manifest that declares `ui.panel` needs the `ui.panel` permission implicitly (auto-filled) or by explicit declaration is an **open question** (tracked in [08-meta/open-questions.md](../08-meta/open-questions.md))
4. If `agentTools` are present, `agent.tool.register` must be declared
5. Path fields must not use absolute paths or `..`
6. `main` / `ui.panel` / skills / `views[].entry` paths must exist
7. tool `name` allows only `[a-zA-Z][a-zA-Z0-9_]*`
8. Contribution ids (`themes`, `mcpServers`, `services`, `views`,
   `composerTransforms`) must match
   `[a-zA-Z][a-zA-Z0-9_-]{0,63}` and be unique within their own list;
   `sessionSources` uses the same rule with `.` additionally allowed
9. `themes[].path` must exist and end in `.css`; `themes[].base` may only be
   `light` or `dark`
10. `mcpServers[]` must set exactly one transport's fields: `stdio` requires
   `command` (bare PATH name or plugin-relative, never absolute) and rejects
   `url`/`headers`; `http` requires an absolute `http` or `https` `url` and
   rejects `command`/`args`/`env`. Non-loopback HTTP is unencrypted and must be
   declared in `net.domains`.
11. `bus.publish` entries must be concrete topics and `bus.subscribe` entries
   valid patterns (§5.1)
12. A contribution that needs a permission fails validation when the permission
   is missing: `themes` → `ui.theme`, `views` → `ui.view`, `providers` →
   `provider.register`, OAuth providers → `provider.oauth`, `composerTransforms` →
   `composer.transform`, stdio servers → `mcp.server.local`, remote servers →
   `mcp.server.remote`, `services` → `background.service`,
   `bus.publish` → `bus.publish`, `bus.subscribe` → `bus.subscribe`.
   `skills` is the exception — it predates the permission gate, so a manifest
   without `agent.prompt.inject` still validates and the runtime simply skips
   the skills
13. Settings keys are unique. `shortcut` settings require `command`, may only
    use the `plugin` scope, and are validated as modifier-plus-key or F-key
    bindings. Secrets are rejected until secure plugin-secret storage exists.
14. `fs.<mode>` requires the matching `fs.<mode>` permission — a scope nobody can
    use is an authoring slip, not a silent no-op. Scope entries must be relative
    (no absolute path, drive letter, or `..`), and `fs.write` / `fs.delete` must
    not use a whole-tree pattern (`**`, `**/*`, `*/**`, `./*`). `own` is accepted
    on `delete` only, and `root` only on `workspace` / `userSelected`
15. `net.domains` entries must be bare hostnames, optionally prefixed `*.`; a
    bare `*` is refused
17. `sessionSources` ids may also contain `.`; labels are optional, localized
    labels must provide both `en` and `zh-CN`, and duplicate ids are rejected
16. `views[].title` is required and, when localized, must carry both `en` and
    `zh-CN`. `views[].icon` is **not** validated against the token list: an
    unknown token degrades to a letter tile, so refusing one would break a
    plugin over a cosmetic detail. The packaging check warns about it instead
17. `views[].placement` may only be `panel` or `sidebar`; omitting it means
    `panel`, and any other value fails validation rather than quietly landing
    in the work panel.

18. `contributes.globalShortcuts` allows at most 8 entries and needs
   `keyboard.globalShortcut`. Each `id` matches
   `[a-zA-Z][a-zA-Z0-9._-]{0,63}` and is unique; `command` must be declared in
   `contributes.commands`; `default`, when present, uses the same
   modifier-plus-key / F-key grammar as `shortcut` settings

19. `renderer` must be a `.js` or `.mjs` file inside the package;
    `rendererActions` (at most 16) and `rendererCallMethods` (at most 32) are
    lists of non-empty names and require `renderer`. Declaring any of the three
    needs the `renderer.extension` permission (§3.2)

20. `contributes.credentials` needs `credentials.use`, `contributes.webhooks`
    needs `inbound.webhook`, `contributes.schedules` needs `scheduler`, and
    `manifest.tasks.manage` needs `tasks.manage`; `manifest.net.tcp` needs
    `net.tcp`. Each list's ids match `[a-zA-Z][a-zA-Z0-9_-]{0,63}` and are
    unique within their own list, and each entry's `title` (and every credential
    field `label`) is required and, when localized, carries both `en` and
    `zh-CN` (§5.5)
21. A credential slot declares a known `kind` and at least one field with a
    unique key; `scope.domains` uses the `net.domains` grammar and is
    non-empty when present. A webhook's `maxBodyBytes` is 1..262144 and its
    `ratePerMinute` is 1..120 — a declaration may lower the host cap, never
    raise it
22. A schedule declares exactly one of `every` (an interval of at least one
    minute) and `cron` (five fields), and `runWhen` is `always` or `idle`.
    `tasks.manage.maxPermission` is one of `ask`, `accept-edits`, `auto`

## 8. Example: minimal plugin

```json
{
 "schemaVersion": 1,
 "id": "demo.hello",
 "name": "Hello",
 "version": "0.1.0",
 "main": "main.js",
 "ui": {
 "panel": "renderer/index.html"
 },
 "contributes": {
 "commands": [
 {
 "id": "hello.open",
 "title": "Open Hello Panel",
 "keywords": ["hello"]
 }
 ]
 },
 "permissions": ["ui.panel"]
}
```

## 9. Example: Agent Tool plugin

```json
{
 "schemaVersion": 1,
 "id": "demo.echo-tool",
 "name": "Echo Tool",
 "version": "0.1.0",
 "main": "main.js",
 "contributes": {
 "agentTools": [
 {
 "name": "echo_text",
 "description": "Echo a text value",
 "risk": "low",
 "schema": {
 "type": "object",
 "properties": {
 "text": { "type": "string" }
 },
 "required": ["text"]
 }
 }
 ]
 },
 "permissions": ["agent.tool.register"]
}
```

## 9.1 Example: capability contributions

```json
{
 "schemaVersion": 1,
 "id": "demo.capabilities",
 "name": "Capabilities",
 "version": "0.1.0",
 "main": "main.js",
 "contributes": {
 "skills": [{ "path": "skills/release.md", "id": "release-notes" }],
 "themes": [
 { "id": "midnight", "label": "Midnight", "path": "themes/midnight.css", "base": "dark" }
 ],
 "mcpServers": [
 {
 "id": "docs",
 "transport": "stdio",
 "command": "npx",
 "args": ["-y", "@example/docs-mcp"],
 "env": { "DOCS_TOKEN": { "setting": "docsToken" } }
 },
 {
 "id": "issues",
 "transport": "http",
 "url": "https://mcp.example.com/issues",
 "headers": { "Authorization": { "setting": "issuesAuth" } }
 }
 ],
 "services": [{ "id": "watcher", "label": "Repo watcher" }],
 "bus": { "publish": ["demo.build.done"], "subscribe": ["demo.**"] }
 },
 "permissions": [
 "agent.prompt.inject",
 "ui.theme",
 "mcp.server.local",
 "mcp.server.remote",
 "background.service",
 "bus.publish",
 "bus.subscribe"
 ]
}
```

`{ "setting": "<key>" }` reads the plugin's own settings; the host environment is
never passed through (D018).

## 10. Compatibility strategy

- A future `schemaVersion: 2` needs a migrator
- The host should reject a too-high major version
- Unknown optional fields may be ignored; unknown required permissions must fail

### 5.5.3 A per-account proxy (`userProxy`)

An `imap` slot may declare

```ts
userProxy?: { types: Array<"http" | "socks5"> }
```

non-empty and without duplicates; any other type, an empty list, an unknown key
inside the object, or a declared field of a reserved key is refused at install.

It is a **top-level** slot key, deliberately not a member of `userEndpoint`: the
two are independent, so a preset-provider account (Gmail and friends) can use a
proxy without a custom server, and a self-hosted account can use either, both, or
neither. A 1.10.0 host ignores an unknown top-level slot key, which is what lets
a manifest that declares `userProxy` still install there — simply without a
proxy.

The host reserves five field keys for the slot:

| Key | Meaning | Published to the plugin |
| --- | --- | --- |
| `proxyType` | `""` for a direct connection, otherwise a declared type | yes |
| `proxyHost` | bare hostname or IP literal of the proxy | yes |
| `proxyPort` | decimal port, 1..65535 | yes |
| `proxyUsername` | optional proxy login name | no |
| `proxyPassword` | optional proxy login secret | no |

A plugin may not declare a field with any of those keys (install refusal): its
own form would otherwise decide how, and through where, a stored password
leaves the machine.

The values are validated by the host at save time, not by the form:

* a blank `proxyType` means "no proxy" — the other four keys are dropped rather
  than stored, so an untouched form posts exactly what it rendered;
* a chosen type needs a type this slot declares, a usable host and port;
* loopback and private/LAN addresses are allowed on purpose — a local Clash on
  `127.0.0.1:7897` is what this exists for — while cloud metadata hosts are
  refused by the same list the custom mail server uses;
* `proxyUsername` and `proxyPassword` are both set or both empty, carry no CR,
  LF or NUL, and are each at most 255 bytes (RFC 1929);
* the proxy is stored inside the account: an edit that leaves **both** credential
  boxes empty keeps the saved login, one that fills them replaces it, and
  choosing no type clears the login together with the address (§5.5.1, §5.5.3).

`credentials.status` reports the declaration as `userProxy: { types }`, and an
account saved before the proxy existed keeps working with no proxy at all.

### 5.5.4 An outgoing server (`userSend`)

An `imap` slot may declare

```ts
userSend?: { security: Array<"tls" | "starttls"> }
```

non-empty and without duplicates; any other transport, an empty list, an unknown
key inside the object, or a declared field of a reserved key is refused at
install. It is what `mail.send` uses to send from an account the plugin cannot
name a server for.

It is a **top-level** slot key for the same reason as `userProxy`: a 1.10.0 host
ignores an unknown top-level key, so the same package still installs there and
simply keeps the path `manifest.net.tcp` presets.

The host reserves three field keys for the slot:

| Key | Meaning | Published to the plugin |
| --- | --- | --- |
| `sendServer` | bare hostname or IP literal of the outgoing server | yes |
| `sendPort` | decimal port, 1..65535 | yes |
| `sendSecurity` | `tls` (implicit TLS) or `starttls`, one this slot declares | yes |

A plugin may not declare a field with any of those keys (install refusal): its
own form would otherwise decide where its own message leaves from.

The values are validated by the host at save time, not by the form:

* a blank `sendServer` means "no outgoing server of my own" — the other two keys
  are dropped rather than stored, and the account keeps the `manifest.net.tcp`
  path **unless it stores its own incoming server**: an account whose
  `userEndpoint` names a server has its password bound to that server for
  reading, so it cannot send through a declared endpoint either and answers
  `MAIL_SEND_NOT_CONFIGURED` until it stores an outgoing server too;
* a named server needs a port and a transport this slot declares;
* the same bare-hostname, cloud-metadata and port rules as the custom mail
  server apply, so an outgoing server can never become a way to reach an
  instance-credential service;
* the user name and the password are the incoming ones — the account that reads
  the mailbox is the account that sends from it, so a second credential is not
  collected.

`credentials.status` reports the declaration as `userSend: { security }`, and an
account saved before this key existed keeps working with no outgoing server of
its own. `mail.send` refuses a plugin-supplied `endpoint` for such an account
(`INVALID_ARGUMENT`), because the account already decided where it sends from.
