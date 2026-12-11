# 04. 数据存储（架构 v45）

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/04-data-storage) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

Offline data relocation uses the same canonical project identity as repository
lookups for project records, pinned memory/instructions and learned-memory
scope keys. Existing directory aliases resolve before separator normalization;
unavailable directories keep lexical normalization. Ordinary file paths retain
the selected destination spelling. Source profiles, external projects and note
contents remain unchanged; no schema upgrade or user-data repair is implied.
See the [canonical storage contract](/spec/03-runtime/04-data-storage).


### 原生项目路径别名（v29 到 v30）

升级前 Host 创建并校验 `pi.sqlite.v29.bak`，随后在事务中统一由真实文件系统
确认属于同一目录的大小写、分隔符别名。优先保留有会话的项目，再按最近打开
时间和最小 ID 选择；删除重复项目行之前重新绑定所有会话和定时任务。项目名、
置顶、最早创建时间、最近打开时间及 worktree 初始化命令保留。保温账本、会话
归档和转录文件保持完整；不重写转录。原有冲突的固定记忆记录保留，缺失的规范
路径记录继承优先项目的值；学习记忆、遗忘证据和提取游标沿用现有作用域合并。

目录重新可用时，列表、创建及删除操作会再次对账。不存在的目录在原生解析证实
别名前保留原拼写；大小写敏感目录保持独立，远程项目 ID 不做大小写折叠。
已重定向的软链接不能转移历史归属。删除优先选择存储的原路径及其会话、定时
任务和记忆，再考虑解析回退；繁忙检查作用于统一后的项目，不删除磁盘目录。
旧版本拒绝打开 v30 数据库。来源见
[选择性适配记录](../../../project/upstream-import-2026-11-09-reliability-path-scroll.md)。

## 0. 所有权决定

**Rust host-core 独家拥有 SQLite (D002)，以及转录文件
与它一起存储（D119）。 Plan/Goal 工件和队列记录也是主机拥有的
（D189）； shell 默认值是主机设置 (D190)。**

- Node pi sidecar 不直接打开数据库或转录文件
- Electron main 不直接写入 DB 或转录文件
- 所有持久应用程序数据 - 会话、设置、提供程序、计划任务、
  工件、通知、审核 — 通过主机 RPC。 （v1 违规
  已修复：以前位于 Electron 拥有的计划任务
  `scheduled-tasks.json`.)

## 1. 目标

本地优先、重启后可恢复、敏感数据隔离 — 另外，对于
架构 v7、v8、v11 和 v14：

1. **无损转录** — 存储运行时消息形状（内容块），
   不是 UI 投影； UI 形状是在 RPC 边界处导出的。
2. **SQLite 是一个索引，而不是有效负载存储 (D119)** — 消息内容有效
   每个会话一个 JSONL 文件（codex/claude-code 样式）：人类可读，
   可 grepable、可复制，并且无论数据库大小如何，数据库都保持很小
   聊天。
3. **高性能** — O(1) 文件追加，覆盖每个热点的索引
   查询、整数倍、单写入器 WAL、热路径上没有 JSON 扫描。
4. **可扩展，无需迁移**，成本低廉（块词汇、JSONL 行
   类型、kv 命名空间、`config_json` 列），**带有迁移**，其中
结构（新实体），由 `PRAGMA user_version` 版本化。
5. **Plan/Goal 检查点是不可变的主机工件**，具有记录的路径，
   哈希值和大小；现有的批准行还带有执行字段。
   启动中断是进程纪元栅栏，并且不会重播任何工作。

## 2. 文件布局

### 无损工具图片与架构 v27

v27 在 Minih 原有 v26 长期记忆迁移后追加带备份的 v26→v27 版本门禁，
不重建长期记忆表。新程序继续读取旧原始记录与转录格式 1；首次写入时，
先校验临时输出，再原子替换为转录格式 2。已编码文件的当前代际须在修改前
通过完整性验证；文件替换、身份、长度或时间变化会使验证失效。转换失败保留原字节并报错。

私有 `binaryStorage` v1 使用单条记录内的图片表与精确文本模板消除重复图片及
已证明的 JSON 镜像。TS 与 Rust 在业务/RPC 消费前恢复原值。转录、修订、检查点
和 Desktop 待写队列仍自包含；不引入全局图片所有权，也不删减业务字段。
搬迁时先解码，只重写已知路径，再重新编码，并覆盖隔离的待写队列记录。

按消息 ID 修改历史前，待写记录必须先持久化到 Host。严格排空失败须保留记录并
报告失败，不得静默丢弃或隔离相关待写项。同会话删除串行执行；Host 确认后才更新
界面投影，并保留等待期间的晚到事件。修订根确认只更新已加载的原有行，不追加旧提示，
也不为未加载会话创建不完整缓存。

旧应用拒绝打开升级后的资料库。回退必须恢复升级前的完整资料备份，不能手动降低
`user_version`。开发验证不升级用户数据。详见[存储 ADR](../../../adr/lossless-tool-image-storage.md)。

正式打包版把上述目录树放在 `~/.minih-agent-desktop`；开发构建放在 `~/.minih-agent-desktop-dev`，
因为正式版与 `pnpm dev` 是两个需要同时运行的安装（D599、ADR 0094）。
`MINIH_AGENT_DATA_DIR` 会整体替换任一默认根目录，并在作为子进程环境变量传给
host-core 之前被解析为绝对路径。

```text
~/.minih-agent-desktop/
 ├── pi.sqlite            # index database (WAL: + -wal/-shm) — host-core only
 ├── pi.sqlite.v6.bak     # archived pre-v7 database (D119 breaking reset)
 ├── pi.sqlite.v8.bak     # exact readable backup before v8→v15 destructive work
 ├── pi.sqlite.v9.bak     # exact readable backup before v9→v15 destructive work
 ├── pi.sqlite.v10.bak    # exact readable backup before v10→v15 destructive work
 ├── sessions/            # transcript file store (D119) — host-core only
 │    ├── <sessionId>.jsonl           # live transcript (header + messages)
 │    ├── <sessionId>.revisions.jsonl # regenerate branches, append-only
 │    └── <sessionId>.inflight.json   # streaming reply checkpoint (D299), transient
 ├── secrets/             # encrypted secret blobs + .machine-key (unchanged)
 ├── attachments/         # content-addressed blobs (sha256 name), refs from messages
 ├── plugins/             # code + data + registry.json (unchanged, spec 07-11)
 ├── logs/                # NDJSON app/<category>, host/<category>, agent/<category> logs
 ├── cache/               # disposable caches
 ├── crash-dumps/         # local Crashpad minidumps (never uploaded; D602)
 ├── crash-dumps.json     # last-reported dump mtime (best-effort marker)
 ├── review-changes/<sessionId>/<snapshotId>/
 │    ├── before          # bounded pre-tool bytes, when reversible
 │    └── meta.json       # path, hashes, diff state, and ownership
 └── scratch/<sessionId>/ # per-session agent temp files (D114), including
                          # composer pasted files under pasted/ — deleted
                          # with the session; startup sweep removes orphans

                          # with the session; startup sweep removes orphans
                          # and stale dirs
```

一个数据库文件保持跨实体写入事务性（例如会话+
一次提交中的转+工件）。数据库存储**没有大的有效负载**：消息
内容存在于 `sessions/` 中，附件和工具输出超出限制
[16-tool-result-limits](/zh-CN/spec/03-runtime/16-tool-result-limits) 存在于磁盘上，已引用
由 path/hash 提供。

### 2.0 消息拥有的评论快照 (ADR 0043)

成功的工作区 `PRAGMA user_version`/Plan/Goal 工具结果携带有界
[03-工具和权限](/zh-CN/spec/03-runtime/03-tools-and-permissions) 中描述的 `details.review` 记录。
转录本 JSONL 是可见卡片的持久索引；上一个
字节和哈希位于工作区之外
`review-changes/<sessionId>/<snapshotId>/`。主机删除会话的
带有 `session.delete` 的快照目录并扫描其会话的目录
启动时不再存在。快照永远不会从 Git 推断出来，所以稍后
commit 不会删除历史审查证据。

### 2.1 转录文件 (D119)

`sessions/<sessionId>.jsonl` — 第一行是会话标头，然后是一行
每条消息； `seq` 由行顺序隐含：

```jsonl
{"type":"session","schema":1,"sessionId":"0b0e…","createdAt":"2026-07-26T09:00:00.000Z"}
{"type":"message","id":"m1","role":"user","createdAt":"…","blocks":[{"type":"text","text":"…"}]}
{"type":"message","id":"m2","role":"tool","toolName":"Write","blocks":[{"type":"tool_call","callId":"c1","args":{},"result":{},"status":"success"}]}
{"type":"message","id":"m3","role":"assistant","createdAt":"…","blocks":[{"type":"thinking","text":"…"},{"type":"text","text":"…"}],"meta":{"usage":{},"modelId":"…"}}
{"type":"compaction","id":"cp1","summary":"…","firstKeptMessageId":"m2","throughMessageId":"m3","tokensBefore":917000,"retainedTail":[…],"providerId":"…","modelId":"…","createdAt":"…"}
```

`sessions/<sessionId>.inflight.json` — 会话中正在流式输出的助手回复，是一个
`{ schema, sessionId, turnId, savedAt, message }` 对象，host-core 在每次
`session.saveInflightMessage` 时原子替换（临时文件 + 重命名）（D299）。当
`message_update` 事件携带可见文本时，Electron 主进程至多每 1.5 秒发送一次检查点，
因此回复中途退出或崩溃最多丢失最后一个间隔的输出，而不是整条回复。该文件是临时的：
同一 id 的最终行的 `session.appendMessage` 会移除它；`completed`/`error` 的回合
结束仅在该 id 已索引时才移除它（D327）；启动扫描以及 sidecar 丢失时的回合结束
（`recoverInflight`）会把最终行从未落盘的残留检查点提升写入转录——回合已
`completed` 时为 `complete`，否则为该回合下的 `aborted` 助手消息。它从不追加、
从不被 sidecar 读取、也从不镜像进 SQLite；针对已被索引的 id 的迟到检查点会被丢弃。
子代理回复不做检查点。
共享运行时会持续追踪已发出的检查点写入，即使消息结束后待写快照已被移除。
退出时先排空这些写入，再销毁 host-core；同会话的新消息不能越过旧写入。
消息级排空不会突破更新回复的节流，迟到的结束回调只清理身份匹配的消息。

`sessions/<sessionId>.revisions.jsonl` — 仅附加，每个存档一行
重新生成分支； *active* 标志仅存在于数据库索引中，因此切换
修订版永远不会重写此文件：

```jsonl
{"type":"revision","rootUserId":"u1","revisionIndex":1,"createdAt":"…","messages":[…message records…],"turns":{"<messageId>":"<turnId>"}}
```

规则：

- `blocks` 是规范的块词汇表 (§4.7) — 不是 UiMessage
  投影。 `meta` 是解析后的元数据对象（usage/modelId/
  提供商 ID / 状态 / 错误 / 修订字段）。
- 文件中的时间戳是 RFC3339 有线拼写（可读性）；数据库索引
  保持整数毫秒。
- 读者跳过未知的 `type` 行和撕裂的尾行：新的行类型
  不需要迁移，并且附加过程中的崩溃不会毒害文件。
- `compaction` 是模型上下文检查点，不是消息；它会以分隔行而不是聊天气泡
  呈现（D203）。读取时，每条消息都会原样返回，同时单独返回所有仍然有效的
  检查点，并按从旧到新的顺序排列。最新检查点是活动检查点，整条检查点链会
  参与转录本行的渲染，因此某个检查点的生命周期可以长于创建它的那次压缩。
  如果某条记录的 `throughMessageId` 锚点已不存在，则在读取和分叉时按记录丢弃。
  `throughMessageId` 是持久转录本边界；
  `firstKeptMessageId` 和 `retainedTail` 重现摘要+适用的
  重启后的上下文。活动回合的 `retainedTail` 最多保存最新的用户消息；
  已完成回合的检查点尾部为空。`details.retainedTailMode`（`active_turn` 或
  `completed_turn`）持久化该边界；没有该字段的旧记录归一化为最新的用户消息。
  当绑定模型需要 DeepSeek 风格推理回放时，`details.retainedReasoning` 可保存有界的
  先前思考回合（仅 text + thinking），以便压缩后的 Completions 请求能回传可用推理
  而不恢复 tool-call 对（ADR 0256 / #296）。
  活动消息超过保留限制时，将以标记、截断的形式存储；UI/diagnostics 的原始消息行
  保持完整和权威。
  自动压缩失败可能会存储 `details.fallback = "retained_tail"`
  以及简短的恢复摘要，而不是 LLM 生成的摘要；完整的
  转录本仍然具有权威性，后备尾部只是模型上下文
恢复视图。 `details` 还携带检查点生成和
  压缩族，两者对主机都是不透明的。
- 写入者使用flush + fsync追加（消息持久性≈WAL
  `synchronous=NORMAL`);完整的转录本重写（regenerate/edit，修订
  切换、导入）执行同级临时文件 + 原子重命名。一个正常的
  上下文检查点是一个附加行，并且永远不会重写可见消息。
  重写会延续每个仍然有效的检查点
  重写的消息，而不仅仅是最新的消息。
- 排序：文件在数据库索引事务**之前**写入。两者之间发生崩溃时，最多只会丢失
  一个派生索引行，不会丢失内容；下一次完整重写会自行修复。读取转录本时，
  对重复的消息 ID 去重并保留最后一条。
- 转录本文件是用户数据：仅在删除其会话时删除，
  绝不会被年龄或孤儿横扫（与 `scratch/` 不同）。

## 3. 连接引导

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;      -- durable enough under WAL; app-crash safe
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;       -- 16 MB page cache
PRAGMA trusted_schema = ON;       -- required by the FTS triggers (§4.8); the DB
                                  -- is app-owned at a fixed path, never an
                                  -- untrusted input, so schema trust is safe
