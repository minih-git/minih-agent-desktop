# 03. 插件 API

> **翻译说明：** 本页是与 [英文源规格](/spec/07-plugins/03-plugin-api) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


## 1. 设计原则

1. 小巧稳定
2. 权限驱动
3. 异步优先
4. 可审计
5、不要暴露主机内部对象

## 2. 运行时注入的对象

在插件运行时内部，有一个全局可用：

```ts
declare const pi: PiPluginHostApi;
```

## 3. API 概述（MVP）

### 应用程序
```ts
pi.app.getVersion(): Promise<string>
pi.app.getLocale(): Promise<string>
pi.app.getAppearance(): Promise<PluginAppearance>
pi.app.setTheme(themeId: "system" | "light" | "dark" | `plugin:${string}`): Promise<void>
```

`app.getAppearance` 返回宿主当前正在呈现的外观，让插件（或它的面板）可以
完全跟随应用的语言与配色：

```ts
type PluginAppearance = {
  theme: string        // 原始偏好："light" | "dark" | "system" | "plugin:<pluginId>:<themeId>"
  base: "light" | "dark" | "system"  // 该偏好解析出的调色板
  locale: string       // 当前语言标签（例如 "en"、"zh-CN"）
  pluginTheme: { id: string; base: "light" | "dark"; css: string } | null
}
```

面板通过桥通道 `app.getAppearance` 读取同一个值，并在 `appearance:changed`
事件（见下文）上收到实时更新。插件进程通过 `pi.events` 收到同一事件。在没有该通道的
旧宿主上，调用以 `UNSUPPORTED` 拒绝；面板应回退到操作系统偏好和它自己的面板内选择。

`app.getLocale` 与 `getAppearance().locale` 是同一个语言标签。插件自有界面（面板、
视图、widget、设置入口、toast、运行时命令标题）据此自行本地化。宿主不再给更多贡献字段
加 `{ en, "zh-CN" }`；生成式 `contributes.settings` 标题保持作者语言纯字符串
（ADR 0280）。宿主拥有的身份文案（`manifest.i18n`）以及已经落地的 chrome 标签
（`ui.title`、视图标题、设置入口）仍走既有契约（ADR 0267、ADR 0082）。

`app.setTheme`（需要 `ui.theme`，ADR 0260）应用与设置选择器相同的
`AppSettings.theme`。接受内置偏好或当前已注册的插件主题 id；未知 id 以
`INVALID_ARGUMENT` 拒绝。宿主会持久化设置、刷新原生 chrome / 面板外观，
并向渲染进程发出 `settingsChanged`。

### 主题（需要 `ui.theme`）

调用方插件自有主题的运行时注册表。生产模式可用，无需卸载/重载（ADR 0260）。

```ts
pi.themes.upsert(input: {
  id: string;           // 本地 id，规则同 contributes.themes[].id
  label: string;
  base: "light" | "dark";
  css: string;          // 使用 sanitizeThemeCss 消毒
}): Promise<void>

pi.themes.remove(themeId: string): Promise<void>
pi.themes.list(): Promise<Array<{ id: string; themeId: string; label: string; base: "light" | "dark" }>>
```

- 完整 id 命名空间为 `plugin:<pluginId>:<themeId>`。
- 对已有 id 的 `upsert` 覆盖 label / base / css。
- 不再有单插件主题数量上限；CSS 体积上限与消毒器仍然生效。
- upsert/remove 后宿主发出 `pluginChanged`（`reason: "themes"`）并刷新面板外观，
  使**当前激活**主题立即重新着色。

### 插件
```ts
pi.plugin.getId(): string
pi.plugin.getManifest(): PluginManifestV1
pi.plugin.getSettings<T=Record<string, unknown>>(): Promise<T>
pi.plugin.setSettings(partial: Record<string, unknown>): Promise<void>
pi.plugin.getDataPath(): Promise<string> // plugin-private directory
```

插件页面会渲染 `contributes.settings` 中声明的字段，并将修改持久化到插件私有设置文件。
支持生成字符串、数字、布尔、枚举、JSON 和 `shortcut` 控件。生成式 `title` /
`description` / `enum[].label` 是作者语言纯字符串，宿主不会在这些字段上解析 locale
map。需要本地化设置页的插件应贡献 `settingsDestinations` 并读取 `pi.app.getLocale`
（ADR 0280）。快捷键仅属于插件域：只有在 Minih-Agent-Desktop 窗口聚焦且插件激活范围匹配当前项目时，
才会调用声明的命令；本版本不会注册操作系统全局快捷键。用户编辑后，主机会向插件发送
`plugin:settingsChanged`，便于刷新内存中的配置。

### 命令
```ts
pi.commands.register(def: {
 id: string
 title: string
 keywords?: string[]
 run: () => Promise<void> | void
}): Promise<void>

pi.commands.unregister(id: string): Promise<void>
```

### 输入框文本转换（`composer.transform`）

插件可通过 `manifest.contributes.composerTransforms` 声明由用户主动触发的文本操作。
非空贡献需要 `composer.transform` 权限。宿主只会列出已加载且当前获得该权限的插件操作；
操作标题和可选的撤销标题来自 manifest。

```ts
type PluginComposerTransformInput = {
  id: string;
  text: string;
  modelKey?: string; // 当前 Composer 提供商/模型 key；不含凭据
};

type PluginModule = {
  onComposerTransform?: (
    input: PluginComposerTransformInput,
  ) => Promise<string> | string;
};
```

回调只收到草稿文本和可选模型 key，不会收到会话 id、转录内容或单独的附件/文件引用元数据。
宿主在调用前移除行内文件引用 token，成功后再恢复。回调返回字符串；输入与输出各限制为
100,000 个字符，调用超时为 110 秒。宿主会重新检查插件是否仍已加载、操作是否仍在声明中、
权限是否仍获授，并审计成功与失败。若用户在等待时编辑、发送或切换会话，Composer 会丢弃
过期结果；成功后提供一步撤销。若插件还要请求模型，必须另外声明对应 API 所需权限，例如
`agent.complete` 与 `models.list`。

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

### 语音（`speech.adapter.register`）
```ts
pi.speech.registerAdapter(adapter: {
  protocol: string
  label: string
  roles: Array<"transcribe" | "synthesize">
  handle: (input) => Promise<{ kind: "text"; text: string } | { kind: "audio"; mimeType: string; data: string } | { kind: "http"; call: SpeechHttpCall }>
}): Promise<void>
pi.speech.unregisterAdapter(protocol: string): Promise<void>
```

handle 留在插件进程。内置协议 id `openai_audio` 和 `openai_chat_audio` 保留。
HTTP 计划由宿主用绑定 provider 的密钥代发，且必须落在该 origin。


### 用户界面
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

type PluginNotificationPermission = "granted" | "denied" | "unknown" | "unsupported"
```

`ui.notify` 仍然是应用内 Toast。本机交付可通过以下方式选择加入
`ui.showNativeNotification` 并由相同的清单 `notify` 保护
许可。 `requestNotificationPermission` 执行平台原生
通过显示简短的确认通知来进行权限探测； Electron 确实
不暴露跨平台只读通知权限API，所以
`unknown` 在第一次探测之前以及操作系统执行探测操作时返回
不报告结果。本机交付是尽力而为：操作系统策略可能会抑制
横幅而不更改持久任务通知收件箱。点击已交付的插件通知会恢复并聚焦主窗口，
但不会激活会话或创建持久任务通知。

### 项目（需要 `project.create`）

```ts
pi.project.create(input: { path: string }): Promise<{
  projectId: number
  path: string
  name: string
}>
```

该方法创建或复用宿主持久项目记录，但不会切换当前工作区。返回的
`projectId` 可以显式传给 `pi.session.import()` 或
`pi.session.importBatch()` 的单项。插件传入项目 id 时必须持有
`project.create`；省略 `projectId` 的导入会保持未绑定，`projectPath` 只是历史来源
元数据，本身不会创建项目。

### 工作区/fs
```ts
pi.workspace.get(): Promise<{
  path: string;
  name: string;
  projectId?: string;
  roots?: Array<{ path: string; name: string; primary: boolean }>;
} | null>

pi.fs.readText(pathFromRoot: string): Promise<string>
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
  path: string;        // 相对 root，可直接用于 readText / list
  isDirectory: boolean;
  size?: number;       // 仅文件
}>>
pi.fs.remove(pathFromRoot: string): Promise<void>
pi.fs.requestDirectory(): Promise<{ path: string; name: string } | null>
pi.fs.saveAs(input: { suggestedName: string; data: Uint8Array; mimeType?: string })
  : Promise<{ path: string; name: string } | null>
