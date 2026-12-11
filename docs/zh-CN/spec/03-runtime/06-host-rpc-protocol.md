# 06. 主机 RPC 协议

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/06-host-rpc-protocol) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


## 1. Goal

定义以下之间的本地协议：

- Electron 主要（协调器）
- Rust host-core（特权后端）
- Node pi 代理 sidecar（通过主机的工具请求者/事件源使用者）

MVP 传输决策 (**D001**)：

> **stdio JSON-RPC 优于 NDJSON**

## 2. 交通

### 有界规范历史修改

新增 Host 方法 `session.deleteMessage({ sessionId, messageId })` 和
`session.retractPendingPrompt({ sessionId, userMessageId, turnId? })` 按 ID 修改
规范历史，不接收界面上传的完整替换列表。目标已不存在时删除幂等返回。撤回仅适用于
已停止且有持久化归属的最后一个普通提示；steering、运行中回合、更新提示/回合、归属
不匹配或已有实质回复时，返回 `retracted: false` 及原因，不改历史。

`session.activateRevision` 可选 `requireCanonicalPrefix: true`，由 Host 从规范
历史生成前缀。旧显式前缀及 `session.replaceMessages` 保持兼容。64 MiB 输入上限不变，
不引入传输压缩或扩容。Main 串行修改，修改前严格排空待写项；拒绝或失败保留重写栅栏
原有语义。恢复历史失败须可见，不能静默使用旧运行时历史。

- 流程：Electron 主要生成 Rust host-core sidecar
- 通道：子进程 stdin/stdout
- 成帧：每行一个以 LF 分隔的 JSON 对象（NDJSON）；接受 CRLF。
  JSON 字符串内的 U+2028 与 U+2029 属于载荷，不是帧分隔符。
  所有 Node stdio 读取器会跨输入块保留 UTF-8 字符，并在传输关闭时释放缓冲片段和监听器。
  为兼容起见，EOF 时接受最后一帧未以换行结束的情况。
- 非法 JSON 帧会先产出仅含字节长度、不含载荷文本的诊断，然后丢弃。后续完整帧仍可读。现有会话文本不会被改写或迁移。
- 编码：UTF-8
- Request/response：JSON-RPC 2.0 风格

控制管道在 host-core 内部是资源隔离的。一个专用操作系统
线程读取 stdin，并且一个专用操作系统线程序列化 stdout；请求和
工具任务从不执行 Tokio stdio 操作。这会保留临时操作系统
将管道 read/write 转换为 Tokio 阻塞池导致线程耗尽
恐慌。线程重试中断和瞬态非阻塞错误
保留每行一条消息的框架；不可恢复的管道错误结束
主机并由正常的 Electron 监控路径处理。

### 2. 1 运行时准入和背压

Host-core 不会为每个请求创建无限的任务或子进程。
RPC 调度程序将活动请求上限限制为 32。然后，`tools.execute` 输入
有界执行预算：

- 总共 16 次工具执行
- 全局 8 个并发 `Bash` 进程；若再设每会话上限，共用会话 id 的子代理也会被一起限制，
  因此每个会话只受每会话工具总数限制
- 全局 8 个 read/search 工具
- 全局 8 个后台任务工具；`BackgroundTaskList`、`BackgroundTaskOutput` 和
  `BackgroundTaskStop` 不启动进程，但 `waitSeconds` 等待会持有名额最长一分钟，
  因此它们占用独立额度，不动 read 或插件额度
- 2 个全局变异工具，每个会话 1 个
- 全球4个插件工具
- 每个会话执行 4 次工具
- 全局 64 个排队工具执行

权限提示不占用执行槽。满队列返回
`HOST_OVERLOADED` 在工具结果中具有可重试语义，而不是
无限期地等待或产生更多工作。限制是主机拥有的，所以
Electron 和 sidecar 不能独立过度接纳相同的资源。
每会话突变许可是在全局突变槽之前获取的；
因此，排队的 `Bash`/read/search 调用在等待时不会保留全局容量
对于同一会话中的较早突变。

### 请求

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "method": "tools.execute",
  "params": {}
}
```

### 回应

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "result": {}
}
```

### 错误

```json
{
  "jsonrpc": "2.0",
  "id": "req_01H...",
  "error": {
    "code": 1003,
    "message": "PATH_OUTSIDE_WORKSPACE",
    "data": {
      "errorCode": "PATH_OUTSIDE_WORKSPACE",
      "details": {}
    }
  }
}
```

### 通知（服务器 → 客户端，无 id）

```json
{
  "jsonrpc": "2.0",
  "method": "permissions.request",
  "params": {}
}
```

## 3. 握手

在生成时，Electron 必须调用：

### `app.handshake`

参数：

```ts
type HandshakeParams = {
  protocolVersion: 12
  client: "electron-main"
  clientVersion: string
  locale: string // default "en"
}
```

结果：

```ts
type HandshakeResult = {
  protocolVersion: 12
  host: "rust-host-core"
  hostVersion: string
  features: string[]
}
```

规则：

1. 如果协议主要版本不匹配→中止启动
2. 如果握手失败，Electron 应退出并出现可操作错误
3.后续所有调用都需要握手成功
4. 版本4引入了持久通知收件箱和
   带有通知的 `session.endTurn` 结果。
5.版本5需要主机拥有的`session.fork`快照操作；一个
   在聊天变为交互式之前，必须拒绝版本 4 主机 (ADR 0023)。
6. 版本 6 添加了持久模型上下文检查点
   `session.appendCompaction`；版本 5 主机必须先被拒绝
   运行时声明自动上下文保护 (ADR 0030)。
7. 版本 9 是冻结的 ADR 0053/0054 合约：它涵盖了检查点
   Plan artifact/queue，主动转向 Plan identity/CAS，明确批准
   权限、shell 目录身份和方言 pin、流式命令输出、
   以及来自 `config_json` 的计划任务模式投影。 v7 或不兼容
   在 UI 变为交互式之前，必须拒绝 v8 主机。

9. 版本 11 撤回 A2A 协议栈（ADR 0165 / D326）。`a2a.*` 方法和通知
   已移除，握手不再声明 `a2a`；v10 主机或客户端必须在 UI 交互前拒绝。

协议 v11 与 host-core 存储架构 v23 配对。v14 增加插件会话来源 sidecar
和软删除字段；v23 增加 `sessions.title_source`，持久记录默认、手动和插件生成标题的归属。
架构版本是内部持久性不变量，而不是额外的 JSON-RPC 字段，
检查点架构仍然由主机拥有。

## 4. 方法目录(MVP)

### 应用程序
- `app.handshake`
- `app.health`
- `app.getVersion`
- `app.getOnboarding` — 内联引导清单状态（D031）

`app.health` 返回诊断 `toolBudget` 对象：

```ts
type ToolBudgetHealth = {
  active: number
  queued: number
  total: number
  shell: number
  reads: number
  mutations: number
  plugins: number
  backgroundTasks: number
}
```

### 工作区
- `workspace.get`
- `workspace.set`
- `workspace.clear`

### 查看快照 (ADR 0043)
- `review.rollback({sessionId, snapshotId})` — 验证当前的后期工具
  hash，恢复会话拥有的先前字节，并返回其中之一
  `rolledBack`、`alreadyRolledBack`、`conflict` 或 `unavailable`。

### 项目
- `projects.list` — 返回先固定的持久项目记录，然后返回
  按上次开放时间；包括通过会话导入具体化的记录
- `projects.create({ path })` — 创建或复用持久项目记录，不切换当前工作区，
  并返回宿主生成的项目 id
- `projects.remove({ path })` — 删除一条持久项目行，并连同附加到它的每个会话一起删除，
  移除这些会话的转录本、scratch 和 review 文件、该项目的持久记忆，以及以该项目自身路径为键的
  学习记忆，且从不触碰磁盘上的项目文件夹。幂等：未知路径返回 `{ removed: false, sessionsRemoved: 0 }`。作为已存储
  多文件夹项目组根目录的路径会被拒绝，以便该组保留有效的 Primary 根目录；而只要其中仍有会话
  在运行，调用就会被拒绝（1008 / `CONFLICT`），因此运行中的轮次绝不会丢失它正在写入的转录本。

### 学习记忆（ADR agent-long-term-memory）

固定项目记忆（`project.memory.*`、`project.group.memory.*`）保持不变。以下方法
管理学习层：会话通过运行时生命周期内冻结的启动快照，以及召回工具来读取它。

- `memory.list({ scope?, path?, sessionId?, status?, kind?, limit?, offset? })` ——
  某个作用域的条目，最新的在前。`scope` 为 `project`（默认）或 `user`；项目作用域
  由 `path`（桌面管理器）或调用方指定的会话解析。返回 `{ entries, scope }`。
- `memory.search({ query, path?, sessionId?, kinds?, limit?, recordUse? })` ——
  在会话项目作用域加用户作用域的存活条目上做字面搜索，以 trigram FTS 索引作为
  预过滤。`limit` 默认 8，上限 20。仅在 `recordUse: true` 时命中会刷新
  `lastUsedAt` 与 `useCount`；启动索引从不刷新。
- `memory.index({ path? })` —— 启动索引：`path` 指向某个项目时包含该项目作用域，加上用户
  作用域的存活条目，显式条目优先，其次按最近使用时间，上限为 40 条、6 KiB。不传 `path` 时
  快照只包含用户作用域，因此没有项目的会话也能带着用户自己的笔记启动。返回
  `{ index: { entries, omittedCount, bytes } }`。读取失败时启动会在没有索引的情况下继续。
- `memory.stats()` —— 管理界面展示的仅本设备计数：`{ stats: { index: { entries, bytes,
  omitted, capturedAt }, suggestions: { accepted, rejected }, tombstones:
  { fromExtraction, fromCreate }, extraction: { day, tokens, runs } } }`。启动路径会记录
  本次采集的索引，建议决定会记录这次决定，被拒绝的写入会记录拦下它的屏蔽记录，并按写入方
  区分是抽取还是用户写入。这些内容都不属于配置同步修订，因此数字不会离开产生它的设备。
- `memory.create({ ... })` —— 唯一的创建路径。参数：`scope`、`path` 或
  `sessionId`、`kind`、`content`、可选 `rationale`、`origin`（`explicit` |
  `user_ui`，默认 | `extracted`）、`evidence`（`user_stated`，默认 | `verified` |
  `inferred`）、`status`（`active`，默认 | `suggested`）、`sourceSessionId`、
  `sourceMessageIds`、`overrideTombstone`。`overrideTombstone` 会清除删除屏蔽记录，保留给用户本人的动作：桌面端从回执的「仍然记住」发送它，走 `memory.rememberAgain`；`MemoryRemember` 工具永不设置它。`origin` 与 `status` 必须一致：
  `extracted` 必须配 `suggested`，`suggested` 也必须来自 `extracted`，因此抽取只能
  产生建议，建议也只能来自抽取。写入或发现已存在条目时返回
  `{ entry, duplicate }`，被规则拒绝时返回 `{ rejected: { code, message } }`。
  拒绝码：`MEMORY_EMPTY_CONTENT`、`MEMORY_CONTENT_TOO_LARGE`、
  `MEMORY_RATIONALE_TOO_LARGE`、`MEMORY_INVALID_FIELD`、
  `MEMORY_CREDENTIAL_DETECTED`、`MEMORY_PROVENANCE_REQUIRED`、
  `MEMORY_TOMBSTONED`。拒绝信息不会重复被拒原文。