PRAGMA auto_vacuum = INCREMENTAL; -- set at creation, before any table
```

- 架构版本位于 `PRAGMA user_version` (v15 = `15`) 中。 v1 `meta`
  桌子不见了。
- host-core 是**单一作者**；语句使用 `prepare_cached`；每个
  多行写入在一个事务中运行。
- 启动维护在 RPC 服务之前运行：一个事务标记每个
  `plan_approvals` 行，其中 `status='pending'` 为 `interrupted` 以及每一行
  将 `execution_state IN ('queued', 'running')` 设为 `interrupted`；它也
  中止正在运行的轮次并附加恢复审核记录。无进程纪元
已连载。已批准的 queued/running Plan/Goal 中断离开
`sessions.mode = 'agent'`。然后交易就进入正常状态
  `PRAGMA incremental_vacuum` 和审计保留修剪 (§9)。

## 4. 架构

### 4.1 kv — 命名空间配置

替换 v1 `settings` + `meta`，并托管插件设置（规范 07-11 §5）。

```sql
CREATE TABLE kv (
  ns         TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
) WITHOUT ROWID;
```

| 纳秒 | 内容 |
|---|---|
| `app` | 设置 blob (`settings.get/set`)、`currentProjectId` |
| `ui` | 渲染器要求主机保留的非关键 UI 状态 |
| `cache` | 模型刷新标记，最近的模型参考（规范 13 §3） |
| `plugin:<id>` | 每个插件的设置；卸载=`DELETE WHERE ns = ?` |
| `projectMemory` | 按规范项目路径键控的持久用户创作上下文；结构化值包含 `format: "entries-v1"`、视觉 `entries`、派生 `content` 与 `updatedAt` |

新的配置域（例如 MCP 服务器）作为命名空间启动；他们毕业到
仅当表需要关系或索引时才使用它们。

#### Renderer 侧边栏首选项 (D093)

侧栏组织仍是非权威显示状态。Main 在所选应用数据根保存原子备份
`sidebar-preferences.json`，渲染器 localStorage 键
`pi.desktop.sidebarPreferences` 只用于首屏缓存。
参见 [侧栏恢复决策](../../../adr/sidebar-layout-recovery.md)。

```ts
type SidebarPreferences = {
  sessionMeta: Record<string, {
    pinned?: boolean;
    archived?: boolean;
    manualTitle?: boolean;
    order?: number; // renderer-local manual order
  }>;
  projectMeta: Record<string, {
    pinned?: boolean;
    archived?: boolean;
    collapsed?: boolean;
    order?: number; // renderer-local manual order
  }>;
  projectSort: "recent" | "created" | "oldest" | "name" | "manual";
  sessionView: {
    sort: "recent" | "created" | "oldest" | "name" | "manual";
    archived: boolean;
  };
  openProjectPaths: string[];
};
```

- 项目密钥和保留路径使用规范化的完整路径；会话密钥使用
  持久会话 ID。 Duplicate/slash-variant 路径在加载时被丢弃。
- `projectSort: "manual"` 和 `projectMeta[*].order` 保存渲染器本地的项目显示顺序。
  拖动项目标题或在该标题上使用键盘箭头会为可见的规范化路径写入连续顺序值。
  缺失或无效值回落到稳定路径顺序；置顶和归档优先级仍在手动顺序之前应用。
  会话 `manual`/`order` 仍是兼容性字段，侧边栏不会公开会话手动重排。
- bootstrap 写入当前项目之前先恢复应用备份；没有备份才迁移有效旧缓存，
  明确为空的保留列表也有效。两份都无效时才用 `projects.list` 恢复已登记项目。
  有效布局不会重新打开用户明确关闭的项目。
- 备份读取失败会禁用覆盖，项目列表失败不写空结果。写入限制 2 MiB，刷新后原子
  重命名，仅可信 Main 顶层 IPC 可用。搬迁只映射内部路径及项目元数据键，保留
  外部路径、显示标签与 `manualTitle`。旧启动结果失效，恢复期间用户修改优先；
  项目、分组、会话及活动工作区权威仍在 Rust。
- 记录从不包含转录内容、工具参数、提供商
  配置或秘密。清除它仅更改显示。
- `openProjectPaths` 保留侧边栏选项卡。选定的工作空间仍然存在
  主机拥有的 `kv(app, currentProjectId)` 并通过以下方式恢复
  `workspace.get`；渲染器不会保留竞争的活动路径。

### 4.2 projects — 工作发生的地方

替换 v1 `workspace` 单例。提供设置项目存档索引
(D066/D133)、侧边栏按项目分组（基准§3.8）以及未来的每个项目
默认值。

```sql
CREATE TABLE projects (
  id             INTEGER PRIMARY KEY,
  path           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_opened_at INTEGER NOT NULL
);
```

- 每当打开工作区、会话时，行都会按路径自动插入
  使用项目路径或导入引用创建。
- 项目路径被修剪，分隔符标准化为 `/`，并且尾随
  在唯一路径更新插入之前删除分隔符。因此进口
  为每个不同的路径实现一个持久的逻辑项目目录。
- `projects.list` 是项目存档索引的真实来源。 Renderer
  首选项可能会从默认侧边栏隐藏已存档的项目，但不能
  删除或隐藏其持久的项目索引行。
- 项目行是逻辑索引条目。导入永远不会创建操作
  系统目录：历史路径可能丢失、远程或只读。
- *当前*可见工作空间是 `kv(app, currentProjectId)` — 无单例
  表，没有部分唯一标志。保留的选项卡不会添加更多当前项目
  字段。
- 固定记忆会跟随文件夹进入项目组。组是会话读取固定记忆时使用的身份，因此任何成为
  组根目录的文件夹 —— 旧项目升级、围绕已存项目新建组，或已存组新增根目录 —— 都会在
  发布该组的同一事务中，把自己路径键控的记忆交给组。组原有的条目及其顺序保持不变，
  加入的文件夹的条目追加在后面；组里已有的内容不会重复追加，因此把某个根目录移出后
  再加入不会产生重复。并入条目的 id 在组内保持唯一：派生出的 `root-{位置}-{id}` 未被占用时
  沿用原拼写，已被占用时改用第一个空闲的 `-2`、`-3`…… 后缀，因为某个根目录离开后组仍保留它
  交出的条目，而同一位置可能被再次填入。路径键控的 `projectMemory` 记录本身保持原样，这正是旧项目升级
  路径一直以来的做法，所以这里不会删除或截断用户的文字。合并后一旦超过 32 KiB 上限，整次写入
  会被拒绝而不是落盘：不写组记录、不写组记忆、不重新挂载学习记忆，各文件夹保留自己路径键控的
  记忆，调用方收到 `PROJECT_MEMORY_TOO_LARGE`（[08-error-codes](/zh-CN/spec/03-runtime/08-error-codes)），
  以便编辑器用用户的语言说明原因。不会截断或丢弃任何内容：用户精简要加入的记忆后重试即可。

### 4.3 providers

与v1作用相同； `headers_json` + `compatibility_json` 合二为一
可扩展的 `config_json`（形状符合 [12-provider-config-schema](/zh-CN/spec/03-runtime/12-provider-config-schema)）。

```sql
CREATE TABLE providers (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  vendor_key       TEXT NOT NULL DEFAULT 'custom',
  type             TEXT NOT NULL DEFAULT 'openai_compatible',
  protocol         TEXT NOT NULL DEFAULT 'openai_compatible',
  api_style        TEXT,
  auth_kind        TEXT NOT NULL DEFAULT 'api_key_and_base_url',
  base_url         TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  secret_ref       TEXT,
  default_model_id TEXT,
  config_json      TEXT NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  -- 插件在 `contributes.providers` 中声明该行时的所属插件 id
  --（架构 v17，ADR 0259）。NULL 表示用户自有的行：插件每次加载都会刷新
  -- 自己的字段，而用户路径只能编辑或删除自己拥有的行。
  owner_plugin_id  TEXT
);
CREATE INDEX idx_providers_owner ON providers(owner_plugin_id)
  WHERE owner_plugin_id IS NOT NULL;
```

### 4.4 models — 目录缓存

实现 [13 模型目录和选择](/zh-CN/spec/03-runtime/13-model-catalog-and-selection)
（v1 已死，`provider_models` 从未死过）。

```sql
CREATE TABLE models (
  provider_id       TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id          TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  source            TEXT NOT NULL DEFAULT 'user',  -- bundled | discovered | user
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  context_window    INTEGER,
  max_output_tokens INTEGER,
  deprecated        INTEGER NOT NULL DEFAULT 0,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (provider_id, model_id)
) WITHOUT ROWID;
```

刷新（规范 13 §6/§9）更新插入 `discovered` 行并且**从不覆盖
`source='user'`** 行。最新模型的 MRU 保留在 `kv(cache)` — 这是一个
有界显示列表，而不是关系数据。

### 4.5 sessions

```sql
CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  provider_id TEXT,                            -- loose ref, see below
  model_id    TEXT,
  mode        TEXT NOT NULL DEFAULT 'agent',   -- plan | agent
  title_source TEXT NOT NULL DEFAULT 'legacy'  -- legacy | default | manual | generated
               CHECK (title_source IN ('legacy', 'default', 'manual', 'generated')),
  thinking_level TEXT NOT NULL DEFAULT 'off'
                CHECK (thinking_level IN ('off', 'minimal', 'low', 'medium',
                                          'high', 'xhigh', 'max', 'omit')),
  permission_mode TEXT NOT NULL DEFAULT 'inherit' -- D115: inherit follows settings
                CHECK (permission_mode IN ('inherit', 'ask', 'accept-edits', 'auto')),
  source      TEXT,                            -- import origin: claude-code | codex | opencode | pi
  deleted_at  INTEGER,                         -- plugin trash marker; null means active
  pinned      INTEGER NOT NULL DEFAULT 0,
  -- 会话来源（架构 v44，ADR persisted-session-origin）。`user` 是用户自己打开的
  -- 会话；其余四种记录创建者，侧栏据此打标。存列而不推导，是因为可推导的来源
  -- 都会被裁剪。
  origin      TEXT NOT NULL DEFAULT 'user'
              CHECK (origin IN ('user', 'agent', 'plugin', 'task', 'scheduled')),
  origin_session_id TEXT,                      -- 创建本会话的会话
  origin_task_id    TEXT,                      -- 定时任务运行转录所属的任务
  -- 本会话扮演的委派角色（架构 v45，ADR session-create-model-and-role）。
  -- 一个子代理定义句柄，仅由 Electron 主进程在 `SessionCreate({ agent })` 指定时
  -- 写入；运行时每轮把它变成系统提示词里的一节。NULL 表示没有角色。
  agent_name  TEXT,
  last_seq    INTEGER NOT NULL DEFAULT 0,      -- message ordinal allocator
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_updated_id ON sessions(updated_at DESC, id DESC);
CREATE INDEX idx_sessions_project ON sessions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_sessions_deleted ON sessions(deleted_at) WHERE deleted_at IS NOT NULL;
```

`title_source` 记录 `legacy`、`default`、`manual` 或 `generated`。v22→v23 迁移将已有的
v22 标题全部保留为 `legacy`，不改写标题；新建会话和手动重命名会写入相应来源。`default` 表示
“非用户选择、仍可替换”：它既覆盖新会话的占位标题，也覆盖确定性的首条提示兜底标题（host-core
只在存储标题仍是可识别占位标题时才写入）。占位标题在所有已发布的语言下都会被识别，因为渲染器
创建会话时会写入本地化的 `chat.untitledTask` 文案；识别会先去掉首尾空白，再忽略大小写比较。
v22 数据库不记录来源，未修改的占位标题与同名的主动重命名无法区分，因此把已有行保留为 `legacy`
可以避免主动重命名被自动替换。只有未来的 v22→v23 迁移这样处理：已经升级到 v23 及以上的行保留
其已记录的来源，永不重新分类。独立标题插件只能读取 `default` 会话的首轮文本，并且只能用精确标题
比较并设置，因此并发手动重命名会胜出。

插件导入增加一个由主机拥有的来源 sidecar。它与核心会话身份分离，
每次插件读写都必须匹配创建该行的 `plugin_id`：

```sql
CREATE TABLE session_import_origins (
  plugin_id    TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  session_id   TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  source_label TEXT,
  origin_json  TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE(plugin_id, source_id, external_id)
);
CREATE INDEX idx_session_import_origins_plugin
  ON session_import_origins(plugin_id, source_id, created_at DESC);
```

- `source='user'`/`kv(cache)` 是**松散引用**（无 FK），就像 `turns` 一样：
  根据规范 13 选择 `(providerId, modelId)`，始终带有自定义 ID
  允许，并且内置运行时（例如 `pi`）永远不会存在于 `providers` 中。
- `thinking_level` 是持久会话选择器。新的和 v2 迁移的
  会话默认为 `off`；能力分辨率可能会限制有效
  请求而不重写存储的首选项。

- `project_id` 规范化 v1 的自由文本 `project_path`（分组、徽章、
  将hover-`+` new-session-in-project全部变为索引查找）。
- 导入将每个非空标准化 `projectPath` 绑定到 `project_id`；
  无路径导入仍为 `NULL`。重新导入确定性会话 ID
  既不创建另一个会话，也不创建另一个项目行。
- 保留模式 `pinned` 列用于项目索引排序和
  迁移兼容性。 D093 侧边栏 pin/archive/collapse 状态为
  渲染器首选项覆盖，不需要架构迁移。否
  `status` 列：实时 running/waiting 状态是运行时真相，不持久
  真相；徽章数据来自最新的 `turns` 行 (§4.6) 以及内存中
  状态。
- `source` + 确定性导入 id 保持重新导入幂等性并让
  UI 徽章导入会话。
- `deleted_at` 是插件 `trash` 操作使用的主机时间戳。软删除的插件会话
  从普通列表和插件读取中隐藏，但其转录本和来源会一直保留到归属插件
  执行 purge。核心会话删除会级联清理 sidecar；purge 也会移除转录文件。
- `session_import_origins` 保存插件/来源/外部 id 幂等键，以及原始
  `projectPath`、`modelId`、`providerId` 历史 JSON；这些值不会成为插件
  导入会话的活动绑定。插件可以显式提供宿主创建的 `projectId`；只有该 id
  会成为活动 `project_id`，历史字段保持不变。
- `project_id` 也是该会话的工具根权限。切换
  可见工作区无法重定向正在进行或稍后的工具调用
到另一个会话。
- 分叉会话将其当前活动记录复制到新会话中
  行，同时保留精确的 `project_id`、provider/model、模式、思维、
  和权限配置。未存储 parent/child 列：结果
  是一个独立的会话，不是持久的导航树。
- `mode` 是权威的操作模式。 `plan` 和 `goal` 表示相同的 pi
  Agent 正在谈判此类合同；双方都没有选择另一个
  运行时。实时 `pending` 行
  在 `plan_approvals` 项目 `awaiting_approval` 中； `execution_state` 值
  `project_id`/provider/model 项目审批后执行。否则为 Plan 或 Goal
  会话为 `planning` 时
  Agent 处于活动状态或准备就绪。该行的 `kind` 可以区分两者，因为
  预测状态是共享的。终端审批行已成为历史
  持久记录，而不是渲染器门；拒绝、过期或待中断
  将实时计划返回到可编辑状态。渲染器可能会保留最新的
  proposal/execution 每个会话的快照仅适用于其当前生命周期
  现场主持活动； `plans.pending` 仅重新水化挂起的行。
- 新会话默认为 `agent`。导入的旧 `chat` 值已标准化
  至 `plan`；分叉会话复制持久模式，但从不复制挂起模式，
  已排队或正在运行批准行。
- 消息范围的分叉仅复制所选内容的规范前缀
  消息。 Assistant Edit 使用该子项并记录 original/edited
  子级现有 `message_revisions` 存储中的响应尾部；来源
  抄本和源版本的修订永远不会被重写。
- 分支将已有且被引用的 `scratch/<sourceId>/pasted/` 文件复制到
  `scratch/<childId>/pasted/`，在建立索引前更新消息和检查点中的路径。
  删除原任务不会删除子任务的副本。未引用文件、截断点之后独有的输入和其他
  scratch 输出不复制；已过期的文件仍不可用，不新增跨任务读取授权。
  分支失败时清理已复制的输入及子任务转录本。

### 4.6 turns — 每次 agent 运行一行

[10-session-state-machine](/zh-CN/spec/03-runtime/10-session-state-machine) 的持久性一半
（旧逻辑模型中的 `turn_runs`）以及 usage/cost 的汇总点。

```sql
CREATE TABLE turns (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'running', -- running | completed | aborted | error
  provider_id   TEXT,                            -- snapshot at run time, no FK
  model_id      TEXT,                            -- snapshot at run time
  error_code    TEXT,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  usage_json    TEXT,                            -- full provider usage (cached breakdown, …)
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER
);
CREATE INDEX idx_turns_session ON turns(session_id, started_at DESC);
```

### 4.6a plan_approvals — 不可变的检查点和执行字段（模式 v11）

主机将每个提交的 Markdown 快照写入到一个新的唯一文件中
提案类型的目录：`<workspaceRoot>/.pi/plan/` 用于计划和
`<workspaceRoot>/.pi/goal/` 实现目标。现有 `plan_approvals` 行存储
种类、结构化 title/question、工件元数据和批准后
执行描述符。文件路径是相对于会话工作空间的
始终采用 `.pi/<kind>/<unique-name>.md` 形式。一张桌子提供两种服务
(D198)，所以单待批准不变量、执行队列和每个
索引是共享的而不是重复的。

```sql
CREATE TABLE plan_approvals (
  request_id               TEXT PRIMARY KEY,
  session_id               TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id                  TEXT NOT NULL,
  tool_call_id             TEXT NOT NULL UNIQUE,
  kind                     TEXT NOT NULL DEFAULT 'plan'
                             CHECK (kind IN ('plan', 'goal')),
  plan_json                TEXT NOT NULL, -- exact submitted Markdown snapshot
  title                    TEXT NOT NULL DEFAULT '',
  question                 TEXT NOT NULL DEFAULT '',
  status                   TEXT NOT NULL CHECK (status IN (
    'pending', 'approved', 'changes_requested', 'rejected',
    'expired', 'interrupted'
  )),
  action                   TEXT CHECK (action IN ('approve', 'request_changes', 'reject')),
  target_permission_mode  TEXT CHECK (target_permission_mode IN ('ask', 'accept-edits', 'auto')),
  feedback                 TEXT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL,
  expires_at               INTEGER,
  resolved_at              INTEGER,
  error_code               TEXT,
  artifact_relative_path   TEXT,
  artifact_sha256          TEXT,
  artifact_size_bytes      INTEGER,
  version                  INTEGER NOT NULL DEFAULT 1,
  execution_id             TEXT UNIQUE,
  execution_state          TEXT CHECK (execution_state IN (
    'queued', 'running', 'completed', 'interrupted'
  ))
);
CREATE INDEX idx_plan_approvals_session
  ON plan_approvals(session_id, created_at DESC);
CREATE INDEX idx_plan_approvals_pending
  ON plan_approvals(status, created_at DESC);
CREATE UNIQUE INDEX idx_plan_approvals_one_pending_session
  ON plan_approvals(session_id) WHERE status = 'pending';
CREATE INDEX idx_plan_approvals_execution_queue
  ON plan_approvals(execution_state, created_at DESC)
  WHERE execution_state IN ('queued', 'running');
CREATE INDEX idx_plan_approvals_execution_id
  ON plan_approvals(execution_id) WHERE execution_id IS NOT NULL;