```

**`pi.fs.saveAs`** 是沙箱之外唯一的一次写入：宿主弹出原生「另存为」对话框，只写用户选定的
那一个路径，因为这个选择本身就是授权——`manifest.fs` 的 scope 在此不适用，权限是
`fs.write`。插件只给一个建议文件名，宿主把它压成单个路径段（不含分隔符、控制字符，不以点
开头，最长 180 字节，什么都不剩时用 `attachment`）；每次一个文件，最多 50 MiB；应用自己的
数据目录与一小串系统位置以 `SAVE_AS_FAILED` 拒绝。用户取消返回 `null` 且不写任何东西。
目标路径不会回显到其它任何界面，审计只记录字节数与是否真的写了文件，绝不记录路径。插件进程
（`pi.fs.saveAs`）与面板通道走同一份实现，并且每个插件同时只能有一个对话框：已有对话框打开时
再次调用返回 `SAVE_AS_BUSY`。Windows 上被拒绝的位置是应用数据目录、`%SystemRoot%`、
`C:\Windows`、`C:\Program Files`、`C:\Program Files (x86)` 与 `C:\ProgramData`，
比较时不区分大小写。

`workspace.get` 回答主根——`path` 与其叶子 `name` 都保持不变——并在该文件夹属于某个项目组
（ADR 0249）时额外给出 `projectId` 与 `roots`：项目组按自身顺序登记的全部文件夹，主文件夹在前，
每项为 `{ path, name, primary }`（ADR 0263）。`workspace:changed` 携带同一对象，两者都由主机持有
的项目组记录回答，因此事件与主动拉取不会互相矛盾。无法解析项目组的主机会省略 `projectId` 与
`roots`，也就是插件本来就会处理的 `{ path, name }`；读取这些元数据不需要新权限，也不新增 SDK 方法。

`fs.readPreview` 为一份已存在且可读取的文件做应用内预览分类。它与 `fs.readText`
使用相同的 `fs.read` 检查，拒绝目录，并返回 `text`（上限 512 KiB）、`image`
（上限 5 MiB，data URL）、`binary` 或 `tooLarge`。插件不会收到绝对路径。

`fs.openDefault` 使用操作系统默认关联应用打开一个已存在的文件。它与
`fs.readText` 使用相同的 `fs.read` 根目录、符号链接、受保护路径、拒绝列表和范围检查；
目录会被拒绝。主机会记录这次操作。路径默认相对根目录；只有「本项目已注册的另一个文件夹根」
之内的绝对路径才会被接受，而且**只有这个动作与 `fs.reveal` 接受**（其他模式一律不接受
绝对路径），该根随即成为这次请求的包含基点（ADR 0249 §5、ADR 0264）——这正是视图用来指
名「非主文件夹里的文件」的形状。

`fs.reveal` 在操作系统文件管理器中显示一个已存在且可读取的文件，并在平台支持时选中它。
它使用相同的 `fs.read` 检查，拒绝目录，并记录成功和失败。路径的接受方式与 `fs.openDefault`
完全一致：默认相对根目录，落在本项目另一个已注册文件夹根之内时可以是绝对路径（ADR 0264）。

路径相对于该模式的 root —— 工作区，或者当该模式声明
`root: "userSelected"` 时，用户通过 `requestDirectory()` 选中的目录。
每种模式能到哪些路径由 `manifest.fs` 决定；范围之外会问用户，
而凭证 deny-list 压过两者（参见
[04-plugin-security.md](/zh-CN/spec/07-plugins/04-plugin-security) §6）。
`remove` 不递归，并且把路径移进系统回收站。
在 `workspace` 根下，路径相对于调用该调用的工具会话所属的项目，面板调用没有工具会话时
回退到可见工作区（ADR 0266）。

`list` 返回单个目录的条目（按名称排序），使插件可以惰性遍历目录树，
而不必拉取整个仓库的 `glob` 再自行重组。它施加与 `glob` 完全相同的守卫，
因为列目录本身就是一次读取：读取范围之外的文件不会出现，被拒绝的名称与
受保护路径不会出现，`node_modules` 之类的重目录会被跳过。目录始终返回，
因此即使范围很窄也能得到可导航的树；单次调用最多返回 1000 个条目。

###代理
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

注册的插件代理工具是仅代理的贡献。在 Plan 期间
主机将它们从模型工具列表中过滤出来并拒绝直接执行
`PLUGIN_DISABLED_IN_PLAN`，包括当明显风险为 `low` 时，用户
具有 `allow-session` 授予，或者会话权限模式为 `auto`。一个
成功的计划批准使相同的注册工具再次符合资格
所选的 Agent 权限策略。

```ts
type ToolExecContext = {
 sessionId: string
 turnId?: string
 /** 本会话执行模型，`providerId/modelId`。这是配置，不是转录。 */
 modelKey?: string
 thinkingLevel?: ThinkingLevel
 signal?: AbortSignal
 log: (msg: string) => void
}
```

`turnId` 对宿主驱动的回合会被填充，并与对应的 `session:turnEnded` 事件（§5）的
`turnId` 一致。

### models（需要 `models.list`）
```ts
pi.models.list(input?: { kind?: "chat" | "embedding" | "all" }): Promise<PluginModelInfo[]>

type PluginModelInfo = {
  key: string                 // `${providerId}/${modelId}` — 第一个斜杠切开
  providerId: string
  providerName: string
  modelId: string
  label: string
  kind: "chat" | "embedding"  // 这个模型是做什么用的
  supportsReasoning: boolean
  thinkingLevels: ThinkingLevel[]
}
```

只返回已启用且已认证的 provider 行（API key、OAuth 或 `authKind: "none"`）。不含密钥。
`models.list` 也是面板桥通道，选择器页面可以自行填充。宿主传输不可用时返回空列表，不记警告（D080）。

不带参数时**只返回对话模型**，也就是 `kind` 出现之前的行为，因此已有插件不受影响。
`{ kind: "embedding" }` 只返回向量模型，`{ kind: "all" }` 两者都返回。无法识别的
`kind` 返回 `INVALID_ARGUMENT`，不会静默退回对话模型。

### provider OAuth（需要 `provider.oauth`）

OAuth provider 声明需要同时拥有 `provider.register` 和 `provider.oauth`、设置
`baseUrl`，并由插件主模块导出 `onProviderOAuth`。宿主只会为 manifest 中声明的
provider 调用该回调：

```ts
type PluginProviderOAuthRequest = {
  operation: "login" | "refresh"
  providerId: string       // 插件本地 provider 声明 id
  loginId?: string         // 仅登录时提供；传给 prompt/notify
  credential?: PluginProviderOAuthCredential // 仅刷新时提供；属于该 provider 的凭据
}

type PluginProviderOAuthCredential = {
  accessToken: string
  refreshToken?: string
  expiresAt?: number       // Unix epoch 毫秒
  accountLabel?: string
  headers?: Record<string, string>
}

type PluginProviderOAuthContext = { signal: AbortSignal }