- `memory.rememberAgain({ sessionId, turnId, kind, content, scope?, basis?, rationale? })`
  —— 回执上的「仍然记住」，也是唯一会清除删除屏蔽记录的写入。它只由渲染层调用，永不经过
  `tools.execute`，因此没有任何模型可调用的路径能撤销删除。引用的证据是 `turnId` 的用户消息，
  由主机解析；该回合可能已经结束，但必须属于 `sessionId`，且调用方从不提供消息 ID。返回
  `{ entry, duplicate }` 或 `{ rejected: { code, message } }`，与 `memory.create` 相同。
- `memory.update({ id, revision, content?, rationale?, kind?, scope?, path? })` ——
  编辑条目。对 `revision` 做比较并交换：过期版本返回 1008 /
  `MEMORY_REVISION_CONFLICT`，且该行保持不变。只有当编辑把类型改成
  `preference` / `feedback` 时才重新校验来源，因为条目引用的消息可能已随其会话
  一起删除。
- `memory.archive({ id })` / `memory.restore({ id })` —— 隐藏或取消隐藏。两者都不写
  屏蔽记录，也都够不到已被删除的条目：被遗忘的记忆不再存在，因此两者都返回 1007 /
  `NOT_FOUND`。取消隐藏的内容已被存活条目持有时返回 1008 / `MEMORY_DUPLICATE_CONTENT`。
- `memory.delete({ id })` —— 遗忘：擦除该条目及其全文索引行，并写入不含内容的屏蔽
  记录，屏蔽同一指纹与同一来源消息；此后正文无法再读出或恢复。幂等；返回 `{ ok }`，
  当该 id 已不存在时为 `false`。
- `memory.suggestions.list({ scope?, path?, sessionId?, limit? })` —— 某个作用域的
  建议箱：待决建议按从旧到新排列，外加 `count`（该作用域的全部积压量）。每条都是
  `memory.list` 的形状，并额外带 `quotes` 数组——该条目自身来源会话中被引用的用户消息，
  最多三条，每条为 `{ id, seq, createdAt, text }`，正文为展示目的截到 240 个字符。正是它让
  建议可被审阅：用户看得到它来自哪句原话。若被引用的消息已被擦除，该条引用只是不出现。
- `memory.suggestions.decide({ id, decision })` —— `accept` 激活建议并返回
  `{ entry }`；`reject` 擦除建议、写入同样的屏蔽记录，并返回 `{ rejected: true }`。
  id 不是待决建议时返回 1007 / `NOT_FOUND`。
- `memory.session.get({ sessionId })` / `memory.session.setExcluded({ sessionId,
  excluded })` —— 每个会话的抽取状态，包括「不要从这次对话学习」。
- `memory.extraction.claim({ sessionId, owner, leaseMs? })` —— 获取该会话的租约。
  返回 `{ claimed: true, state }`，或 `{ claimed: false, reason }`，其中 `reason` 为
  `busy`（另一运行持有租约）或 `excluded`（用户设置了「不要从这次对话学习」）。两者都是
  拒绝，但不是同一件事，所以服务绝不会把用户自己的决定报告成抢占冲突。
- `memory.extraction.input({ sessionId })` —— 一次运行允许读取的内容：
  `{ input: { sessionId, scopeKind, scopeKey, cursorSeq, messages, summary?, bytes } }`，
  或 `{ input: null, skipped }`，`skipped` 取 `excluded`、`scheduled-run`、
  `imported` 之一。隔离 worktree 会话（ADR 0329）**不**跳过：它是正常的项目工作，
  沿用主项目的记忆身份。由主机组装，因为「什么算用户亲手写的输入」
  这条规则属于主机：带真实轮次、角色为 `user`、未被 `session_collaboration_messages`
  认领、位于 `cursorSeq` 及之后的消息，按从旧到新排列，再加上最近一次压缩摘要，全部限制在
  16 KiB 预算内（摘要最多 4 KiB，按字符边界截断）。`cursorSeq` 是下一个要读取的序号，
  因此没放下的消息保持未读。
- `memory.extraction.budget({ day, tokens? })` —— 仅本设备的每日台账，按调用方的本地
  `YYYY-MM-DD` 计。不带 `tokens` 时读取 `{ budget: { day, tokens, runs } }`；带 `tokens`
  时先累加一次运行的用量。库存计数若属于其他日期则读作 `0`，因此用满的预算会在用户本地
  午夜自动解除，不需要任何重置任务。
- `memory.extraction.complete({ sessionId, owner, cursorSeq })` /
  `memory.extraction.fail({ sessionId, owner, error })` —— 可选抽取使用的游标与租约。

`tools.execute` 配 `toolName: "MemoryRemember"` 即同名工具执行的显式写入。它接受
`{ content, kind, scope?, basis?, rationale? }`，写入一条 `active` 条目，`origin = explicit`；
来源就是传输层的 `sessionId` 与 `turnId`，因此任何参数都无法指定会话、回合或消息。结果：
写入或找到条目时为 `{ entry, duplicate, note }`，其中
`entry = { id, kind, scope, content, rationale, revision, createdAt }`；规则拒绝时为通常的工具
结果 `{ error, code }`——`MEMORY_CREDENTIAL_DETECTED`、`MEMORY_PROVENANCE_REQUIRED`、
`MEMORY_TOMBSTONED`、`MEMORY_INVALID_FIELD`、`MEMORY_CONTENT_TOO_LARGE`、
`TOOL_TURN_CANCELLED`、`TOOL_DENIED`、`INVALID_ARGUMENT`。被拒写入永不重复被拒原文。条目的
`revision` 正是回执「编辑」回传给 `memory.update` 的值。
  只有租约持有者可以推进游标或记录失败，且游标永不回退。

### 秘密
- `secrets.set`
- `secrets.delete`
- `secrets.has`
- `secrets.getForRuntime` —— 仅 main/host 可用，渲染器永远够不到
- // 永远不会将 `secrets.get` 写入渲染器日志

一个提供商行有两个相互独立的引用 —— `secret:provider:<id>:api_key` 与
`secret:provider:<id>:oauth`（D237）。上面的通用方法同时服务于两者，因此
厂商账户凭据不需要新的主机方法。`ProviderPublic` 因此报告 `hasSecret`
（**任一种**凭据存在即为真）、`hasOauth` 与非敏感的 `oauthAccountLabel`；
`providers.create` / `providers.update` 接受 `oauthAccountLabel` 与可选的
`headers`（写入 `config_json.headers`，`{}` 清除），
`providers.delete` 清除两个引用。登录编排与令牌刷新留在 Electron 主进程，
永远不会进入本协议 —— 参见
[14-secrets-storage](/zh-CN/spec/03-runtime/14-secrets-storage) §10。

### 设置
- `settings.get`
- `settings.set`

### 会议
- `session.list`
- `session.create` — 接受可选的 `thinkingLevel`； missing/null 默认值
至 `off`。可选的 `isolated: true`（ADR 0329）同时要求 `projectPath`，并在返回前为新会话
创建专属 git worktree；无法创建时会话会被删除，调用以 `WORKTREE_*` 错误（§7）失败。
- `session.fork` — accepts `sessionId`, an optional caller-provided display
  `title`, and optional `throughMessageId`; creates
  one independent session from the source's current active canonical
  transcript, truncated inclusively at the selected message when supplied.
  The child inherits project/provider/model/mode/thinking and
  permission configuration, receives new message/tool-call ids, and starts
  without turns, revisions, notifications, artifacts, grants, or scratch data.
  Missing sources or anchors return `NOT_FOUND`. While a Desktop source runs,
  only a completed assistant prefix containing no indexed messages owned by a
  running turn is allowed. This check and publication share the host RPC lock.
  Whole-session, non-assistant, streaming/error, or live-turn anchors return
  `CONFLICT`, normalized by Electron to `AGENT_BUSY`. The source turn continues
  without sharing runtime state with the child.
- `session.get`
- `session.delete` — 对隔离会话还会删除其 worktree 和分支（丢弃未合并的工作）
- `session.getScratchPath` — 会话的 scratch 目录（D114），按需创建
- `session.rename` — 在主机边界裁剪并校验标题，接受 1–80 个 Unicode 码点；成功后将标题来源
  标记为 `manual`，但不更新 `updated_at`、转录内容、消息数或历史通知标题快照。
- `session.deriveTitle` — `{ id, title }`：应用确定性的首条提示兜底标题，返回
  `{ updated: boolean }`。标题按同样的 1–80 码点规则校验，且只在存储标题仍是可识别占位
  标题、标题来源为 `default` 时写入；写入后仍保留该来源，因此标题插件还能替换派生文本，
  并且不更新 `updated_at`、转录内容或消息数。
- `session.autoTitle` — `{ id, expectedTitle, title }`：为仍未命名的会话写入模型生成的
  标题（ADR 0323 修订，2026-10-17）。标题按同样的 1–80 规则校验，然后应用
  `set_automatic_session_title` 比较并设置：只有存储标题仍等于 `expectedTitle` 且来源为
  `default` 时写入，因此手动重命名或更早的生成标题在竞态中胜出。返回 `{ updated: boolean }`。
- `session.autoTitleContext` — `{ id }`：返回内置标题生成所需的有界首轮上下文——
  `expectedTitle`、首条持久化用户消息（≤1,000 字符）、首条助手回复（≤500 字符）以及会话的
  `providerId/modelId` 键——且只在标题来源仍为 `default` 时返回。会话一旦被手动命名或已有
  生成标题即返回 `null`，调用方因此完全跳过生成，会话不会被重复命名。
- `session.retitleContext` — `{ id }`：为压缩后重命名返回当前标题与模型键，且只在标题来源
  仍为 `default` 或 `generated` 时返回；手动重命名返回 `null`，调用方不会为用户自选的名称
  花费模型调用。它不携带任何转录文本——命名输入是调用方已持有的压缩摘要。
- `session.retitleFromCompaction` — `{ id, expectedTitle, title }`：在上下文压缩后刷新会话
  标题。应用比较并设置写入，可替换 `default` **或** `generated` 标题（对话主题会自然漂移），
  但绝不替换 `manual` 重命名。返回 `{ updated: boolean }`。
- `session.configure` — 以原子方式持久保存 `mode`、`providerId`、`modelId`，
  以及可选的 `thinkingLevel` 用于下一个 pi 回合； omitting/null
  `thinkingLevel` 保留当前值；返回无效模式或级别
  `INVALID_PARAMS`；模式为 `plan | goal | agent` 并更改任何会话
  仅在空闲且没有 pending/queued/running 时才允许配置
  Plan 或 Goal 记录