```

`plan_json` 是为 approval/execution 保留的确切 Markdown 快照
记录；它不是规范的包装器。 `title` 和 `question` 是分开的
结构化字段。每个工件文件都是不可变且唯一的，因此稍后
Plan/Goal 又创建一个新的完整 snapshot/approval 行，并且永远不会替换
较早的文件。哈希值和字节大小在批准之前对文件进行身份验证，但是
审批UI可以简单地打开相对路径。

批准将 `status` 更改为 `approved`，设置 `execution_id` 并
`execution_state = 'queued'`，将 `sessions.mode` 更新为 `agent`，并存储
一笔交易中的显式许可模式。 Reject/expiry 离开
会话处于合约模式 — Plan 保持 Plan，Goal 保持 Goal — 并关闭
主动门；稍后的提示可以创建新的待处理行。新协议
没有请求更改操作；兼容性列保留用于旧记录。

启动时，在提供 RPC 之前，一个事务将每个 `pending` 行更改为
`interrupted` 和每个 `queued` 或 `running` 的执行状态为 `interrupted`。
相关的运行回合被中止。没有序列化的进程纪元
专栏并且没有重播。待处理的中断使会话保留在其合同中
模式，而已批准的 queued/running 中断则将其保留为 Agent。
Renderer 重新加载
在同一主机内可以列出挂起的行及其原始`expires_at`；
`plans.pending` 不返回任何终端行，因此被拒绝、过期、批准，
已完成且中断的卡片不会再水化。

服务：中间会话模型开关（“仅下一回合”，规范 13 §4），
每条消息成本芯片的会话汇总（基准§3.2），failed/aborted 徽章
（§3.8），并重试谱系。

### 4.6b turn_queue —— Host 拥有的回合队列（架构 v15）

```sql
CREATE TABLE turn_queue (
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  principal        TEXT NOT NULL,
  idempotency_key  TEXT,
  input_hash       TEXT NOT NULL,
  content          TEXT NOT NULL,
  attachments_json TEXT,
  permission_mode  TEXT NOT NULL,
  position         INTEGER NOT NULL,
  priority         INTEGER,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_turn_queue_session ON turn_queue(session_id, position);
CREATE UNIQUE INDEX idx_turn_queue_idempotency
  ON turn_queue(session_id, principal, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
```

- 每条在活动回合之后准入的 prompt 一行（D375 / ADR 0213）。无头 Agent Host 模块是唯一
  写入方，经 `session.queuePush`、`session.queueList`、`session.queueRemove`、
  `session.queuePrioritize`、`session.queueReorder` 操作；存储本身绝不启动回合。
- `position` 按会话只增不减，删除一条不会重排其余条目。`principal` 加 `idempotency_key`
  使重试的 push 返回同一行；同一 key 配不同 `input_hash` 则以 `IDEMPOTENCY_CONFLICT`
  失败。每个会话最多八条。
- `priority`（架构 v18，ADR 0265）在被“立即发送”提升之前为 `NULL`；提升写入会话内的
  `MAX(priority) + 1`，因此已优先条目按点击顺序最先投递，其余条目保持 `position` 顺序。
  `queueReorder` 交换两个相邻的未优先条目的 `position`，并拒绝已优先条目。
- `attachments_json` 保存 prompt 的附件引用；字节和其他 prompt 附件一样留在会话 scratch
  或项目根下。
- 重启后模块列出全部条目，把每个会话的队列挂起到 controller 接入，并在活动回合终止事件
  之后释放一条。删除会话会级联删除其条目。

**会话 Todo 清单——存储架构 v21**

```sql
CREATE TABLE session_todo (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0 AND position < 50),
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'completed', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('high', 'medium', 'low')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, position)
);
```

`sessions.todo_revision` 和 `sessions.todo_updated_at` 即使清单为空也保留顺序元数据。
主机事务会更新这些字段、删除旧行并插入归一化后的替换清单；每次成功写入都会推进
revision，包括清空。唯一的部分 `in_progress` 索引在数据库边界保证只有一个活动项。
分叉会话从 revision 0 和空清单开始；删除会话会级联删除清单行。

行内容在存储前会裁剪空白，限制为 500 个 Unicode 标量值且不得包含 NUL。
TodoWrite 是唯一写入方；渲染器和 sidecar 只能通过 host RPC 访问该状态。

### 4.6c 会话协作 ledger —— 宿主拥有的投递状态（架构 v16）

```sql
CREATE TABLE session_collaboration_links (
  session_id            TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  created_by_session_id TEXT NOT NULL,
  plugin_id             TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);

CREATE TABLE session_collaboration_messages (
  id                    TEXT PRIMARY KEY,
  plugin_id             TEXT NOT NULL,
  source_session_id     TEXT NOT NULL,
  source_title          TEXT NOT NULL,
  target_session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  target_title          TEXT NOT NULL,
  kind                  TEXT NOT NULL CHECK(kind IN ('task', 'message', 'completion')),
  content               TEXT NOT NULL,
  status                TEXT NOT NULL CHECK(status IN
    ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  notify_on_completion  INTEGER NOT NULL DEFAULT 0,
  turn_id               TEXT REFERENCES turns(id) ON DELETE SET NULL,
  reply_to_message_id   TEXT,
  idempotency_key       TEXT NOT NULL,
  remaining_hops        INTEGER NOT NULL,
  permission_ceiling    TEXT NOT NULL CHECK(permission_ceiling IN
    ('ask', 'accept-edits', 'auto')),
  result                TEXT,
  error                 TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE(plugin_id, source_session_id, idempotency_key)
);

CREATE UNIQUE INDEX idx_session_collaboration_turn
  ON session_collaboration_messages(turn_id) WHERE turn_id IS NOT NULL;
CREATE UNIQUE INDEX idx_session_collaboration_receipt
  ON session_collaboration_messages(reply_to_message_id)
  WHERE kind = 'completion';
```

- ledger 是插件协作投递的权威身份与生命周期记录。`source_session_id` 和
  `target_session_id` 是真实的持久 Session ID；标题只是显示快照。目标真正开始投递时
  才分配 `turn_id`，插件创建记录时不会提前分配。
  `source_session_id` 有意不设外键，而 `target_session_id` 会级联删除，因此投递记录及其完成回执
  在发送者被删除后仍然保留。读取投影因此把此类引用报告为 `available: false`，而不是丢弃该行。
- `turn_queue.session_message_id` 将排队的 Agent Host 准入绑定到 ledger 行。使用相同
  `(plugin_id, source_session_id, idempotency_key)` 重试会返回原投递；改变目标、正文、
  类型或回调标志则以 `IDEMPOTENCY_CONFLICT` 失败。
- `reply_to_message_id` 记录一行回复的是谁：`completion` 回执指向它所报告的投递，
  重启投递指向被栅栏打断的投递，回合发回发送方的 `task`/`message` 指向该回合正在执行的
  那条投递。只有 `completion` 行把它读作完成通知路径的来源标注；第三种情况就是回复本身，
  也正是它让结算跳过回执。
- 回调是 `kind = 'completion'` 的行，通过 `reply_to_message_id` 指向原投递。部分唯一
  索引和宿主结算事务使回调最多创建一次。回调正文只含有界的结果/错误投影；目标转录本
  仍是完整事实来源。回合以 `SessionSend` 把结果发回发送方、且之后没有再干实际工作的投递
  不再写回调：发送方 inbox 里那条回答就是报告。若回复之后又继续用了工具，那条回复只是
  进度，回调仍然送达——丢失结果比多收一次通知更糟。`failed`、`cancelled`、
  `interrupted` 结局照常写回调。
- 宿主保存发送者的有效权限上限，并拒绝当前有效模式超过该上限的目标。自主链路每跳递减
  `remaining_hops`；完成行不能再创建自动回调。
- 启动时，仍有 `turn_queue` 行的排队工作会继续由 Agent Host controller 接管但保持挂起。
  运行中工作和没有队列准入的排队投递会标记为 `interrupted`；启动栅栏不会在新的
  controller 准入前重放回合。
- 协作来源存储在转录行 `meta` 的 `sessionMessage` 中，并以
  `UiMessage.sessionMessage` 投影到 UI。宿主校验阻止伪造、剥离、编辑或重新生成协作输入
  变成人类输入。该元数据是增量字段，不需要给 `messages` 增加列。
- 被**已经在运行的回合**当作转向输入接管的投递（`send now`，ADR 0265）没有自己的
  `turn_id`。自架构 v46 起它把承载它的回合记在 `host_turn_id`，由
  `session.collaboration.steered` 认领为 `running`（`completion` 回执直接结算为
  `completed`），并在那个回合结算时一并关闭。没有别的路径可以认领它：该行只会离开
  `queued` 一次，因此 drain 不可能把同一份内容投递两次（§4.19g）。

### 4.19 bot 会话与任务授权（架构 v31，ADR bot-sessions-and-steward）

员工就是一条持久会话，所以身份落在这条已经拥有对话的行上的两个可空列，
授权落在已经拥有该项工作的投递行上的三个列。不新建表：bot 不能与它的会话
漂移，Mandate 也不能与承载它的投递漂移。

```sql
-- sessions
role             TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'bot')),
bot_profile_json TEXT,

-- session_collaboration_messages
mandate_json TEXT,
stage        TEXT CHECK (stage IS NULL OR stage IN (
               'person/answer', 'person/accept', 'blocked', 'failed',
               'queued', 'waiting', 'working')),
report_seq   INTEGER NOT NULL DEFAULT 0 CHECK (report_seq >= 0)
```

- `role` 是唯一的 bot 判别字段，未知值按失败关闭处理，不会被归一化成 `user`。
- `bot_profile_json` 是编码后的 bot profile（含可选的 `definition`，即它按哪个岗位
  运行），恰好在该行 `role = 'bot'` 时存在；`observe` 必须写入，缺少这个标志不会
  被读成"自动开工"。自架构 v42 起没有任何 profile 再带 `definition = 'steward'`：
  内置派活层在 1.7.0 离开宿主，原先带该定义的会话就是普通员工会话（§4.19c）。
- `mandate_json` 是人确认任务卡时冻结的 Mandate。宿主把它当作不透明的有界值，
  只负责存储、限定到其投递并返回；形状、边界与不变量由同一份共享编解码器
  定义。旧行没有 Mandate，含义是"没有冻结授权的投递"，而不是"无限制授权"。
- `stage` 在第一次报告之前为空，之后保存状态机第 6 节派生的阶段。它只由接受
  报告的那个事务写入，从不替代投递的 `status`：status 回答"回合有没有结束"，
  stage 回答"现在是谁在挡着"。
- `report_seq` 是每个投递单调递增的报告序号。序号不大于已存值的报告会被忽略，
  所以重复或乱序到达的报告不能让任务倒退。
- 会话删除仍然级联删除账本行；完成回执依旧可以比已删除的*发送方*活得更久，
  因为 `source_session_id` 仍然没有外键。

**架构 v30 -> v31。** `migrate_v30_to_v31` 走与其他结构性变更相同的有序事务链
（第 7 节），只有在最后一条 `ALTER TABLE` 成功后才写入 `user_version = 31`；
失败会整体回滚并让 v30 保持权威，下一次打开从同一版本重试。它**不是破坏性
步骤**——每条语句只加带默认值的列，不改写任何行——因此本版本不保留
`pi.sqlite.v30.bak` 副本，这正是第 7 节允许的。每列仍然先用
`pragma_table_info` 探测，所以已经带有其中某些列的文件会被补全，而不是因
重复列失败。

已有行保持确切含义：每条既有会话都是普通对话，每条既有投递都是没有 Mandate、
没有 stage、`report_seq = 0` 的普通投递。

### 4.19a tasks —— 员工名下的一件工作（架构 v33，ADR bot-sessions-and-steward §7）

员工会话只是容器与档案，它做的事是任务，而任务有自己的会话。下表只记录这件
任务自己知道的事，身份、投递与权限都不重复。

```sql
CREATE TABLE tasks (
  id                  TEXT PRIMARY KEY,
  employee_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  session_id          TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  title               TEXT NOT NULL,
  origin              TEXT NOT NULL CHECK (origin IN ('steward', 'direct')),
  project_id          INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  branch              TEXT,
  workspace_path      TEXT,          -- 预留给 worktree 切片，暂不写入
  stage               TEXT NOT NULL CHECK (stage IN (
                        'person/answer', 'person/accept', 'blocked', 'failed',
                        'queued', 'waiting', 'working')),
  delivery_id         TEXT,          -- 承载授权的账本投递
  source_utterance    TEXT,
  created_at          INTEGER NOT NULL,
  archived_at         INTEGER
);
CREATE INDEX idx_tasks_employee ON tasks(employee_session_id, archived_at);
CREATE INDEX idx_tasks_delivery ON tasks(delivery_id) WHERE delivery_id IS NOT NULL;

-- sessions（v33 新增/放宽）
role               TEXT NOT NULL DEFAULT 'user'
                   CHECK (role IN ('user', 'bot', 'task')),
owner_session_id   TEXT REFERENCES sessions(id) ON DELETE CASCADE,
archived_at        INTEGER
```

- `session_id` 唯一：一个会话只承载一件任务，因此「这个会话是哪件任务」是一次
  查询而不是猜测。
- `project_id` 镜像 `sessions.project_id`：后者先写入、再由任务行读回。运行时在
  **会话**的工作区里启动回合，所以任务的仓库只有一个事实来源，两行不可能不一致。
- `origin` 只表示来源。`direct` 是人在员工工作台里直接输入的任务，自 1.7.0 起也是
  唯一会被写入的值。`steward` 标记 1.7.0 之前由确认卡片派发的任务：这个值继续留在
  CHECK 与历史行上，因为 `task.restart`、接力链、完成卡与 `task_stage.rs` 仍在读它，
  改写该列等于改写那些任务当时是什么。
- `stage` 复用 §4.19 的七个阶段，只由宿主写入：接受账本报告的同一事务
  （`session_collaboration.progress`）与结算回合的同一事务（`settlement`）
  会同步该投递绑定的任务。
- `archived_at` 与 `sessions.archived_at` 在同一事务内写入；重复归档保留第一次
  的时间戳。
- `branch` 是卡片的 `repo.ref`。`repo.origin` 是规范化后的 git 远端
  （`host/owner/name`）而不是路径，永远不会被解析成项目；把远端映射到本机检出属于
  worktree 切片。
- `workspace_path` 供后续切片给任务独立 worktree（ADR 0329），目前无人写入。

**架构 v32 -> v33。** 这一步存储上是增量的，但因为 SQLite 无法修改
`sessions.role` 的 `CHECK`，必须重建一次表：复制 `sessions` 的全部列、改名，
并把引用重新指向新表；两个新列随后用 `ALTER TABLE` 添加，`tasks` 与全新建库
共用同一段 DDL。

因为删除被引用的表会让 SQLite 执行隐式 `DELETE FROM`，重建必须在关闭外键约束
的情况下进行（`migrate_v32_to_v33` 在开启事务之前 `PRAGMA foreign_keys = OFF`；
事务内该 pragma 静默无效）；若约束仍开着，该步骤拒绝执行而不是冒清空所有以会话为
父表的行的风险。

提交前它证明两件事：复制保住了每一个会话（行数不变），并且重建没有新增悬空引用
—— 整个文件在重建前后各统计一次 `pragma_foreign_key_check`，只有增加才算失败。
真实用户库里本来就带着旧版本留下的孤儿行，清理它们需要用户授权，是另一件事；若只要
存在违例就拒绝，应用在真实库上会直接起不来。既有会话的角色保持不变，两个新列为
NULL，`tasks` 为空。

### 4.19b tasks —— 任务干活的工作区（架构 v34，ADR 0329 2026-11 修订）

涉及仓库的任务在仓库内自己的 git worktree 里干活
（`<仓库顶层>/.worktree/<短号>-<slug>`）。目录、分支、端口段与准备日志仍保存在
ADR 0329 的 `worktrees` 表；下面是只有任务自己知道的东西。

```sql
-- tasks（v34，用 ALTER TABLE 添加）
workspace_status  TEXT NOT NULL DEFAULT 'none'
                  CHECK (workspace_status IN ('none', 'preparing', 'ready', 'failed')),
workspace_error   TEXT,            -- 准备失败的原因
base_ref          TEXT,            -- 'refs/remotes/origin/main' 或 'refs/heads/main'
base_remote       INTEGER NOT NULL DEFAULT 0,   -- 1 表示 base_ref 来自一次 fetch
delivery_mode     TEXT CHECK (delivery_mode IN ('pr', 'local', 'none')),
workspace_branch  TEXT             -- worktree 实际创建出的分支
```

- `workspace_status` 由宿主写入：`none`（没有仓库，任务在会话自己的目录里干活）、
  `preparing`、`ready`、`failed`。任务的第一条消息只在其为 `ready` 时发出；失败会
  记下 `workspace_error`，并可在同一目录里重试。
- `workspace_path`（v33）与 `workspace_branch` 在变为 `ready` 时写入。`branch` 保持
  v33 的语义——任务期望的分支（卡片的 `repo.ref`）——因此"期望的"和"实际创建的"
  两者都可见。
- `base_ref` 与 `base_remote` 记录分支真正的起点：项目 fetch 到的远端分支；没有远端
  或 fetch 失败时则是本地分支位置。
- `delivery_mode`：项目有 GitHub 远端时为 `pr`，否则为 `local`（ADR 0329 的"合并回
  项目"），没有项目时为 `none`。本切片只判定并记录，真正执行交付在完成卡。
- 归档时若工作区已无东西可丢，就删除它并把 `workspace_status` 回到 `none`；删除
  失败则保留目录、记为 `failed`（即"待清理"，由 `cleanup_orphans` 收尾）。"无东西
  可丢"只统计任务自己的提交——不在 `base_ref` 上、也不在交付目标上——所以从远端分支
  起步、本地分支还没追上的任务，不会被要求丢弃那个远端提交。读不出计数时（项目分支被
  改名、仓库损坏、git 超时）以 `WORKSPACE_UNSAVED_UNKNOWN` 拒绝归档，绝不把失败当成
  0，否则会删掉只存在于本机的提交。

**架构 v33 -> v34。** 纯 `ALTER TABLE ... ADD COLUMN`：不重建表、不重写行，因此带着
历史外键违例的长期真实库与干净库一样能升级。每一列只在缺失时添加，所以在写入版本号
之前中断的步骤会被补完而不是第二次失败；全新建库走同一份列表
（`task_workspace_ddl`），保证新库与迁移后的库结构一致。所有既有任务读出来都是
`workspace_status = 'none'`，起点与交付字段为 NULL。

### 4.19c 架构 v42 —— 内置 Super Agent 层离开 profile

宿主过去为自己创建的那名派活者，把 `bot_profile_json.definition = 'steward'`
存在 profile 里。从 1.7.0 起这个值不再指任何东西：该层已删除，委派目录里也没有
这个岗位。

**架构 v41 -> v42** 是对一张表的一条 `UPDATE`：

```sql
UPDATE sessions
   SET bot_profile_json = json_remove(bot_profile_json, '$.definition')
 WHERE role = 'bot'
   AND bot_profile_json IS NOT NULL
   AND json_valid(bot_profile_json)
   AND json_extract(bot_profile_json, '$.definition') = 'steward';
