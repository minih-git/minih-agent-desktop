# 13. Plugin Permissions Matrix

## 1. Goals

Provide a permission–capability–risk–default-policy reference table for reuse by UI copy and validation.

## 2. Matrix

| Permission | Risk | Allowed API / capability | Default policy | Notes |
|---|---|---|---|---|
| `ui.panel` | low | Open the plugin panel | Granted at install | Needed by almost all UI plugins |
| `ui.view` | low | `contributes.views` are listed in the work panel and may be opened; `pi.ui.openView` opens one of them from a plugin page | Granted at install | Same isolation as a panel window: sandboxed page, per-plugin partition, `net.domains` egress. Filtered by activation scope. Only the plugin's own declared ids; a page the plugin does not own is `INVALID_ARGUMENT` |
| `ui.theme` | low | `contributes.themes` CSS is loaded and offered in Settings; runtime `pi.themes.upsert` / `remove` / `list` and `pi.app.setTheme` (ADR 0260) | Granted at install | CSS is sanitized by the host; it cannot script. Declared `assets` are served over the host's read-only `plugin-asset:` scheme. `setTheme` may only select a built-in preference or a currently registered plugin theme. There is no per-plugin theme count cap |
| `ui.settings` | low | `contributes.settingsDestinations` adds a sandboxed Settings entry in Extensions | Granted at install | Rendered only in host Extensions group; isolated view host with same sandbox as panel views (ADR 0261) |
| `ui.window.appearance` | low | `contributes.windowAppearance` sets the native window background and Windows main-window corner request while one of the plugin's themes is selected | Granted at install | `#rrggbb` / `#rrggbbaa` background and integer `cornerRadius` 0..24 DIP; restores host background and the 12 DIP default request when the theme is gone. Windows 11 maps 0 to square and positive values to the system-rounded preference (not exact DIP radii); alpha is composited over the built-in theme color on its opaque window. Earlier Windows builds retain the requested DIP radius. macOS keeps vibrancy and native corners |
| `clipboard.read` | medium | `clipboard.readText`, `clipboard.getHistory` | Confirm on first use | May read sensitive information and retained clipboard history |
| `clipboard.write` | medium | `clipboard.writeText` | Confirm on first use | Prevents clipboard pollution |
| `notify` | low | `ui.notify`, `ui.getNotificationPermission`, `ui.requestNotificationPermission`, `ui.showNativeNotification` | Can be granted by default | Native delivery is OS-controlled; avoid notification-spam abuse |
| `fs.read` | medium | `fs.readText` / `fs.stat` / `fs.readRange` / `fs.readPreview` / `fs.openDefault` / `fs.reveal` / `fs.glob` / `fs.list` / `fs.requestDirectory` / dropped-file grant | Granted at install, bounded by `manifest.fs.read` | `fs.stat` and `fs.readRange` share the read gate; a dropped-file grant is one-file, read-only, memory-only, and gesture-bound; all file calls remain root- and deny-list-checked |
| `fs.write` | high | `fs.writeText`, `fs.saveAs` (writes the one path the user picks in the native dialog, so no scope applies) | Granted at install, bounded by `manifest.fs.write` | Scope is required; a whole-tree pattern fails validation. Out of scope asks the user |
| `fs.delete` | high | `fs.remove` | Granted at install, bounded by `manifest.fs.delete` | Two tiers (`own` / `scope`), always via the OS trash, non-recursive, rate-braked (§2B) |
| `fs.read.workspace` | medium | — | Downgraded on load to `fs.read` with a whole-tree scope | Legacy name; predates scopes |
| `fs.write.workspace` | high | — | Downgraded on load to `fs.write` with **no** scope | Legacy name; every write asks the user until the manifest declares scope |
| `fs.delete.workspace` | high | — | Downgraded on load to `fs.delete` with `own: true` | Legacy name; only the plugin's own output goes without asking |
| `agent.tool.register` | high | Register an agent tool | Confirm at install | Tool execution is audited separately |
| `agent.prompt.inject` | high | Inject a system prompt; activates `contributes.skills` | Deny by default / strong confirmation | Easily leads to behavior hijacking |
| `composer.transform` | medium | `contributes.composerTransforms` and `onComposerTransform` | Confirm at install | Runs only after an explicit Composer action. Receives the draft and optional model key, not session history or separate attachment/file-reference metadata; request and result are capped at 100,000 characters and audited |
| `agent.extension` | high | Run `contributes.agentExtensions` modules inside the agent process | Explicit confirmation; local imports and development plugins only in v1.1 | Same access as the agent's own tools; the plugin sandbox does not apply (spec 16) |
| `renderer.extension` | high | `manifest.renderer` is evaluated inside the host renderer to mount UI slots; `rendererActions` and `rendererCallMethods` open the actions and `onRendererCall` methods that module may use | Explicit confirmation; local imports and development plugins only in v1.1, matching `agent.extension` | The module shares the host's own document, so a slot is a contract rather than a sandbox. A component may dispatch only the reviewed vocabulary (`plugin.call`, `composer.insertText`, `composer.readDraft`, `composer.replaceDraft`, `attachments.add` / `list` / `remove`), capped at 16, and `plugin.call` reaches only the calling plugin's own `onRendererCall` methods, capped at 32. Registrations are withdrawn when the plugin unloads; a self-drawn dialog lives in a layer the plugin opened itself |
| `provider.register` | high | `contributes.providers` become rows in the native provider list, owned by the plugin and refreshed from the manifest on load; unconfigured API-key rows with an endpoint also appear in Add Service, grouped by optional `category` and with optional hover/focus `description` | Explicit confirmation; local imports and development plugins only in v1.1, matching `agent.extension` | The user path refuses edits to the row (`PROVIDER_OWNED_BY_PLUGIN`); Add Service saves the key through the existing Host secret path. Only loaded plugins with this grant contribute entries; the chooser does not expose secrets or run plugin code. An empty API-key model list discovers models after key save. |
| `provider.oauth` | high | `onProviderOAuth`; host-rendered `pi.providers.oauth.prompt` / `notify` for a declared OAuth provider | Explicit confirmation | Required with `provider.register` for `authKind: "oauth"`. The callback can read and refresh only that contribution's encrypted credential. The Host keeps refresh tokens out of the renderer and Agent Runtime. Host-mediated callback egress still needs `net.fetch` and `manifest.net.domains`; plugin entry code itself is not an OS sandbox. One account is stored per provider contribution; sign out clears it |
| `net.fetch` | high | `net.fetch` | Deny by default | Confined to `manifest.net.domains`; an empty or malformed list means no egress (§2A) |
| `net.websocket` | high | `pi.net.websocket.connect` / `send` / `close` (host-owned sockets; at most 4 per plugin, 1 MiB frames) | Deny by default | Confined to `manifest.net.domains` like `net.fetch`; a refused host never reaches the transport, and every socket is closed when the plugin unloads, is disabled, or crashes |
| `net.anyHost` | high | Any host-owned egress path (`net.fetch`, `net.websocket`, panel session, remote HTTP MCP) | Confirm at install | Lifts the `manifest.net.domains` allowlist for user-typed endpoints (self-hosted servers); cloud metadata endpoints stay refused; nothing prompts at request time |
| `shell.openExternal` | medium | Open external link | Confirm on first use | Prevents phishing links |
| `mcp.server.local` | high | Spawn a `transport: "stdio"` MCP server declared in the manifest | Deny by default | Runs a local executable; its tools reach the agent |
| `mcp.server.remote` | high | Connect a `transport: "http"` MCP server | Deny by default | Sends tool arguments to a third-party endpoint; non-loopback HTTP is unencrypted |
| `background.service` | medium | Start `contributes.services` and keep the plugin process resident | Confirm at install | Supervised with backoff; visible on the Plugins page |
| `bus.publish` | medium | `bus.publish` to declared topics | Confirm at install | Other plugins can act on the message |
| `bus.subscribe` | medium | `bus.subscribe` to declared patterns | Confirm at install | Can observe another plugin's messages |
| `browser.cdp` | high | `pi.browser.*` against the host work-panel guest | Confirm at install | Guest bounds are clamped to the calling plugin view; CDP is allowlisted |
| `desktop.control` | high | `pi.desktop.listOperations`, `pi.desktop.invoke`, including the reviewed `session/collaboration/*` operations | Confirm at install | Shared with the local MCP control plane's reviewed operation catalog, except for operations marked plugin-only: the six `session/collaboration/*` operations reach the plugin gateway but are deliberately absent from the MCP-visible catalog and have no renderer mutation channel; collaboration `spawn`/`send` additionally require an active plugin Agent tool invocation, whose source Session/turn/invocation identity is injected by the host; panel cancellation is limited to that plugin's own deliveries; a `dangerous` operation needs `confirm: true` from the plugin **and** the user's answer to a host-owned native dialog that names the catalog operation; the MCP bearer token and Electron channel names are never exposed |
| `ui.microphone` | medium | `navigator.mediaDevices.getUserMedia({ audio: true })` inside the plugin's isolated panel | Confirm at install | Audio only; camera and every other device permission stay denied; no native handle or host secret reaches the plugin |
| `audio.capture.background` | high | `pi.audio.getInputDevices`, `openInput`, `closeInput`, `getCaptureState`, `onInputFrame` / `offInputFrame` (registered in the plugin API and gated by this permission; the two synchronous registration helpers throw the coded refusal) | Deny by default | Host owns the device; PCM16 frames only, no device handle or `MediaStream`. The host has no device backend yet, so an authorized call is refused with a coded `UNSUPPORTED` (audited); no device is opened |
| `audio.playback.background` | medium | `pi.audio.openOutput`, `writeOutput`, `stopOutput`, `closeOutput` (registered in the plugin API and gated by this permission) | Confirm at install | Host-owned playback queue, PCM16 only. The host has no device backend yet, so an authorized call is refused with a coded `UNSUPPORTED` (audited); no device is opened |
| `keyboard.globalShortcut` | medium | `pi.keyboard.registerGlobalShortcut`, `unregisterGlobalShortcut`, `listGlobalShortcuts`; `contributes.globalShortcuts` | Confirm at install | Host owns Electron `globalShortcut`; a shortcut only runs the plugin's own command; conflicts are refused (`SHORTCUT_CONFLICT` / `SHORTCUT_UNAVAILABLE` / `INVALID_ACCELERATOR` / `LIMIT_EXCEEDED`, max 8 per plugin); released on unload/disable/crash |
| `models.list` | medium | `pi.models.list` | Confirm at install | Ready provider/model rows only; no secrets |
| `project.create` | high | `pi.project.create` and explicit `projectId` on session import | Confirm at install | Creates or reuses a durable project row without activating the workspace; imported sessions remain unbound unless the id is supplied |
| `session.read` | high | `pi.session.getLlmContext` | Confirm at install | In-flight tool session only; compaction-aware projection (D019 / D336) |
| `session.autoTitle` | high | `pi.session.getAutoTitleContext`, `pi.session.setAutoTitle` | Confirm at install | First user prompt (≤1,000 chars) and first assistant reply (≤500 chars) only, for default-titled sessions; title writes are compare-and-set. It does not grant transcript reads |
| `session.import` | high | `pi.session.import`, `pi.session.importBatch` | Confirm at install | Imports only into the calling plugin's declared session sources; bounded and rate-limited |
| `session.read.own` | medium | `pi.session.list`, `pi.session.get`, `pi.session.listMessages` | Confirm at install | Reads only sessions imported by the calling plugin; no cross-plugin access |
| `session.update.own` | medium | `pi.session.rename` | Confirm at install | Renames only the calling plugin's active imported sessions |
| `session.delete.own` | high | `pi.session.delete` | Confirm at install | Trash/purge only the calling plugin's imported sessions; rate-limited |
| `session.titleContext` | high | Opt-in material/compaction options on `pi.session.getAutoTitleContext` / `setAutoTitle` | Confirm at install, in addition to `session.autoTitle` | Bounded session-owned pasted text and current summary for naming; no full transcript or arbitrary files; current-fingerprint checks and title CAS preserve manual names |
| `session.keepWarm` | high | `pi.session.keepWarm` | Confirm at install | One real provider request per call for an idle session: spends user quota, writes nothing to the conversation, and is refused with a reason when it cannot pay off (busy session, changed model or prompt prefix, expired cache, small context, unsupported protocol). The plugin owns the schedule and the ceilings; the host owns the verdict |
| `usage.read` | medium | `pi.usage.listTurns` | Confirm at install | Read-only listing of completed-turn facts (per-turn token counters and identifiers, keyset-paginated); no message body and no write path |
| `memory.read` | high | `pi.memory.list` | Confirm at install | Lists active learned-memory notes of the user scope and of any project path the plugin names; no suggestions, archived notes, tombstones, or provenance; no write path |
| `conversation.read` | high | `pi.conversations.changes` / `summary` / `transcript` | Confirm at install | Lists archived conversations and reads one conversation's summary or redacted transcript. Every answer is the host's redacted projection: no thinking, tool results, attachments, or system messages. Only while the device-local archive switch is on; no write path |
| `embeddings.run` | high | `pi.embeddings.embed` | Confirm at install | Turns text into vectors with one of the user's own embedding models. The text leaves the machine and spends that provider's quota; the plugin never sees the credential. OpenAI-compatible endpoints only; 1..=64 texts, 8 KiB each, 256 KiB a call, 120 calls a minute |
| `agent.complete` | high | `pi.agent.complete` | Confirm at install | Host-owned one-shot; spends user quota; `includeSessionContext` also needs `session.read` |
| `speech.adapter.register` | high | `pi.speech.registerAdapter` / `unregisterAdapter` | Confirm at install | Registers a speech protocol. Handles stay in the guest; HTTP plans are executed by the host with the bound provider key and must stay on that origin. Built-in protocol ids are reserved |
| `credentials.use` | high | `contributes.credentials` slots filled in Settings or a host dialog, used by host egress via `credentialRef`, plus `requestAdd` / `requestRemove` | Confirm at install | No plugin-facing host API returns a saved value; a multi-instance slot publishes its instance ids, labels and non-secret field values so the plugin can address an account. Injection requires both the slot scope and `manifest.net.domains`. Values stay in the encrypted secret store, not SQLite. This is not an OS sandbox: install trusted plugins only, and remote responses may echo credentials |
| `net.tcp` | high | `pi.net.tcp.connect` / `send` / `close` (host-owned sockets to the literal endpoints in `manifest.net.tcp`, or to the server stored in a `userEndpoint` credential) | Deny by default | Literal `host`, `port` and `tls`; no wildcard, no port range. At most eight connections open at once — a concurrency ceiling, not a cap on the allowlist. The plugin gets a handle, never a socket, and every connection closes on unload, disable, and crash. A connection without a `credentialRef` can only reach `manifest.net.tcp`; a user-typed server is reachable only through the credential instance that stores it. An account may also store its own HTTP or SOCKS5 proxy, which is used only for a connection carrying that instance and never falls back to a direct dial; the mail host's name goes to the proxy, the certificate is verified against the mail host, and the proxy credential is never published |
| `inbound.webhook` | high | `contributes.webhooks`; host-owned listener, token and `inbound:webhook` events | Confirm at install | LAN mode binds all interfaces with the source filter in [ADR plugin-webhook-listener-boundary](../../adr/plugin-webhook-listener-boundary.md); it is plain HTTP and may admit directly connected public subnets. The token is never returned to plugins. Bodies above 256 KiB get `413`; over 120 accepted per minute get `429`; the manifest may lower either ceiling |
| `mail.draft` | medium | `pi.mail.draft.create` | Confirm at install | Writes a draft into the host's draft list. Drafting never sends; sending is the separate `mail.send` grant |
| `mail.send` | high | `pi.mail.send` (host-performed SMTP through an account's own outgoing server: a declared `manifest.net.tcp` endpoint, or the `userSend` server stored with the account) | Confirm at install, in addition to `credentials.use` | The host dials, logs in and delivers; the plugin receives `accepted` / `rejected` / `messageId` and never a password, a socket or the server's text. A `tls: false` endpoint is reached with STARTTLS only, and the upgrade must succeed. The envelope sender and the message's `From:` / `Sender:` must be the account's own address, a `Bcc:` header is refused, and one send is capped at 50 distinct recipients, 25 MiB and 30 sends per plugin per rolling hour (an in-memory counter, cleared on restart). The connection spends the plugin's connection budget and dies with it; the audit row records counts, never the body, the subject or an address |
| `notify.center` | medium | `pi.notify.center` | Confirm at install | One durable row in the notification inbox, kind `plugin.alert` (one event) or `plugin.digest` (a rolled-up batch), naming the plugin; it shares the 200-row cap, the unread count and the clear action, and an uninstall removes it. Distinct from `notify`, which persists nothing |
| `scheduler` | medium | `contributes.schedules`; the host fires `schedule:fire` for a declared timer | Confirm at install | One-minute floor, exactly one of `every` / `cron`, and `runWhen: "idle"` lets the host wait for the user. A tick calls a plugin function and spends no model tokens; missed ticks collapse into one fire, and consecutive failures pause the timer (surviving a restart) instead of retrying forever |
| `tasks.read` | medium | `pi.tasks.roster` / `list`; every `tasks:changed` event, for every task; `pi.ui.openSession` may name a task's own conversation | Confirm at install | Sanitized read-only roster and ledger facts, plus the stage facts a card draws (stage clock, open questions, a blocker code, a review-stage summary); no prompt or conversation content. The change feed carries `{ taskId, stage, stageChangedAt }` and no content. The session jump accepts only a conversation the ledger already owns, and is refused from the plugin process |
| `tasks.manage` | high | `pi.tasks.create` / `get` / `send` / `stop` / `archive` | Confirm at install | Owner-only management; effective mode is capped by request, manifest, employee and `accept-edits`. `archive` ends only the caller's own finished task (review stage, failed, or stopped) and runs the person's own archive path, including the unpushed-work refusal. `manifest.tasks.manage` may raise the two quotas to 50 open / 100 per hour; the host clamps and the install review lists the effective numbers |

## 2A. A permission is the switch; the manifest carries the range

Four capabilities are too coarse to be answered by a name alone, so the name
says whether the plugin may act and a manifest field says how far. Every field
below is enforced by the host, shown to the user next to the permissions, and
validated at install time.

| Field | Bounds | Absent or empty means |
|---|---|---|
| `net.domains` | Every host-owned egress path: the panel session, `pi.net.fetch`, remote HTTP MCP endpoints | No egress at all, whatever `net.fetch` says |
| `net.tcp` | The literal `host` + `port` + `tls` endpoints raw sockets may reach | No raw connection, whatever `net.tcp` says |
| `contributes.credentials[].scope` | Hosts a stored credential may be injected into; an injection must also be inside `net.domains` | The slot is injected nowhere |
| `fs.read` / `fs.write` / `fs.delete` | Which paths that file mode may touch | No standing reach; every access falls to a confirmation |

Failing closed on an absent field is what makes all four safe to omit: a
manifest that says nothing grants nothing. See
[04-plugin-security.md](04-plugin-security.md) §6, §8.1 and §8.3, ADR 0088 and
[ADR plugin-host-capabilities](../../adr/plugin-host-capabilities.md).

The file modes are also linked. `fs.read` may declare the whole tree because a
read only becomes a leak when the bytes can leave, and `net.domains` closes
that half. `fs.write` and `fs.delete` are dangerous on their own, so a
whole-tree pattern (`**`, `**/*`, `*/**`, `./*`) fails manifest validation for
those modes.

`net.tcp` is bounded differently in each direction, and the two are not
interchangeable: the endpoint list has no size limit — an author with ten
servers names ten — while the host admits **at most four connections open at
once**. Name the servers, and the concurrency is what the host meters.

## 2B. Deletion

`fs.delete` is the one file mode whose damage is not undoable by re-running the
plugin, so it carries three bounds the other modes do not:

1. **Two tiers.** `own: true` lets a plugin remove files it wrote itself — the
   host keeps a write ledger in the plugin's data directory — with no scope and
   no prompt; a file the user has modified since drops out of the ledger.
   Deleting anything else needs a declared `scope`, and out-of-scope paths ask
   the user.
2. **The OS trash.** Removal goes through `shell.trashItem`, never `rm`, and
   never recursively: a non-empty directory is refused rather than emptied. The
   host keeps no copy of the user's data to provide this.
3. **A rate brake.** 50 deletes per rolling 60s per plugin. Past it the user is
   asked once with the reason given as rate rather than path, because
   `recursive: false` bounds one call and not a `glob` plus a loop.

## 3. Permission dependencies

- `ui.panel` is required to load a panel entry
- `ui.view` is required to contribute work panel views; it is independent of
  `ui.panel`, so a plugin may ship docked views without a detached window
- `agent.tool.register` is required to contribute agentTools
- When `fs.write` is present, it is recommended to also declare `fs.read`
- `manifest.fs.<mode>` requires the matching `fs.<mode>` permission; a scope
  nobody can use fails validation rather than being silently ignored
- `fs.requestDirectory` (the `userSelected` root) is gated on `fs.read`; writing
  or deleting inside the chosen directory still needs `fs.write` / `fs.delete`
- A contribution whose permission is missing fails manifest validation
  (`themes`, `mcpServers`, `services`, `bus`); `skills` is the exception and is
  skipped at load time instead (see
  [02-plugin-manifest-schema.md](02-plugin-manifest-schema.md) §7)
- Lifecycle and state events need no permission: `workspace:changed`,
  `session:modelChanged`, `session:turnEnded`, and `plugin:settingsChanged`
  arrive on the existing plugin event channel, and subscribing to an unknown
  event name does not error
- `contributes.credentials` requires `credentials.use`; `contributes.webhooks`
  requires `inbound.webhook`; `contributes.schedules` requires `scheduler`;
  `manifest.net.tcp` requires `net.tcp`; `manifest.tasks.manage` requires
  `tasks.manage`. Each declaration is checked in the same pass as the field it
  belongs to, so an unusable block fails install rather than being dropped
- `credentials.use` never substitutes for an egress permission: an injected
  request still needs `net.fetch` (or `net.tcp`) and a host inside
  `manifest.net.domains`. The slot only takes the secret out of the plugin's
  hands; it does not widen the reach the plugin already had
- `credentials.use` also covers the host-owned dialog (`requestAdd` /
  `requestRemove`). The values the user types there never reach the plugin
  process, and the host refuses to open a dialog while the app window is not in
  front or while that plugin already has one open
- `tasks.read` and `tasks.manage` are independent: listing the roster does not
  authorize creating a task, and creating one does not authorize reading
  another employee's tasks

## 3A. Plan operating-state rule

Every `agentTools` contribution is denied in Plan, regardless of this matrix's
risk or default policy. `agent.tool.register` authorizes registration for
Agent, not visibility in Plan. The host returns `PLUGIN_DISABLED_IN_PLAN` for a
direct Plan call and records the denial. Plugin tools become eligible only
after the same Agent is approved into Agent mode.

## 4. Permission display copy

English is the primary copy. The zh-CN column holds the localized example strings.
A file permission is never shown alone: the declared scope is rendered beside it,
so "Modify the files it lists" is followed by the list.

| Permission | English copy | zh-CN example |
|---|---|---|
| `fs.read` | Read the files it lists | 读取它列出的文件 |
| `clipboard.read` | Read the current clipboard and retained history | 读取当前剪贴板和保留的历史 |
| `fs.write` | Modify the files it lists | 修改它列出的文件 |
| `fs.delete` | Delete the files it lists, to the trash | 删除它列出的文件（进回收站） |
| `notify` | Show in-app and native notifications | 显示应用内和系统通知 |
| `agent.tool.register` | Provide executable tools to the AI Agent | 向 AI Agent 提供可执行工具 |
| `agent.prompt.inject` | Adjust agent instructions | 调整智能体指令 |
| `agent.extension` | Run code inside the agent | 在 agent 内运行代码 |
| `renderer.extension` | Draw UI in chat slots | 在聊天插槽绘制界面 |
| `credentials.use` | Use credentials through the app | 通过应用使用凭据 |
| `net.tcp` | Connect directly to the servers it lists | 直接连接它列出的服务器 |
| `inbound.webhook` | Receive requests on a local address | 在本地地址接收外部请求 |
| `notify.center` | Add entries to your notification center | 向通知中心添加条目 |
| `scheduler` | Run on its own timer | 按自己的定时器运行 |
| `mail.draft` | Write mail drafts into your draft list | 把邮件草稿写入你的草稿列表 |
| `tasks.read` | Read your task list | 读取你的任务列表 |
| `tasks.manage` | Create and drive tasks in your task list | 在你的任务列表里创建并推进任务 |
| `net.fetch` | Access the network | 访问网络 |
| `shell.openExternal` | Open external links | 打开外部链接 |
| `ui.theme` | Provide a theme | 提供主题 |
| `ui.settings` | Add a sandboxed Settings entry in Extensions | 在“扩展”中添加沙盒设置项 |
| `ui.window.appearance` | Customize window appearance | 自定义窗口外观 |
| `mcp.server.local` | Run a local MCP server | 运行本地 MCP 服务 |
| `mcp.server.remote` | Reach a remote MCP server | 连接远端 MCP 服务 |
| `background.service` | Keep a background service running | 保持后台服务运行 |
| `bus.publish` | Send messages to other plugins | 向其他插件发送消息 |
| `bus.subscribe` | Receive messages from other plugins | 接收其他插件的消息 |
| `browser.cdp` | Control the work-panel browser | 控制工作面板浏览器 |
| `models.list` | List authenticated models | 列出已登录的模型 |
| `session.read` | Read the current conversation sent to the model | 读取当前发给模型的对话 |
| `session.import` | Import bounded session history into your declared sources | 导入受限的会话历史到已声明的数据源 |
| `session.read.own` | Read sessions imported by this plugin | 读取此插件导入的会话 |
| `session.update.own` | Rename sessions imported by this plugin | 重命名此插件导入的会话 |
| `session.delete.own` | Trash or purge sessions imported by this plugin | 将此插件导入的会话移入回收站或清除 |
| `session.keepWarm` | Keep a session's prompt cache warm (spends quota) | 为会话保活 prompt 缓存（会计费） |
| `usage.read` | Read usage statistics | 读取用量统计 |
| `memory.read` | Read learned memory | 读取长期记忆 |
| `conversation.read` | Read conversation archive | 读取会话归档 |
| `embeddings.run` | Create embeddings with your models | 使用你的模型生成向量 |
| `agent.complete` | Run a one-shot completion with your models | 用你的模型发起一次补全 |
| `composer.transform` | Transform text in the Composer | 转换输入框中的文本 |
| `speech.adapter.register` | Register a speech adapter | 注册语音适配器 |
| `audio.capture.background` | Use the microphone in the background | 后台使用麦克风 |
| `audio.playback.background` | Play audio in the background | 后台播放声音 |
| `keyboard.globalShortcut` | Register system-wide shortcuts | 注册系统级快捷键 |
| `net.websocket` | Open real-time connections | 建立实时双向连接 |

## 5. Adding permissions on upgrade

If new permissions appear on upgrade:

1. Compute the diff
2. Force user confirmation
3. If not confirmed, cancel the upgrade or disable the new capabilities (canceling the upgrade is recommended)

## 6. Runtime check pseudocode

```ts
assertPermission(pluginId, perm) {
 if (!granted(pluginId, perm)) throw ERROR_PERMISSION_DENIED
}
```

Every Host API entry point must assert first. A file entry point then passes
three more gates, in this order — a later gate can only refuse, never widen:

```ts
assertFsAccess(pluginId, mode, requestedPath, sessionId) {
 assertPermission(pluginId, `fs.${mode}`)              // declared AND granted
 full = realpathWithinRoot(root(pluginId, mode, sessionId), requestedPath)
 if (!full) throw NOT_FOUND | INVALID_ARGUMENT         // symlinks resolved first
 if (isDenied(full) || isHostReserved(full)) throw ERROR_PERMISSION_DENIED
 if (!inScope(full, declaredScope(pluginId, mode))) await confirmWithUser(...)
}
```
The `workspace` root is the invoking tool session's project, falling back to the
visible workspace for a panel call (ADR 0266).

## 7. Acceptance

1. Unauthorized API calls fail
2. Permission copy is visible in the install UI, and a file permission shows its
   declared scope alongside
3. Upgrades that add permissions prompt the user
4. A write or delete outside the declared scope prompts, and a denial is audited
   as `PERMISSION_DENIED`
5. `.env` and `.git/**` stay unreadable under a whole-tree read scope, and do not
   appear in `fs.glob` results either
6. A symlink inside the root pointing outside it does not carry an access out
7. A delete lands in the OS trash, refuses a non-empty directory, and is
   interrupted past 50 removals in a rolling minute
8. A plugin declaring only the legacy `fs.*.workspace` names loses write and
   delete reach, and the Plugins page says so
9. A manifest that declares `contributes.credentials` without `credentials.use`
   fails validation, and no API returns a stored credential value in any form
10. A `net.tcp` endpoint with a wildcard host, a port outside 1–65535, a
    missing `tls`, or a repeated `host:port` fails validation; the fifth
    simultaneous connection is refused, and every connection closes when the
    plugin unloads
11. A webhook without a token is not registered; a body above 256 KiB is
    answered `413` and the request past 120 accepted in a minute `429`
12. A schedule faster than one minute, or one declaring both `every` and
    `cron`, fails validation, and a disabled plugin's timer does not fire
13. A manifest may declare `auto`, but install/update explains the current
    `accept-edits` ceiling without a separate checkbox; explicitly requesting
    `auto` when creating a task is denied.
14. A plugin notice lands in the inbox with no session, is not counted as a
    `prompt.*` row, and is removed when its plugin is uninstalled