- `session.appendMessage`
- `session.saveInflightMessage` — 仅供 Electron 主进程使用的检查点，保存正在流式
  输出的助手回复以及 `message_end` 的完成快照：`{ sessionId, turnId?, message }` 原子替换
  `sessions/<id>.inflight.json`（D299、D327，规格 04 §2.1）。返回 `{ ok, saved }`；
  消息没有可见文本、或该 id 已被索引（最终行先落盘）时 `saved` 为 false，后一种
  情况下还会移除残留检查点。非助手角色属于 `INVALID_PARAMS` 类失败。
  `completed`/`error` 的 `session.endTurn` 仅在该 id 已索引时才删除该文件。
- `session.recoverInflightMessages` — 仅供 Electron 主进程在 outbox 排空后调用的扫描
  （D327）。把最终行从未落盘的残留检查点提升写入转录，回合已 `completed` 的提升为
  `complete`。启动恢复会跳过已完成回合，以便 outbox 先追加。返回 `{ ok, count }`。
- `session.appendCompaction` — 仅附加最新类型的 sidecar
  模型上下文检查点。它需要非空 checkpoint/summary/boundary
ids 和非负 `tokensBefore`；它不会插入 message/search 行
  或更改可见的转录本投影
- `session.replaceMessages` — 原子记录重写（临时文件重命名 +
  一项索引事务，D119），用于删除消息和未得到答复的渲染器智能停止撤销；
  仅当边界和可选的第一个保留 id 在重写前缀中仍然有效时才保留最新检查点，
  并且跨重写携带每条幸存消息所属的 `turn_id`。只有在呼叫持续时间内拥有
  整份记录的调用者才安全。重新生成和重试改走 `session.truncateFrom`，
  因此保留前缀不再经过 JSON-RPC（ADR 0216）
- `session.truncateFrom` — 主机拥有的后缀截断，供重新生成 / 重试 / 编辑重发：
  `{ sessionId, fromMessageId?, truncateBefore? }`。身份优先；未知
  `fromMessageId` 为 `NOT_FOUND`。在状态锁下中止残留的 running 回合、
  归档被丢弃的重新生成尾巴、重写保留前缀，并删除进行中检查点。返回
  `{ ok, keptCount, discardedCount, abortedTurnId, revision }`。请求和结果
  都不携带转录本快照。协议 v11 增量方法（ADR 0216）

- `session.saveRevision` — 将重新生成分支归档到
  `(sessionId, rootUserId)`。带 `revisionIndex` 时，就地刷新该已有变体的
  载荷（分支自归档后又生长了），而不是新建索引；DB 行保留身份和活动
  标志，只更新 `message_count`
- `session.saveActiveRevision` — 归档最新的分支
  将带有修订版的用户 root 作为其活动修订版并标记该 root 的寻呼机
  元数据，全部位于 RPC 锁下。邮票重写了一行文字记录
  而不是文件，因此并发的 `session.appendMessage` 仍然存在。
  当会话不拥有重新生成历史记录时，返回 `{ saved: null }`。
  已归档的活动变体会被刷新，而不是跳过。
  回合完成调用者使用它而不是
  `session.get` + `session.replaceMessages`
- `session.listRevisions` — 列出根用户系列的线性变体
- `session.activateRevision` — 用 `prefix + branch` 替换实时转录
  并标记根寻呼机元数据。切换前它先从持久转录本重新归档该系列的实时
  分支（刷新实时根消息 `activeRevision` 标记所指的变体，或把已标记但从未
  归档的分支存为新变体），因此上次归档之后追加的内容不会丢失。当该系列
  存在于持久转录本中时，恢复分支之前的前缀取自转录本而非调用方。幸存
  消息保留所属的 `turn_id`
- `session.beginTurn({ sessionId, origin, providerId?, modelId?,
  sessionMessageId? })` —— 开始一个持久回合并写入 `turns.origin`。`origin` 必填：
  用户自己的话发起的为 `owner`，Main 自己发起的（事项消息、等待触发、问候、回查）为
  `host`。只有 Main 内部路径能说 `host`——渲染层的 `agentPrompt` 处理器丢弃客户端传来
  的任何 origin 并按 `owner` 记录，RACP 远端发起的回合同样一律按 `owner`，排队的回合
  把这一列带进 `turn_queue.origin`，重启后恢复出同一个答案。带 `sessionMessageId`
  时，宿主在同一事务里校验协同投递确实指向本会话、重算权限上限、领取投递并把新回合绑到
  该消息 id；协同回合不能用调用方提供的替代文本启动。
- `session.queuePush` / `session.queueList` / `session.queueRemove` /
  `session.queuePrioritize` / `session.queueReorder` —— Host 拥有的回合队列
  （D386 / ADR 0213 / ADR 0265，架构 v18）；push 按主体与 key 幂等，每会话最多八条。
  `queuePrioritize` 把条目的 `priority` 写为其会话优先区块的 `MAX + 1`（追加到区块末尾），
  对已经带优先级的条目返回 `CONFLICT`；`queueReorder` 让一个未优先条目与其相邻的未优先
  条目互换并返回 `{ moved }`。列出与投递顺序为：已优先条目按 `priority` 升序，其余按
  `position` 升序
- `session.endTurn({ ..., quiet? })` — 以原子方式将正在运行的回合移动到其终止状态，
  并且有条件地返回新创建的 `completed`/`error` 通知；它还会落定该会话的进行中回复
  检查点（D299）：`completed`/`error` 移除它；`recoverInflight: true`（sidecar
  已丢失、不会再有最终行时发送）把最终行从未落盘的检查点提升为 `aborted` 助手消息
  写入转录并作为 `recovered` 返回；普通的 `aborted`（用户停止）保留检查点，交给
  即将到达的最终行取代；当 `createNotification=false`、`aborted` 或已经结束时，
  不返回通知。`quiet: true` 请求沉默，只有当该回合自己的 `turns.origin` 为 `host`
  时才成立（`turn_quiet::effective_quiet_in`，在结算事务内读）；返回值总带 `quiet`
  ——那是生效的判决而不是请求，读不到行、读不到 origin、origin 未知或没请求，一律为
  `false`，也就是照常通知。quiet 的 `completed`/`error` 不写通知行；Main 把这份判决
  交给 Agent Host，由它对这一轮关掉桌面提示音、系统横幅与 toast、侧栏未读点和 RACP
  `turn.completed` 推送。
- `session.import` — 以原子方式导入一个转换后的会话；一个非空的
  项目路径在会话之前进行规范化并更新插入到 `projects` 中
  引用它；返回 `{ imported, skipped }`

插件拥有的会话方法是协议 v11 的增量方法，仅由 Electron main 在完成插件
权限和 manifest 来源校验后调用：

- `plugin.session.import` — 使用 `(pluginId, source, externalId)` 幂等键导入
  一个由主机拥有的会话；主机生成 id，只有调用方显式传入由
  `projects.create` 创建的 `projectId` 时才绑定项目；历史 `projectPath` 仍是元数据
- `plugin.session.importBatch` — 有界的 `skip` 或全有或全无 `fail` 批量导入
- `plugin.session.list` / `plugin.session.get` / `plugin.session.listMessages` —
  只读取调用插件自己导入且仍处于活动状态的会话
- `plugin.session.autoTitleContext` — 通过 Electron 的 `session.autoTitle` 权限校验后，
  仅返回活动且标题来源为 `default` 的会话首条用户提示（≤1,000 字符）和首条助手回复（≤500 字符）
- `plugin.session.setAutoTitle` — 仅在预期标题和 `default` 来源仍匹配时更新标题；返回 `{ updated }`
- `plugin.session.rename` — 重命名自己拥有的活动导入会话
- `plugin.session.delete` — `trash` 隐藏并保留转录本；`purge` 删除并允许重新导入
- `plugin.usage.listTurns` — 未删除会话的已完成 turn 事实页（标识符与 token
  计数，绝不含消息正文）。由 Electron main 用 `usage.read` 鉴权。增量方法，
  不升协议版本。
- `plugin.memory.list` — 仅返回活跃长期记忆的有界投影，按用户范围或插件指定的单个项目路径读取。
  Electron main 通过 `memory.read` 权限和 `learnedMemoryRead` 设置把关；无写入路径，不升协议版本。
- 插件会话变更成功后，Electron main 发送一次 `sessionsChanged` 渲染器事件，
  渲染器刷新会话列表；插件不发送此 UI 同步事件

主机会拒绝未知角色、非 RFC3339 或非单调时间戳，以及超大或过深的 payload；
工具值会清理主机保留键。每个插件每 60 秒最多 10 次单条导入、5 次批量导入和
20 次删除。P2/P3 方法不在协议 v11 中。

**会话 Todo 清单**
- `todos.get({ sessionId })` 返回活动 Desktop 会话已提交的完整清单快照：
  `{ sessionId, todos, revision, updatedAt }`。未知或软删除会话返回 `NOT_FOUND`；
  原生 Pi 会话和空 id 返回 `INVALID_ARGUMENT`。
- `tools.execute` 的 `toolName: "TodoWrite"` 只接受 `{ todos }`，并替换整个有序清单。
  主机会裁剪内容、将 priority 默认设为 `medium`，把超长 Unicode 内容限制在 500 个字符并
  返回警告，把后续 `in_progress` 降级为 `pending`，并拒绝超过 50 项或格式错误的值。
  所属 session 和运行中的 turn 来自可信传输字段，不来自工具参数。
- TodoWrite 只允许 Agent 会话自己的运行 turn。Plan/Goal、委托、插件和 MCP 调用会返回工具错误，
  不会修改存储。成功替换即使 `todos` 为空也会推进 revision，并且只在事务提交后发出
  `todos.changed`；事件负载与 `todos.get` 返回的完整快照一致。
- SQLite 只由 host-core 拥有。渲染器通过 Electron Main IPC 接收快照，按 session id 保存并忽略
  更旧或相同 revision。远程 RACP 会话在这条垂直切片中保持 local-only，因为 RACP v1 尚无 Todo 快照操作。

### Plan 和 Goal 状态和批准

两种合约类型共享这些方法；可选的 `kind`
（`plan | goal`，默认 `plan`，因此 D198 之前的 sidecar 仍然有效）选择哪个
合同正在洽谈中。

- `plans.enter` — 仅接受活动 Agent 回合的 `sessionId`、`turnId`，
  和 `toolCallId` 加上 `kind`； host-core 执行模式转换至
  具有比较和交换更新的那种模式并发出 `plans.changed`
  携带 `kind`。无法识别的 `kind` 失败并显示 `INVALID_PARAMS`
- `plans.submit` — 将主机拥有的工件写入该种类的目录下，并
  创建一个待处理的提案，其 `kind` 保留在该行上
- `plans.pending` — 仅返回待批准行、会话计划
  状态，以及正在协商的合约的 `kind`（待处理行的类型，
  回到会话自己的合约模式）；渲染器重新加载不会
  在主机还活着并且不恢复的情况下延长绝对期限
  终端卡