```

- **只清掉 `definition`。** `name`、`duty`、`role`、`permissionMode`、`observe`、
  `mustAsk` —— 人选择过的每一项设置 —— 原样保留，会话绝不删除、归档或改名：它的
  转录与记忆仍是属于用户的，读起来就是一个普通员工会话。用 `json_remove` 而不是
  写入 `null`，因为「没有 definition」本来就是「没有岗位」的唯一含义，第二种写法
  会让每个读取方都要特判。
- **不重建任何表。** 带着历史悬空引用的长期库与干净库一样能升级：该步骤在开启外键
  约束的情况下前后各统计一次 `pragma_foreign_key_check`，只有*新增*违例才拒绝。
  改写一个 JSON 列不可能产生新的违例。
- **幂等。** 跑过一次后没有任何行再匹配，`user_version = 42` 最后写入，所以中途
  中断的启动会被补完而不是重跑。旧版应用无法打开 v42 文件，与每次架构升级相同。
- **`task_card_drafts` 保留。** 它的 v32 / v38 / v40 步骤继续留在迁移链上，只是不再
  写入：删一张带着外键历史的表没有收益，却要付一次重建的代价。历史
  `tasks.origin = 'steward'` 行及其 `mandate_json` 同样不动（§4.19a）。

### 4.19d tasks —— 创建任务的插件（架构 v43）

`tasks.plugin_id` 记录通过 `tasks.manage` 调用创建该任务的插件。它只是一个可空
列，用 `ALTER TABLE` 加上，表的其它部分一概不变：

```sql
-- tasks（v43，用 ALTER TABLE 加上）
plugin_id TEXT        -- NULL：由人或员工自己创建的任务
CREATE INDEX idx_tasks_plugin
  ON tasks(plugin_id) WHERE plugin_id IS NOT NULL;
```

- **`origin` 保留原来的两个值。** 早先的草案想给 CHECK 加一个 `'plugin'`，
  这一条作废。`origin` 记录的是哪条工作台路径派发了任务（`steward` 是 1.7.0
  之前确认卡片的路径，`direct` 是人自己用的那个界面），插件发起的任务同样走
  这条 direct 路径。插件的参与是另一种来源信息，所以记在 origin 旁边，而不是
  当成第三个值——那需要重建表、会改写历史行，而且与 `plugin_id` 已经说清的事情
  重复。
- 这一列是**标签，不是所有者**。删除插件不会删除任务、它的会话或转录：工作是
  员工的，插件不在了只意味着 `tasks.manage` 不再能碰到它。卸载时清空
  `plugin_id`（`UPDATE tasks SET plugin_id = NULL WHERE plugin_id = ?`），
  这正是「本插件不得再驱动这个任务」的意思。
- 生效的权限模式不存这里：它和所有其它模式一样存在会话上，`tasks.manage`
  只限定插件能申请到什么（§4.19a，`min(声明值, 该员工自己的模式)`）。再存一份
  就是给会话已经回答过的事情制造第二个事实来源。

### 4.19e plugin_webhook_events + plugin_schedules + plugin_tcp_usage（架构 v43）

三张表保存需要跨重启存活的宿主能力状态，全新和升级数据库共用同一份 DDL。
B2 写入 webhook 事件，其余能力由各自切片负责写入。

```sql
-- 一条已接受的入站 webhook 请求（`inbound.webhook`）。监听套接字、路径与
-- 每个 webhook 的令牌都归宿主；这里保存的是投递本身，于是重启前刚被接受的
-- 请求仍然欠着插件，而不是被悄悄丢掉。正文本身从不入库：`body_ref` 指出
-- 接受副本所在，令牌存在密钥库。
CREATE TABLE plugin_webhook_events (
  id           TEXT PRIMARY KEY,
  plugin_id    TEXT NOT NULL,
  webhook_id   TEXT NOT NULL,
  source_ip    TEXT,
  body_ref     TEXT,
  received_at  INTEGER,
  delivered_at INTEGER
);
CREATE INDEX idx_plugin_webhook_events_delivery
  ON plugin_webhook_events(plugin_id, webhook_id, delivered_at);

-- 一个插件自己的定时器（`scheduler`）。独立于 scheduled_tasks：它调的是插件
-- 函数，不消耗模型额度，也不需要提示词。这一行保存宿主从上次尝试知道的
-- 事实，而不是声明本身 —— `every` / `cron` / `runWhen` 留在 manifest 里。
CREATE TABLE plugin_schedules (
  plugin_id   TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  last_run_at INTEGER,
  last_ok     INTEGER,
  attempts    INTEGER,
  paused      INTEGER DEFAULT 0,
  PRIMARY KEY (plugin_id, schedule_id)
);

-- 宿主代发的 TCP（`net.tcp`），按对端、按天累计。插件从不自持套接字，
-- 所以这是它流量代价的唯一记录。
CREATE TABLE plugin_tcp_usage (
  plugin_id TEXT NOT NULL,
  host      TEXT NOT NULL,
  port      INTEGER NOT NULL,
  bytes_in  INTEGER,
  bytes_out INTEGER,
  day       TEXT NOT NULL,
  PRIMARY KEY (plugin_id, host, port, day)
);
```

- `plugin_webhook_events` 每条已接受请求一行元数据，正文和令牌不入表。
  `body_ref` 指向 `<dataDir>/plugin-webhooks/<pluginId>/` 下的私有 JSON 文件，
  保存方法、脱敏头部与 UTF-8 正文；支持的平台上目录权限为 0700、文件为 0600。
  插件完成处理后才写入 `delivered_at`。清理时先删文件再删行；启动时删除无引用
  的宿主生成 sidecar。`source_ip` 保存对端地址，令牌存在密钥库（§4.12）；
  投递索引为 `(plugin_id, webhook_id, delivered_at)`。
  非密钥文件 `receivers.json` 记录曾声明的接收器 ID，供卸载或卸载中断恢复时
  删除对应的已存令牌。
- `plugin_schedules` 保存尝试状态，而不是声明：`every` / `cron` / `runWhen` 留在
  manifest 这个唯一事实来源里，这张表只放三件事 —— `last_run_at`（上次触发）、
  `last_ok`（上次尝试是否成功）、`attempts`（当前连续失败次数）。`paused`
  （默认 `0`）是宿主的刹车：定时器失败次数超过界限后被暂停而不是被删除，于是
  状态能跨重启保留，插件页面也可以提示恢复。声明里不再出现的定时器会在插件加载时
  删行，所以卸载后的定时器不可能再触发。
  `last_run_at` 是真实尝试的开始时间；结果尚未记录（包括尝试中途被中断）时
  `last_ok` 为 null。禁用插件保留其行；卸载时删除，启动时在宿主锁内根据已安装
  注册表清理孤儿行。
- `plugin_tcp_usage` 是**按天计数器，不是事件日志**：每个
  `(plugin_id, host, port, day)` 一行，`bytes_in` / `bytes_out` 由以该主键为准的
  upsert 累加。它只记录字节总量，没有逐连接的行、没有载荷、没有拒绝原因。
  `day` 是本地日历日
  （`YYYY-MM-DD`），也就是用量视图分组用的口径。TCP 留存裁剪尚未实现，后续
  将与其他用量家族一并处理（§8）。
- 三张表都不引用 `sessions` 或 `tasks`：一次 webhook 投递、一个定时器、一条拨出
  的连接都属于插件，而插件不是这个数据库里的一行（它是插件根目录下的一个目录）。
  `plugin_id` 是与 `providers.owner_plugin_id`（§4.3）同一套生命周期的标签。
  卸载时删除 TCP 用量行；启动期孤儿对账留待后续，在插件注册表能可靠报告加载
  成功后再实现，绝不能把空或不可读的注册表当作插件已删除的证据。

### 4.19f sessions — 会话扮演的委派角色（架构 v45，ADR session-create-model-and-role）

一个可空列，用 `ALTER TABLE` 在自己的步骤里添加，列存在之后才写入 `user_version`，
因此迁移是增量且幂等的：

```sql
ALTER TABLE sessions ADD COLUMN agent_name TEXT;
```

- 它保存一个子代理定义句柄，且只有 Electron 主进程会写入：内置 `SessionCreate`
  工具记录自己申请的角色，渲染进程的 IPC 处理器会和 origin 列一样丢掉这个键。
- 没有回填。旧版本从不记录角色，从任务的员工定义或插件的父会话推导，等于替一个
  会话宣称某个没人给它选的角色。
- 只读不改。定义后来被删除或被停用，句柄仍留在行里：运行时不再追加提示词小节，
  侧栏气泡仍然写着那个角色。
- `session.fork` 不复制它：分支是用户自己的会话，与 origin 同一条规则。

### 4.19g session_collaboration_messages —— 承载转向投递的那个回合（架构 v46）

`send now` 会把排队中的投递折进已经在运行的回合（ADR 0265）。那个回合就是这条投递
的回合，但它不是投递自己的回合：`turn_id` 引用投递启动的回合且有唯一索引，所以被
承载的投递需要自己的列。

```sql
ALTER TABLE session_collaboration_messages ADD COLUMN host_turn_id TEXT;
CREATE INDEX idx_session_collaboration_host_turn
  ON session_collaboration_messages(host_turn_id) WHERE host_turn_id IS NOT NULL;
```

- `host_turn_id` 只有 `session.collaboration.steered` 会写，且只写仍处于 `queued`、
  其 `target_session_id` 拥有指定运行中回合的行。它从不与 `turn_id` 同时存在，也不需要
  唯一索引：多条投递可以搭同一个回合。
- `completion` 回执不需要后续结算——它只报告结果、永不产生新回执——所以认领时直接结算
  为 `completed`。其他 kind 变为 `running`，在承载它的回合结算时关闭：`settle_turn`
  现在既关闭拥有该回合的行，也关闭该回合承载的每一行，并在同一事务里写它们的回执。
- 来源校验跟随承载它的回合，而不是行的状态。运行时只在下一个边界才写这条 steering 行
  ——实际数据里常常晚好几分钟——所以「先认领、后写入转录」是常规顺序，等到
  `session.appendMessage` 校验时该行可能已经是 `completed`（回执被认领时就结算了）。
  因此 `prepare_append` 接受 `host_turn_id` 就是本回合、任意状态的行，或仍为 `queued`
  的行；目标会话、正文一致、不允许附件这三条与投递自己的回合完全相同。来源被拒绝
  等于丢掉一条转录行，因为 outbox 会把中毒的写入直接丢弃而不是一直重试。
- **认领失败会被记为失败，而不是留在 `queued`。** 认领是运行时接受输入之后另一次独立的
  宿主调用，可能自己失败（宿主重启、传输错误）。这种行写入 `failed` 并在 `error` 里带
  `STEERED_CLAIM_FAILED`，因为留在 `queued` 正是下一次 drain 会二次投递的状态。限制：
  工作其实已经执行，`task`/`message` 投递却会给发送方一张失败回执；该写入只作用于仍为
  `queued` 的行，因此不会覆盖赢得竞态的认领或结算。
- `recover` 不需要额外规则：被承载的行状态就是 `running`，启动栅栏本来就会把所有
  `running` 行标为 `interrupted`。
- 没有回填。v46 之前根本不记录被转向的投递，启动栅栏会把那些行标为 `interrupted`，
  猜测哪些曾被转向等于替没有人能核实的声明作证。
- **架构 v45 -> v46。** 一个可空列加一个部分索引，在自己的事务步骤里执行，最后才写入
  `user_version = 46`。不重写任何行，因此步骤幂等且非破坏性。
### 4.19h bot_items、bot_item_links、bot_item_events、bot_item_questions —— 事项账本（架构 v47）

bot 的承诺过去只是转录里的一句话，而转录正是压缩会拿走的东西。事项（item）就是把
那句话变成一行：bot 欠它主人的一件交付，或一个决定。

```sql
CREATE TABLE bot_items (
  id                TEXT PRIMARY KEY,
  bot_session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  number            INTEGER NOT NULL,
  origin_session_id TEXT,
  title             TEXT NOT NULL,
  description       TEXT,
  done_means        TEXT,
  status            TEXT NOT NULL,          -- planned|working|waiting|needs_you|done|canceled
  waiting_note      TEXT,
  close_note        TEXT,
  version           INTEGER NOT NULL,       -- 每次写入带上它读到的那个
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  last_activity_at  INTEGER NOT NULL,
  closed_at         INTEGER,
  UNIQUE (bot_session_id, number)
);

CREATE TABLE bot_item_links (
  item_id     TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,                -- task|pr|url
  reference   TEXT NOT NULL,
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (item_id, kind, reference)
);

CREATE TABLE bot_item_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,                 -- created|status|comment|answer|link|task_stage|closed|closed_forced
  actor      TEXT NOT NULL,                 -- bot|person|host
  data_json  TEXT NOT NULL,
  mail       TEXT,                          -- owed|sent，或 NULL：没有要投递的内容
  dedupe_key TEXT UNIQUE,                   -- 可能被报告两次的同一件事
  created_at INTEGER NOT NULL
);

CREATE TABLE bot_item_questions (
  id             TEXT PRIMARY KEY,
  item_id        TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
  ask            TEXT NOT NULL,
  options_json   TEXT NOT NULL,
  recommended    INTEGER,
  opened_at      INTEGER NOT NULL,
  answered_at    INTEGER,
  answer         TEXT,
  superseded_at  INTEGER
);

ALTER TABLE tasks ADD COLUMN item_id TEXT;
ALTER TABLE tasks ADD COLUMN worker_definition TEXT;
CREATE INDEX idx_tasks_item ON tasks(item_id) WHERE item_id IS NOT NULL;
```

- `number` 在插入时按 bot 分配，永不复用；`version` 从 1 开始，每次写入加一，
  `botItems.set` 与 `botItems.close` 比较的正是它。
- `mail` 是发件箱：主机在写事实的**同一个事务**里把事件写下来并标为 `owed`，因此
  「回答已存」和「已通知 bot」之间不会丢东西。Main 取走它、起一轮，然后把这些 id 标为
  `sent`。投递是至少一次：若在「起了轮」与「打了标记」之间崩溃，同样的行会以同样的
  `item-mail:<最新 id>` 键再组装一次，该键会让 Agent Host 不再为它们开第二轮。
- `dedupe_key` 让重复报告的事实成为一条事件：worker 的阶段变化键为
  `task-stage:<taskId>:<stageSeq>`，因此移动写入一次、启动恢复再写一次，仍然只有一行。
- 问题只结不删：`answered_at` 与 `answer` 保留人说过的话，`superseded_at` 标出被新一组
  问题替换掉的那些。卡片展示人选的文字而不是选项下标，因为选项此后可能被改写过。
- `tasks.item_id` 是 worker 与它服务的事项之间的连接，关闭守卫读的就是它：事项下还有
  未归档任务时不能关闭。它刻意**不是**带 `ON DELETE CASCADE` 的外键——事项的历史要活得
  比被删掉的任务行更久，时间线展示的标题由 links 表携带。
- `tasks.worker_definition` 是被派发 worker 扮演的角色；会话启动时按角色目录解析，名字
  已不存在时回落到 bot 自己的定义，而不是让这一轮失败。
- **架构 v46 -> v47。** 四张新表、`tasks` 上两个可空列、一个部分索引。不重写、不删除任何
  行，因此该步骤幂等且非破坏性。只以 v47 打开的库在新库路径上拿到同一套 DDL，两条路径
  不会漂移。
- 问题还会在同一个事务里写一行 `notifications`（kind 为 `prompt.ask`，
  `request_id = "item-question:<questionId>"`）。收件箱已经会展示并结掉这一类，
  因此账本没有新增通知 kind，也没有重建 CHECK 约束；前缀正是用来把事项的问题与别的
  提问区分开的东西。

### 4.19i bot_waits —— bot 承诺自己回来的等待（架构 v48）

一个等待一行，外加两列让结算能判断沉默的来源：

```sql
CREATE TABLE bot_waits (
  id                  TEXT PRIMARY KEY,
  bot_session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  item_id             TEXT REFERENCES bot_items(id) ON DELETE SET NULL,
  title               TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  prompt              TEXT NOT NULL CHECK (length(prompt) BETWEEN 1 AND 2000),
  on_json             TEXT,          -- 事件过滤；纯截止时间的等待为 NULL
  by_at               INTEGER,       -- 截止时间（毫秒）
  expires_at          INTEGER NOT NULL,  -- by_at，或创建时间加七天
  status              TEXT NOT NULL CHECK (status IN ('armed','fired','cancelled')),
  fired_reason_json   TEXT,          -- {kind:'event'|'deadline'|'expired', at, event?}
  mail                TEXT CHECK (mail IN ('owed','sent')),
  created_turn_origin TEXT CHECK (created_turn_origin IN ('owner','host')),
  created_at          INTEGER NOT NULL,
  fired_at            INTEGER,
  cancelled_at        INTEGER,
  CHECK (on_json IS NOT NULL OR by_at IS NOT NULL)
);
CREATE INDEX idx_bot_waits_armed ON bot_waits(expires_at) WHERE status = 'armed';
CREATE INDEX idx_bot_waits_owed  ON bot_waits(bot_session_id) WHERE mail = 'owed';
```

- `status` 没有第四种取值，也没有回头路：`fire` 与 `cancel` 都是对 `status = 'armed'`
  的条件 `UPDATE`，所以由行决定这次触发是否发生，第二个调用方什么也改不了。
- `mail` 与 `bot_item_events` 用的是同一套 owed/sent 发件箱，因此触发与投递之间崩溃
  也不会丢掉这次唤醒。`item_id` 是 `ON DELETE SET NULL`：删掉事项永远不会留下一条没人
  找得到的等待。
- `on_json` 与 `by_at` 不能同时缺席；`on_json` 的第一种形状是
  `{"taskStage": {"taskId": …, "stages": […]}}`（ADR bot-home-items-waits §8）。
- **`turns.origin` 与 `turn_queue.origin`** 是 v48 的另一半：沉默规则与派发读的就是这一
  列（`turn_quiet::effective_quiet_in`、`bot_items::start_worker::running_turn_origin`）。
  可空，带 `CHECK (origin IN ('owner','host'))`，并带进队列行，让恢复出来的回合保持入队
  时的答案。
- **架构 v47 -> v48。** 一张新表、两个部分索引、两个可空列。不重写、不删除任何行，因此
  该步骤幂等；只以 v48 打开的库在新库路径上拿到同一套 DDL，两条路径不会漂移。

### 4.7 messages — 转录索引

脚本本身是每个会话的 JSONL 文件（第 2.1 节）；这张表是它的
派生索引：每条消息一行携带排序、提升的过滤列，
以及提取的提供给 FTS 的纯文本。工具调用是
使用 `text = NULL` 进行流式传输（与今天一样）。

```sql
CREATE TABLE messages (
  mid          INTEGER PRIMARY KEY,             -- stable rowid: FTS anchor, VACUUM-safe
  id           TEXT NOT NULL UNIQUE,            -- 调用方 uuid（乐观 UI）；撞车的供应商 toolCallId 改写为 {sessionId}:{id}（D444）
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id      TEXT REFERENCES turns(id) ON DELETE SET NULL,
  seq          INTEGER NOT NULL,                -- per-session ordinal
  role         TEXT NOT NULL,                   -- user | assistant | tool | system
  tool_name    TEXT,                            -- promoted for tool rows (filters, audit joins)
  is_error     INTEGER NOT NULL DEFAULT 0,
  text         TEXT,                            -- extracted plain text (search/preview); NULL for tool rows
  created_at   INTEGER NOT NULL,
  UNIQUE (session_id, seq)
);
```

**块词汇**（开放集——新类型不需要迁移；存储在
转录文件的 `blocks` 数组）：

```ts
type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; callId: string; name: string; args: unknown;
      status: "ok" | "error" | "denied"; result?: unknown;
      completedAt?: string; durationMs?: number;
      toolUsage?: ToolTokenUsage }
  | { type: "attachment"; kind: "image" | "file" | "session"; name: string;
      ref: string /* attachments/<sha256>、绝对路径或会话 id */;
      mimeType?: string; size?: number;
      text?: string /* 被引用对话的有界摘录 */ }
  | { type: "hostedSearch"; status: "searching" | "completed" | "failed";
      rounds: Array<{ id: string;
        status: "searching" | "completed" | "failed";
        kind?: "search" | "openPage" | "findInPage";
        query?: string; url?: string;
        sources: Array<{ url: string; title?: string }> }>;
      replay?: Array<{ type: "hostedSearch"; phase: string;
        blockId?: string; name?: string; input?: unknown;
        status?: string; isError?: boolean; wire?: unknown }> };