onProviderOAuth(request, { signal }): Promise<PluginProviderOAuthCredential>
```

登录时，用户授权后回调返回凭据。刷新时，宿主把当前凭据传给同一回调，回调返回更新后
的凭据。宿主把凭据加密存于 provider 行对应的 OAuth secret 引用下，并串行执行刷新。
回调只能访问自己的 provider 声明凭据。宿主按请求向 Agent Runtime 传递解析后的访问令牌；
刷新令牌不会发给渲染进程或 Agent Runtime。每个 provider 声明只保存一个账号；退出登录会
清除凭据，但保留 manifest 所有的 provider 行。

插件可以使用宿主提供的登录界面，不必自行打开窗口：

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

`prompt` 支持 `text`、`secret`、`select` 和 `manual_code`。`notify` 支持非敏感的
`info`、`authUrl`、`deviceCode` 和 `progress` 事件；宿主会打开经过校验的 HTTP(S) 授权
链接，并报告浏览器是否成功打开。用户取消、插件卸载或宿主调用超时都会中止回调上下文
的 signal。使用宿主网络 API 请求 OAuth token 时，仍需 `net.fetch` 和
`manifest.net.domains`。该权限不提供通用宿主密钥 API。插件入口代码并非操作系统沙箱，
仍可使用原生 Node API，因此只应向可信代码授予该权限。

### session（需要 `session.read`）
```ts
pi.session.getLlmContext(): Promise<PluginLlmContext>
```

插件不能传入 session id。身份来自进行中的 `plugins.execute` 会话（D333 / D336）。
在工具执行之外调用会以 `INVALID_ARGUMENT` 失败。子代理行会被省略。插件自己
正在飞行的工具调用会从尾部剥掉。compaction 摘要替换检查点之前的历史。
合计内容上限 200k 字符。

### 会话自动标题（需要 `session.autoTitle`）

此能力与 `session.read` 分开：它不会开放任意转录窗口或消息查询，仅用于在回合完成后生成标题。

```ts
type PluginAutoTitleContext = {
  sessionId: string
  expectedTitle: string
  userPrompt: string // 第一条用户消息，最多 1,000 个字符
  assistantReply?: string // 第一条助手回复，最多 500 个字符
  modelKey?: string // 来自会话配置的 providerId/modelId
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

只有活动会话且标题来源仍为 `default` 时才返回上下文。该来源既覆盖新会话的占位标题，也覆盖
核心自己写入的确定性首条提示兜底标题，因此插件应预期 `expectedTitle` 是当前已派生的文本，
而不是本地化占位标题。宿主不会返回附件、工具调用、后续回合
或其他转录内容。标题长度为 1–80 个 Unicode 码点，并通过精确的 `expectedTitle` 比较并设置；
手动重命名或另一项更新发生后返回 `{ updated: false }`。两个方法都需要高风险权限
`session.autoTitle`，因为持有 `agent.complete` 的插件可能将首轮文本发送给模型。

2026-11-23 additive extension: with a separate high-risk `session.titleContext`
grant, `getAutoTitleContext` accepts `includeMaterial?: boolean` and
`summaryFingerprint?: string`; `setAutoTitle` also accepts the fingerprint.
Old calls and grants retain the contract above. Material is limited to 3,000
code points from that session's own paste files and six bounded reference names;
workspace contents are never read. Compaction mode returns only the matching
current summary (1,500 code points), current title and model identity, not a
transcript. A stale checkpoint or manual rename refuses the refresh write.
Metadata-only events are `session:promptSent` (`sessionId`, `turnId`) and
`session:compacted` (`sessionId`, `summaryFingerprint`); model switches are excluded.
`agent.complete` additionally accepts optional integer `maxOutputTokens` in
1..65,536, preserving existing calls when omitted; the title plugin uses 128.
The official `minih.session-titles` plugin owns model selection and generation;
the host no longer runs a built-in title completion. See the
[canonical API contract](../../../spec/07-plugins/03-plugin-api.md#session-auto-title-requires-sessionautotitle).

### 插件拥有的会话（P0/P1；需要对应权限）

插件只能导入和管理归属于自身的会话。来源必须在
`manifest.contributes.sessionSources` 中声明；主机提供本地化来源标签，并生成
持久会话 id 与消息 id。导入会话不会绑定工作区、provider 或 model；只有调用方显式
提供已有的 `projectId` 时才会绑定项目；原始导入值仍在 `get().history` 中返回。

```ts
type PluginSessionSourceContrib = {
  id: string
  label?: string | { en: string; "zh-CN": string }
}

pi.session.import(input: {
  source: string
  externalId: string
  title: string
  projectId?: number | null // 来自 pi.project.create；省略即未绑定
  projectPath?: string | null
  modelId?: string | null
  providerId?: string | null
  createdAt: string // RFC3339
  updatedAt: string // >= createdAt
  messages: Array<{
    role: "user" | "assistant" | "tool"
    content: string
    createdAt: string // 会话内单调递增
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

导入以 `(pluginId, source, externalId)` 幂等。`skip` 批量导入逐项继续，`fail`
批量导入在任一项失败时全部回滚。`trash` 隐藏会话但保留其转录本和来源；`purge`
同时删除两者并允许重新导入。读取、重命名和删除均按归属限制；未声明来源返回
`PERMISSION_DENIED`。

当会话显式绑定项目时，`projectId` 和 `bound.workspace` 报告该绑定，
`get().projectPath` 解析为绑定项目的当前路径；原始导入的 `projectPath` 保留在
`get().history` 中。

导入、重命名或删除成功后，Electron main 会为这次变更发送一次宿主拥有的
`sessionsChanged` 事件。渲染器沿用现有的 `refreshSessions()` 权威列表刷新链，
Projects 页面也会据此刷新持久项目索引；插件不需要、也不应自行发送侧栏事件。
通过该 API 创建的项目不会自动打开为侧栏项目标签，以保留现有的已关闭项目行为。

主机限制每会话 2,000 条消息、每批 100 个会话、每条消息 512 KiB、每个工具值
256 KiB、每个 payload 32 MiB、JSON 深度 8。每个插件每分钟最多 10 次单条导入、
5 次批量导入和 20 次删除。写入前会移除工具 `__pi*` 与 `minihAgent.*` 对象键。
P2/P3（会话创建、消息变更、任意重新绑定、provider/model 绑定、批量删除、标签）不属于本次接口。

### 用量（需要 `usage.read`）

面向用户仍可见的未删除会话，提供只读的**已完成回合事实行**。宿主只提供
每个 turn 一行的扁平事实——计数与标识符；绝不包含消息正文、转录投影或任何
写路径。**刻意不提供仪表盘形状**：连续天数、热力图、分模型占比、高消耗
排名都是插件在这些事实行之上自己的计算——日后调整指标口径也不会变成
SDK 的破坏性变更。

```ts
pi.usage.listTurns(input?: {
  fromMs?: number      // 含端点的窗口起点（epoch ms）；默认 toMs - 30 天
  toMs?: number        // 含端点的窗口终点（epoch ms）；默认当前时间
  projectId?: number | null
  sessionId?: string
  cursor?: string      // 上一次 nextCursor 返回的不透明分页游标
  limit?: number       // 1..=500 行；默认 200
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

语义：

- 只列出未删除会话的已完成 turn。用户删除的会话会从列表中消失。
- 行按 `endedAt` 升序 + keyset 游标排列，窗口填充时翻页依然稳定；仪表盘
  展示的排名是插件自己的排序，不是宿主的。
- 窗口跨度至多 365 天；`limit` 为 1..=500（默认 200）。Electron 侧先校验，
  宿主 RPC 边界按同样界限再次校验。缺省与 `null` 边界等价；空会话标题返回
  `null`。
- `usage_json` 缺失或畸形时 cache/reasoning 计数记 0——绝不返回残缺行。

### 长期记忆（需要 `memory.read`）

`pi.memory.list` 以只读、有界的投影列出学习记忆。它只返回用户范围或插件
指定的单个项目路径中的活跃笔记，不会暴露内部 `MemoryEntryRecord` 结构。

```ts
pi.memory.list(input: {
  scope: "user" | "project"
  path?: string      // project 范围必填：非空绝对文件夹路径
  kind?: "preference" | "feedback" | "fact" | "reference"
  limit?: number     // 1..=200，默认 50
  offset?: number    // >= 0，默认 0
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

语义：

- 主机只筛选 `status = 'active'`。响应绝不包含建议或归档笔记、删除标记、
  `superseded_by`、`source_session_id`、`source_message_ids`、`fingerprint`、
  `revision`、`use_count` 或 `last_used_at`。
- 项目路径由现有长期记忆范围解析器解析。已存项目组的根路径映射到组范围；
  其他路径映射到其规范路径。没有长期记忆的路径返回空列表。API 不枚举项目，
  也不泄露范围键。
- 当 `settings.learnedMemoryRead` 为 `false` 时，Electron main 返回
  `{ readEnabled: false, entries: [], nextOffset: null }`，且不调用
  `plugin.memory.list` 主机 RPC。该设置缺省时默认开启。
- 列表操作没有副作用：不会更新 `use_count` 或 `last_used_at`，也不会记录索引捕获。
- 行按管理器顺序 `updated_at DESC, id ASC` 排列。主机多取一行作为前瞻；有更多行时，
  `nextOffset` 为 `offset + entries.length`，否则为 `null`。
- Electron main 校验范围、绝对路径、种类和边界；主机再次校验，错误码为 1002
  （`INVALID_PARAMS`），且不回显无效输入。
- 现有插件 API 审计记录调用、结果和条目数，但不记录笔记内容。

### 会话归档（需要 `conversation.read`）

`pi.conversations.*` 是只读的会话归档（ADR conversation-archive）。Host 把生效中的
转录投影成轮次，脱敏之后再返回；插件永远不读 `pi.sqlite`，也不读 JSONL 文件，投影里
不含思考过程、工具返回结果、附件或 system 消息。每次调用还会在 Electron main 里由
本设备的 `learnedMemory.archive` 开关把关。

```ts
pi.conversations.changes(input?: {
  cursor?: string  // 上一页返回的 nextCursor，对插件不透明
  limit?: number   // 1..=100，默认 50
}): Promise<{
  enabled: boolean
  items: Array<{
    sessionId: string
    title: string
    createdAt: number  // epoch ms
    updatedAt: number  // epoch ms，取会话行与摘要行中较新的时间
    project: { name: string; path: string; gitRemote?: string } | null
    lastSeq: number            // 该会话已有的最大消息序号
    summaryRevision: number | null  // 尚未生成摘要时为 null
    removed: boolean           // 已删除、已彻底删除，或已排除学习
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
  fromTurn?: number  // 从第几轮开始，0 起，默认 0
  limit?: number     // 每页 1..=200 轮，默认 50
}): Promise<{
  turns: Array<{
    index: number
    startedAt: number  // epoch ms
    user: string
    assistant: string
    tools: Array<{ name: string; line: string; isError: boolean }>
    compaction?: string  // 从该轮起生效的压缩检查点
  }>
  nextTurn: number | null
  lastSeq: number
}>
```

语义：

- **只有脱敏后的投影。** `user` 与 `assistant` 都取自 text 块；每次工具调用压成一行
  ——工具名加它的关键参数（`command`、`path`、`pattern`、`id`，其它工具取参数 JSON
  的前 160 个字符），失败时才带 `✗`。单轮文本上限 16 KiB。思考、附件、`result`
  载荷与 system 消息永远不会出现。每一行都先过 Host 的片段脱敏，把形似凭据的片段
  替换成 `[REDACTED:<kind>]`。
- **开关按调用时读取。** `learnedMemory.archive` 关闭时，`changes` 直接返回
  `{ enabled: false, items: [], nextCursor: null }` 且不访问 Host；`summary` 与
  `transcript` 返回 `PERMISSION_DENIED`——指名某个会话的请求不能把「归档关闭」读成
  「从未归档」。缺省即关闭；读取设置失败也按关闭处理。
- **变更流只向前翻页。** `nextCursor` 对插件不透明，由已存储的时间戳派生，因此插件
  重启后能接着上次的位置。会话与删除通知共用一条有序流：游标表示调用方已处理到的
  位置，返回的是它之后的一切，按 `(updatedAt, sessionId)` 合并。
- **没有摘要不等于没有可写的东西。** 从未生成摘要的会话会带 `summaryRevision: null`
  和当前的 `lastSeq` 出现在流里，因为原文并不依赖模型：可以先写 L3，等后续页面报告
  revision 时再重写摘要。正因如此，每日 token 预算用尽或模型调用失败时推迟的只是
  L2，L3 不受影响。
- **删除通知至少送达一次。** 读请求从不删除那条不含内容的删除记录。插件收到页面后、
  删除文件前就退出的情况，下次带同一游标请求时仍会看到同一条 `removed: true`，
  用户删掉的内容就不会留在同步文件夹里。只有请求能证明已处理时才会清理：它的游标
  已经越过该通知（后续读取从这个位置开始），或者该 sessionId 又存在了、活动行本身
  就是最新状态。因此 `deletedAt` 恰好等于游标位置的记录，只要按 id 次序还没被越过，
  就会再送达一次，绝不会被静默跳过。
- **同一会话在各台电脑上的身份稳定。** `project.gitRemote` 由 `origin` URL 归一成
  `host/owner/repo`，URL 中的凭据会被去掉，worktree 的 `.git` 文件会追到主仓库。
- **原文分页跟随生效中的转录**，绝不使用已被丢弃的重新生成分支，因此 `fromTurn` /
  `nextTurn` 与用户看到的内容一致。
- Electron main 在派发前校验形状与边界，Host 再校验一次，并以 `INVALID_PARAMS`
  （`1002`）或 `NOT_FOUND`（`1007`）返回错误且不回显输入。
- 调用审计只记录调用与条目数，从不记录内容。

### 会话协作（需要 `desktop.control`）

官方 Session Orchestrator 组合了已审查的 desktop-control 目录；这不是第二套 session API，
也不会暴露 Electron 通道或本地 MCP bearer token。

```ts
type SessionCollaborationOperation =
  | "session/collaboration/spawn"
  | "session/collaboration/send"
  | "session/collaboration/status"
  | "session/collaboration/result"
  | "session/collaboration/cancel"

// 所有调用均使用 pi.desktop.invoke({ operation, args: [input] })。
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
type StatusInput = { sessionId: string }
type ResultInput = { sessionId: string; messageId?: string; turnId?: string }
type CancelInput = { sessionId: string; messageId?: string }
```

`spawn` 返回真实持久目标 `sessionId` 和宿主投递 `messageId`。`send` 可以双向寻址已有
Session ID，并复用该会话的项目、模型、上下文和权限配置；`messageId` 只标识一条投递，
不是 worker 身份。`status` 和 `result` 是有界投影，不会加载完整转录本。`cancel` 只中断
精确的排队投递或绑定回合，并保留目标会话及其历史。

`spawn` 中显式指定的 `modelKey` 属于 AI 自动调度的模型选择，需要该模型自身的
`ModelBinding.availableForSubagents` 许可；对用户未勾选的模型，宿主在创建 worker 之前
返回 `PERMISSION_DENIED`。省略 `modelKey` 仍然是继承——先取已勾选的模型，否则取默认
模型——显式写出默认模型自己的键同样按继承处理，而不是一次选择
（ADR subagent-model-opt-in）。

`spawn` 和 `send` 仅在插件当前 Agent 工具调用期间有效。broker 注入 `pluginId`、来源
`sessionId`、来源 `turnId` 和调用身份；插件参数不能提供或覆盖这些字段。面向用户的插件
面板可使用自有插件身份调用 `cancel`，但不能用该路径发送或创建工作。宿主执行来源权限
上限、Agent 模式目标、收件箱和 worker 限制、幂等性以及有界自主跳数。请求的完成回调是
宿主拥有的 `completion` 消息，链接到源投递，并且只在实际目标回合结算后最多创建一次。
回调是会话数据，不是新的用户授权；完成消息不会触发另一个回调。

渲染器可以读取单独的侧边栏协作投影，但插件面板不能绕过此网关调用变更操作。

### agent.complete（需要 `agent.complete`）
```ts
pi.agent.complete(input: {
  modelKey: string
  thinkingLevel?: ThinkingLevel
  system?: string
  messages?: Array<{ role: "user" | "assistant"; content: string }>
  includeSessionContext?: boolean
}): Promise<{
  text: string
  modelKey: string
  thinkingLevel?: ThinkingLevel
  usage?: MessageUsage
}>
```

宿主解析凭据，并发起 `tools: []` 的一次性补全；插件拿不到密钥。独立提示词增强插件会在
`onComposerTransform` 回调中使用此 API。`includeSessionContext: true` 还需要 `session.read` 以及进行中的
工具会话。system ≤ 32 KiB；消息合计 ≤ 200k 字符；每个插件每滚动 60 秒 8 次
（`RATE_LIMITED`）；预算 90 秒（`TIMEOUT`）。

### 剪贴板/外壳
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

`openExternal` 解析 `url`，只打开 `http:`、`https:` 和 `mailto:`（D330 / ADR 0168）。
其他 scheme 以 `INVALID_ARGUMENT` 失败。

### browser（需要 `browser.cdp`）
```ts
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

当前访客页是宿主拥有的 `WebContentsView`（`persist:work-browser`），各资源标签保留自己的页面。
后台会话导航保留给该会话上次选中的标签；尚无标签时由首个标签消费，不导航或返回其他会话的页面。
`setBounds` 相对调用插件视图的内容区，并被夹紧，因此访客页不能盖住聊天/输入框。
`cdp` 默认拒绝；cookie、storage、target 和网络拦截方法以 `PERMISSION_DENIED` 失败。
代理调用的会话身份来自进行中的 `plugins.execute` `sessionId`，而不是插件参数（D333 / ADR 0170）。
页面操作（`navigate`、`action`、`openExternal`、`getState`、snapshot、screenshot 和 CDP 调用）
仅在 Browser 视图可见时可用。视图隐藏时调用会以 `UNAVAILABLE` 失败；应通过 `BrowserPreview`
请求宿主显示 Browser 视图后再继续。

截图（包括原始 `Page.captureScreenshot` CDP 调用）有 30 秒的宿主端期限。超时会以 `TIMEOUT` 失败，
宿主会分离卡住的 CDP 会话并释放该页面的截图队列，使后续截图可以重新连接并继续。其他 CDP 方法
沿用现有超时行为。

`getHistory` 返回由主机明确记录的条目，按最新优先排列，文本和图片按捕获时间混排。
通过 `writeText` 写入的内容，以及 Composer 用户主动粘贴事件提供的内容会被记录；主机
不会在后台轮询或重新读取系统剪贴板。连续相同内容会合并并刷新时间戳。历史只保留在
内存中，最多保留 30 天、500 条和 256 MiB；单条文本最多 100 KiB UTF-8 字节，图片
最多 50 MiB。图片统一返回 PNG 字节及像素尺寸。没有粘贴过的复制内容不会被记录。

`navigate` 在当前主框架导航提交（含重定向）时返回，不等待慢图片或子框架。
`browser:state` 立即报告加载状态，导航失败时可带 `loadError`。
可选的 `sessionId`、`tabId` 标识宿主管理的工作面板目标；插件不能通过导航参数指定这些身份。
拥有高风险 `browser.cdp` 权限后，`navigate` 可以通过绝对路径或 `file:` URL 打开任意已存在的本地文件。
相对路径仍以工作区为根。本地文件页面可导航到其他已存在的本地文件；网页仍只能通过文件链接访问工作区内文件。

### 服务（需要 `background.service`）
```ts
pi.services.register(service: {
 id: string // must match a contributes.services[].id
 start: (ctx: { log: (msg: string) => void }) => Promise<void> | void
 stop?: () => Promise<void> | void
}): void

pi.services.unregister(id: string): Promise<void>
```

注册是本地簿记：它记录处理程序，以便经纪人可以
打电话给他们。主机在卸载前调用 `onLoad` 和 `stop` 之后调用 `start`，并且
根据 [05-plugin-lifecycle.md](/zh-CN/spec/07-plugins/05-plugin-lifecycle) 重新启动崩溃的插件。
`start` 在一个进程内是幂等的——在已经运行的进程上进行第二次启动
服务是无操作的。

### 总线（需要 `bus.publish` / `bus.subscribe`）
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

`topic` 必须出现在 `contributes.bus.publish` 中； `pattern` 必须出现在
`contributes.bus.subscribe`。发布者被排除在自己的扇出之外。帽子
威胁模型位于 [04-plugin-security.md](/zh-CN/spec/07-plugins/04-plugin-security) §5.1 中。

### 网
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

`fetch` 原样返回上游响应 —— `status`、`headers`、`bodyText` —— 所以 `429`
是插件能读到的数据（`Retry-After` 也在里面），而不是被主机藏起来的错误。宿主
不重试、不限流、也不重新发起请求：遇到 `429` 之后的重试与退避是插件自己的
策略，响应头就是插件唯一能拿到的退避信号。失败的调用（`status >= 400`）在
审计里记为 `ok: false`，并在响应声明了延迟时附带它通告的 `retryAfter`（§7）。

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

需要 `net.websocket`。`connect` 会和 `fetch` 一样被严格限制在
`manifest.net.domains` 之内，`connect` / `close` 会记入审计。帧以宿主事件的
形式到达：`net:websocket:open`、`net:websocket:message`、`net:websocket:close`、
`net:websocket:error`，每个都带着持有它的 `socketId`，用 `pi.events.on` 订阅。
只有持有该套接字的那个插件会收到它们。

套接字由宿主持有，所以插件不能超过四个套接字，不能发送或接收大于 1 MiB 的帧，
也不能排队超过 4 MiB 的未发送数据；每一种都会被拒绝（`LIMIT_EXCEEDED`），或者
直接关闭连接，而不是让宿主的内存继续增长。一次 connect 会带上 `headers` 与
`protocols`，所以按连接认证的端点无需把凭证暴露给插件代码。拒绝会说明原因：
非 `ws(s)` 的 URL 或畸形的协议令牌是 `INVALID_ARGUMENT`，握手没有完成是
`TIMEOUT`，握手失败是 `CONNECT_FAILED`，套接字不属于该插件是 `NOT_FOUND`，
主机不在白名单内是 `PERMISSION_DENIED`。

### 桌面控制（需要 `desktop.control`）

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

这是第一方插件通往与可选启用的本地 MCP 控制平面共用同一份已审查操作目录的
网关（ADR 0203 / D370）。两份目录的差异仅在于标记为 plugin-only 的操作：六个
`session/collaboration/*` 操作可以通过该网关调用，却被刻意排除在 MCP 可见目录
之外（`tools/list`、`minih_control_describe` 以及 `minih_agent_invoke` 的枚举），
因为它们需要已认证的插件调用上下文，且渲染器没有任何变更通道。返回的目录省略
Electron 通道名，插件也永远拿不到 MCP bearer token。调用复用控制器、IPC 处理器、
生命周期检查、完成事件和审计边界；插件无法触达任意 Electron IPC。

`dangerous` 操作（删除会话、更改权限模式、批准工具）需要两次答复。
`confirm: true` 是插件的知会，必须先给出（否则返回
`CONFIRMATION_REQUIRED`）。随后宿主在原生对话框中询问用户，对话框点名目录中
的操作 id、目录描述和一段参数预览；对话框绝不显示插件或模型撰写的文本，
因此一份被提示注入的转录本无法把 `session/delete` 重新包装成无害的东西。
对话框被关闭、被拒绝，或宿主没有对话框服务，都会在触达控制器之前以
`PERMISSION_DENIED` 失败。调用会连同插件 id、操作、风险等级和结果状态一起
记入日志；参数值不会复制进审计条目。

### 麦克风面板（需要 `ui.microphone`）

只有当清单声明且用户授予了 `ui.microphone` 时，隔离面板才可以通过浏览器
媒体 API 请求麦克风音频：

```ts
navigator.mediaDevices.getUserMedia({ audio: true })
```

宿主的权限处理器为该面板放行 `media` 权限，并继续拒绝摄像头和其他所有
设备权限。插件拿不到原生麦克风句柄或宿主密钥；浏览器的语音识别和语音合成
仍由页面持有。面板应提供文本回退，并通过其无障碍状态播报权限或识别失败。

### 音频（需要 `audio.capture.background` / `audio.playback.background`）

**可以调用，但本条分支尚未实现设备后端。** `pi.audio` 存在于插件宿主进程
中，恰好暴露下面这十个方法。每个方法都保留自己的权限要求：六个采集方法
（`getInputDevices`、`openInput`、`closeInput`、`getCaptureState`、
`onInputFrame`、`offInputFrame`）需要 `audio.capture.background`，四个播放
方法（`openOutput`、`writeOutput`、`stopOutput`、`closeOutput`）需要
`audio.playback.background`。没有授权时调用会被拒绝为 `PERMISSION_DENIED`，
并按权限名记入审计，与其他所有需要把关的 API 完全一致。拿到授权后宿主仍然
没有设备后端，所以每次调用都会以带错误码的 `UNSUPPORTED` 拒绝：消息是
`host api not available: audio.<method>`，审计条目是
`{ api: "audio.<method>", ok: false, errorCode: "UNSUPPORTED" }`。八个异步
方法用这个错误拒绝；`onInputFrame` / `offInputFrame` 是无法 reject 的同步
注册辅助函数，因此它们直接抛出带同一个 `code: "UNSUPPORTED"` 的 `Error`，
而不是注册一个永远不会触发的处理器。不会有任何东西接触设备，也不会产生
任何帧。`onInputFrame` 是注册回调 —— 它不是事件名 —— 帧形状见
`packages/plugin-sdk/src/index.ts` 中的 `PluginAudioInputFrame`。等设备服务
落地后，权限和这个表面都保持不变，只有拒绝会被真实行为取代：设备由宿主
持有，插件只交换 PCM16 帧，永远拿不到设备句柄、`MediaStream`、操作系统
设备路径或 Node 流，每个插件只允许一条输入流，禁用、卸载或崩溃会停止采集
并丢弃已排队的播放。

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

### 键盘（需要 `keyboard.globalShortcut`）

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

宿主 —— 而不是插件 —— 持有 Electron 的 `globalShortcut`。插件把一个加速键
映射到自己的一条命令，由宿主完成注册、冲突检查、触发和释放；插件永远
拿不到键盘钩子、`before-input-event`、原始输入设备或按键事件流，一次触发
也只是属于该插件的一条命令。

`command` 必须已经由调用插件注册；否则以 `INVALID_ARGUMENT` 失败。被操作
系统保留、被 Minih-Agent-Desktop 自己当前占用（默认 `Alt+Space` 打开插件启动器、
`Alt+Shift+W` 呼出或隐藏窗口；用户改绑后释放出来的加速键可以再次被插件使用）或
已被另一个插件持有的加速键会被拒绝而不是被抢走，被拒绝的重新注册会保留原来
的绑定。拒绝是返回的结果，不是抛出的异常：
`registerGlobalShortcut` 以 `registered: false` 解析，并带 `error` 为
`SHORTCUT_CONFLICT`、`SHORTCUT_UNAVAILABLE`（平台拒绝）、
`INVALID_ACCELERATOR` 或 `LIMIT_EXCEEDED`（每个插件最多 8 条）。
`UNSUPPORTED` 和 `INVALID_ARGUMENT` 会抛出。用同一个 `id` 再次注册会替换
该条目的加速键。

每条带 `default` 的 `contributes.globalShortcuts` 条目会在插件加载后由宿主
注册，但仅当它的命令确实注册成功；没有 `default` 的条目等待
`registerGlobalShortcut` 调用。`unregisterGlobalShortcut` 删除一条条目，
未知 id 时什么都不做；`listGlobalShortcuts` 列出宿主当前为调用插件持有的
条目。禁用、卸载和崩溃时全部释放，注册 / 注销都会记入审计。

### 宿主能力（phase 2B）

六组能力让宿主代插件持有资源。凭据 API 代为使用保存的值，不主动把值交给插件；
这不是操作系统沙箱。见 [ADR plugin-host-capabilities](/zh-CN/adr/plugin-host-capabilities)
和 [04-plugin-security.md](/zh-CN/spec/07-plugins/04-plugin-security) §8.3。

**实现状态。** `pi.net.tcp`、`pi.credentials.list` / `requestAdd` /
`requestRemove`、`pi.notify.center`、`pi.inbound.getReceivers`、
`inbound:webhook`、`schedule:fire` 和 `pi.tasks.*` 已实现。插件任务最高为 `accept-edits`；按动作审批可用前显式请求 `auto` 会被拒绝。
`pi.net.fetch`、`pi.net.websocket.connect` 与 `pi.net.tcp.connect` 支持
`credentialRef` 注入，最后一项仅限 `imap` 槽位。`pi.mail` 仍仅注册；调用前应
检查是否存在（§8）。

```ts
// credentials.use：宿主注入用户填写的槽位；插件只能读到配置状态、实例 id 与
// 非 secret 字段值。
pi.credentials.list(): Promise<Array<{
  id: string;
  configured: boolean;
  /** 仅声明了 `multiple` 的槽位出现。 */
  multiple?: true;
  /** 清单自己声明的上限；没声明就不出现。 */
  max?: number;
  /** 宿主的硬上限；达到该计数即 `CREDENTIAL_LIMIT`。 */
  limit?: number;
  /** 仅声明了 `multiple` 的槽位出现，按创建顺序。 */
  instances?: Array<{
    instanceId: string;                    // 宿主生成的不透明 id
    label: string;                          // 槽位 `labelField` 的值
    publicFields: Record<string, string>;   // 仅非 secret 字段
    configured: true;
  }>;
}>>
// 由宿主自己的表单收集值；插件只拿到实例 id。
pi.credentials.requestAdd(slotId: string): Promise<{ instanceId: string } | { cancelled: true }>
pi.credentials.requestRemove(
  slotId: string,
  instanceId: string,
): Promise<{ removed: true } | { cancelled: true }>
pi.net.fetch(input: { …; credentialRef?: string })
pi.net.websocket.connect(input: { …; credentialRef?: string })

// net.tcp（需要 `net.tcp`；端点在 manifest.net.tcp 内，除非凭据指向用户自填的服务器
// —— 见 02 §5.5.2）
pi.net.tcp.connect(input: {
  endpoint?: { host: string; port: number }
  credentialRef?: string   // 仅 `imap` 槽位；同时需要 `credentials.use`
  timeoutMs?: number
}): Promise<{ connectionId: string; authenticated?: true; protocol?: "imap" | "pop3" }>
pi.net.tcp.send(input: { connectionId: string; data: string | Uint8Array }): Promise<void>
pi.net.tcp.close(input: { connectionId: string }): Promise<void>
// 事件：net:tcp:open | net:tcp:data | net:tcp:close | net:tcp:error

// inbound.webhook —— 没有开放端口的方法；端口归宿主。
pi.inbound.getReceivers(): Promise<Array<{ id: string; url: string; enabled: boolean }>>
// 事件：inbound:webhook { webhookId, method, headers, bodyText, sourceIp, receivedAt }

// scheduler —— 没有上定时器的方法；时钟归宿主。
// 事件：schedule:fire { scheduleId, firedAt, missed: number }

// mail.draft —— 只写草稿，从不发送。
pi.mail.draft.create(input: {
  to: string[]; cc?: string[]; subject: string; bodyText: string
}): Promise<{ draftId: string }>

// mail.send —— 宿主自己连接、登录、投递；插件只拿到结果。
pi.mail.send(input: {
  credential: { slot: string; instanceId?: string }
  endpoint?: { host: string; port: number } // 必须是 manifest.net.tcp 里声明的条目
  envelope: { from: string; to: string[]; cc?: string[]; bcc?: string[] }
  mime: Uint8Array
  timeoutMs?: number
}): Promise<{ accepted: string[]; rejected: string[]; messageId?: string }>

// notify.center —— 写一条持久通知中心记录，不是一次性横幅。
pi.notify.center(input: {
  kind?: "alert" | "digest"   // plugin.alert（默认）或 plugin.digest
  title: string; body?: string
  link?: { view: string } | { command: string } // 本插件声明的目标
  dedupeKey?: string          // 同一个 key 再次提交会更新原记录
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
pi.tasks.get(input: { taskId: string }): Promise<{ task: … }> // 与 list 的一行相同
pi.tasks.send(input: { taskId: string; prompt: string }): Promise<void>
pi.tasks.stop(input: { taskId: string }): Promise<void>
```

语义：

- **宿主代用凭据。** `credentialRef` 指向声明的槽位；调用需要 `credentials.use`
  和对应网络权限。即使有 `net.anyHost`，目标也须同时位于槽位 `scope.domains` 与
  `manifest.net.domains` 内，否则发送前以 `PERMISSION_DENIED` 拒绝。引用无效或
  未声明返回 `INVALID_ARGUMENT`；槽位未配置返回 `CREDENTIAL_NOT_CONFIGURED`。
  每条路径的检查顺序都一致：权限 → 出站白名单 → 槽位 → `scope ∩ net` → 读值。
- **实例。** 声明了 `multiple` 的槽位以 `"<slotId>#<instanceId>"` 寻址。只写槽位
  返回 `CREDENTIAL_INSTANCE_REQUIRED`；实例不存在返回 `CREDENTIAL_NOT_CONFIGURED`；
  给单值槽位加实例后缀是 `INVALID_ARGUMENT`。`credentials.list` 报告 `instances`，
  插件据此区分自己的账号，而每个实例的 `publicFields` 只包含槽位的非 secret 字段——
  `secret` 字段不出现在任何回答里。
- **宿主对话框。** `requestAdd` 与 `requestRemove` 请**宿主**弹出自己的表单；用户输入
  的值经渲染层 → Main → host-core，从不经过插件进程。`requestAdd` 回答新实例的
  `instanceId`，`requestRemove` 回答 `removed: true`，用户关闭表单时两者都回答
  `{cancelled: true}`。拒绝码：达到 `multiple.max` 为 `CREDENTIAL_LIMIT`；同一插件
  已有待处理对话框、以及用户刚刚关闭对话框后 30 秒内为 `CREDENTIAL_DIALOG_BUSY`
  （模态框会遮住应用，立刻重试等于把窗口从用户手里抢走）；宿主窗口不在前台为
  `CREDENTIAL_DIALOG_UNAVAILABLE`（后台插件不能打断用户）。用户已作答（保存或确认）
  的对话框不进入冷却。存储层的拒绝（非法或
  重名的显示名）以带码错误返回，不返回宿主自己的文本。
- `basic` 字段为 `username` / `password`，`bearer` 为 `token`，`header` 为
  `name` / `value`，`oauth2` 为 `accessToken`；不实现 OAuth 刷新。HTTP 和
  WebSocket 拒绝 `imap`。设置保存时整体替换槽位，已保存值不回显。
  `credentials.list` 只返回 id 和配置状态布尔值。
- 带凭据的 fetch 拒绝跨源重定向，不发送第二跳。HTTP 响应会去掉 `Authorization`、
  `Proxy-Authorization` 和注入头名。响应体、WebSocket 帧以及 IMAP 登录之后的 TCP
  流都不过滤，远端服务或邮件服务器可能回显凭据；插件入口不是沙箱，请只安装可信
  插件。
- **`net.tcp` 端点是字面的。** `endpoint` 必须出现在 `manifest.net.tcp` 内
  （按清单自身的规范化结果比较主机与端口），否则 `PERMISSION_DENIED`。`tls`
  来自清单条目，绝不来自调用；TLS 始终校验证书，并以端点主机作为 SNI。每个
  插件最多**八条**连接，包含连接中和关闭中的连接；下一条以 `LIMIT_EXCEEDED`
  被拒。上限从四条提高，是因为邮件插件要为每个账号常驻一条 IMAP 空闲连接
  （ADR plugin-host-capabilities §4）；缓冲、超时与 TLS 规则不变。对未知或已关闭的句柄调用 `send` / `close` 返回 `NOT_FOUND`。连接默认
  超时 15 秒，最长 60 秒；建立后没有空闲超时，待写缓冲上限为 1 MiB。TCP
  不使用用户 HTTP 代理。
  `open`、`data`、`close`、`error` 事件只投递给所属插件；数据事件携带
  `{ type: "data", connectionId, data: Uint8Array }`，二进制 IPC 编码沿用
  WebSocket 的结构化克隆，发送的字符串按 UTF-8 编码。TCP 是字节流而非帧协议。
  卸载、禁用、崩溃、覆盖安装和应用退出时关闭连接；`connect` / `close` 记入审计。
  流量按端点和本地日历日累计，关闭连接时及每 60 秒刷写，卸载插件时删除。
  退出时最后一次刷写最多等待三秒；刷写失败或超时会记入审计，未持久化的计数
  可能随进程退出而丢失。
- **TCP 上的 `credentialRef` 是一次由宿主完成的 IMAP 登录。** 这里只接受 `imap`
  槽位：另外四种 HTTP 类型在 TCP 上返回 `INVALID_ARGUMENT`，而 `imap` 仍被
  `fetch` 与 `websocket.connect` 拒绝。调用除 `net.tcp` 外还需要
  `credentials.use`，且端点必须是 `manifest.net.tcp` 中声明的条目、其主机同时
  落在槽位的 `scope.domains` 内；没有 `scope` 的槽位不授权任何目标。任一条件不
  满足都在建立套接字之前返回 `PERMISSION_DENIED`；未声明的槽位，或缺少
  `username` / `password` 的槽位返回 `INVALID_ARGUMENT`，尚未填写的槽位按上文返回
  `CREDENTIAL_NOT_CONFIGURED`，登录无法编码的值（CR、LF、NUL）返回
  `CREDENTIAL_REJECTED`。
  宿主只讲 IMAP，且只走隐式 TLS：清单条目必须带 `tls: true`，宿主从不发送
  `STARTTLS`，也从不升级明文连接，因此对 `tls: false` 端点传入 `credentialRef`
  返回 `PERMISSION_DENIED`。这里没有 SMTP 路径，除 PLAIN 与 `LOGIN` 命令外没有
  其他 SASL 机制（没有 XOAUTH2）。已验证的套接字建立后，宿主读取 greeting
  （`* PREAUTH` 不发任何凭据即完成登录；不是 `* OK` 的 greeting 被拒），从 greeting
  中取 `[CAPABILITY …]` 或改用 `CAPABILITY` 查询，然后：服务器同时声明
  `AUTH=PLAIN` 与 `SASL-IR` 时以一行 SASL-IR 发送 `AUTHENTICATE PLAIN`；只声明
  `AUTH=PLAIN` 时发送 `AUTHENTICATE PLAIN` 并在续行发送 base64；否则改用
  `LOGIN "user" "pass"`。服务器声明 `LOGINDISABLED`，或只有 LOGIN 可用而用户名／
  密码含非 ASCII 字符时返回 `CREDENTIAL_REJECTED`。
  `connect` 只在收到带标签的 `OK` 后 resolve，此时结果带 `authenticated: true`。
  登录由宿主独占：greeting、capability 应答和登录往返都不会作为 `data` 事件交给
  插件，宿主生成的事件、错误和审计也不带凭据值或登录记录。任一阶段的 `NO`、
  `BAD`、`BYE`、格式错误的 greeting，或超过 64 KiB 的登录行返回
  `CREDENTIAL_REJECTED`，连接被丢弃而不是以半开状态交给插件；TLS 失败按证书与其它原因
  分别返回 `TLS_CERTIFICATE`、`TLS_FAILED`，套接字失败返回 `CONNECT_FAILED`，都不带对端
  文本。同一个 `timeoutMs` 覆盖拨号、TLS 握手和登录（默认 15 秒，最长 60 秒），超时返回
  `CONNECT_FAILED`。连接中的套接字
  只记端点、槽位 id、`imaps` 协议和结果，绝不记值或登录记录。
  登录之后的 TCP 仍然是透明的：`connect` 一旦 resolve，插件的写入与服务端的字节
  原样转发、不做过滤，与没有凭据的连接完全相同。邮件服务器拿到了账号密码，因此
  可以在该流里回显这个值，也可以回显它持有的任何内容，宿主既不检查也不脱敏；
  插件代码若记录或转发这段流，同样可能泄露它。透明本身就是契约，所以这里的保护
  是凭据不交给插件，而不是对端保持沉默。
- **STARTTLS、POP3，以及用户自填的服务器。** 声明了 `userEndpoint` 的槽位把服务器与
  账号一起保存，宿主只连那一台（02 §5.5.2）：`endpoint` 可以省略，插件若给出就必须与
  存下的主机和端口一致。`security: "tls"` 就是上面的流程；`security: "starttls"` 先连
  明文端口，读问候语，要求能力里有 `STARTTLS`（IMAP）或 `CAPA` 里有 `STLS`（POP3），
  发出命令并要求对方同意，之后才带证书校验与 SNI 升级。服务器没有声明升级，或声明之后
  拒绝执行，都是 `STARTTLS_UNAVAILABLE`——宿主绝不回退到明文——升级达成之后才到的字节
  是 `TLS_FAILED`。登录行放不下的凭据（内含换行或 NUL）在拨号之前就被拒绝，两种加密方式
  都一样，所以 STARTTLS 会话不会停在「已升级、未认证」的状态。明文阶段的能力全部丢弃并
  在 TLS 上重读，敌意的升级前回答因此无法
  选中更弱的登录方式。POP3 在 `CAPA` 声明 `SASL PLAIN` 时用 `AUTH PLAIN`，否则用
  `USER`/`PASS`；两种协议对凭据被拒都回答 `CREDENTIAL_REJECTED`，用户自填服务器成功时
  `connect` 会带 `protocol: "imap" | "pop3"`。没有 `credentialRef` 的连接永远到不了它。
  **失败码。** 请求已被接受、但连接失败的 `net.tcp.connect` 只用下面这些名字、别无其它，
  插件因此能为每种情况给一句提示：`CONNECT_FAILED`（TCP 连不上，或超时到期）、
  `TLS_CERTIFICATE`（证书过期、不受信任，或名字不匹配）、`TLS_FAILED`（TLS 阶段因其它原因
  失败，包括升级根本没有开始、以及握手之前到达的字节）、`STARTTLS_UNAVAILABLE`（服务器
  没有声明升级，或声明之后拒绝执行；宿主绝不回退明文）、`CREDENTIAL_REJECTED`（服务器拒绝
  了登录，或存下的值根本无法用于登录）。连接尝试之前就已决定的拒绝保留各自的码：
  `INVALID_ARGUMENT`、`PERMISSION_DENIED`、`CREDENTIAL_NOT_CONFIGURED`、
  `CREDENTIAL_INSTANCE_REQUIRED`、`CREDENTIAL_INVALID`、`CREDENTIAL_LIMIT`、
  `LIMIT_EXCEEDED`、`NOT_FOUND`。另有两个名字属于账号的代理：`PROXY_FAILED`（连不上
  代理、握手失败，或代理拒绝建立隧道）与 `PROXY_AUTH_FAILED`（代理拒绝了代理凭据）。
  两者都是固定文案，绝不引用代理的原始应答或任何凭据。
- **用户为某个账号配置的代理。** 声明了 `userProxy` 的槽位（02 §5.5.3）把代理存
  在账号里，宿主只在带该实例 `credentialRef` 的连接上才走它：代理和自填服务器
  一样，没有凭据引用就到不了。它改变的是**怎么**到达已授权的端点，而不是**哪个**
  端点——预设端点的清单与 scope 检查、自填端点的存值一致检查，都与原来完全一样。
  没有退路：账号有代理而代理失败，连接就失败。HTTP 用 `CONNECT host:port` 建隧道
  （可带 `Proxy-Authorization: Basic`，任何 2xx 都算成功，407 是
  `PROXY_AUTH_FAILED`）；SOCKS5 先声明无认证，账号有代理登录时再加用户名/密码
  （RFC 1929），随后 `CONNECT`；除非账号存的是 IP 字面量，地址按域名（`ATYP 0x03`）
  交给代理解析。**邮件服务器的主机名交给代理**，绝不在本地解析；代理应答之后多出来
  的字节一律当作邮件服务器的数据——STARTTLS 时那就是问候语，因此两个阶段之间不会
  丢字节。TLS 不变：隐式 TLS 用**邮件服务器**的名字校验证书（绝不用代理的名字），
  STARTTLS 仍在隧道上的明文套接字里协商。同一个 deadline 覆盖代理握手、TLS 握手和
  登录，飞行中的连接同样占用每插件的连接上限，审计记录代理类型、主机和端口——绝不
  记录它的凭据。协议本身无法隐藏的一点也写明：代理登录是明文到达代理这一跳的，所以
  这个功能面向用户自己的或局域网内的代理。
- **入站 webhook 只投递，不回答。** 存在启用且获授权的接收器时，宿主监听 37124；
  端口占用时使用持久化的回退端口。绑定和来源过滤见
  [ADR plugin-webhook-listener-boundary](/zh-CN/adr/plugin-webhook-listener-boundary)。
  不允许的来源返回 `403`，未知路径 `404`，非 POST `405`，令牌缺失或错误 `401`，
  请求体超限 `413`，速率超限 `429`。持久化后才返回 `202`，插件不能控制响应。
  令牌头被移除，头名转小写，最多保留 64 个头且每个值截断至 4096 字符。宿主的
  `body_ref` 文件保存方法、头部及 UTF-8 正文，不含令牌。所有插件处理器完成后才
  标记已投递；未确认事件在重启或重载后补投，保证至少一次，保留七天。
  `getReceivers` 只返回接收器 ID、URL 和启用状态，绝不返回令牌。
- **定时器不花额度。** `schedule:fire` 针对已声明的
  `contributes.schedules[].id` 触发，不涉及模型回合。`missed` 表示上次触发以来
  跳过了多少个时间点；宿主把积压合并成一次事件，而不是重放。插件被禁用或卸载时
  不触发；持续失败的定时器在达到有界次数后被宿主暂停（`plugin_schedules.paused`），
  直到用户或下一次插件加载恢复它——失败不会无声地永远重试
  没有上次尝试记录的 `every` 定时器加载后立即到期，`missed: 0`；从未运行的
  cron 则先等待下一个本地时间匹配点。宿主在实际尝试开始时写入 `last_run_at`，
  此后据此推算下次触发；首次尝试中途重启仍保留真实开始时间。`idle` 定时器等到
  系统空闲达到 60 秒，等待期间到期的时间点合并。宿主最多等待全部
  `schedule:fire` handler 五分钟，异常或超时记为失败，迟到结果被忽略。连续失败
  五次后暂停；用户手动恢复或插件重新加载会清零失败次数，单纯重启应用不会清除
  暂停状态。手动立即运行使用相同记录规则，不要求用户空闲。cron 使用本地时区；
  日期和星期字段都受限时按常规 cron 的 OR 语义匹配。宿主运行时最多每 15 秒轮询一次。
  没有符合条件的已加载定时器时，宿主不启动轮询时钟；确认退出时取消轮询及尚未
  完成的超时计时器，计时器句柄本身不会阻止进程退出。取消退出则保持调度器运行。
- **`mail.draft` 从不发送。** 草稿落在宿主列表里，等用户审阅；发送是另一份
  `mail.send` 授权（见下），没有它的插件碰不到。
- **`mail.send` 是由宿主完成的会话。** 插件点名账号（`credential.slot`，多实例槽
  再加 `instanceId`）和报文；宿主决定端点、自己连接、用该账号自己的密码登录并投递。
  回来的只有结果：没有密码、没有套接字、没有连接句柄，也没有服务器原文——被拒时只有
  一个错误码，以及插件自己写下的被拒地址。
  - `endpoint` 必须是 `manifest.net.tcp` 里的字面条目且落在槽 `scope.domains` 内；
    `tls: true` 走隐式 TLS，`tls: false` 走 STARTTLS 且必须成功。自己存了发信服务器
    （`userSend`）的账号必须不传 `endpoint`，传了就是 `INVALID_ARGUMENT`。存了自填
    **收信**服务器的账号在也存下发信服务器之前一律被拒，因为它的密码绑定在用户填写
    的邮箱服务器上，不属于任何 manifest 端点。两者都没配置是
    `MAIL_SEND_NOT_CONFIGURED`。
  - `envelope.from`、报文的 `From:` 与任何 `Sender:` 必须是账号自己的地址
    （`MAIL_FROM_MISMATCH`）。报文里出现 `Bcc:` 头会被拒（`MAIL_BCC_HEADER`）：
    密送收件人写在 `envelope.bcc` 里，走 SMTP 信封而不是报文头。
  - 单封最多 50 个去重后的收件人、25 MiB 报文，单插件滚动一小时最多 30 封
    （`MAIL_RATE_LIMITED`）。计数在内存里，重启清零，这一点 ADR 已写明。
  - 会话和任何连接一样占用插件的连接配额，并随插件结束（卸载、禁用、重载、崩溃）以及
    `timeoutMs`（由宿主封顶）结束。
  - 服务器没有声明 `8BITMIME` 时拒绝 8 位内容（`MAIL_EIGHT_BIT_UNSUPPORTED`），
    而不是让服务器悄悄改写。
  - `messageId` 是服务器自己给出的队列 id，服务器没给就没有；宿主不会编一个。
- **`notify.center` 写的是持久通知中心。** 记录的 kind 是 `plugin.alert`（默认）
  或 `plugin.digest`，带上插件自己的标题与正文，于是它和回合结果一起出现在通知
  中心、计入未读徽标，用户不靠一次横幅也能看到。`alert` 是用户当下就该看到的一件
  事，`digest` 是插件汇总后代表一整批的一行。`dedupeKey` 让重复提交更新同一条记录
  而不是新增一条。`link` 是宿主校验过的点击目标（插件视图或该插件自己的命令），
  绝不是任意 URL。通知中心 200 条上限、标记已读、清空操作与卸载清理都照旧生效；
  `notify` 仍然是不落库的一次性横幅
  标题非空且最多 200 个 Unicode 码点，正文最多 2,000 个；提供的去重键须非空、
  不超过 256 个码点且不能使用宿主保留键，编码后的链接最多 4,096 UTF-8 字节。
  参数无效或目标未由本插件声明时返回 `INVALID_ARGUMENT`；重复提交会更新同一记录
  并重新置为未读。工作面板视图需要活动的本地会话；没有时点击会提示原因。
  不支持 `level`：v43 没有对应列，且该字段尚未随此 API 发布。限速规则见安全规范 §8.3。
- **任务被两层限定。** `tasks.read` 的 `roster` 与 `list` 返回脱敏投影，
  不包含提示词、对话或凭据。`get`、`create`、`send`、`stop` 需要
  `tasks.manage`；`get`、`send`、`stop` 只能访问调用插件创建的任务，其他
  任务返回 `NOT_FOUND`。生效模式为 `min(请求值 ?? accept-edits, manifest
  上限 ?? accept-edits, 员工模式, accept-edits)`。显式请求 `auto` 返回
  `PERMISSION_DENIED`；manifest 可以声明它，但安装和更新时只说明当前上限，
  不增加单独确认框。`auto` 等按动作审批落地后再开放。宿主将任务执行策略应用于
  任务会话及其所有后代：除内置低风险只读工具和 `accept-edits` 下工作区内的
  Write/Edit 外，每次工具调用都需逐次批准；插件自报风险、子代理权限和持久或
  会话授权不能放宽该规则。工作区内编辑包括覆盖和清空内容；通过命令或外部工具
  删除以及外部操作均需逐次批准。`tasks.stop` 沿用用户停止按钮的路径。
  每个插件最多持有十个未归档任务、每滚动一小时最多创建二十个，还受员工自身
  数量限制。`tasks:changed` 只向创建插件发送 `{ taskId, stage }`。宿主为每个
  任务写一条本地化通知，不消耗 `notify.center` 配额；会话目标由宿主持有并与
  任务账本核对，普通插件通知不能提供会话链接。卸载后任务保留，但插件不再能
  访问或接收事件。

## 3.x 声明的每个方法都必须能被插件真正调用

一个方法只有插件真能调到，才算这个 API 的一部分。三处必须一致，改任何一处都是
改契约：

1. `packages/plugin-sdk` 的 `PluginHostApi` 类型——插件可以写什么；
2. `plugin-runtime.ts` 的 `HOST_API_ALLOWLIST`——broker 会分发什么；
3. `plugin-host-process.mjs` 的 `buildApi()`——fork 出来的插件进程真正拿到的
   `pi` 对象。

第三处是插件唯一摸得到的，而它在子进程里构建，任何 broker 测试都看不到它：一个
已声明、已放行却在 `buildApi()` 里缺失的接口，插件永远调不到。
`apps/desktop/test/plugin-host-process-api.test.mjs` 会 fork 真实宿主进程，只要
devkit 的「权限 → API」映射里有任何一个名字，或 `models.list({ kind })` 这样的
选择参数没有到达 broker，它就失败。

## 4. 错误模型

```ts
type PluginApiError = {
 code:
 | "PERMISSION_DENIED"
 | "NOT_FOUND"
 | "INVALID_ARGUMENT"
 | "TIMEOUT"
 | "UNSUPPORTED"
 | "LIMIT_EXCEEDED" // a per-plugin cap is full (e.g. bus subscriptions)
 | "RATE_LIMITED" // a rolling window is exhausted (e.g. bus publishes)
 | "CONFIRMATION_REQUIRED" // a dangerous desktop operation without confirm: true
 | "INTERNAL"
 message: string
}
```

所有 API 失败都会引发携带 `code` 的错误。

## 5. 事件（主机 -> 插件）

```ts
pi.events.on(event, handler)
pi.events.off(event, handler)
```

主机将事件作为单向帧推送到插件进程。今天交付：

- `bus.message` — 公交车交付，以 `PluginBusMessage` 作为单一
  论点。 `pi.bus.subscribe` 是接收这些信息的正常方式； `events.on`
查看插件持有的每个订阅的原始流。
- `workspace:changed` —— 载荷是 `workspace.get()` 的对象或 `null`，在缓存的工作区路径变化时发送：
  主文件夹的 `path` 与 `name`，以及在该文件夹属于某个项目组时的 `projectId` 与 `roots`（ADR 0263）。
  一次运行中的第一个工作区可能先不带文件夹发送一次、再带文件夹重发一次，因为项目组记录是在那次推送
  之后才读取的。
- `plugin:settingsChanged`（由插件设置页面编辑触发）
- `credentials:changed` —— 载荷 `{ slotId }`，在该槽位有实例被增加、删除或替换时发送，
  不论来自设置页还是宿主对话框。插件读不到值，所以这个事件就是它重新读取
  `credentials.list` 的信号
- `appearance:changed` —— 载荷是 `PluginAppearance`，在应用配色或语言变化时发送，
  因此插件进程可以像打开的面板一样实时重标文案（ADR 0280）。偏好为 `system`，或
  `plugin:` 主题已不再注册时，操作系统切换日间/夜间也会发送，载荷带上新的 `base`。
- `session:modelChanged` — `{ sessionId, modelKey, thinkingLevel }`，在成功的
  `session.configure` 改变 provider、模型或 thinking level 之后发送
- `session:turnEnded` —— 载荷为
  `{ sessionId: string; turnId: string; reason: "completed" | "aborted" | "error" }`，
  在每个宿主回合的拆除结束时发送一次，位于持久化的 `session.endTurn` 尝试之后。
  “回合”指 `session.beginTurn` 创建的那个回合：一次用户提交、一次已批准的计划执行、
  或一次定时运行；排队但从未开始的项目不会产生事件。`completed`、`aborted`、`error`
  是三种终止原因。事件携带终止运行时事件本身标识的 `turnId`，而不是恰好处于活动
  状态的那个回合，因此来自更早回合的迟到事件不会结算更新的回合。投递是
  即发即忘：没有 ack，也没有重放，因此存活的已订阅插件只收到一次；与插件崩溃、
  重载或宿主退出竞态的投递不作保证。收到该事件**并不**意味着该回合的所有在途
  工具都已退出——迟到结果仍可能到达——因此插件必须按 `turnId` 串行化或以其他方式
  限定清理范围。该事件同样不需要新权限：它走既有的插件事件通道，订阅未知的事件名
  也不会报错。目前尚无任何已发布宿主会发出该事件（0.14.8 也尚未包含），因此依赖它
  的插件必须按真正包含该事件的发布版本要求，而不能假定 0.14.7 或 0.14.8。

抛出的处理程序会被记录下来，并且不会影响其他侦听器或插件。

计划活动：
- `session:activated`

## 6. 面板桥 API

面板UI不直接获取完整的`pi`；相反：

```ts
window.pluginBridge.invoke(channel, payload?)
window.pluginBridge.on(event, handler)
```

同一个桥同时服务插件的两种表面：独立的 `ui.panel` 窗口，以及停靠在工作面板中的
`contributes.views` 表面（ADR 0104）。通道列表、权限门与 preload 完全相同，
因此同一份 HTML 入口在两种放置方式下都能工作。差别只在于 chrome 与下面这个
视图 `location`：停靠视图没有窗口控制胶囊、没有拖拽带，其
`--pi-plugin-titlebar-height` 为 `0px` 而非 `46px`。

停靠视图还可以被指定一个要展示的对象。工作面板选项卡本来就携带的 `location`
会投递给任何贡献视图——不再只限 `pi.browser`（它的地址栏保留自己的导航通道）：
创建时它作为视图入口 URL 的 `piViewOpen` 查询参数传递，文档加载完成后则通过
`view:open` 事件送达。在首次加载之前到达的 location 改为重启这次加载；已加载的
视图永远不会被导航，因此插件里未保存的改动不会被丢弃，重复打开同一个 location
什么也不做。该载荷对主机是不透明的——每个插件自行决定 `location` 的含义——它
不需要新权限，也不新增 SDK 方法。

主机拥有的 preload 仅将固定通道转发到插件运行时：

| 频道 | 所需许可 |
|---|---|
| `ui.showToast`、`ui.closePanel` | 没有超出加载的面板 |
| `ui.notify` | `notify` |
| `ui.getNotificationPermission`、`ui.requestNotificationPermission`、`ui.showNativeNotification` | `notify` |
| `plugin.getSettings`、`workspace.get`、`app.getAppearance` | 无 |
| `app.setTheme`、`themes.upsert`、`themes.remove`、`themes.list` | `ui.theme` |
| `models.list` | `models.list` |
| `fs.readText`、`fs.readPreview`、`fs.openDefault`、`fs.reveal`、`fs.glob`、`fs.list` | `fs.read` |
| `fs.writeText` | `fs.write` |
| `clipboard.readText`、`clipboard.getHistory` | `clipboard.read` |
| `clipboard.writeText` | `clipboard.write` |
| `shell.openExternal` | `shell.openExternal` |
| `net.fetch` | `net.fetch` |

`plugin.setSettings`、`fs.remove` 和任意 Electron IPC 未暴露。主机自己
没有实现的通道会被转发到插件的 `onPanelInvoke(channel, payload)`，
因此插件可以自定义面板 ↔ 主进程通道；没有导出 `onPanelInvoke` 的插件
会从自己的进程收到 `UNSUPPORTED`。主机支持的通道包括
`skill.list`、`skill.read`、`skill.create`、`skill.update`、`skill.remove`
和 `skill.setEnabled`。

### 面板事件（主机 -> 面板）

`window.pluginBridge.on(event, handler)` 接收主机推送的事件。宿主会把同样的
事件发给独立面板窗口和停靠的工作面板视图。今天已投递的事件：

- `appearance:changed` —— 载荷是上面的 `PluginAppearance`，在应用的配色或
  语言发生变化时发送，因此面板可以实时重新着色和重新标注文案。偏好为 `system`，
  或 `plugin:` 主题已不再注册时，操作系统切换日间/夜间也会发送，`base` 为重新解析的结果。
- `workspace:changed` —— 载荷是 `workspace.get()` 的对象或 `null`，在打开的项目变化时发送：
  主文件夹的 `path` 与 `name`，以及在该文件夹属于某个项目组时的 `projectId` 与 `roots`（ADR 0263）。
- `view:open`（仅限停靠的工作面板视图；独立 `ui.panel` 窗口不会收到）——载荷为
  `{ path: string }`，即主机要求该视图展示的 location。创建时就带 location 的视图
  已经从入口 URL 拿到它；这个事件投递的是之后的 location。
- `session:turnEnded` —— 与 §5 的插件进程事件同一载荷，在宿主回合到达终止状态
  时发送。

## 7. 通话审计

必须记录以下任何调用以供审核：

- fs.writeText
- fs.remove、fs.requestDirectory，以及每一次被拒绝的 fs 调用（连同路径与
  `errorCode`），还有每一次同意的答复及其被问的原因（`scope` / `rate`）
- fs.openDefault（记录 root-relative 路径以及系统打开是否成功）
- fs.reveal（记录 root-relative 路径以及文件管理器显示是否成功）
- fs.readPreview（记录 root-relative 路径以及分类后的 `kind`）
- 在agent.registerTool之后执行（包括从插件发现的工具）
  MCP 服务器）
- 网络获取
- shell.openExternal
- clipboard.read/write（可能是样品）
- clipboard.getHistory（记录返回的条目数）
-bus.publish/bus.subscribe/bus.unsubscribe（带有主题和扇出大小）
- browser.navigate / evaluate / cdp / openExternal
- 服务启动/停止/重新启动
- models.list（返回行数）
- session.getLlmContext（会话 id、消息数、truncated 标志 —— 不含转录文本）
- agent.complete（模型 key、体积、usage —— 不含提示或补全文本）
- provider.oauth（插件 id、声明的 provider id、操作、结果/错误码——绝不记录凭据内容）

日志字段：
- 插件ID
- API
- TS
- 会话 ID？
- 好的/错误代码
- status / retryAfter（仅 `net.fetch`：已完成调用的上游状态码，以及失败调用所
  声明的 `Retry-After` —— 绝不记录整个头部集合或响应体）

## 8. 版本控制策略

- API 表面由 `apiVersion` 管理
- MVP `apiVersion = 1`
- 已弃用的 API 至少保留一个主要版本周期


## 9. 实施情况

桌面插件运行时现在实现本地和市场插件使用的 MVP 主机 API 表面：

- `app.*`、`plugin.*`、`commands.*`、`ui.*`、`workspace.*`
- `fs.readText` / `fs.readPreview` / `fs.openDefault` / `fs.reveal` /
  `fs.writeText` / `fs.glob` / `fs.list` / `fs.remove` / `fs.requestDirectory`，
  范围由 `manifest.fs` 限定（ADR 0088）
- `agent.registerTool` / `unregisterTool` / `agent.complete`
- `speech.registerAdapter` / `unregisterAdapter`（`speech.adapter.register`）

- `models.list`、`session.getLlmContext`
- `onProviderOAuth` 和 `pi.providers.oauth.prompt` / `notify`（`provider.oauth`）
- `clipboard.*`、`shell.openExternal`、`net.fetch`
- `browser.*`（访客页 CDP；`browser.cdp`）
- `services.register` / `unregister`、`bus.publish` / `subscribe`、`events.on` / `off`
- `keyboard.registerGlobalShortcut` / `unregisterGlobalShortcut` / `listGlobalShortcuts`
  （`keyboard.globalShortcut`；Electron 的 `globalShortcut` 由宿主持有）
- `net.websocket.connect` / `send` / `close`（`net.websocket`；套接字由宿主
  持有，受白名单限制，有界，随插件一起释放）
- `net.tcp.connect` / `send` / `close`（`net.tcp`；套接字由宿主持有，端点按字面
  白名单限制，有界，随插件一起释放），其中 `credentialRef` 会让宿主为 `imap`
  槽位完成一次 IMAP 登录
- `pi.credentials.list`、`pi.notify.center`、`pi.inbound.getReceivers`、
  `inbound:webhook`、`schedule:fire` 和 `pi.tasks.*`；插件任务最高为
  `accept-edits`，按动作审批可用前不能请求 `auto`
- fetch 和 WebSocket 支持 `credentialRef`，TCP 仅支持 `imap` 槽位

`pi.audio.*` 已存在于插件宿主进程中并且可以调用：十个方法都由
`audio.capture.background` / `audio.playback.background` 把关，而这条分支没有
设备后端，所以获得授权的调用会以带错误码的 `UNSUPPORTED` 拒绝，并记入该方法
自己的审计条目（`audio.<method>`、`ok: false`）；`onInputFrame` /
`offInputFrame` 无法 reject，因此同步抛出同一个错误码。不会打开任何设备。

本机插件通知使用 Electron 主进程通知界面；
他们不会在任务通知收件箱中创建持久行，并且不会
单击激活会话。

声明性贡献没有故意与 `pi.*` 对应：技能、主题、
MCP 服务器由主机从清单中读取，因此插件无法添加
一个在运行时。

所有高风险入口点都会断言声明+授予的权限并发出审核日志行。
插件面板不再接收完整的 `pi` 对象；他们使用 `window.pluginBridge.invoke`。

## 10. 会话缓存保活

`pi.session.keepWarm({ sessionId })` 请宿主刷新一个空闲会话的 prompt 缓存，不进对话（ADR 0339）。它需要安装时授予的 `session.keepWarm` 权限：这是唯一一条把用户的钱花在对话看不见的地方的插件 API。

宿主持有决定权。回答只有三种：

- `{ status: "warmed", usage, cacheReadRatio }` —— 真的发了一次请求，服务商报了用量；
- `{ status: "skipped", reason }` —— 什么都没发，也没花钱，原因见 `docs/plugin-plan/host-api/session.keepWarm/`；
- `{ status: "failed", reason: "provider_error" | "aborted" }`。

插件可以按自己的排期轮询；宿主不重试、不排队，真实轮次会中止在飞的请求。花费记在 `keep_warm_usage`，计入用量历史，永远不会算到某个轮次上。

## 11. 向量（需要 `embeddings.run`）

`pi.embeddings.embed` 用用户自己的向量模型把文本变成向量（ADR plugin-embeddings）。
该权限是**高风险**：文本会离开本机并消耗用户的额度，安装审核会说明这一点。

```ts
pi.embeddings.embed(input: {
  modelKey: string     // `${providerId}/${modelId}`，必须是 kind 为 "embedding" 的就绪模型
  texts: string[]      // 1..=64 条；单条最多 8 KiB；总量最多 256 KiB
  dimensions?: number  // 可选，透传给支持的接口
}): Promise<{
  vectors: number[][]              // 每条文本一个向量，顺序一致
  modelKey: string
  dims: number                     // 每个返回向量的长度
  usage?: { inputTokens?: number }
}>
```

- 请求由宿主发出；插件永远拿不到 provider 凭据，密钥不会出现在返回值、错误信息或日志里。
- 只支持 OpenAI 兼容的 provider：`POST <baseUrl>/embeddings`，请求体
  `{ model, input, encoding_format: "float", dimensions? }`。厂商账号 OAuth 或原生适配器
  （Anthropic、Gemini、Codex）返回 `UNSUPPORTED_PROVIDER`。
- 所有上限都在调用 provider 之前检查。每个插件每分钟 120 次，超时 60 秒。
- 审计只记模型 key、条数、字符数、向量维度与 token 用量，从不记文本或向量。

错误码：

| 错误码 | 含义 |
| --- | --- |
| `INVALID_ARGUMENT` | 请求格式不对或超过上限。 |
| `MODEL_NOT_FOUND` | 没有就绪模型能响应这个 `modelKey`。 |
| `MODEL_NOT_EMBEDDING` | 该模型没有被标记为向量模型。 |
| `UNSUPPORTED_PROVIDER` | 该 provider 无法提供向量（OAuth、原生适配器）。 |
| `PROVIDER_UNAUTHORIZED` | provider 拒绝了已保存的凭据。 |
| `PROVIDER_RATE_LIMITED` | provider 正在限制该账号的速率。 |
| `NETWORK_ERROR` | 连不上 provider，或它的应答无法使用。 |
| `RATE_LIMITED` | 插件超出了自己的每分钟节奏。 |
| `TIMEOUT` | 请求超过 60 秒预算。 |