- `plans.resolve` — 验证一个匹配的 approve/reject 响应，并且
  批准，提交所选权限模式和 `execution_state = queued`
- `plans.queuedExecutions` / `plans.claimExecution` /
`plans.finishExecution` — 消耗并转换执行字段
  同一审批行；声明的执行报告其 `kind`，因此 sidecar 可以
  选择匹配的执行指令
- `plans.abort` — 标记待审批工作已中断；它永远不会重播或
  将已批准的会话更改回其合同模式

### 计划任务

- `scheduled.list` / `scheduled.create` / `scheduled.update` /
  `scheduled.delete`
- `scheduled.import` — 导入任务记录并标准化其持久模式
- `scheduled.run` / `scheduled.finishRun` / `scheduled.listRuns`

线 `ScheduledTask.mode` 是耐用的标准化投影
`config_json.mode`；创建、更新和导入映射旧版 `chat` 到 `plan` 以及
默认缺失值为 `agent`。 `scheduled.run` 读取所选任务的
持久模式； `plan` 或 `goal` 任务失败并显示
创建会话或运行之前的 `PLAN_REQUIRES_INTERACTIVE_SESSION`。它从来没有
使用 `settings.defaultMode` 作为任务模式。

宿主边界的规范思维水平是：

```text
off | minimal | low | medium | high | xhigh | max
```

会话 summaries/details 始终返回 `thinkingLevel`。助理消息
可能会返回 `thinking`；主机存储将其映射到规范内容块，而不是
而不是将其附加到答案 `content` 中。

### 会话 worktree（ADR 0329）

新增的 `worktree.*` 方法为增量 RPC，不升协议版本。失败使用代码 1025 及 `WORKTREE_*`
字符串代码。

- `worktree.probe({ projectPath })` → `{ available, uncommittedChanges }`；项目无法承载
  隔离会话时（非 git、无提交、分离 `HEAD`、缺少 git 或低于 2.29、远程主机项目——
  `WORKTREE_REMOTE_UNSUPPORTED` 等）返回
  `{ available: false, errorCode, message }`。`session.create` 对远程主机项目的 `isolated: true` 以同一代码拒绝，
  不会创建任何会话。
- `worktree.preview({ sessionId })` → `{ preview }`，包含将要合入的提交、文件及
  `previewToken`。令牌覆盖会话 `HEAD`、项目分支最新提交、冲突状态，以及所有未提交和未跟踪文件的完整内容。
- `worktree.merge({ sessionId, previewToken })` → `{ outcome }`。令牌不再匹配（会话或项目分支有变化）为
  `WORKTREE_CHANGED_SINCE_PREVIEW`；项目有未提交改动为 `WORKTREE_PROJECT_DIRTY`；冲突为
  `WORKTREE_CONFLICT`，worktree 保持冲突状态，项目不受影响。项目检出必须仍在会话的所属分支上、worktree
  必须仍在自己的分支上，每次写入前都会重新检查（`WORKTREE_OWNER_BRANCH_CHANGED`、
  `WORKTREE_SESSION_BRANCH_CHANGED`）；快进绑定到检查过的那个提交，完成后再核对。执行期间宿主持有会话的工具：
  最多等待正在运行的工具五秒，超时返回 `WORKTREE_BUSY`，新的工具调用排队等到结束。
- `worktree.behind({ sessionId })` → `{ commits }`，即会话尚未包含的项目分支提交数。
- `worktree.behindAll()` → `{ counts, statusesChanged }`：以会话 id 为键给出每个隔离会话的同一计数
  （读不到的会话省略），每次并发检查少量会话。处于冲突状态的会话会先检查是否已解决；
  `statusesChanged` 提示渲染层刷新会话列表。渲染层在后台读取，用于侧边栏标记。
- `worktree.sync({ sessionId })` → `{ outcome }`（`synced` 及 `commits`，或 `upToDate`）：
  “从项目同步”先提交会话中待提交的工作，再把项目分支合入会话 worktree，与合并一样持有会话工具并检查自身分支。
  不改动项目检出；冲突为 `WORKTREE_CONFLICT`，留在 worktree 中，并像合并冲突一样标记会话。
- `worktree.pendingWork({ sessionId })` → `{ pending }`，即删除会丢弃的未合并工作。
- `worktree.setupLog({ sessionId })` → `{ setupStatus, log }`。
- `worktree.location({ sessionId })` → `{ path }`；仅供 Electron Main 的“在文件夹中显示”
  使用，绝不转发给渲染器。
- `worktree.setupCommand.get({ projectPath })` → `{ command }`；
  `worktree.setupCommand.set({ projectPath, command })` → `{ ok }`（未知项目为
  `NOT_FOUND`）。该命令在每个新 worktree 中运行一次。
- `worktree.delegate.create({ sessionId, delegationId })` → `{ worktree }` 和
  `worktree.delegate.settle({ sessionId, delegationId, merge })` → `{ settlement }`——仅供
  agent-runtime 为隔离会话中的 `Write`/`Edit` 子代理使用（03-tools-and-permissions §10.2）。两者使用
  10 分钟的传输期限（`WORKTREE_DELEGATE_RPC_TIMEOUT_MS`），因为提交和合并前可能要等待会话的工具。

### 工具
- `tools.list`
- `tools.execute`
- `tools.abort`
- 有序 `stdout`/`stderr` 块的 `tools.output` 通知

`tools.abort` 的参数为 `{ sessionId, toolCallId, toolName? }`。当前运行时会带上 `toolName`；旧调用方可以省略并保留原有 Bash 取消行为，同时仍可停止当前持有该调用 id 的带类型工具。Host 在权限评估前登记取消，因此针对待审批或排队调用的中止会移除待处理请求，该工具之后无法再启动。带类型的记录按会话、调用 id 和工具名限定，并短暂保留，使先于 `tools.execute` 到达的中止仍然生效，同时不会影响复用同一调用 id 的其他工具。Bash 继续使用原有的提前到达墓碑。已经进入后台的 Bash 任务不会被 `tools.abort` 杀掉；只有 `backgroundTasks.stop` 或 Host 正常退出才结束它。`Read`/`Glob`/`Grep` 在取消之后才完成的只读结果会被丢弃。

### 贝壳
- `commandShells.list`
- `settings.set` 带有部分设置对象；保留省略的字段，
  并且仅当每个
  会话没有活动轮次并且没有 pending/queued/running Plan/Goal 工作

工具执行仅在准入后开始。 Shell 生成重试瞬态
资源耗尽（`EAGAIN` / `WouldBlock`），具有有限的退避，从不
在命令启动后重试命令，并在之前获取超时的子命令
释放执行槽。

`session.appendMessage` 通过消息 ID 是幂等的。若该 id 已属于另一会话，则在写 JSONL 之前改写为 `{sessionId}:{id}`，之后重放原始 id 为无操作（D444）。Electron 主进程可以在 host-core 重启时把消息留在应用自有 outbox 里；握手成功后按顺序冲洗，并把 `UNIQUE constraint failed: messages.id` 当作确认而不是停整队。带 `PERMISSION_DENIED:` 前缀的追加同样丢弃以免毒消息卡住 FIFO（D597）。无法归类的追加会在同一 Host 代内按有界退避重试，连续失败后隔离到应用自有的死信文件而不是长期占用队头，因此单条被拒追加不会拖垮所有会话的写入（D656）。进行中检查点从不经过发件箱：检查点只对存活的主机有意义，在最终行之后重放它是错误的。

### 权限
- `permissions.evaluate`
- `permissions.resolve`
- `permissions.pending`（D374：待处理请求作为 Host 状态）
- `permissions.listSessionGrants`
- `permissions.clearSessionGrants`

### 插件
- `plugins.list`
- `plugins.loadDev`
- `plugins.installFromPath`
- `plugins.installFromPackage` — 在校验和验证后安装 `.piplug` 归档
- `plugins.enable`
- `plugins.disable`
- `plugins.uninstall`
- `plugins.getPermissions`
- `plugins.grantPermissions` / `plugins.revokePermissions` — 更改已授予集合；
  运行时强制执行「已声明 ∩ 已授予」的交集
- `plugins.setAutoUpdate`
- `plugins.setScope` — 激活作用域（ADR 0056）
- `plugins.resolveExecution` — 在回合开始前解析某会话所属项目激活了哪些
  插件工具/技能/MCP 服务器
- `plugins.settings.update({ pluginId, patch })` — Electron 到 Host 的内部设置持久化。
  运行时绑定已加载插件身份；Host 合并默认值、原数据与补丁，和同步应用串行，
  原子写入固定 `settings.json`，返回 `{ updated: true }` 而非设置值。
  损坏、超限或符号链接文件会报错且不覆盖；不新增插件或 Renderer 的 RPC 访问权。

### 市场
- `market.refresh` — 从配置的 URL 拉取并缓存目录
- `market.search` / `market.getDetail`
- `market.install` — 下载、验证（`PLUGIN_INTEGRITY`、`PLUGIN_MARKET_*`）并安装
  目录中的一个发布版本
- `market.checkUpdates` / `market.applyUpdates`

`market.install` 和 `market.applyUpdates` 不设置总 RPC 限时，每个包由下载器分别限制
连接、低速停滞和总传输时间；慢速下载期间仍报告进度并接受 `market.cancelInstall`。
其他市场方法保留默认 RPC 限时。具体下载预算见 `07-plugins/07-plugin-marketplace.md`。

### 提供商与模型
- `providers.list` / `providers.get` / `providers.create` /
- `providers.update` / `providers.delete` 拒绝插件自有的行
  （`ownerPluginId`）：该行每次加载都由 manifest 刷新，因此只由其所属插件的
  生命周期改动或删除，错误信息以 `PROVIDER_OWNED_BY_PLUGIN` 开头（ADR 0259）
- `providers.setSecret({ id, secretValue })` — 写入或清除某一行 provider 的
  API key（`secret:provider:<id>:api_key` 与行的 `secret_ref`）。这是插件自有行
  接受的写入：只改声明要求的凭据，绝不改 manifest 拥有的字段。`secretValue`
  为空或省略即删除已存 key。返回 `{ provider }`，未知 id 返回 `null`
- `providers.getSecret` — 仅限 main/host，渲染器永远无法触达
- `providers.listModels` / `providers.cacheModels` — 已发现的模型行及其
  宿主侧缓存（ADR 0027 / ADR 0134）
- `providers.testConnection`

### Agent 能力（技能、子代理、MCP 服务器）
- `skills.list` / `skills.active` / `skills.read` / `skills.create` /
  `skills.update` / `skills.remove` / `skills.import` /
  `skills.setEnabled` / `skills.setScope` — 用户技能文档（校验失败返回
  `SKILL_INVALID`）
- `agents.list` / `agents.active` / `agents.read` / `agents.create` /
  `agents.update` / `agents.remove` / `agents.setEnabled` /
  `agents.setScope` — 用户子代理文档（`SUBAGENT_INVALID`）