```

- 工具结果存储**截断后**（16 个工具结果限制）；满
  原始输出不是存储问题。
- `kind: "session"` 块是会话引用：它存储被引用的会话 id、显示标题，以及引用给模型的
  有界摘录，因此后续轮次读到的是同一份引用，而不必重新读取被引用的对话。摘录边界、
  同项目规则与 `<session_reference>` 提示块属于引用契约
  （`04-ux/08-component-spec.md` §20B）；宿主只存它拿到的东西，不会为了拼出一条引用
  去读被引用的会话。
- 辅助思维仅存储在文件内的 `thinking` 块中。的
  派生的 `text` 列包含最终答案文本，因此转录搜索和
  答案预览不会暴露或混合推理。
- 每个响应 usage/model 元数据位于文件行的 `meta` 对象中；
  `turns` 保存可求和汇总 — 查询时没有 `json_each`。可选
  保留响应流持续时间和估计的工具令牌足迹
  与消息元数据一起使用，以便上下文检查器能够重新加载。
- 排序：`seq` 在索引事务内通过以下方式分配 O(1)
  `UPDATE sessions SET last_seq = last_seq + 1 … RETURNING last_seq`；的
  文件的行顺序是相同的顺序。 `UNIQUE(session_id, seq)` 双打
  作为索引扫描的覆盖索引；转录*内容*加载自
  文件，而不是这个表。
- 索引是派生状态：丢失一行（文件追加和文件之间崩溃
  索引提交）会降低对该消息的搜索，直到下一次完全重写，
  但永远不会丢失内容。
- `mid`（显式整数主键）在 `VACUUM` 上引脚 rowid，其中
  FTS 外部内容映射取决于； `id` 保留有线格式 uuid。

### 4.7a 子代理归属（D201、ADR 0062）

子代理生成的行存储在相同的转录文件和相同的记录文件中
作为父级的索引；标记它们的是文件行 `meta` 中的两个字段
对象，当 sidecar 发送它们时由 host-core 写入：

```ts
meta.parentToolCallId?: string  // the `Task` call that spawned the delegate
meta.agentName?: string         // the definition name, e.g. "code-reviewer"
```

无列、无表、无迁移：属性是有关消息的元数据，并且
推广它会引起没人提出的疑问。

这两个字段都可以在重新加载后保存下来，这就是恢复会话嵌套的原因
就像现场一样（`04-ux/08-component-spec.md` §9.9）。两位消费者阅读了它们：

- 渲染器将属性行分组到其 `Task` 行下并渲染它们
  一级；回合流和小地图永远看不到它们。
- 会话运行时在重建模型时**排除**属性行
  恢复时的上下文。家长只看过代表的报告，即
  `Task` 工具结果并按原样存储；重播代表自己的
  rows 会歪曲对话并重新引入上下文成本
  委托的存在是为了避免。

保留和删除将它们视为普通行：已删除的会话将其
用它委托行，并使用它们所属的分支重新生成存档
到。

### 4.8 messages_fts — 全文搜索

跨记录的全局搜索（WorkBuddy-基准搜索、命令
调色板）。 Trigram 分词器涵盖 CJK 和子字符串匹配；查询更短
超过 3 个字符在 `messages.text` 上回退到 `LIKE`。

```sql
CREATE VIRTUAL TABLE messages_fts USING fts5(
  text,
  content='messages', content_rowid='mid',
  tokenize='trigram'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages WHEN new.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(rowid, text) VALUES (new.mid, new.text); END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages WHEN old.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(messages_fts, rowid, text)
        VALUES ('delete', old.mid, old.text); END;
CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text)
      SELECT 'delete', old.mid, old.text WHERE old.text IS NOT NULL;
    INSERT INTO messages_fts(rowid, text)
      SELECT new.mid, new.text WHERE new.text IS NOT NULL;
  END;
```

通过普通扫描搜索会话标题（会话编号在
数百；没有第二个 FTS 表）。索引维护使用触发器而不是
应用程序代码，以便**级联删除**（会话→消息）清理
也有索引；这就是为什么 `trusted_schema = ON` 是引导程序的一部分。数据定义语言
经过验证的端到端（insert/update/delete/cascade + CJK trigram match）
`sqlite3` 3.43+。

### 4.9 message_revisions — 重新生成历史索引

归档丢弃的重新生成分支，以便用户可以分页以前的变体
而不将它们堆叠在实时转录中（D105/D109）。一排就是一排
以用户回合为根的线性分支；分支**有效负载**位于
仅附加 `sessions/<id>.revisions.jsonl` (§2.1)，由
`(rootUserId, revisionIndex)`。

```sql
CREATE TABLE message_revisions (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  root_user_id    TEXT NOT NULL,            -- wire id of the root user message
  revision_index  INTEGER NOT NULL,         -- 1-based per (session, root)
  is_active       INTEGER NOT NULL DEFAULT 0,
  message_count   INTEGER NOT NULL DEFAULT 0, -- pager label, no payload parse
  created_at      INTEGER NOT NULL,
  UNIQUE (session_id, root_user_id, revision_index)
);
CREATE INDEX idx_message_revisions_root
  ON message_revisions(session_id, root_user_id, revision_index);