- `mcp.list` / `mcp.active` / `mcp.upsert` / `mcp.remove` /
  `mcp.setEnabled` / `mcp.setScope` — 用户 MCP 服务器定义（`MCP_INVALID`）

`*.active` 返回经激活作用域过滤后适用于给定项目的条目（未知作用域返回
`CAPABILITY_INVALID`）。

### Bot 事项账本

事项（item）是 bot 欠它主人的一件交付或一个决定：「我回头再来找你」背后的那句话。
host-core 拥有它（schema v47：`bot_items`、`bot_item_links`、`bot_item_events`、
`bot_item_questions`，以及 `tasks.item_id` 与 `tasks.worker_definition`）。
`botSessionId` 必须指向一条角色为 `bot` 的存活会话，否则每个方法都返回 `NOT_FOUND`。

六个状态：`planned`、`working`、`waiting`（附一句说明在等什么）、`needs_you`（带一个
问题，或带一句说明需要什么）、`done`、`canceled`。只有 `close` 能到后两个。每一个改动
事项的写入都要带上它读到的 `version`；过期版本返回 `CONFLICT`，且什么都不改。

- `botItems.list({ botSessionId, includeClosed?, cursor? }) -> { items, cursor }` ——
  `items` 为 `[{ ...item, links, questions }]`，按最近动静排序，最新的在前；
  `questions` 是仍未答的，因此一行不必再读一次就能画出问题卡。`cursor` 是最后一条的
  编号，末页时缺省。
- `botItems.get({ botSessionId, number }) -> { item, links, timeline, questions,
  answered, liveTasks }` —— 详情页一次读完。`liveTasks` 是该事项下未归档任务的名字，
  关闭守卫拒绝的正是它们。
- `botItems.add({ botSessionId, title, description?, doneMeans?,
  originSessionId? }) -> { item }` —— 编号按 bot 分配，只发一次，永不复用。
- `botItems.set({ botSessionId, number, expectedVersion, status?, waitingNote?,
  comment?, asks? }) -> { item }` —— 一次写入可以同时改状态、留一条评论、开一组问题，
  三者落在同一个事务里。`waiting` 没有说明、或 `needs_you` 既没有问题也没有评论，都是
  `INVALID_ARGUMENT`。新的一组 `asks` 会把该事项上旧的未答问题标为已作废，并把它们的
  通知行标为已读。
- `botItems.comment({ botSessionId, number, text, actor? }) -> { eventId }` ——
  工具调用时 `actor` 为 `bot`，IPC 面为 `person`；主机从传输层取，绝不从工具参数取。
- `botItems.answer({ botSessionId, questionId, text, optionIndex? }) -> { item }` ——
  人的回答。它结掉这个问题、写一条 `mail = 'owed'` 的 `answer` 事件、把该问题的通知行
  标为已读，并在没有别的未答问题时把事项带回 `working`。**模型够不到这个方法**：它不在
  `Items` 工具里，也不在 `HOST_PROXY_ALLOWED`、插件 host-API 允许表、MCP 控制目录和
  RACP 远程方法表中。
- `botItems.link({ botSessionId, number, kind, ref }) -> { item }` —— `kind` 为
  `pr`（完整 PR 链接）或 `url`。worker 链接由 `startWorker` 写入，不由这个方法写入，
  因为只有一次派发才能指名一个任务。
- `botItems.close({ botSessionId, number, outcome, reason?, force? }) ->
  { item }` —— `outcome` 为 `done` 或 `canceled`。事项下还有未归档任务时，除非同时
  给出 `force` 与原因，否则返回 `1027 ITEM_HAS_LIVE_WORK`；强行关闭会以人的身份写一条
  `closed_forced` 事件。
- `botItems.mail.owed({ limit? }) -> { batches }` —— Main 要投递的内容：
  `[{ botSessionId, idempotencyKey, text, lines, eventIds }]`，每个 bot 一批，按 bot id
  排序。`idempotencyKey` 是宿主自己的 `item-mail:<最新事件 id>`；从切片 3 起 Main 不再
  用它——合并后的唤醒有自己的键（`wake:...`，见下）——所以这个字段是这一批的身份，不是
  那一轮的身份。`text` 是宿主组装的固定英文模板；`lines` 是同样的事实的数据形态
  （`[{ number, title, kind, actor, text?, ask?, stage?, worker?, status?, note?,
  kindOfLink?, reference?, forced? }]`），让面板用用户自己的语言画卡片，而不是把协议
  消息直接展示出来。唤醒只读 `lines` 与 `eventIds`：模型读的那句话由 Main 组装。
- `botItems.mail.sent({ eventIds }) -> { settled }` —— 把已投递的事件标为 `sent`，
  返回移动了几行。投递是至少一次：留在 `owed` 的事件会以同样的字节重新组装。
- `botItems.needsYou({ botSessionId? }) -> { count, bots }` ——
  `bots` 为 `[{ botSessionId, count, questions, tasks }]`，按名字取某个 bot，或返回所有
  有待办内容的 bot。两个来源是未答的问题，以及该 bot 下处于 `person/answer` /
  `person/accept` 且没有挂事项的任务，因此挂了事项的任务只在事项那一行计数一次。侧栏
  角标与工作面板页签读的都是这一个方法。
- `botItems.startWorker({ botSessionId, number, projectPath, title, spec,
  definition?, permission?, definitions }) -> { task, permissionMode, item }`
  —— 派发，在一个事务里。依次是：事项必须属于这个 bot 且未关闭（否则 `ITEM_CLOSED`）；
  `definition` 若给出，必须在 `definitions` 里（子代理文档只有 Main 读得到，所以由它
  传入列表，否则 `NOT_FOUND`）；权限按
  `min(请求或 bot 自身模式, bot 自身模式, accept-edits)` 计算，**运行中回合的**
  `turns.origin` 为 `host` 时固定为 `ask`；任务与会话**按算出的档位**创建；事项多一条
  `task` 链接并转为 `working`；时间线以系统身份记下这次挂接。任何一步失败都不会留下
  任务或链接。调用方不传 origin：由
  `bot_items::start_worker::running_turn_origin` 读该会话正在运行的回合行，读不到行或
  origin 为空时按 `host` 处理——这是收紧的方向，因为没人能说明来源的派发不是用户要的。

bot 自己回来赴约的等待（ADR bot-home-items-waits §8）：

- `botWaits.create({ botSessionId, title, prompt, on?, by?, itemNumber? }) ->
  { wait }` —— 新建一个 `armed` 的等待。`on` 与 `by` 都可选但至少给一个：`by` 是
  毫秒，必须落在 1 分钟后到 90 天内；只有事情的等待 7 天后到期。`on` 的第一种形状是
  `{ taskStage: { taskId, stages: [...] } }`，任务必须属于本 bot 且未归档；
  `{ signal: ... }` 为 v2.1 预留，现在返回 `NOT_SUPPORTED`；其他形状返回
  `INVALID_ARGUMENT`。`itemNumber` 必须是本 bot 未关闭的事项。每个 bot 最多 50 个
  armed 等待（超出返回 `LIMIT_EXCEEDED`），`title`/`prompt` 都要过凭据检测。
- `botWaits.list({ botSessionId, includeEnded? }) -> { waits }` —— 先列 armed（按
  `expiresAt`），再列最近 7 天结束的等待。
- `botWaits.cancel({ botSessionId, id }) -> { wait, cancelled }` ——
  `cancelled: false` 是真实答案：那一行刚刚触发过。
- `botWaits.due({ now }) -> { fired, checkedBack, bots }` —— **Main 的时钟**。一个
  事务里把所有 `expiresAt` 已到的 armed 行改成 fired（有 `by` 的
  `fired_reason_json` 为 `deadline`，只有事情的为 `expired`），并为每个处于
  `waiting`、没有任何 armed 等待盯着、且 `lastActivityAt` 早于 now−3 天的事项写一条
  `check_back` 事件，去重键为 `check-back:<itemId>:<lastActivityAt>`。`bots` 是有消息
  待投的 bot id。
- `botWaits.mail.owed({ limit? }) -> { batches }` —— `[{ botSessionId, waits,
  waitIds }]`，按 bot 排序。
- `botWaits.mail.sent({ ids }) -> { settled }` —— 把已投递的等待标为 `sent`，返回移动
  了几行。

Main 把这份账本与 `botItems.mail.owed` 合成每个 bot 一轮唤醒（`runtime/bot-wake.ts`）：
一个 `origin: host` 的排队回合、一个界面渲染的 `bot-wake` 数据块，幂等键为
`wake:<botSessionId>:<最新事件 id>:<最新等待 id>`。两侧各自落定。渲染层到不了这些方法：
`bot/items/call` 只转发白名单里的方法，`due` 与两个 `mail.*` 都不在其中。

事项文本在每一个写入字段上都会被凭据检测拒绝（`MEMORY_CREDENTIAL_DETECTED`）：标题、
说明、完成标准、评论、等待说明和问题。渲染层通过 `bot/items/call` 到达这些方法，该通道
转发调用方在 `botItems.` 前缀下指名的方法，并在每次写入后发出
`bot/items/event/changed` 事件，让已打开的面板、侧栏角标和通知中心一起重读；`answer`
另外发出 `notification/changed`。

模型通过一个工具 `Items` 到达账本，动作为 `list`、`show`、`add`、`set`、`comment`、
`link`、`done`、`cancel` 和 `startWorker`——没有 `answer`，原因见上。`startWorker`
在一个已存在的项目下建任务（名字或路径匹配不上时，拒绝并列出存在的项目），通过
`startWorker` 一次调用完成，随后由 Main 把 spec 作为 worker 的第一轮发出。
`task.create` 收到 `itemId` 就拒绝：任务所服务的事项只由派发写入，任何调用方都无法
绕过归属校验与上限去挂一个任务。

### 搜索、工件、键盘
- `search.query` — 跨会话、项目和设置目的地的全局搜索（ADR 0034）
- `artifacts.list` — 某会话的 Plan/Goal 检查点工件
- `keyboard.setGlobalShortcut` — 在 Electron 无法注册插件启动器快捷键时，
  由宿主持有的原生回退

### 审计
- `audit.append`

### 通知 (D117)
- `notification.list`
- `notification.markRead`
- `notification.markAllRead`
- `notification.clear`

## 4a。通知合约（协议 v4）

```ts
type AppNotification = {
  id: string;
  kind: "task.completed" | "task.failed" | "prompt.ask" | "prompt.permission" | "prompt.plan" | "plugin.alert" | "plugin.digest";
  sessionId: string | null;
  sessionTitle: string | null;
  turnId?: string;
  requestId?: string;
  toolName?: string;
  errorCode?: string;
  pluginId?: string;
  title?: string;
  body?: string;
  linkJson?: string;
  dedupeKey?: string;
  createdAt: string; // ISO-8601 UTC
  readAt?: string | null;
};

type SessionEndTurnParams = {
  turnId: string;
  status: "completed" | "error" | "aborted";
  errorCode?: string;
  usage?: unknown;
  createNotification?: boolean; // default true; Electron supplies visibility decision
};

type SessionEndTurnResult = {
  ok: boolean; // false when the turn was missing/already terminal
  notification?: AppNotification; // omitted when no row was inserted
};

type NotificationListParams = {
  unreadOnly?: boolean; // default false
  limit?: number;       // default/max 200
};

type NotificationListResult = {
  notifications: AppNotification[]; // newest first
  unreadCount: number;               // global count, independent of filter
};
```

- `notification.markRead({ id, expectedCreatedAt? }) -> { ok }` 幂等；提供时间时
  仅匹配当前版本，`ok=false` 也表示已有更新版本；省略时保留原有行为。
- `notification.markAllRead({ pluginRows? }) -> { ok: true }` 在同一事务标记会话行
  以及与 `{ id, createdAt }` 快照匹配的插件行。省略快照时仍标记全部，快照最多 200 项。
- `notification.clear({}) -> { ok: true }` 仅删除收件箱行。
- 任务和提问通知的 id 仍按原规则拒绝重放；插件可用同一 id 更新，客户端仅接受
  `createdAt` 严格更新的版本，拒绝较旧或相同版本的重放。
- 不发出 `notification.created` JSON-RPC 服务器通知。 Electron
  直接从 `session.endTurn` 接收插入的记录，避免了
  终端转持久化和UI刷新之间的第二个点餐通道。
- `createNotification=false` 仅抑制收件箱插入；跑步回合
  仍然在同一事务中达到其请求的最终状态。失踪
  或非布尔值默认为 true，因此 unknown/stale UI 状态不会丢失
  通知。
- `sessionTitle` 是会话通知的稳定名称快照，本地化文案由 Electron/renderer 派生；
  插件通知的会话字段为 null，插件提供的标题、正文和链接数据经宿主 RPC 传递。

## 5. 工具执行合约

### `tools.execute` 参数

```ts
type ToolsExecuteParams = {
  sessionId: string
  turnId?: string
  toolCallId: string
  toolName: string
  args: unknown
  /** Diagnostic/request context only; never used for authorization. */
  requestedMode?: "plan" | "goal" | "agent"
  expectedCommandShellId?: CommandShellId
  /** Bash only: dialect pinned by the same runtime turn. */
  expectedCommandShellDialect?: "powershell" | "cmd" | "posix"
  /** Bash only: host default 60000; accepted override 1000..21600000. */
  timeoutMs?: number
  /** Local Bash only; the foreground timeout does not apply. */
  runInBackground?: boolean
  /** Isolated `Write`/`Edit` delegate chain id; re-roots the call to that
   * delegate's worktree (ADR 0329). Omitted for every other call. */
  delegationId?: string
}
```

权威模式和工作区解析是会话范围的：

1. 主机加载 `sessionId` 并解析其持久保存的 Electron/renderer/path。
2. 主机读取持久保存的 `sessions.mode` 并将其验证为 `plan | agent`。
   冲突的 `requestedMode` 会被忽略以进行授权并仅记录
   作为诊断数据。
3、该路径成为工具沙箱根目录，用于权限预览、执行、
   工件路径和审核上下文。工具的显式 `path` 可能会命名
   仅在主机应用外部路径权限后才位于外部位置
   规则；成功的外部结果保留了绝对的规范路径。
4. 不会参考可变的 `workspace.get` 选择来获取有效的持久性
   会话，因此切换保留的项目选项卡无法重定向背景
   打电话。
5.持久无路径会话解析无根并接收
   `WORKSPACE_REQUIRED` 工具需要一个。选定的项目不是
   继承的。
6. 会话不存在的旧调用可能会暂时回退到会话
   选定的工作空间；新的渲染器流必须始终提供有效的
   `sessionId`。
7、database/session-resolution错误返回`INTERNAL`，关闭失败；
   只有已确认的丢失会话才可以使用旧后备。

对于`Read`/`Glob`/`Grep`/`Write`/`Edit`，主机分类显式路径
在工作区之外并在低风险自动允许规则之前从头开始。
`auto` 执行它，而 `ask` 和 `accept-edits` 发出
`permissions.request`；拒绝或取消返回 `TOOL_DENIED`
而不执行该操作。相对 `..` 和符号链接转义使用
相同的分类。 Bash 的工作目录和隐式递归遍历
不继承这个异常。

在通用权限评估之前，host-core 应用模式策略：

- Plan 和 Goal 允许 `Read`、`Glob`、`Grep`、`BrowserPreview`、`Bash` 和
  适用于实时的种类提交工具（`SubmitPlan` / `SubmitGoal`）
  规划状态。
- Plan 和 Goal 拒绝 `Write`、`Edit`、每个插件工具以及以下未知工具
  所有权限模式和授予。主机读取会话的**持久**模式
  对于此检查，因此在 `tools.execute` 中声明 `agent` 的 sidecar 无法扩大
  它和 `*_IN_PLAN` 错误代码是两种类型共享的。
- Plan 和 Goal `Bash` 遵循已解析的权限模式：`ask` 和
  `accept-edits`
  发出 `permissions.request`； `auto` 无需确认即可执行，并且可能
  变异。主机重新解析有效 shell ID/dialect 并要求
  精确之前的 `expectedCommandShellId` 和 `expectedCommandShellDialect`
  权限评估并在生成前再次评估；它流式传输 stdout/stderr
  分别。配置好的 shell 可能会回退到第一个可用平台
  创建转销之前的 shell，但执行不会改变 shell
  在引脚之后。
- Agent 应用正常的注册工具和权限策略。

可见的工具列表不是安全边界；伪造的 RPC 调用是
由该主机端矩阵授权。

### 结果

```ts
type ToolsExecuteResult = {
  toolCallId: string
  ok: boolean
  isError?: boolean
  content: unknown
  durationMs: number
  denied?: boolean
  errorCode?: string
  // Workspace Write/Edit results may include content.details.review. The
  // record is persisted with the tool message and is independent of Git.
  // Bash command failures preserve content.exitCode/stdout/stderr while
  // setting ok=false, isError=true, and errorCode=TOOL_FAILED.
  // The agent runtime forwards isError into the tool transcript without
  // dropping the structured content/details needed for recovery.
}
```

### 5. 1 Plan 和 Goal 提交和批准合约

`SubmitPlan` 和 `SubmitGoal` 在通用之前作为主机转换进行处理
工具执行。主机将准确的 Markdown 字节保留在新的唯一的
在发布提案之前，先将工件放在种类的目录下。

```ts
// Identical shape for both kinds; the tool name selects the kind.
type SubmitPlanParams = {
  title: string;
  markdown: string;
  question: string;
};

type ProposalKind = "plan" | "goal";

type PlanningState = "inactive" | "planning" | "awaiting_approval";

type GlobalPermissionMode = "ask" | "accept-edits" | "auto";

type PlanApprovalAction = "approve" | "reject";

type PlanProposalStatus =
  | "pending" | "approved" | "rejected"
  | "expired" | "interrupted";

type PlanExecutionState =
  | "queued" | "running" | "completed" | "interrupted";

type PlanArtifact = {
  relativePath: string; // `.pi/plan/<unique-name>.md` or `.pi/goal/<unique-name>.md`
  sha256: string;
  sizeBytes: number;
};

type PlanProposal = {
  id: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  // Which contract this approval carries; rows written before the
  // discriminator existed read back as `plan`.
  kind: ProposalKind;
  plan: string;
  markdown: string;
  title: string;
  question: string;
  status: PlanProposalStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  resolvedAt?: string;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  errorCode?: string;
  artifact?: PlanArtifact;
  version: number;
  executionId?: string;
  executionState?: PlanExecutionState;
};

type PlanExecution = {
  id: string;
  proposalId: string;
  sessionId: string;
  // Which contract was approved; selects the sidecar's execution instruction.
  kind: ProposalKind;
  plan: string;
  title: string;
  question: string;
  artifact: PlanArtifact;
  targetPermissionMode: GlobalPermissionMode;
  state: PlanExecutionState;
};

type PlansPendingResult = {
  plans: PlanProposal[];
  state?: PlanningState;
  // The contract being negotiated: the pending row's kind, else the session's
  // own contract mode. Absent when nothing is being negotiated.
  kind?: ProposalKind;
};

type PlanResolveIdentity = {
  proposalId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  version?: number;
};

type PlanResolveRequest =
  | (PlanResolveIdentity & {
      action: "approve";
      targetPermissionMode: GlobalPermissionMode;
    })
  | (PlanResolveIdentity & { action: "reject" });

type PlanResolutionResult = {
  ok: boolean;
  proposal: PlanProposal;
  state: PlanningState;
  action?: PlanApprovalAction;
  targetPermissionMode?: GlobalPermissionMode;
  execution?: PlanExecution;
};
```

主持人通知：

```text
method: "plans.changed"
params: {
  sessionId: string
  state: PlanningState
  kind?: ProposalKind
  proposalId?: string
  proposal?: PlanProposal
  action?: PlanApprovalAction
  targetPermissionMode?: GlobalPermissionMode | null
  execution?: PlanExecution | null
}

type ToolsOutputParams = {
  sessionId: string
  toolCallId: string
  commandShellId: CommandShellId
  stream: CommandShellOutputStream
  chunk: string
}

method: "tools.output"
params: ToolsOutputParams
```

`plans.changed` 是针对 Plan 或 Goal 条目、提交、解决而发出的，
执行 claim/finish，然后中止。它的顶级参数正是字段
显示；不适用于转换的字段被省略，并且 `kind` 命名
合同，以便渲染器可以选择正确的模式芯片和批准副本，而无需
检查投影状态。对于 `plans.resolve`，
当没有值时，主机发出 `targetPermissionMode` 和 `execution` 作为 JSON `null`
存在。 Electron 通过以下方式转发此通知：
共享 `IPC.event.plansChanged` 渲染器通道。

`plans.resolve` 仅接受经过身份验证、仍待处理的请求，其
提案、会话、轮次、工具调用和版本匹配。 `approve` 需要
显式权限模式并原子地将 `plan_approvals` 行提交到
`status = approved`，分配 `execution_id`，设置 `execution_state = queued`，
设置 `sessions.mode = agent`，并存储所选的
`sessions.permission_mode`；该选择未写入应用程序设置中
作为下一次默认批准。询问仍然是产品默认设置。然后，同一个 Agent 会收到一个新的提供商
使用 Agent 工具请求。

`reject` 记录 `rejected` 并使会话处于合同模式（Plan 或
Goal）。绝对的
30 分钟截止时间记录 `expired` 和 `PLAN_APPROVAL_TIMEOUT`。中止，主机
重新启动、sidecar 重新启动或持久性失败记录 `interrupted`。之前
启动后提供 RPC 服务，主机以事务方式中断之前的挂起
批准和 queued/running 执行状态。待处理、排队和运行
工作永远不会重播； queued/running 批准后中断离开
Agent 中的会话。进程纪元是内部的，不是线路或数据库
场。

### 5. 2 Shell 目录