```

- 实时转录本仅保留活动分支（转录本文件+索引）。
- 切换分页器条目从修订文件中读取分支，重写
  实时转录文件，重建索引行，并翻转 `is_active` —
  修订文件本身永远不会被重写。
- `session_id` 上的级联清除索引行；文件删除取决于会话
  删除。
- `root_user_id` 是稳定的重新生成系列密钥。实时重写用户
  提示可能会携带新消息 `id`，但 `meta.revisionRootId` 会保留
  指向原始系列，以便稍后重新生成附加到一组。
- Root 用户 `meta` 还存储 `revisionCount` / `activeRevision`
  转录本寻呼机；这些字段是表示元数据，而不是第二源
  分支有效负载的真实性。
- 完成一回合的分支由 `session.saveActiveRevision` 存档，
  它读取转录本，附加修订行，并标记根的
  一次主机调用内的寻呼机元数据。标记仅重写根自己的标记
  转录行，并且文件在写入时被重新读取，因此助手或
  同时持久性发件箱附加的工具行仍然存在。一个
  从主机锁之外拍摄的快照重写整个转录本将
  删除它（ADR 0060）。
- 分支在归档之后仍会继续生长：之后的提示都追加在它上面，而以错误结束的
  回合永远到不了 `agent_end`。因此每个会丢弃实时分支的操作都先把它写回
  所属的修订（D307）：`session.activateRevision` 在切换前从持久转录本重新
  归档该系列的实时分支；重新生成路径向 `session.saveRevision` 传入
  `revisionIndex` 刷新被标记的变体；`session.saveActiveRevision` 对已归档
  的索引做刷新而不是跳过。刷新只是在追加式文件里多写一行（同一
  `(rootUserId, revisionIndex)` 以最后一条为准）并更新 `message_count`。
  被刷新的是实时根消息 `activeRevision` 标记所指的变体；已标记但还没有
  索引行的变体（其回合在归档前失败）作为新变体单独存储，绝不覆盖之前的
  变体。

### 4.10 artifacts — 会话生成的文件

支持工件表面（基准§3.7）。 v1 计划从中得出这个
`audit_log`，但审计有效负载从未记录文件路径；明确的
预测是精确的、有索引的，并且能够经受审计修剪。

```sql
CREATE TABLE artifacts (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,               -- absolute, workspace-resolved
  op         TEXT NOT NULL,               -- write | edit | delete
  turn_id    TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
) WITHOUT ROWID;
CREATE INDEX idx_artifacts_time ON artifacts(updated_at DESC);
```

由 host-core 在与 `tool_execute` 审计行相同的事务中更新插入
每当 Write/Edit（或声明文件效果的插件工具）成功时 -
重复编辑更新 Write/Edit/`op`，每个会话每个文件保留一行。
写入会话暂存目录 (D114) 被排除：工件列表
仅工作区可交付成果。

### 4.11 scheduled_tasks + task_runs — 自动化

将计划任务移出 Electron 的 `scheduled-tasks.json`（D002 修复）并
添加自动化页面所需的运行历史记录（定时任务/运行记录选项卡）。

```sql
CREATE TABLE scheduled_tasks (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  cadence     TEXT NOT NULL DEFAULT 'manual',  -- manual | hourly | interval | daily | weekly
  enabled     INTEGER NOT NULL DEFAULT 1,
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',      -- mode, cron expr, model override, notify policy
  last_run_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE task_runs (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL, -- the run's transcript
  status     TEXT NOT NULL DEFAULT 'running',  -- running | completed | aborted | error
  error_code TEXT,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX idx_task_runs ON task_runs(task_id, started_at DESC);
```

生成会话的运行通过 `session_id` 免费获取其转录本。
该转录本通过针对 `task_runs` 的 `EXISTS` 判断被识别为自动化产出，每个会话摘要与搜索命中都以 `scheduledRun` 返回这一归属。归属在读取时派生、不写入会话行：因此在该会话仍属于某次运行时，会话列表与会话搜索会隐藏它；删除任务后它会回到普通列表，而不会变得无法访问（issue #1291）。
`scheduled.listRuns` 提供两种形状：单任务自己的历史（`taskId`，最多 200 条）与每任务最新一次运行（`latestPerTask`，每个任务一行，不能与 `taskId` 同时使用）。任务列读取后者：`task_runs` 的全局窗口可能被某个繁忙任务填满（保留策略是按任务各留最近 100 条），那样空闲任务会被误报为「尚未运行」，所以喂给任务列的读取按任务而不是共享窗口。
保留策略按任务各留最近 100 条运行（`TASK_RUNS_KEEP`，每次打开数据库时执行）。归属由这些行派生，因此一条被清理的运行会带走两件事：它从任务历史里消失，其会话也不再带 `scheduledRun`，于是那段转写回到会话列表与全局搜索。运行速度快于保留窗口的任务——`interval` 从 5 分钟起、每小时周期约四天后——会碰到这条边界；用持久化 origin 取代派生标记的改法与 issue #1291 的后续一起跟踪。任务页每次最多读取 200 条运行，这是 `scheduled.listRuns` 对单任务历史的上限。

`config_json` 保存 `schedule: {hour, minute, weekday}`、`intervalMinutes`（5–1440，只有 `interval` 周期读取，因此保留该字段的排程会保留它的值）、毫秒时间戳 `nextRunAt`、`workspacePath`、会话模式 `sessionMode`（`perRun` 或 `reuse`，缺失按 `perRun`），以及可选的任务级 `permissionMode` 与成对的 `providerId`／`modelId`。缺少 `workspacePath` 的定时任务属于通用任务：运行会话没有项目，也不会继承当前工作区；`reuse` 只匹配同样没有项目的会话。
这些新增字段无需物理表迁移。缺少模型字段时仍在运行时读取应用默认值；缺少权限字段时，
自动运行继续使用 Ask，立即运行继续继承全局权限。每天、每周按宿主本地时区计算；每小时与间隔按准入时刻起算的经过时间计算：每小时采用 `nextRunAt = now + 3_600_000`，间隔采用 `nextRunAt = now + intervalMinutes × 60_000`，两者都忽略日历时间字段。
`interval` 任务的排程若缺少 `intervalMinutes`，写入会被拒绝，而不是保存成永不触发的任务。可选 `weekdays` 保存 1–7 个不重复的 0–6 整数，覆盖每周的旧 `weekday`；
缺失时保留单日语义，空数组、重复或越界值在写入前拒绝。无需表结构迁移。
无 `schedule` 的旧任务不会自动运行；无需修改表或迁移数据库。见 ADR 0305。

任务还可独立保存 `thinkingLevel`，取值与会话相同（包括 `off` 和 `omit`）。
模型和推理等级直接复用主对话框的完整选择器及交互逻辑，仅将保存回调接到任务草稿。
未配置此字段的旧任务仍以 `off` 运行；清空字段恢复旧行为，不需要数据库迁移。

计划任务 `config_json.mode` 是持久操作模式值。有
故意没有物理 `scheduled_tasks.mode` 列。 v7→v8
v9/v10→v11 迁移路径将旧版 `chat` 值映射到 `plan`；新预定的
任务默认为 `agent`，并且 create/update/import 标准化相同的值。
顶级线 `ScheduledTask.mode` 只是该线的标准化投影
JSON 值。
模式为合同模式（Plan 或 Goal）的计划或无人值守运行是
在提供商工作、`.pi/<kind>/*.md` 创建、批准之前明确拒绝，
或使用 `PLAN_REQUIRES_INTERACTIVE_SESSION` 进行队列插入 — 一个共享代码
对于这两种。它无法显示批准卡或自动批准提案
背景。用户必须先将 task/session 显式切换为 Agent
可以执行无人值守的运行。

### 4.12 secrets_meta

存在秘密的注册表（blob 文件以 sha256 命名，否则
不可数）。 `owner_kind/owner_id` 将 v1 的仅提供商列概括为
未来的 plugin/MCP 秘密。

```sql
CREATE TABLE secrets_meta (
  secret_ref TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL DEFAULT 'provider',
  owner_id   TEXT,
  kind       TEXT NOT NULL DEFAULT 'api_key',
  backend    TEXT NOT NULL,                -- file_fallback (safe_storage reserved)
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
```

秘密*值*永远不会进入数据库（D028/D031）。实际交付的后端是 host-core 的文件存储：
`secrets/` 下的 AES-256-GCM 密文，密钥是 host-core 一次性生成并与密文放在一起的
机器密钥 `secrets/.machine-key`（仅属主可读写的文件模式）。host-core 对每次写入都记录
`file_fallback`；`safe_storage` 值为尚未实现的操作系统钥匙串后端保留，host-core 与
Electron main 目前都没有实现它，因此能读取数据目录的同用户进程也能解密这些秘密。

### 4.13 audit_log

仅追加；现在已编入索引并可修剪。整数自动增量 PK 取代 v1 的
随机 uuid（更便宜的插入，自然顺序）。

```sql
CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY,
  ts           INTEGER NOT NULL,
  kind         TEXT NOT NULL,              -- tool_execute | tool_denied | …
  session_id   TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_ts ON audit_log(ts);
CREATE INDEX idx_audit_session ON audit_log(session_id, ts)
  WHERE session_id IS NOT NULL;
```

### 4.14 notifications — 持久本地收件箱 (D117, D663)

一行记录三种事实之一：一个尚未在当前聚焦聊天中可见的终端代理回合结果，
一个运行时正在等待用户回应的交互请求，或（架构 v43）一条插件放进通知中心的
条目。它仅存储结构化源数据；渲染器和 Electron 在表示边界处派生本地化的
title/body 字符串。

```sql
CREATE TABLE notifications (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL
                  CHECK (kind IN ('task.completed', 'task.failed',
                                  'prompt.ask', 'prompt.permission',
                                  'prompt.plan',
                                  'plugin.alert', 'plugin.digest')),
  session_id    TEXT REFERENCES sessions(id) ON DELETE CASCADE,  -- NULL：plugin.%
  session_title TEXT,                       -- 插入时的快照；NULL：plugin.%
  turn_id       TEXT,                       -- task：每个回合恰好一行；
                                            -- prompt：被阻塞的回合，不作去重键
  request_id    TEXT,                       -- prompt：每个请求恰好一行
  tool_name     TEXT,                       -- 仅 prompt.permission
  error_code    TEXT,                       -- task.failed 已知时填充
  -- plugin 家族（架构 v43）
  plugin_id     TEXT,                       -- 谁投递了这一行
  title         TEXT,                       -- 通知中心显示的那一行
  body          TEXT,
  link_json     TEXT,                       -- 点击这一行会打开什么
  dedupe_key    TEXT,                       -- 插件给这次事件自己的 id
  created_at    INTEGER NOT NULL,
  read_at       INTEGER,
  CHECK ((kind LIKE 'plugin.%') = (plugin_id IS NOT NULL))
);
CREATE UNIQUE INDEX idx_notifications_turn
  ON notifications(turn_id)
  WHERE turn_id IS NOT NULL
    AND kind IN ('task.completed', 'task.failed');
CREATE UNIQUE INDEX idx_notifications_request
  ON notifications(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_notifications_created
  ON notifications(created_at DESC);
CREATE INDEX idx_notifications_unread
  ON notifications(created_at DESC) WHERE read_at IS NULL;
CREATE UNIQUE INDEX idx_notifications_plugin_dedupe
  ON notifications(plugin_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
```

- `plugin.%` 行挂在插件上而不是对话上，所以 `session_id` 与 `session_title`
  可为 NULL，并且表的 `CHECK` 把两个家族绑在一起：kind 以 `plugin.` 开头的行
  才点名插件，其它 kind 一律不得点名。这类行的 `turn_id`、`request_id`、
  `tool_name` 与 `error_code` 一律为 NULL。约束写成
  `(kind LIKE 'plugin.%') = (plugin_id IS NOT NULL)` 而不是枚举清单，于是它跟着
  kind 家族走，而不必把每个成员再写两遍。
- 两个 kind：**`plugin.alert`** 是单个事件，**`plugin.digest`** 是一批事件。
  插件可选择任一 kind；超出每插件限速的新事件也由宿主折叠为 digest。
- `title` / `body` 是插件自己的文本，按插件给出的样子存储与渲染。
  与 session 行不同，这里没有本地化派生：宿主没有可翻译的东西，也不会改写它。
  `link_json` 记录点击这一行会打开什么，它是宿主校验过的目标，而不是插件用来
  导航外壳的任意 URL。
- `dedupe_key` 是插件给这次事件自己的 id。重投的事件会落在已经存在的那一行上
  —— 唯一索引建在 `(plugin_id, dedupe_key)` —— 而不是多出一条副本，这正是
  重复调用 `notify.center` 仍然幂等的原因。
- plugin 家族共享收件箱的生命周期：同一条 200 行裁剪、同一个未读计数与标记已读、
  同一个清空操作，以及卸载时的同样删除
  （`DELETE FROM notifications WHERE plugin_id = ?`）。

- `session.endTurn` 始终更新回合，并且当 `createNotification` 为
  true，为 `completed` 插入 `task.completed` 或为 `error` 插入 `task.failed`
  在**同一笔交易**中。仅当主窗口时 Electron 才会传递 false
  是 visible/focused 并且该确切会话是当前聊天。 `aborted`
  从不插入行。
- `notification.recordPrompt` 在渲染层上报交互请求时插入一行
  `prompt.ask` / `prompt.permission` / `prompt.plan`。提问行记录被阻塞的
  `turn_id`，但从不占用该键：`turn_id` 唯一索引只覆盖 task 家族，因此一个
  回合可以多次提问，并仍然拥有它唯一的终端行。
- 重复终端更新无法复制通知，因为 task 行的 `turn_id` 唯一；重复提问事件
  也无法复制提醒，因为 `request_id` 在提问行之间唯一。仅当此调用插入
  记录时，RPC 结果才包含它；否则 `notification` 字段被省略或为 null。
- `session_title` 是通知创建时的稳定会话名称快照，
  不是本地化通知 title/body。空标题仍然有效，并且
  仅在演示时接收本地化的“无标题任务”回退。
- 任务与提问行不存储 title/body 文本，提问行也从不存储问题或工具参数。
  插件通知存储插件提供的文本；预定提醒和中止的回合不是通知源。
- 插入后，同一事务将除最新的 200 行之外的所有行删减
  `(created_at DESC, id DESC)`。这是全局上限；会话删除也级联其行。
- 标记读取更新是幂等的（`read_at` 仅从 null 更改），标记所有
  read 是一项索引更新，而clear 仅删除通知行。没有一个
  这些操作会更改会话、回合或记录。

### 4.15 memory_entries + memory_tombstones + memory_session_state — 学习记忆（架构 v26，ADR agent-long-term-memory）

学习层与 §4.1 的固定层并存。`projectMemory` / `projectGroupMemory` 的 `kv`
记录、它们的编辑器、32 KiB 上限、同步域以及触发运行时重建的行为都保持不变。
学习记忆是 Agent 可以新增、保留、编辑或遗忘的上下文；每次写入都经过 Host
RPC 和同一套校验。

```sql
CREATE TABLE memory_entries (
  id                 TEXT PRIMARY KEY,
  scope_kind         TEXT NOT NULL CHECK (scope_kind IN ('project', 'user')),
  scope_key          TEXT,              -- 项目组 id 或规范路径；user 作用域为 NULL
  kind               TEXT NOT NULL CHECK (kind IN ('preference', 'feedback', 'fact', 'reference')),
  content            TEXT NOT NULL CHECK (length(content) > 0),  -- 上限 1 KiB，由 Host 校验
  rationale          TEXT,              -- 上限 512 字节，由 Host 校验
  status             TEXT NOT NULL CHECK (status IN ('suggested', 'active', 'archived')),
  origin             TEXT NOT NULL CHECK (origin IN ('explicit', 'user_ui', 'extracted')),
  evidence           TEXT NOT NULL CHECK (evidence IN ('user_stated', 'verified', 'inferred')),
  source_session_id  TEXT,
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  fingerprint        TEXT NOT NULL,     -- SHA-256(kind + NFKC 归一化后的内容)
  revision           INTEGER NOT NULL DEFAULT 1,
  superseded_by      TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  last_used_at       INTEGER,
  use_count          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_memory_entries_scope ON memory_entries(scope_kind, scope_key, status);
CREATE UNIQUE INDEX idx_memory_entries_fingerprint
  ON memory_entries(scope_kind, IFNULL(scope_key, ''), fingerprint)
  WHERE status <> 'archived';
CREATE INDEX idx_memory_entries_recent ON memory_entries(updated_at DESC, id ASC);

CREATE TABLE memory_tombstones (
  id                 INTEGER PRIMARY KEY,
  scope_kind         TEXT NOT NULL CHECK (scope_kind IN ('project', 'user')),
  scope_key          TEXT,
  fingerprint        TEXT NOT NULL,
  source_session_id  TEXT,
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  created_at         INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_memory_tombstones_fingerprint
  ON memory_tombstones(scope_kind, IFNULL(scope_key, ''), fingerprint);

CREATE TABLE memory_session_state (
  session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  scope_kind  TEXT NOT NULL CHECK (scope_kind IN ('project', 'user')),
  scope_key   TEXT,
  cursor_seq  INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  excluded    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_memory_session_state_scope ON memory_session_state(scope_kind, scope_key);
-- 另有覆盖 content 和 rationale 的 memory_entries_fts，构建方式同 messages_fts（§4.8）
```

- **作用域身份。** `scope_key` 是所属项目组的 id（ADR 0249），或对不属于任何
  已存组的项目而言是其规范路径。隔离 worktree 的会话保持主项目的身份
  （ADR 0329），远程工作区会话与其固定记忆使用同一身份。只存在 `project` 与
  `user` 两种作用域；user 作用域没有 key（`NULL`，比较时按 `''` 处理）。
- **指纹。** 对 kind 与 NFKC 归一化、小写化、折叠空白后的内容做 SHA-256。
  作用域属于唯一性键而不进入哈希，因此同一句话在两个项目中是两条记忆。
  同一作用域内每个指纹只有一条存活条目；已归档行不参与该键。
- **写入规则。** `preference` 与 `feedback` 要求 `evidence = 'user_stated'`，且
  只能引用用户本人写的消息：**每一条**被引用消息都必须属于
  `source_session_id` 的某个真实轮次（`turn_id IS NOT NULL`）、在该会话中 role 为
  `user`，且不得属于
  `session_collaboration_messages` 声明的轮次——其他 Agent 或插件投递进会话的
  消息同样以 role `user` 存储，只有投递账本能把它与用户输入区分开。轮次要求同时
  覆盖没有任何轮次引用的副本：fork 复制到分支会话的前缀、导入会话的行都不能充当
  用户输入。
  `verified` 只对 `fact` 和 `reference` 生效。工具输出、文件或网页内容、
  MCP 返回、子代理输出、注入的指令和技能文档都不能作为它们的依据。
  `origin = 'extracted'` 与 `status = 'suggested'` 必须同时成立，因此抽取只能
  产生建议，建议也只能来自抽取。命中 Host
  凭据检测的内容会被拒绝，且被拒绝的原文不会进入任何日志。指纹或任一被引用
  来源消息命中屏蔽记录时写入被拒，除非是带 `overrideTombstone` 的显式请求。
- **遗忘。** 删除会擦除该行（其全文索引行一并删除，因此正文无法再读出或恢复）
  并写入不含内容的屏蔽记录；拒绝建议同样擦除该建议并写入同样的
  屏蔽记录。归档与恢复始终只是可逆的隐藏，不写屏蔽记录，且对已擦除的条目返回
  `NOT_FOUND`。
- **更新。** 所有变更都对 `revision` 做比较并交换，因此后台写入者永远无法
  覆盖用户编辑。只有把类型改成 `preference` 或 `feedback` 时才会重新校验来源；
  条目创建时引用的消息可能已随其会话一起删除。
- **生命周期。** 移除项目（`projects.remove`）时，会与现有的项目记忆清理一起
  删除以该项目自身路径为键的行；已存组的行以组 id 为键，随组保留。任何成为
  组根目录的文件夹——旧项目升级、围绕已存项目新建组，或已存组新增根目录——
  都会在同一个事务中把它的条目、屏蔽记录和会话状态重键到该组，并按指纹去重、
  合并指纹相同的屏蔽记录。删除组记录会删除其组作用域的行。删除会话会级联
  `memory_session_state`。数据迁移会连同所属项目一起重键 `scope_key`。
- **抽取状态。** `cursor_seq`、`lease_owner`、`lease_until`、`attempts`、
  `last_error` 和 `excluded` 让可选的抽取在重启、重复触发和渲染器重载后仍然
  幂等；`last_error` 只保存错误码，从不保存对话文本。
- **仅本设备的计数。** 命名空间 `memory` 下的两行 `kv` 保存属于本机的内容：
  `extractionBudget`（当天的 token 与运行次数）和 `localStats`（上次启动采集的
  索引规模、保留/丢弃的建议数，以及按写入方区分的屏蔽次数）。它们不是学习记忆，
  也不在上面任何表里，因此既不会被配置同步采集，也不会随项目组生命周期重键；
  缺失或无法读取的行按 0 处理。

### 4.16 memory_revisions + memory_curation_state + memory_curation_rejections —— 自动整理（架构 v41，ADR learned-memory-consolidation）

```sql
CREATE TABLE memory_revisions (
  id          INTEGER PRIMARY KEY,
  batch_id    TEXT NOT NULL,               -- 一次整理就是一个批次
  entry_id    TEXT NOT NULL,
  op          TEXT NOT NULL CHECK (op IN ('activate','merge_new','merge_archive','replace_archive','reword')),
  actor       TEXT NOT NULL CHECK (actor = 'auto'),
  before_json TEXT,                        -- 激活没有前值，为 NULL
  after_json  TEXT NOT NULL,               -- content/status/supersededBy/revision
  reason      TEXT,                        -- 一行，<= 280 B
  created_at  INTEGER NOT NULL,
  undone_at   INTEGER
);
CREATE INDEX idx_memory_revisions_batch ON memory_revisions(batch_id);
CREATE INDEX idx_memory_revisions_created ON memory_revisions(created_at DESC);

CREATE TABLE memory_curation_state (
  scope_kind   TEXT NOT NULL CHECK (scope_kind IN ('project', 'user')),
  scope_key    TEXT NOT NULL DEFAULT '',
  dirty_since  INTEGER,                    -- NULL 表示「没有要整理的」
  last_pass_day TEXT,                      -- 该作用域用掉的那个本地日
  lease_owner  TEXT,
  lease_until  INTEGER,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  PRIMARY KEY (scope_kind, scope_key)
);
CREATE INDEX idx_memory_curation_state_dirty
  ON memory_curation_state(dirty_since) WHERE dirty_since IS NOT NULL;

CREATE TABLE memory_curation_rejections (
  scope_kind         TEXT NOT NULL CHECK (scope_kind IN ('project', 'user')),
  scope_key          TEXT NOT NULL DEFAULT '',
  target_fingerprint TEXT NOT NULL,        -- 整个目标集合的身份
  created_at         INTEGER NOT NULL,
  PRIMARY KEY (scope_kind, scope_key, target_fingerprint)
);
```

- **为什么与笔记分开。** `memory_entries` 不新增任何列，因此 `v40 -> v41` 迁移不改写任何行：迁移后的文件多三张空表，每条笔记、每条屏蔽记录与每个会话状态行都原样保留。三张表都是本设备数据，配置同步不会采集。
- **作用域。** 两张按作用域记账的表只接受 `project` 与 `user`。员工经验是 `bot` 作用域（架构 v39）的学习记忆，由员工层维护：本功能既不排队也不改动它们，宿主在每个入口直接拒绝该作用域，脏标记则跳过它，员工层的写入不受影响。
- **事务。** 每次自动改动都在同一个事务里写入自己的 revision 行，记录与改动不可能分叉。`before_json` 是撤销要还原的内容，`after_json` 是撤销前先比对的内容。
- **脏标记。** 新建、编辑、状态变更、删除、采纳建议、激活与配置同步落地，都在改动自身的事务里写入 `dirty_since`（保留最早的时间）。
- **每日一次。** `claim` 在认领时就写入 `last_pass_day`，因此一个作用域每个本地日只跑一次，无论成功、无事可做还是失败。
- **拒绝集合。** 撤销一次合并或替换会把该目标集合的身份记在这里，下一次提出同一集合时被拒绝，而不是重做用户已经撤销的整理。
- **生命周期。** 删除项目或项目组会连同该作用域的学习记忆一起删掉这里的状态与拒绝集合。revision 行比笔记活得更久，并在撤销 90 天后清理。

### 4.17 conversation_summaries + conversation_archive_tombstones —— 会话归档（架构 v29，ADR conversation-archive）

归档不保存对话的第二份副本。离开设备的内容是按需从生效中的转录投影出来的，
因此只存两样东西：插件发布的摘要，以及「这段对话已经消失」的记录。

```sql
CREATE TABLE conversation_summaries (
  session_id   TEXT PRIMARY KEY,       -- 无外键：彻底删除后由 tombstone 记录接替
  covered_seq  INTEGER NOT NULL DEFAULT 0,  -- 下一条要读取的消息序号
  revision     INTEGER NOT NULL DEFAULT 0,  -- 0 表示「从未生成摘要」
  summary_json TEXT,                  -- 固定字段摘要，见 §4.17.1
  model_key    TEXT,                  -- 生成它的 providerId/modelId
  lease_owner  TEXT,                  -- 同一时间只有一个摘要任务
  lease_until  INTEGER,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,                  -- 只存错误码，从不存内容
  updated_at   INTEGER NOT NULL
);
CREATE INDEX idx_conversation_summaries_updated
  ON conversation_summaries(updated_at DESC, session_id ASC);
CREATE INDEX idx_conversation_summaries_backfill
  ON conversation_summaries(revision, session_id);

CREATE TABLE conversation_archive_tombstones (
  session_id TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);
CREATE INDEX idx_conversation_archive_tombstones_deleted
  ON conversation_archive_tombstones(deleted_at DESC, session_id ASC);
```

- **纯增量。** v28 → v29 只创建这两张表并写入版本号；不重写任何已有行，也不迁移
  用户数据。旧构建打开新库时会在既有的版本检查处失败，而不会去读一个它无法描述的
  架构。该步骤与其它迁移一样，先留下 `pi.sqlite.v28.bak` 备份。
- **每个会话初始都是「未生成摘要」。** `revision = 0`（或没有行）就是补录队列：按
  `sessions.updated_at` 从新到旧，排除已进回收站、已排除、导入的和自动化运行的会话。
  补录受每日 token 预算约束，因此升级后的首次启动不会一次花掉一整天的额度。
- **同一时间只跑一个任务，可恢复。** `claim` 取租约，`input` 返回 `covered_seq`
  之后的内容，`complete` 只在仍持有租约时推进游标并自增 `revision`，`fail` 释放
  租约并计一次失败（三次之后该会话等待新的回合）。崩溃留下的租约十分钟后自动过期。
- **游标按消息计，不按压缩计。** 本架构的压缩只追加检查点、保留消息（§2.1），所以
  从 `covered_seq` 读到的摘要输入一定包含压缩之前的文本。
- **删除。** `sessions.deleted_at` 与排除标记都是实时读取的。彻底删除会在会话行消失
  之前写入 `conversation_archive_tombstones`，因为此后没有任何表能指出插件为哪段对话
  写过文件。变更流对这一记录做到**至少送达一次**：读请求从不删除它，只有游标已经越过
  它的请求（或该 sessionId 又存在了）才会清理，所以插件在「收到通知」和「删除文件」
  之间退出后，下次仍会收到这条通知。

#### 4.17.1 `summary_json`

`{"goal": string, "decisions": [string], "outcomes": [string], "files":
[string], "openItems": [string], "tags": [string]}` —— 写入时即做边界限制
（每个列表 40 项、每项 400 字符），并由 Host 复核，因此即使模型多给了字段或给了超长
内容，落库的仍是所有插件都能依赖的同一形状。

### 4.18 `ModelBinding.kind` —— 模型是做什么用的（ADR plugin-embeddings）

provider 的 `models[]` 每一行在 `config_json` 里多一个可选成员：

```json
{ "id": "bge-m3", "kind": "embedding", "contextWindow": 8192, ... }
```

- **缺省即为 `chat`。** 标记出现之前写入的每一条都属于对话模型，因此不跑迁移，
  已存的行也不会改变含义。
- **`chat` 按缺省存。** `normalize_model_kind` 只保留 `"embedding"`，同一个状态
  不会有两种写法；旧版本设备会丢掉它不认识的字段，读回来仍然是对话模型。
- **host-core 只存不解释。** 渲染层把向量模型挡在所有对话选择器之外，插件宿主
  通过 `pi.embeddings.embed` 提供它；host-core 只做原样往返。
- **配置同步会带上它。** provider 以整个 JSON 聚合合并，标记随行一起走，旧版本
  设备保留它，而不是因为未知字段报错。

### 从 v1 中删除

| v1表 | v2首页 |
|---|---|
| `meta` | `PRAGMA user_version` |
| `settings` | `kv(ns='app')` |
| `workspace`（单例） | `projects` + `kv(app, currentProjectId)` |
| `plugins`（死代码） | `plugins/registry.json` 保持权威（规范 07-11）；插件 *设置* → `kv(ns='plugin:<id>')` |
| `provider_models`（死代码） | `models` |

## 5. 写入路径（一致性）

持久化点遵循 [10-session-state-machine](/zh-CN/spec/03-runtime/10-session-state-machine) §4；
流增量永远不会接触存储。消息写入是固定的两个步骤
顺序 — **首先是转录文件，其次是索引交易** (§2.1)：文件
是真理之源，索引衍生且自愈。

| 事件 | 文件步骤 | index/DB 交易 |
|---|---|---|
| 接受提示 | 附加用户消息行 | `last_seq` 分配（返回）+索引行+触摸 `sessions.updated_at`；然后插入 `turns(running)` |
| assistant/tool 消息结束 | 附加消息行；id 匹配时移除进行中检查点 | 校验可选 `turnId` 属于本会话；过期/缺失时记录警告并置空关联，仍写入索引并更新时间 |
| 过期 turn 下的 outbox 重放 | 将同一消息 id 的现有转录行更新为最新快照，不再追加新行 | 在单个事务中按转录顺序重建去重后的消息索引和 `last_seq`，仅保留有效的本会话 turn 关联；FTS 触发器保持同步 |
| 流式回复检查点（`session.saveInflightMessage`，D299） | 原子替换 `<id>.inflight.json`；空消息或已索引的 id 为空操作 | — |
| 上下文检查点（`session.appendCompaction`） | 在其引用的消息边界之后附加类型化检查点行 | —（检查点是不可搜索的转录本内容） |
| 工具成功（Write/Edit） | — | upsert `artifacts` + `audit_log` 行，与结果持久化相同的 tx |
| 通过 `session.endTurn` 打开终端 | `completed`/`error`：仅当该 id 已索引时才移除进行中检查点，否则留给 outbox 或启动恢复（D327）。`recoverInflight`：最终行从未落盘时，回合已 `completed` 则追加为 `complete`，否则为 `aborted` | 更新 `turns`；对于 completed/error，在同一交易中插入一个通知并修剪至 200 个；中止插入 无；被提升的检查点在该回合下获得一个索引行 |
| plan/goal 提交 | 主机将准确的 Markdown 字节写入新的唯一 `<workspaceRoot>/.pi/<kind>/*.md` 文件 | 在发出批准请求之前插入一个 `plan_approvals(pending)` 行，其中包含类型、结构化 title/question、工件 path/hash/size 和到期时间 |
| plan/goal 批准 | 验证不可变工件 path/hash/size | 原子地解析 `plan_approvals`，更新 `sessions.mode` 和显式 `permission_mode`，并设置 `execution_state = 'queued'`； reject/expiry 保持合约模式 |
| 转录本截断/重试/编辑 (`session.truncateFrom`) | 主机拥有的后缀截断：中止残留 running 回合，归档被丢弃的重新生成尾巴，原子前缀重写（临时+重命名）；只保留边界仍然存在的检查点 | 经 `replace_messages` 的 single tx：删除索引行，批量重新插入携带每个幸存消息所属的 `turn_id`，重置 `last_seq`；删除进行中检查点 |
| 删除消息/无应答智能停止 (`session.replaceMessages`) | 原子记录重写（临时+重命名）；只保留边界仍然存在的检查点 | single tx：删除索引行，批量重新插入携带每个幸存消息所属的 `turn_id`，重置 `last_seq`； smart Stop 仅将其结构化输入框快照保留在渲染器内存中 |

| 会话分叉 (`session.fork`) | 使用重新映射的 message/tool-call id 编写新的转录本； copy/remap 仅当包含其边界时才为检查点 | single tx：克隆会话配置，插入子索引行，设置`last_seq`；失败时删除子文件 |
| 重新生成分支保存 | 追加修订行（带 `revisionIndex` 时为该已有变体的刷新行） | 带有 `message_count` 的索引行（+ `is_active` 翻转）；刷新只更新 `message_count` |
| 回合完成分支存档 (`session.saveActiveRevision`) | 附加修订行（活动变体已归档时为刷新行），然后仅重写寻呼机标记的根用户的转录行 | 带有 `message_count` 的索引行（+ `is_active` 翻转）；其他消息的索引行未受影响 |
| 修订版开关 | 先为实时分支自身的变体追加刷新行，读取目标分支，原子转录重写并保留锚点仍存在的检查点 | 翻转 `is_active`，重建索引行并带上每条幸存消息所属的 `turn_id`，重置 `last_seq` |
| 导入 | 写入转录文件 | 每个会话一笔交易：会话行 + 索引行；失败时文件将被删除 |
| 会话删除 | 行删除后删除两个会话文件 | `DELETE FROM sessions`（级联）；Electron 主进程会丢弃该会话的 outbox 条目（D318） |
| 删除项目（`projects.remove`） | 在删除各自的行之后移除每个所属会话的文件 | 每个会话一笔交易（`DELETE FROM sessions`，级联），外加项目行及其 `projectMemory` kv 条目；磁盘上的项目文件夹从不被触碰 |
| 孤立会话恢复（启动 / `session.appendMessage`，D318） | 保留现有的 JSONL 文件 | 重新插入缺失的 `sessions` 行，并依据该文件重建索引行；若文件也已不存在，追加操作会在现有 id 下插入一个占位行，使 outbox 能够排空 |

规则：回合开始前用户消息持久（fsync'd 文件行）；
assistant/tool 行在其结束事件时持久化；正在流式的助手回复另外至多每 1.5 秒
做一次检查点（D299），并且 `message_end` 的完成快照在 outbox 追加之前先做检查点
（D327），因此回合中途退出或崩溃最多丢失进行中回复的最后一个检查点
间隔，加上仍在运行的工具行。启动扫描把最终行从未落盘的残留检查点提升写入转录：
回合已完成则为 `complete`，否则为 `aborted` 回合下的 `aborted` 助手行。
`completed`/`error` 的 endTurn 不删除尚未索引的检查点。用户停止不动检查点，因为运行时自己的
中止最终行仍在路上，到达时会移除它。Electron 握手在冷启动 `session.get` 之前等待
outbox 排空。渲染器侧的停止绝不重写已有已开始回复的转录
（规格 01 §5.3）；它唯一的重写是撤销未应答提示，且从完整持久转录与实时行的合并
结果计算。

assistant 行进入 outbox 之前，事件持久化会丢弃没有可见文本、没有已存推理、没有工具行、
没有结构化错误载荷、也没有 steering 占位的普通消息，无论其完成状态如何；带结构化载荷
的失败/中止占位、工具行和已接受的 steering 占位仍然保留。Host 已验证完成回执的
那条静默回复会作为空已完成行保留，直到回执用尽、被接受的 steering 撤销或随回合
结算；此后空的普通回复会被丢弃。该规则不改变 JSONL 或 SQLite 结构。
只有在追加成功后，检查点才会安装到实时运行时中；
因此 failed/crashed 检查点写入会留下先前的完整上下文或
先前的检查点具有权威性，而不是创建仅内存状态。
文件追加后索引提交失败时，转录文件仍是权威来源；后续重写，或携带过期 turn 引用的
未索引 outbox 消息重放，会修复其派生索引。重复 id 按 keep-last 规则去重。

渲染器打开一个会话时并不需要整个 JSONL 文件。它的 `session.get` 请求可以
指定一个从零开始、不含上界的 `messageBefore`，一个正数 `messageLimit`，以及
一个正数 `contentLimit`。host-core 只返回该消息窗口，并且只对派生出的
`UiMessage` 投影施加内容上限。完整转录在磁盘上仍然无损，sidecar 那条不设上限
的 `session.get` 路径保持不变，用于模型上下文、编辑、修订以及其他由主机拥有的
变更。渲染器以最新的窗口打开，并按需请求更旧的窗口；响应中的 `messageStart`
与 `hasMoreBefore` 字段就是它需要的全部分页状态。

有界窗口通过每个会话的**转录布局**提供：其中记录每条消息行与压缩行的字节
偏移量，以及记录这些偏移量时所对应的文件长度。提供窗口时直接定位到它的第一条
被选中的行，而不是解析它之前的全部历史，因此打开一个会话的开销与窗口大小成
正比，而不是与整段对话成正比。由此带来的影响：

- 该布局是派生数据，缓存在内存中，并通过扫描文件重建。`file_len` 是它的有效性
  凭据：转录在两次原子重写之间是只追加的，因此更长的文件从上一次的末尾继续
  扫描，而更短或被替换的文件则整体重新扫描。每条重写与删除路径也会丢弃缓存
  条目，因为一次重写可能落在完全相同的长度上。
- 撕裂的尾行（追加过程中崩溃）会同时被排除在偏移量和 `file_len` 之外，因此在
  写入方补全它之后，后续刷新会重新收录它。
- 完整行中包含非法 UTF-8 时，有界与完整读取仍会尽力恢复：可解析记录中的坏字节会以
  U+FFFD 替代；仍不符合 JSON 或记录结构的行会记录诊断并跳过。分页仍使用一致的物理
  消息行位置。读取不会改写转录文件字节；实际文件 I/O 错误仍会返回错误。
- 行分类通过一次感知深度的扫描读取 `type` 判别字段，绝不把整行解析成值。只有
  **顶层**的 `type` 键决定行的种类：工具结果与检查点详情是开放式 JSON，可能
  嵌套一个自身带 `type` 的对象，而该 `type` 恰好是某个行种类的名字。每条新行都
  把 `type` 写在**最前面**，因此扫描通常在第一个键处就停止；在该顺序约定之前
  写入的行把它放在负载之后，由同一次扫描读取。
- 窗口偏移量是**物理消息行位置**，与布局所计数的是同一套空间。它们绝不会被
  钳制到会话索引计数器（`last_seq`）上，后者是去重后的逻辑计数：某条文件行的
  索引提交若从未落盘，会让该计数器永久落后于文件，而钳制到它会把最新的消息从
  尾部切掉。
- 有界窗口返回生效检查点及消息偏移范围内的检查点；非空尾页还包含最后消息后
  追加的检查点，重开及 Host 重启后保留最新压缩。中间页不加载整条链；无界
  模型上下文读取仍返回完整链，历史消息用量不变。

重新生成或编辑重发通过**消息身份**而非计数来指明它的切点。渲染器持有的是一份
有界、去重、经过显示过滤的视图，因此其中的下标并不是转录中的位置；主机会用
自己的转录去解析被指名的消息，并在找不到该边界时拒绝，而不是在猜测的位置上
截断。

## 6. 性能说明

- 单写入者+WAL：读者永远不会阻塞；设计上没有锁争用。
- 所有时间戳 INTEGER Unix ms — 较小的行、整数比较、索引友好。
- 热门查询及其索引：
- 转录本加载 → `sessions/<id>.jsonl` 的一次连续读取（无 DB）
  - 会话列表 → `idx_sessions_updated`
  - 按项目分组 → `idx_sessions_project`
  - badges/cost 汇总 → `idx_turns_session`（每个会话的最新回合）
  - 按会话分类的工件 → PK；全球最近的工件 → `idx_artifacts_time`
  - 运行历史记录 → `idx_task_runs`
  - 审核 forensics/pruning → `idx_audit_session` / `idx_audit_ts`
  - 通知收件箱 → `idx_notifications_created`；未读 filter/count →
    `idx_notifications_unread`
- O(1) `seq` 分配；任何地方都没有 `MAX()+1` 扫描。
- 所有语句上的 `prepare_cached`；批量插入到一个 tx 中（导入，
  更换）。
- JSON 列在热路径上盲读（按原样发送到渲染器）；
  任何过滤或求和的内容都是按规则提升的列。

## 7. 版本控制、v7 重置和 v8 到 v23 迁移

- `PRAGMA user_version` 保留模式权限；未来的结构性变化
  再次添加有序的 Rust 迁移 fns，每个都在一个事务中，并带有一个
  `pi.sqlite.v<n>.bak` 在破坏性步骤之前进行复制。
- **v7 是一个中断重置 (D119)，而不是迁移。** 使用以下命令打开数据库
  `user_version` 1–6 WAL 检查点，将其重命名为 `pi.sqlite.v6.bak`
  （删除过时的 `sessions/<id>.jsonl`/`idx_sessions_updated` 同级文件），并引导一个新的 v7 文件。
  旧文件中的会话、提供程序和设置不会保留；
  存档仍保留以供手动恢复。所有 v7 之前的迁移代码
  （v1 `settings.sqlite` 导入，v2→v6 链）被删除。
- 全新安装直接运行完整的 v23 DDL。
- **架构 v15 是增量的。** 它增加 `turn_queue` 表及其两个索引（D386 / ADR 0213），使 Host
  拥有的回合队列在重启后存活；不改动任何已有行，迁移前保留 `pi.sqlite.v14.bak`。
- **架构 v16 是增量的。** 它增加会话协作 link 和投递表、生命周期索引，以及可为空的
  `turn_queue.session_message_id` 绑定（D409 / ADR 0239）。既有会话、回合、队列条目和
  插件数据保持有效。迁移前保留 `pi.sqlite.v15.bak`；启动恢复保留持久排队投递，但不会
- **架构 v17 是增量的。** 它增加可为空的 `providers.owner_plugin_id` 归属列及其部分索引
  （ADR 0259），从而把插件在 `contributes.providers` 中声明的 provider 行与用户创建的行区分开
  —— 所有 v17 之前的行保持 NULL 归属。该步骤之前保留 `pi.sqlite.v16.bak` 副本。
- **架构 v23 是增量的。** 它增加 `sessions.title_source`，默认值为 `legacy`。已有的 v22
  标题保留为 `legacy`，防止主动重命名被自动覆盖；已经升级到 v23 及以上的数据库永不重新分类。
  迁移前保留 v22 备份。
  v15→v16 会话协作步骤现在写入 `16`（它自己的版本）而不是最新的架构常量，
  因此 v15 文件可以在一次启动中走完两个步骤。
- **架构 v26 是增量的。** 它增加 §4.15 的学习记忆表及其索引、触发器和 FTS 索引。
  不改动任何已有行，固定项目记忆不受影响，新表从空开始；迁移前保留 v25 备份。
- **架构 v7 首先到达 v8，然后使用受保护的路径。** v7→v8
  迁移之后是相同的受保护的 v8→v15 迁移；架构-v9 和
  schema-v10 数据库采用相同的受保护路径并接收精确的可读数据
  破坏性工作之前的 `pi.sqlite.v9.bak` / `pi.sqlite.v10.bak`。
- **v8-to-v11 是就地事务迁移。** 在迁移之前，
  host-core 检查 WAL，然后创建精确的可读文件
  `pi.sqlite.v8.bak`；两者都发生在破坏性工作之前。一个原子内
  交易它：
  1. 验证每个 `sessions.mode` 值并将 `chat` 映射到 `plan`；
  2. 解析结构化应用程序设置值并映射其顶层
     `defaultMode: "chat"` 至 `"plan"`；
  3.解析每个定时任务的`config_json`并映射其顶层存储
     `mode: "chat"` 到 `"plan"`，保持嵌套扩展模式不变；
  4. preserves/migrates 现有 `plan_approvals` 表并添加其
     工件和执行 fields/indexes；
  5. 保留转录本、轮次、修订、项目、许可、赠款、
     提供商和计划任务历史记录；
  6. 将所有新模式值验证为 `plan | goal | agent`；和
  7. 验证 `defaultCommandShell` 作为已知的当前平台目录 ID，
     保留暂时不可用的有效ID以便正常运行
     Fallback可以选择第一个可用的shell；和
  8.添加`plan_approvals.kind`（`NOT NULL DEFAULT 'plan'`，对照
     `plan | goal`) 当该列不存在时，探测 `pragma_table_info`
首先是一个已经从当前 DDL 创建表的 v8 数据库
     没有被改变两次；根据定义，现有行是 Plan 合约，其中
     正是列默认值；和
  9. 仅在每次更改成功后才设置 `PRAGMA user_version = 11`。
  格式错误的应用程序设置值、格式错误的计划任务 `config_json`、
  会话或顶级计划模式无效、平台未知或错误
  `defaultCommandShell`、解析、约束或写入失败关闭失败，
  回滚事务，并保留迁移前架构
  权威；备份
  仍然可以恢复。
  旧版 `planApprovalPermissionMode` 已从应用设置 JSON 中删除
  迁移期间；所有不相关的设置保持不变。

- **架构 v14 是新增迁移。** 它增加可为空的 `sessions.deleted_at`、部分
  删除索引和 `session_import_origins`。现有会话保持活动状态且没有来源行。
  迁移使用同一个受保护事务，并在完整性检查通过前保留 v14 之前的备份。
- **架构 v43 重建一次 `notifications`，并加上能力层。** 收件箱多了 `plugin.%`
  家族（`plugin.alert`、`plugin.digest`），于是 `session_id` 与 `session_title`
  变可为空，plugin 列出现（`plugin_id`、`title`、`body`、
  `link_json`、`dedupe_key`），并用
  `CHECK ((kind LIKE 'plugin.%') = (plugin_id IS NOT NULL))` 把两个家族绑在一起
  （§4.14）。SQLite 改不了 `CHECK`，所以这一步把表改名、用与全新架构相同的
  `NOTIFICATIONS_DDL` 重建、按列名复制、再删掉旧表；四个既有索引保留原名，
  另加去重索引。
  - **这一步始终保持外键约束开启**，与 v32 -> v33 的重建不同。复制时无法插入
    会话已不存在的行，所以语句把那些行直接过滤掉，而不是失败或悄悄保留：
    指向已删除会话的通知没有任何东西可打开，用户已授权丢弃它们。步骤比较复制前、
    复制后与丢弃的条数（`after == before - orphans`），对这张表复查
    `pragma_foreign_key_check` 且只拒绝**新增**违规，并记录三个数字。
  - **`tasks.plugin_id` 是新增列**，先用 `pragma_table_info` 探测，所以停在写入
    版本号之前的启动会被补完而不是重跑（§4.19d）。`origin` 不动：`'plugin'`
    从来不是它的取值。
  - **三张新表**（`plugin_webhook_events`、`plugin_schedules`、
    `plugin_tcp_usage`）用与全新架构共享的一份 DDL 创建，新文件与迁移后的文件
    因此不会漂移（§4.19e）。它们在每个既有文件上都以空表开始，目前无人写入。
  - **步骤前会留下 `pi.sqlite.v42.bak`**，因为按 §7 的规则重建表是破坏性操作。
    `user_version = 43` 在同一事务的最后写入，v43 文件无法被旧版应用打开。

`largePasteThreshold` 是应用设置 JSON 中的新增字段，而不是数据库 schema 字段。
主机读取设置时会将缺失、格式错误或超出范围的值规范化为 600，设置写入则验证
1–1,000,000 的整数范围。因此现有数据库会在读取时延迟获得默认值，不需要破坏性
迁移或第二个设置存储。

应用设置 JSON 还可选存储布尔值 `showThinking`，用于转录中的推理可见性。它是可移植的
应用偏好，会像旧字段一样跨设备同步。缺失值回退到旧版 `thinkingDisplayMode` 字段
（`compact` 隐藏，`detailed`／未知／缺失显示）；该旧字段仅为持久化设置兼容性保留，
并作为该回退来源。这些新增展示偏好既不重写已存推理，也不改变数据库 schema。

应用设置 JSON 可能仍包含旧版本写入的提示词增强键。为支持回退和降级，宿主保留这些值，
但不会再把它们作为有效偏好读取或写入。用户安装并授权独立的
`pi.prompt-enhancement` 插件时，Electron 会将有效旧值一次性复制到插件私有设置中
（见 `04-ux/12-prompt-enhancement.md`）。迁移标记也位于插件私有数据目录；宿主设置 schema 不变。
- Plan 和 Goal 工件永远不会根据转录内容重建。开
  启动,
  一笔交易标志着每笔 `pending` 批准和每笔 `queued` 或
  `running` `plan_approvals` 中的执行状态为 `interrupted`；关联的
  在 RPC 服务开始之前，运行回合标记为 `aborted`。待定
  会话仍处于合同模式并且已批准 queued/running
  会话仍为 Agent。之前没有批准回复或执行
  接受重新启动。
- 转录文件格式在会话中携带自己的 `schema` 字段
  标题行；未知的行类型会被跳过，因此文件格式会增加
  无需重置。

## 8. 保留和维护

-audit_log：在启动时修剪超过 90 天（可配置）的行；
  之后是 `incremental_vacuum`。
- task_runs：保留每个任务的最后 100 个（使用相同的引导通道进行修剪）。
- 通知：在每次插入后强制执行最新的 200 个全局上限
  引导作为防御性修复；否则，行将在重新启动后继续存在，直到清除，
  与会话一起修剪或级联删除。
- 转录文件：用户数据，从未修剪或清除 - 仅删除
  他们的会话（删除或计划运行的清理）。孤立文件（会话行
  消失，文件存在）被保留，而不是被垃圾收集：该文件是
  事实来源和未来的重新索引可以恢复它。
- 日志在文件层轮转（D082）；会话永远不会自动删除。
- 附件 GC（稍后）：扫描 `attachments/` 中未被任何引用的哈希值
  转录文件。

## 9. 可扩展性手册

| 需要 | 机制 | 迁移？ |
|---|---|---|
| 新的消息内容类型（引用、差异、语音） | 转录文件中的新块 `type` | 不 |
| 新的每个响应元数据 | 消息行中的 `meta` 键 | 不 |
| 新转录系类型 | 新的 JSONL `type`（读者跳过未知） | 不 |
| 新的配置域（MCP 服务器、内存） | `kv` 命名空间 | 不 |
| 新 provider/task 旋钮 | `config_json` 密钥 | 不 |
| 新模型能力 | `capabilities_json` 中的值 | 不 |
| 新 queryable/filterable 字段 | 晋升专栏 | 是（附加） |
| 具有关系的新实体（知识库、连接器） | 新表 | 是的 |

经验法则：files/JSON 适用于主机仅存储和发送的有效负载；
主机过滤、连接、求和或索引的任何内容的列。

## 10. 秘密规则（不变）

1.渲染器从不保守秘密
2. 操作系统 safeStorage 仍是目标主后端；实际交付的是加密文件后端（`file_fallback`），机器密钥与密文放在一起，设置中必须说明这一风险
3. SQLite 中不存在秘密值；仅 `secrets_meta` 记账
4. 导出的会话默认排除机密

插件凭据每槽以一份加密 JSON 保存，引用名为
`plugin:<pluginId>:cred:<slotId>`。加密的 `plugin:<pluginId>:cred-index`
记录所有写入过的槽位（包括后续版本删除的声明），以便卸载时全部删除。索引先于
凭据写入；清除失败会中止卸载。停用保留凭据。最近使用时间仅保存在内存，重启后
重置。字段值和索引均不存 SQLite。

## 11. 验收

1. 会话和转录本以相同的字节方式重新启动（块、用法、
   工具结果） — 内容从 `sessions/<id>.jsonl` 重新加载，没有
UI投影损失
2. 5k 消息会话的转录加载是一个连续的文件读取；不
   热路径上的消息内容 SQL
3.在运行回合中杀死-9：启动标记回合`aborted`，转录
   直到最后一个 fsync 消息行都完好无损；撕裂的尾线是
   读取时跳过
4. 在文件追加和索引提交之间杀死-9：消息仍然呈现
   重启后；搜索只会错过它，直到下一次抄本重写为止
5. 打开 v7 之前的数据库将其存档为 `pi.sqlite.v6.bak` 并启动
   新鲜的 v7 文件；重新打开新文件就是简单的打开
6. 计划任务 CRUD + 运行历史记录仅通过主机 RPC 往返
7. FTS跨会话查找CJK和ASCII子串；删除会话
   删除其索引条目和两个会话文件
8. 插件卸载在一条语句中清除 `kv(plugin:<id>)`
9. 重置侧边栏首选项不会更改 `projects`、`sessions` 或
   转录本数据；保留的路径和组织选择在正常情况下生存
   当首选项可用时渲染器重新启动
10. 会话 A 的工具调用会解析 A 的持久项目根，即使在
    可见工作区切换到项目 B
11.会话的思维水平在重新启动后仍然存在
12.辅助思维阻止往返，独立于最终答案文本；
    派生搜索文本排除思考内容
13. 重新生成的助手变体在重新启动后仍然有效
    `sessions/<id>.revisions.jsonl`；实时 root 用户会重新加载
`revisionCount` / `activeRevision`，寻呼机可以恢复任何存档
    分支，并且切换分支永远不会重写修订文件
14. 完成和失败的回合自动创建一个持久通知；
    重复的终端更新不会重复它，中止的轮次不会创建任何内容，
    最新的 200 上限在重启后仍然存在
15.通知list/unread、标记已读、标记所有读、清除和会话
    级联删除使用记录的 indexes/transactions 而不进行更改
    转动或转录数据
16. Schema v7 首先到达 v8，然后使用受保护的 v8→v11 路径。的
    v8→v11 迁移是一个带有 WAL 检查点和精确的原子事务
    在进行破坏性工作之前可读 `pi.sqlite.v8.bak`；架构 v9 和 v10
    接收 `pi.sqlite.v9.bak` / `pi.sqlite.v10.bak`。持续会话，
    应用程序默认值和预定的 `chat`
    值映射到 `plan`、sessions/transcripts 和 `plan_approvals` 工件/
    执行字段保留，`plan_approvals.kind` 添加到现有行
    默认为 `plan`，并且应用程序 settings/scheduled 配置格式错误，
    无效的模式或无效的默认 shell 无法通过预迁移关闭
    模式完好无损
17. SubmitPlan 和 SubmitGoal 将精确的 Markdown 字节写入唯一的
    `.pi/plan/*.md` 或 `.pi/goal/*.md` 文件
    具有 SHA-256 和大小； title/question 保持结构化并重新加载渲染器
    仅保留待处理行和原始绝对截止日期
18.全流程重启标志着pending/queued/running审批行中断，
    中止关联的回合，不执行重播，将待处理的会话保留在其
合约模式，
    保留已批准的中断会话 Agent，并拒绝过时的响应
19. 计划的或无人值守的 Plan **或 Goal** 运行在 provider/artifact/ 之前失败
    使用 `PLAN_REQUIRES_INTERACTIVE_SESSION` 进行队列工作；无背景路径
    自动批准任一类型
20. 架构 v14 插件导入使用主机生成的会话 id；每个会话一个来源行；以
    `(pluginId, source, externalId)` 幂等；除非显式提供宿主创建的
    `projectId`，否则不绑定项目或模型；读取和变更按所有权限制，并支持先
    trash、后 purge。
21. 架构 v16 协作行在重试时保留源/目标 Session ID 和幂等性，将投递绑定到
    实际目标回合，持久化转录来源，不创建重复完成回调，执行权限上限和跳数限制，
    在重启后保留排队工作但不重放，并在取消时保留目标会话。
## 当前回合补充指令的转录位置预留

已接收的补充输入通过 Electron 现有消息 outbox 写入，带有 `meta.steering: true`，
并以 `UiMessage.steering` 往返传递。即使渲染器重载丢失提交状态，Smart Stop 仍保留
该输入。如果助手仍在流式回复，先加入其临时快照，为回复预留位于新用户行之前的位置。
主机保存临时行和进行中检查点，也保存空预留行，以便崩溃恢复将其落定。
只要索引中的助手仍为 `status: streaming`，后续流式检查点就仍然有效。
旁注在同一行上增加 `meta.sideNote: true`，并以 `UiMessage.sideNote` 往返传递；
该标记只记录这条输入是在所属回合内被回答的，存储架构与转录位置预留规则不变。

`session.appendMessage` 对已完成消息保持幂等重放，仅允许同一会话和消息 id 的
终态助手替换索引中的流式助手。更新仅涉及该转录行和搜索文本，保留顺序、所属回合及
其他所有行。迟到的部分快照和重复终态快照不能覆盖已落定结果。恢复时在原位置应用
最新检查点。如果主机调用尚未完成时出现更新的追加快照，outbox 同样保留该快照。
可选 `turnId` 仅在对应 turn 存在且属于目标会话时保留；缺失或跨会话时记录警告并省略，
不因此拒绝消息。旧版失败追加若已写入 JSONL，重放会更新同 id 行，并按去重后的转录顺序
重建索引，不再追加副本。若 `messages.id` 已属于另一会话，主机在写 JSONL 前改写为
`{sessionId}:{id}`；重放原始 id 对该改写行无操作。outbox 将
`UNIQUE constraint failed: messages.id` 当作确认并继续排空（D444）。带
`PERMISSION_DENIED:` 前缀的永久拒绝同样丢弃该行以便 FIFO 继续；
`PLUGIN_PERMISSION_DENIED` 和其他宿主失败在其重试额度内仍暂停（D597）。无法归类的失败在同
一 Host 代内按有界退避重试（5 秒起、翻倍、上限 60 秒），连续五次失败后写入
`session-message-outbox.dead-letter.json`（保留载荷、sessionId、隔离时间与宿主错误，最多
保留最新 256 条，超出丢最旧），随后继续排空，因此单个无法归类的队头不会饿死所有会话的
写入（D656）；Host 重启属于新代，会立即重试该队头。隔离条目不会自动重放，
`session.delete` 会连同该会话的隔离条目一起删除。1024 条上限在尝试 flush 后仍满时，
enqueue 会记录被拒 key/session 并 reject，不会谎报已入队；通用外键错误不会被当作确认。
向已认领的协作投递回合做 steering 是额外的人类输入：必须指向该投递的会话，
不受投递内容/附件契约约束，不继承投递来源，并清掉客户端带来的
`session_message`。无需存储架构迁移。

### Provider display order

`kv(ns="app", key="providers.order")` stores an ordered array of provider IDs.
Host-core owns updates through `providers.reorder`; missing metadata preserves
creation order, new IDs follow saved IDs, and deleted IDs are ignored. This
preference does not rewrite provider configuration or require a schema migration.

### 定时任务日历配置来源

可选的 `config_json.calendarConfigured` 布尔值独立记录明确的日历配置意图，
不与 Hourly 间隔内部需要的 schedule 对象混用。旧版 Daily／Weekly 行只要保存了
schedule 就推断为日历配置；旧版 Hourly 行保留字段，但转换时需要明确确认日历时间。
已知意图在周期切换和数据库重开后仍然保留。该新增 JSON 字段不需要表或 schema
版本迁移；旧版本会忽略它，也无法执行新的转换保护。


## Physical operation usage ledger

Optional operation ID, origin, physical account/model and cost status augment
existing message/turn usage. `session.recordUsage` merges identities into the
existing turn `usage_json`; no schema migration or historical rewrite is needed.
Identified records are idempotent across event replay, outbox retries, tool results
and parent/subagent rollups. Legacy token-only rows remain readable and additive.
An unknown price is distinct from a known zero price; partial known costs remain
on the individual operations. Late usage targets its captured turn and does not
revive it or debit the currently active turn. Immediate nested parent and owning
Task remain separate optional transcript/event fields.

## 保活用量账本（schema v28）

保活请求不属于任何轮次（ADR 0339），所以它的花费不能放进 `turns.usage_json`：那一列以轮次行为键，`usage.listTurns` 读它，对话也读它。为了让花费有地方放而伪造一个轮次会把两边都弄脏，而这正是这个功能不能做的事。

schema v28 增加一张只追加的表，由 `v27 -> v28` 迁移与全新安装用同一个 DDL 常量创建：

```text
keep_warm_usage(
  id, session_id REFERENCES sessions(id) ON DELETE CASCADE,
  status ('warmed' | 'failed' | 'skipped'), reason,
  provider_id, model_id,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
  cache_read_ratio, cost_usd, duration_ms, created_at
)
```

- `session.keepWarm.record` 追加一行；会话已不存在时返回 `recorded: false`，迟到的写入不会把已删除的会话复活。
- `session.keepWarm.totals` 返回某个会话在一个时间窗内的花费（默认本地自然日），插件的每日上限按它判断。
- 被跳过的尝试也会落一行、花费为 0：原因是证据，插件要显示它。
- `stats.getTokenUsageHistory` 把保活行计入与轮次相同的分桶，并用 `keepWarmRequests` / `keepWarmTokens` / `keepWarmCostUsd` 标出来，总额包含它，同时还能拆开看。