```ts
type CommandShellId =
  | "windows-powershell"
  | "windows-pwsh"
  | "cmd"
  | "git-bash"
  | "bash";

type CommandShellOption = {
  id: CommandShellId;
  label: string;
  dialect: "powershell" | "cmd" | "posix";
  available: boolean;
  isDefault: boolean;
};

type CommandShellCatalog = {
  configuredId: CommandShellId | null;
  effective: CommandShellOption | null;
  fallback: boolean;
  choices: CommandShellOption[];
};

type CommandShellOutputStream = "stdout" | "stderr";
```

`commandShells.list` 返回主机发现结果。设置写入存储
仅使用目录 ID，并拒绝未知、不可用或错误的平台 ID
`COMMAND_SHELL_INVALID`。如果持久化 ID 稍后变得不可用，则
Catalog 选择第一个可用的平台 shell 并设置 `fallback: true`。
Bash 请求包含同一轮中固定的有效 ID 和方言；
host-core 拒绝之前使用 `COMMAND_SHELL_CHANGED` 更改的 ID 或方言
权限评估和生成前。身份不是可执行路径
哈希。

## 6. 权限请求通知

主机可能会发出：

```ts
method: "permissions.request"
params: {
  requestId: string
  sessionId: string
  toolCallId: string
  toolName: string
  risk: "low" | "medium" | "high"
  argsPreview: unknown
  reason: string
}
```

Electron/UI 通过以下方式解决：

```ts
method: "permissions.resolve"
params: {
  requestId: string
  decision: "allow-once" | "allow-session" | "deny"
}
```

本地权限行为（**D636 / ADR 0310**）：未解决的请求会一直保持待处理，直到明确决定、取消或主机/进程关闭。`tools.execute` 的传输不设置截止时间；批准后仍执行工具自身的超时限制。

`permissions.pending` 把待处理请求作为 Host 状态返回（D374/D375）：
`{ requests: PendingPermission[] }`，最早的在前，可按 `sessionId` 过滤。每一项包含与
`permissions.request` 通知相同的字段，外加 `createdAt`；请求解决前会一直列出。在通知发出之后才接入的客户端读取此列表，并通过不变的
`permissions.resolve` 作答；通知路径本身不变。

## 7. 错误代码

JSON-RPC 错误携带一个数字 `code` 以及 `data.errorCode`，后者是来自
[08-错误代码](/zh-CN/spec/03-runtime/08-error-codes) 的稳定字符串。多个字符串码
共用同一个数字槽位；字符串才是契约，数字只是传输细节。

| 代码 | 错误代码 | 意义 |
|---|---|---|
| 1000 | INTERNAL | 意外主机故障 |
| 1000 | CONFIG_SYNC_AUTH | sync authentication failed |
| 1000 | CONFIG_SYNC_DEPENDENCY | a dependency of the sync operation failed |
| 1000 | CONFIG_SYNC_IO | local sync file read or write failed |
| 1000 | CONFIG_SYNC_NETWORK | the sync transport failed before a status was available |
| 1000 | CONFIG_SYNC_RATE_LIMIT | the sync endpoint throttled the call |
| 1000 | CONFIG_SYNC_REDIRECT | the sync endpoint redirected the call |
| 1000 | CONFIG_SYNC_REMOTE | router backup object, authentication, quota, or availability failure |
| 1000 | CONFIG_SYNC_SERVER | the sync endpoint answered with a server fault |
| 1000 | CONFIG_SYNC_TIMEOUT | the sync call did not finish in time |
| 1000 | TURN_RUNNING | the session has a turn running; the history mutation is refused |
| 1001 | UNAUTHORIZED | missing/invalid 握手或功能 |
| 1001 | HOST_SHUTTING_DOWN | 主机在 EOF 后正在排空，拒绝了该调用 |
| 1001 | CONFIG_SYNC_LOCKED | the local encrypted sync vault is not unlocked |
| 1002 | INVALID_PARAMS | 架构验证失败 |
| 1002 | MODEL_ALIAS_TOO_LONG | 提供商行别名超过 60 个码点 |
| 1002 | MODEL_BINDINGS_DEGRADED | 存储模型绑定不可读；拒绝显式替换模型数组 |
| 1002 | LIMIT_EXCEEDED | 超过 64 MiB 的 NDJSON 请求行；Electron 在写入管道前拒绝；若主机仍读到该行，则读完余下部分、尽量从截断前缀取出请求 id 再应答，stdin 读取器继续运行 |
| 1002 | INVALID_ARGUMENT | request schema/args invalid where the call has no narrower code |
| 1002 | SCHEDULE_NOT_DUE | the automation's next occurrence has not arrived |
| 1002 | SCHEDULE_ALREADY_RUNNING | this automation already has a run in flight |
| 1002 | TOOL_DISABLED_IN_PLAN | the tool is not available while a plan drives the turn |
| 1002 | SHELL_NOT_FOUND | no effective platform shell is available after catalog fallback |
| 1002 | CREDENTIAL_SLOT_NOT_DECLARED | the plugin manifest declares no such credential slot |
| 1002 | CREDENTIAL_INVALID | the stored or submitted credential value is malformed |
| 1002 | CREDENTIAL_INSTANCE_REQUIRED | a multi-instance slot needs the instance id |
| 1002 | CREDENTIAL_LIMIT | the slot already holds its ceiling of instances |
| 1002 | PROJECT_MEMORY_TOO_LARGE | merging the folders' pinned memory would pass the 32 KiB cap |
| 1002 | COMMAND_SHELL_INVALID | the requested command shell id is unknown |
| 1002 | CAPABILITY_UNAVAILABLE | the operation needs a capability this surface does not have |
| 1002 | CONFIG_SYNC_INVALID | invalid sync configuration, password, path, request, or approval input |
| 1002 | CONFIG_SYNC_LIMIT_EXCEEDED | encrypted sync state exceeded an entity, object, resource, archive, or decompression bound |
| 1002 | CONFIG_SYNC_UNSUPPORTED | the vault format or router backup conditional-write capability is unsupported |
| 1002 | CONFIG_SYNC_CRYPTO | authenticated encryption, object identity, or ciphertext validation failed |
| 1002 | CONFIG_SYNC_VERSION_SKEW | the vault or local state was written by a newer build; upgrade every device, retrying cannot help |
| 1002 | CONFIG_SYNC_SKIPPED_SYMLINK | the local target this write would replace is a symbolic link owned elsewhere, so the entity is left as it is |
| 1002 | CONFIG_SYNC_MAPPING_REQUIRED | imported project-scoped configuration needs an explicit local folder or group mapping |
| 1003 | NOT_FOUND | 实体缺失（遗留槽位，为旧调用方保留） |
| 1004 | UNSUPPORTED | the operation has no implementation on this platform |
| 1004 | TOOL_DENIED | permission denied or forbidden by the session mode |
| 1006 | RATE_LIMITED | 某个按调用方计的预算窗口已耗尽 |
| 1007 | NOT_FOUND | 实体缺失 |
| 1007 | SESSION_NOT_FOUND | 点名的会话不存在；工具请求永远不会回退到全局工作区 |
| 1007 | CREDENTIAL_NOT_CONFIGURED | the credential slot exists but holds no value |
| 1007 | PLUGIN_NOT_FOUND | the plugin id is not installed |
| 1008 | CONFLICT | busy/conflict 状态 |
| 1008 | AGENT_BUSY | 该会话有一个正在运行的回合 |
| 1008 | MEMORY_REVISION_CONFLICT | 学习记忆更新携带了过期的 `revision` |
| 1008 | MEMORY_DUPLICATE_CONTENT | 该作用域内已有存活记忆持有相同内容 |
| 1008 | PLAN_CONFIGURATION_BLOCKED | the setting cannot change while a plan approval or run is open |
| 1008 | TOOL_TURN_CANCELLED | the turn that asked for the call is no longer running |
| 1008 | IDEMPOTENCY_CONFLICT | a queue or turn idempotency key was reused with different input |
| 1008 | TOOL_BUSY | a tool call with this id is already executing |
| 1008 | INVALID_STATE | the entity exists but is not in a state this call accepts |
| 1008 | MEMORY_UNDO_CONFLICT | the memory changed after the automatic pass |
| 1008 | MEMORY_UNDO_ALREADY_DONE | this curation batch was already undone |
| 1008 | CONFIG_SYNC_CONFLICT | remote head, vault identity, or approval digest conflict |
| 1009 | PLUGIN_INVALID | manifest/validation 失败 |
| 1010 | PLUGIN_LOAD_FAILED | enable/load 失败 |
| 1011 | PROTOCOL_MISMATCH | `app.handshake` 协议版本不匹配 |
| 1012 | PLUGIN_INTEGRITY | 包 checksum/signature 不匹配 |
| 1013 | PLUGIN_PERMISSION_DENIED | 插件缺少该调用所需的权限 |
| 1013 | PERMISSION_DENIED | the plugin lacks the declared permission the call needs |
| 1013 | CONFIG_SYNC_SECURITY | the sync transport refused the request: untrusted host, TLS, or authenticity |
| 1014 | PLUGIN_NETWORK | 市场 download/catalog 拉取失败 |
| 1015 | MCP_INVALID | 用户 MCP 服务器定义校验失败 |
| 1015 | PLAN_* | 所有 Plan/Goal 检查点失败（`PLAN_APPROVAL_TIMEOUT`、`PLAN_APPROVAL_STALE`、`PLAN_APPROVAL_INTERRUPTED`、`PLAN_SESSION_NOT_FOUND`、`PLAN_WORKSPACE_REQUIRED`……）共用此槽位；由字符串码区分 |
| 1016 | SKILL_INVALID | 用户技能文档校验失败 |
| 1017 | SUBAGENT_INVALID | 用户子代理文档校验失败 |
| 1018 | CAPABILITY_INVALID | Agent 能力 root/scope 设置校验失败 |
| 1019 | PLUGIN_CANCELLED | 用户在下载过程中取消了市场安装 |
| 1025 | WORKTREE_* | 所有隔离会话 worktree 失败（`WORKTREE_NOT_GIT`、`WORKTREE_CONFLICT`、`WORKTREE_PROJECT_DIRTY`、`WORKTREE_MISSING` 等）共用此槽位，以字符串代码区分 |
| 1026 | MEMORY_TOMBSTONED | the memory was deleted; a tombstone blocks re-adding the same content |
| 1026 | MEMORY_PROVENANCE_REQUIRED | a preference or feedback entry must cite the user's own messages |
| 1026 | MEMORY_CREDENTIAL_DETECTED | the memory looked like it carried a credential |
| 1026 | MEMORY_INVALID_FIELD | a memory field carried a value outside its allowed set |
| 1026 | MEMORY_RATIONALE_TOO_LARGE | the memory rationale exceeded its byte ceiling |
| 1026 | MEMORY_CONTENT_TOO_LARGE | the memory content exceeded its byte ceiling |
| 1026 | MEMORY_EMPTY_CONTENT | the memory content was empty after trimming |
| 1027 | ITEM_HAS_LIVE_WORK | the item still has an unarchived task under it; `force` with a reason or archive the worker first |
| 1027 | ITEM_CLOSED | the item is already finished and only takes comments |
| -32029 | HOST_OVERLOADED | RPC 调度程序容量已耗尽 |
| -32030 | HOST_RPC_TIMEOUT | the request exceeded its wall-clock budget |
| -32601 | — | 未知方法 |
| -32601 | METHOD_NOT_FOUND | unknown method on this surface |
| -32700 | — | 无法解析的请求行 |

编号 1020–1024 已随外部插件中心在
[ADR 0332](/adr/0332-own-plugin-distribution-repository) 中退役，保留为空号，不再重新分配。


工具结果（`TOOL_DENIED`、`TOOL_TIMEOUT`、`PATH_OUTSIDE_WORKSPACE`、
`WORKSPACE_PATH_DENIED`、`WRITE_DISABLED_IN_PLAN`、`SHELL_NOT_FOUND`、
`COMMAND_SHELL_CHANGED`……）不是 JSON-RPC 错误：`tools.execute` 在结果中返回
`ok: false` 并附带 `errorCode`（§5）。

## 8. 并发/排序

1. 请求可以在调度程序上限内并发。 Read/search 工具可能
   并行运行；每个会话的 Read/search/`Write` 都是有界的并且按 FIFO 顺序排列，
   一次会话中最多有一个突变。
2. 不同的会话可以在保留的项目选项卡上同时继续；
   每个都解析自己的项目根并授予
3. 握手后随时可能收到通知
4. `tools.output` 保留 stdout/stderr 分离和通知顺序；
   它的作用域为 session/tool 调用，并且没有回合或排序字段；
   最终结果仍然有限
5. Abort 幂等。带类型的 `tools.abort` 会在待审批或排队工具启动前取消它；`Bash`/`GenerateImages` 的中止会关闭完整子进程树；已经进入后台的任务不受影响
6. Plan 和 Goal 批准请求为 proposal/session/turn/tool-call/version
   范围；
   每个项目仅存在一项待批准和一项 queued/running 执行
   会话，并且分辨率由 host-core 序列化
7. 启动事务性地中断待批准和 queued/running
   RPC 服务之前的执行状态。延迟渲染器响应无法关闭；
   挂起的中断保持会话的合同模式和
   已批准的 queued/running 中断保留 Agent。
8. 会话分叉是一种主机拥有的快照操作。源转录本
   永远不会被重写，并且处理的子 write/index 失败不会留下任何结果
   可见的会话或孤立的转录文件。 D119 之后发生进程崩溃
   现有的孤儿成绩单恢复政策。
9. 消息范围的分叉除了规范快照结束之外是相同的
包括在 `throughMessageId`。它仍然重新映射 message/tool-call id 和
   不创建运行时或修订状态，因此稍后的子 reseed/cache 状态为
   由新的会话 ID 隔离。

## 9. 日志记录规则

- 从不记录 API keys/secrets
- 工具参数可能会在审核预览中进行编辑
- 每个tools.execute都会获得trace id = `toolCallId`

## 10. 验收

1. Electron 生成主机并完成握手
2.health方法返回ok
3. 拒绝刀具路径返回 `TOOL_DENIED`
4. 未解决的权限请求会一直保持待处理，直到明确决定或取消
5.将选定的工作空间从A切换到B不会改变工具根
   会话 A 发出的呼叫的
6. 协议 v4 `session.endTurn` creates/returns 恰好有一个通知
   未见 completed/failed 轮次，并且没有可见电流、中止或
   重复终端更新
7.通知list/unread/read-all/clear通过host-core往返
   仍受最新 200 个持久行的限制
8. 分叉一个空闲会话会产生一个独立可变的子进程
   离开时具有相同的活动转录本和持久执行配置
   源及其重新生成的修订版保持不变
9. 分叉消息会排除后面的所有源行并拒绝
   未创建子项的未知消息
10. 伪造的 `requestedMode` 无法授权工具进入持久模式；
    Plan 和 Goal 拒绝 Write/Edit/plugin/unknown 工具并申请权限
    根据 `requestedMode`/Write/Edit/plugin/unknown/Plan 提示 Bash
11. SubmitPlan 和 SubmitGoal 将精确的 Markdown 字节写入唯一的
    `.pi/plan/*.md` 或 `.pi/goal/*.md` 文件
    hash/size 和结构化 title/question 字段；仅匹配
    approve/reject 响应可以解析实时 `plan_approvals` 行，并且
    针对其他类型运行的提交工具失败并显示 `PLAN_KIND_MISMATCH`
    无需编写工件
12. Plan 和 Goal 过期、中止、崩溃、计划拒绝和陈旧响应
    产生记录的持久状态和事件
13. Bash 验证固定 shell ID/dialect，传输 stdout/stderr，强制执行
    60s default/bounded 覆盖，并关闭整个进程树

## 定时任务工具

Agent 模式按需提供 ScheduledTaskList、ScheduledTaskCreate、ScheduledTaskUpdate、
ScheduledTaskDelete。通过 tools.execute 复用现有授权、审计和定时任务领域处理器。
查询为低风险；Ask／Accept Edits 下修改需授权。Plan／Goal 即使在 Auto 下也拒绝。

Host 重新检查会话的持久化模式，按调用会话的项目限制访问，不使用前台项目或模型传入路径。
创建时绑定该项目，查询过滤项目，修改／删除要求项目匹配。未知字段、非法周期、空标题或
提示词、非法时间和星期在写入前拒绝；不能删除运行中的任务。创建需 title、prompt、cadence；
每天／每周自动任务需 schedule。修改使用已存在的 ID 并保留未指定字段。界面虽只提供四个
时段，工具仍支持具体本地时间。不新增数据库 schema 或传输协议。

### 定时任务：任务级执行设置

桌面端 create/update 可为单个任务保存 `workspacePath`、`permissionMode` 和成对的
`providerId`／`modelId`。立即运行与自动运行在字段存在时均使用这些值；字段缺失时保留旧版
项目捕获、应用默认模型和权限行为。非法权限与不完整模型组合在写入前拒绝。对话工具不暴露
这些字段，仍限制在调用会话所属项目。见 ADR 0305。

任务还可独立保存 `thinkingLevel`，取值与会话相同（包括 `off` 和 `omit`）。
模型和推理等级直接复用主对话框的完整选择器及交互逻辑，仅将保存回调接到任务草稿。
未配置此字段的旧任务仍以 `off` 运行；清空字段恢复旧行为，不需要数据库迁移。

### 定时任务：独立分发到期任务

Electron runner 无需等待其他任务的提示词准备完成，即可准入彼此独立的到期任务。
本地执行中所有权按任务 ID 和 Host 实例记录，直到准备结束；enabled、due 和重叠
检查仍由 Host 决定。旧 Host 的完成不会清除替代 Host 的所有权。停止 runner
只阻止新轮询，已准入任务继续使用现有执行和失败生命周期；错误仍可观察，迟到
90 秒的规则保持不变。
### 定时任务：删除项目与自动任务

删除项目时暂停与其绑定的定时任务，但保留任务定义、schedule、工作区绑定和运行历史。
删除项目会话后，历史中的会话引用可能变为 null。已经准入的任务即使尚未开始会话
轮次，也会阻止项目删除。其他项目的任务和未绑定的旧任务不受影响。用户显式恢复
任务或点击 Run now 时可以从保留路径重新创建项目；暂停状态下的自动轮询不会这样做。
### 定时任务：旧任务维护

Agent 工具允许对缺少 schedule 的旧版自动任务修改标题、提示词或暂停，也允许回传
未变化的 cadence。这些维护操作不会启用任务，也不会捕获前台工作区。显式启用、
改变 cadence 或提供 schedule 时仍执行 schedule 校验；恢复任务需要明确的合法
schedule，Manual 转 Hourly 继续使用现有默认间隔行为。
### 定时任务：日历配置意图

可选的 `config_json.calendarConfigured` 布尔值用于区分用户明确设置的每日／每周
日历时间与 Hourly 的内部占位 schedule。缺少该字段时，旧版 Daily／Weekly
任务视为已设置日历；旧版 Hourly 保留现有值，但转换为 Daily／Weekly 时必须明确
提供 schedule。已确认的日历配置在切换为 Hourly 和重启后仍会保留，包括午夜。
清空日历或改为不同的非日历占位值会清除该意图。该扩展不修改表结构；旧版本会
忽略该字段，无法执行新的转换保护。仅修改元数据以及 Manual 转 Hourly 的行为不变。
### 定时任务：工作区身份

保存和读取工作区绑定时统一使用现有项目路径规范化规则。在 Windows 上，
斜杠方向、大小写、末尾分隔符和扩展路径前缀的差异不会再让同项目会话看不到任务。
缺失的旧版绑定与显式 null 仍保持不同语义；其他项目的工具不能查询或修改绑定任务。

### Background tasks

新增本地 `backgroundTasks.list`、`backgroundTasks.output`、`backgroundTasks.stop`
与 `backgroundTasks.changed` 通知。

- `list({})` 返回 `{ tasks, version }`；摘要含 `id`、`sessionId`、`command`、
  `commandShellId`、`state`、`elapsedMs` 与可选 `exitCode`。状态为 `running`、
  `exited`、`failed`、`stopped`。
- `output({ id })` 返回 `id`、`state`、可空 `exitCode`、有界 `stdout`/`stderr`
  和 `truncated`；未知 id 为 `NOT_FOUND`，缺失或无效 id 为 `INVALID_PARAMS`。
- `stop({ id })` 返回 `{ ok: true, found }`，重复停止、已结束或未知任务为
  `found: false`；清理进程树并排空输出后再发布最终状态。
- `changed({ version })` 使用进程内单调计数；Host 重启清空注册表，不重放任务。

`runInBackground` 仅用于显式请求的本地 Bash。权限和 shell 固定校验先于启动；
调用在权限评估前登记带类型的取消，因此审批阶段的回合停止会撤销请求且不启动进程；
已登记任务不受回合中止影响。RPC 预算限制启动/转发延迟，
不限制后台进程寿命。参见 [Bash 规则](/spec/03-runtime/03-tools-and-permissions)。

准入在启动进程前校验会话存在，并分别检查每会话 10 个与全局 64 个运行中上限（含仍在结算的任务）。`list({})` 保持全局；不引入按会话的授权或结果结构变化。成功的 `session.delete`（包括侧栏批量删除）与 `projects.remove` 只通过既有的会话 side-data 清理所有者向被删除会话的任务发信号；清理不会等待进程排空/回收就返回，终态通知随后由监督流程发布。归档和切换会话不会停止任务。

## 原生项目别名与删除归属（v30）

项目列表、创建及删除在原生文件系统确认身份后统一大小写／分隔符别名。删除的
繁忙检查和清理覆盖统一项目的全部会话。历史软链接优先选择存储路径，不跟随到
其新目标的会话、定时任务或记忆；不触碰其他项目和磁盘目录。
v29 到 v30 先备份再事务修复，已有方法签名及 protocol 12 不变；详见数据存储规格。
