# 03. 工具和权限

2026-10-30 增量：本地 Read/Glob/Grep 的 Stop 不再等待 `tools.abort` 回执；执行或取消的晚到响应不得影响下一轮。写入和外部调用仍由 Host 结算后结束，不宣称后台工作线程已被终止。

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/03-tools-and-permissions) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


> 应用的决定：D003、D004、D006、D013、D015、D093、D114、D115、D181、D186、D636、
> D189、D190、D195（ADR 0057）、D315、D384（ADR 0211）、ADR 0087

## 0. 冻结政策总结

| 主题 | 决定 |
|---|---|
| 默认模式 | Agent |
| Agent 工具 | 读取 / Glob / Grep / 写入 / 编辑 / Bash + 已注册的插件工具 |
| Plan 工具 | 读取 / Glob / Grep / BrowserPreview / Bash / SubmitPlan + 声明 plan-safe 动作的插件工具 |
| Goal 工具 | 读取 / Glob / Grep / BrowserPreview / Bash / SubmitGoal + 声明 plan-safe 动作的插件工具 |
| Plan 和 Goal 硬拒绝 | 写入 / 编辑 / 没有 `planSafeActions` 的插件工具 / 未知工具 / 另一类的提交工具 |
| 插件 `planSafeActions` | 非空的 `action` 字符串数组；运行时在 Plan/Goal 中隐藏没有该列表的插件工具，host 放行已列出的工具，plugin-runtime 拒绝列表外的任何动作（ADR 0211） |
| 本地权限确认 | 无自动截止时间；必须明确决定或取消 |
| 允许会话范围 | 工具名称 |
| 重击风格 | 非交互式；具有流输出的选定主机目录外壳 |
| Edit 契约 | 行锚定操作 + 整文件 `tag`；不再有 `old_string`/`new_string`（ADR 0087） |
| 询问工具 | 交互式多问题工具；无有效期期限；跳过的答案变成空输出字段 |

## 1. Goal

让代理完成工作，但默认情况下仍处于控制之下。

## 2. MVP内置工具

| 工具 | 风险 | 描述 |
|---|---|---|
| `Read` | 低 | 读取工作区中的文件；返回带行号的内容和 `[path#TAG]` 头 |
| `new_context` | 低 | 在下一个回合边界处启动一个新的上下文窗口；不接受任何参数并且不改变环境状态 |
| `ContextUsage` | 低 | 报告已用 token、模型窗口以及距自动压缩还剩的 token；不接受任何参数且不改变任何状态 |
| `Glob` | 低 | 按模式列出文件 |
| `Grep` | 低 | 内容搜索；本机有 `rg` 时优先用，否则进程内搜索；为每个文件生成 `tag` |
| `BrowserPreview` | 低 | 在随应用打包的浏览器插件中打开与工作区相关的预览（若 `pi.browser` 被禁用则失败） |
| `EnterPlanMode` | 低 | 主机验证后，将相同的 Agent 从 Agent 移动到 Plan |
| `SubmitPlan` | 低 | 在新的 `.pi/plan/*.md` 工件中保留精确的 Markdown 字节并请求批准 |
| `EnterGoalMode` | 低 | 主机验证后，将相同的 Agent 从 Agent 移动到 Goal |
| `SubmitGoal` | 低 | 在新的 `.pi/goal/*.md` 工件中保留精确的 Markdown 字节并请求批准 |
| `Write` | 高 | Create/overwrite 文件；返回写入后的 `tag` |
| `Edit` | 高 | 通过针对已校验 `tag` 的行锚定操作修改文件（[18](18-line-anchored-edit-contract.md)） |
| `Bash` | 高 | 执行命令 |
| `asktool` | 低 | 询问一个或多个用户问题并将提交的答案作为工具输出返回 |
| `TodoWrite` | 低 | 替换当前 Agent 会话清单；由主机校验并持久化完整有序快照 |
| `BackgroundTaskList` | 低 | 列出本会话的后台 Bash 任务（id、command、state、elapsedMs、exitCode） |
| `BackgroundTaskOutput` | 低 | 读取本会话的某个后台任务：state、exitCode、有界 stdout/stderr，可选 `waitSeconds` |
| `BackgroundTaskStop` | 中 | 停止本会话的某个后台任务；幂等 |

> 名称可以在实现过程中进行微调，但语义保持一致。

### 2. 1 延期辅助工具（D185、ADR 0048）

按照 pi 的编码代理默认值，第一个 Agent 请求仅激活
`Read`、`Bash`、`Edit` 和 `Write`； `Glob` 和 `Grep` 按需加载。
Plan 和 Goal 保留其 read/inspection 核心。`Skill` 有意不作延迟：`/skill:<skill-id>`
调用会指示模型调用它，而模式中不存在的工具根本无法被调用，因此只要技能目录非空，
它就会随第一个请求一起发送（D404、ADR 0230）。运行时还注册功能
无需预先发送其完整模式：

- Agent 模式下的 `Glob` 和 `Grep`
- `BrowserPreview`
- `PluginCheck`、`PluginScaffold` 和 `PluginPack`
- `BackgroundTaskList`、`BackgroundTaskOutput` 和 `BackgroundTaskStop`：一次带
  `runInBackground: true` 的 `Bash` 成功调用会激活三者，启动进程的模型无需再
  检索就能读取并停止它
- 插件声明的代理工具

这些工具出现在有界的 `# On-demand tools` 目录中，具有紧凑的结构
描述。该模型使用确切的名称调用本地 `ToolSearch` 工具或
能力查询；匹配的模式在下一个模型回合中可用。
sidecar 在每个新用户提示开始时重置此延迟集，并从有效会话上下文中的
成功证据重建：成功 `ToolSearch` 结果使用 canonical
`details.addedToolNames`，任何自身激活了其他工具的成功结果也使用同一个
标记（后台 `Bash` 调用激活后台任务工具时如此），成功的延迟工具结果使用其
工具名。为兼容历史数据，也接受 `details.activated` 和顶层 `addedToolNames`。失败、中断或
缺少结果的占位行以及助手/用户文本都会被忽略；恢复的名称必须仍在当前
模式的延迟目录中。主机权限、workspace/scratch 遏制、超时和审核规则
加载工具时不会改变。`ToolSearch` 本身从不执行工作区操作并且永远不会
绕过 host-core 策略。

## 3. 常用工具约束

每个非交互式执行工具都必须具有：

1. JSON 架构/类型框参数定义
2、超时
3.工作空间路径验证
4.输出截断策略
5. 跟踪ID
6. 结构化结果

`asktool` 是交互式异常：它有一个类型化的请求事件，等待
渲染器响应没有过期，并返回有界结构化工具
结果。停止回合可以解决跳过的未决问题。

停止会为每个在途调用发送带类型的 `tools.abort` 请求（ADR
tool-stop-side-effect-boundaries）。Host 在权限评估之前登记取消，因此待审批或排队中的调用不会在停止之后启动；后台 Bash 在审批阶段同样适用。`Bash` 与 `GenerateImages` 沿用进程取消路径，运行时最多等待 10 秒以接收 Host 在终止前收集的输出。本地 `Read`、`Glob`、`Grep` 可以立即结束运行时等待并返回 `TOOL_ABORTED`；Host 丢弃迟到结果，只读的阻塞工作线程可能继续排空到返回。已经开始执行的写入、MCP、插件、会话投递或远程写入会等待 Host 结果后再结算回合，停止不会掩盖副作用。带类型的取消按会话、调用 id 和工具名限定，不会被复用同一 id 的其他工具继承。已经进入后台的 Bash 任务保持独立：回合停止不会杀掉它，只有任务自身的停止或 Host 正常退出才会终止。

## 4. 路径规则

本机文件和搜索工具强制执行不同的路径形状（D208、ADR 0069）：

- `Read.path` 是现有的常规文件。返回一个目录
  `INVALID_ARGUMENT` 具有结构化 `Glob` 建议，而不是通用建议
  执行失败。
- `Glob.path` 是目录搜索根。
- `Grep.path` 可以是一个文件或一棵目录树。直接命名的文件是
  在没有步行兄弟姐妹的情况下进行搜索，而 `include` 仍然过滤其基础
  名称和每个产出预算保持不变。本机 PATH（以及 Unix login PATH）上有
  `rg` 时 Grep 优先调用它，缺失或失败则回退到进程内搜索（D315）。
  面向模型的结果契约不变。

工具结果中的工作区相对路径使用 `/` 表示平台分隔符。在 POSIX
系统中，文件名里的字面量反斜杠保持不变，以确保结果可以回传给
`Read` 或 `Edit`；Windows 路径分隔符会被规范化为 `/`。

Agent 模式使 host-core/JSON 在 D185 下保持延迟。每个新用户提示都会重置
它们的激活，因此目录发现通过 `ToolSearch` 激活 `Glob`
对于该提示，而不是猜测文件名或在
目录。

运行时为每个规范参数名接受一个别名，并在主机看到调用之前把它折叠掉（D273）：

| 工具 | 规范名 | 接受的别名 |
|---|---|---|
| `Read` / `Write` / `Edit` / `BrowserPreview` | `path` | `file_path` |
| `Glob` / `Grep` | `pattern` | `query` |

两种拼写在 schema 中都是可选的，运行时要求恰好提供其中一个；两个都没给的调用以
`INVALID_ARGUMENT` 失败。当一次调用同时带上两个时，规范名胜出。`Bash.timeout` 在
schema 中放宽到 100000000，好让毫秒值先通过校验：超过 21,600 秒上限的值按毫秒读取并换算成
秒，再夹到 21,600 秒（D273 / D329）。范围内的值（包括 600 和 1800）按秒读取。

- 对于持久的 `sessionId`，`workspaceRoot` 是从该会话的
  持久的项目绑定。它不是从可变的活动侧边栏读取的
  执行时的选项卡。
- 默认情况下，所有文件路径均相对于已解析的 `workspaceRoot`
- 标准化后，它们必须仍然驻留在工作空间内，除非
  调用收到显式外部路径许可
- `..` 转义和符号链接转义是外部路径请求，不是隐式的
  访问
- 符号链接在获得许可后立即执行之前再次解析
  批准，因此批准不能跳过规范化步骤
- 例外（D114）：会话临时目录内的绝对路径是
  `sessionId`/`workspaceRoot`/`workspaceRoot` 的第二个合法根 — 请参阅§4b。两个根都运行
  相同的词汇+符号链接遏制防御。 `sessionId`/`workspaceRoot`/`workspaceRoot`/`..`/`Read`
  只能通过权限来寻址两个根之外的显式路径
  政策如下；拒绝或未经批准的请求将返回 `TOOL_DENIED`。

### 4a。显式外部路径权限

显式 `path` 参数在会话工作区之外解析，并且
刮根是一项单独的功能。主机正常之前检查一下
低风险自动允许决策：

- `auto` 允许无卡外部路径；
- `ask`和`accept-edits`发出普通权限卡；
- `allow-once` 仅执行当前调用，而 `allow-session` 紧随其后
  现有的每个工具会话授予范围；
- 拒绝或取消永远不会执行该操作；
- 相对 `..` 转义和符号链接转义使用与绝对相同的规则
  路径；
- 成功的外部 `..`/`Read`/`Write` 结果携带 `root: "external"`
  和绝对规范路径；外部 `..`/`Read` 匹配是绝对的
  因此访问在记录中仍然可见。

该例外仅适用于显式路径参数。它不扩展
工作区根目录、Bash 的工作目录或任何隐式目录路径。

## 4b.会话临时目录 (D114)

Temporary/intermediate 代理生成的文件（一次性脚本，下载
数据、草稿）不得弄脏用户的项目或其 git 状态。每个
session 在工作区之外获取一个临时目录：

```text
<data_dir>/scratch/<sessionId>/
```

粘贴到作曲器中的操作系统剪贴板文件和图像通过以下方式具体化
Electron 主要低于 `<data_dir>/scratch/<sessionId>/pasted/` 之前的
绝对路径被捕获为瞬态输入框引用并序列化为
`@` 及时发送参考。他们使用与其他会话相同的生命周期
暂存数据并且不输入工作区、工件或持久提示
作为二进制内容。

- **寻址。** 该模型仅通过绝对路径寻址；路径
  在系统提示中公布。相对刀具路径始终解析
  反对工作区。 `Bash` 还导出 `PI_SCRATCH_DIR`。POSIX shell（包括 Windows 上的
  Git Bash）收到提示中展示的正斜杠路径；PowerShell 和 cmd 保留原生路径格式。
- **遏制。** `resolve_tool_path` 首先尝试工作空间根目录，然后
  暂存根，应用相同的两层防御（词汇 `..`
  规范化+规范化祖先符号链接检查）到每个。符号链接
植入内部的划痕无法到达工作区或其他任何地方。
- **权限。** `Write`/`Edit`，其 `path` 在词汇上位于
  会话的临时根自动允许，无需权限卡 - 他们不能
  触摸项目。词法检查仅跳过提示；执行仍在
  经过完整的解析器，因此它不是逃逸向量。 Plan 和 Goal 可以
  不公开 Write/Edit，因此临时自动允许规则无法使这些工具
  两者均可使用。契约模式 Bash 调用仍可能创建或变异
  当其权限模式允许时，擦除数据。
- **工件。** 成功的暂存写入不会记录在
  `artifacts` 表；工件驱动的文件选项卡代表工作区
  仅可交付成果，而文件界面仍可浏览活动的
  工作区。工具结果携带 `root: "workspace" | "scratch"` 来实现此目的
  决策和 UI 渲染显式。
- **工具覆盖率。** `Write`/`Edit`/`path` 使用工作区和暂存根；
  `Write`/`Edit` 默认情况下使用工作空间根目录，并且可以显式搜索
  范围临时目录或明确批准的外部目录。的
  模型应该使用有界本机搜索工具而不是 shell 目录
  散步。
  `BrowserPreview` 在 v1 中仍然与工作区相关。它的主进程处理程序
  从原始持久会话中解析根，并且渲染器
  事件携带`sessionId`；选定的前台工作区从未使用过
  用于背景预览。
- **生命周期。** 在第一个 `Write`/`Edit`/`path` 上延迟创建或
  会话的输入框剪贴板粘贴。使用 `session.delete` 删除。一个
启动扫描删除会话不再存在的暂存目录和目录
  超过 7 天未受影响（crash/force-quit 后备；没有预定作业
  需要）。
- 项目切换不会重定向或取消后台会话的工具；
  会话 A 和 B 分别保留在项目 A 和 B 的沙箱中。
- Temporary/path-less 会话没有工作空间根目录，即使是另一个项目
  是可见的。如果没有会话项目，高风险工具将不可用。
- 无法解析为持久会话的旧调用可能会使用选定的
  仅在兼容性窗口期间托管工作区。
- 会话 lookup/storage 错误使工具请求失败；它绝不能是
  被视为丢失的旧会话或重定向到选定的工作区。

## 4c。消息拥有的审核快照和回滚

`Write` 和 `Edit` 是结构化审核边界。对于一个成功的
工作区根突变，host-core 在执行前捕获前一个文件
并向工具结果添加有界审查证据：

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

- 渲染器保留并显示此记录以及工具消息；它
  不会从 Git、`HEAD` 或当前脏树重新计算 Review。
- 临时根、失败、拒绝和无法解析的写入没有 `review`
  记录。二进制或超大内容可能会省略大块并且是不可逆的。
- 回滚由主机拥有并受哈希保护。它恢复以前捕获的
  字节，或删除新创建的文件，仅当当前内容仍然存在时
  等于后工具哈希。稍后的编辑将返回 `conflict` 而不进行触摸
  文件。完成的回滚会使该路径的会话快照条目失效，
  因此模型无法继续针对回滚已替换的 tag 进行编辑。
- 携带 `MV DEST` 的 `Edit` 在一次工具调用下记录两条条目——源删除
  和目标创建——回滚要么同时恢复两者，要么都不恢复。`REM`
  记录为一次删除，其回滚恢复已捕获的字节。哈希保护使用
  完整摘要，而不是 16 位 `tag`。
- 查看工作区之外的实时快照文件，并随其一起删除
会议;孤立会话目录在主机启动时被清除。

## 4d。突变排序和编辑恢复

`Write` 和 `Edit` 在每个会话中序列化。 Read/search 工具可能
并行继续，不同的会话可能会变异不同的根
同时，但一个会话永远不会有两个正在进行的突变。主持人持有
在消耗全局突变槽之前每个会话突变允许，所以
排队的突变在等待早期编辑时无法保留容量。

`Edit` 命名位置并且只提供新内容；它从不匹配已有文本。
每次调用都携带由最后显示该内容的工具生成的整文件 `tag`，
当 tag 无法哈希出实时文件、或锚点引用了本会话从未显示过的
行时，主机拒绝该调用。完整契约——tag 计算、会话快照存储、
操作语法、块解析、寄存器与漂移恢复——见
[18-line-anchored-edit-contract](18-line-anchored-edit-contract.md)；本节只保留
排序与循环保护规则。代理突变工作流程是：

1. 当交付内容位于
   广告中的工作空间。
2. 如果专用工作树位于该根目录之外，请在以下目录中执行一项受保护的编辑
   使用 Bash 构建该工作树并验证结果差异。
3. 编辑或补丁检查失败后，对当前的文件执行一次新的 `Read`
   定位并重新生成一次更改。一旦某条路径用完它的恢复额度
   （18-line-anchored-edit-contract §9.3），该提示符中针对该路径的下一次失败
   `Edit`——或第二个失败的 shell patch 命令（`apply_patch`、
   `git apply` 或 `patch`）——返回终止工具结果，因此代理
   报告确切的不匹配后停止。不要手动编辑旧的统一差异
   大块标头或继续修复循环。
4. 保持一条路径的突变是连续的，即使 read/search 调用是
   并行发行。

其 reveal 完整的 `EDIT_LINES_UNSEEN` 拒绝不受第 3 步重新读取的约束：
错误本身已经显示了缺失的行并将其并入会话来源集，因此原样重试
同一个 `tag` 即可应用。那次重试同时也是 `EDIT_LINES_UNSEEN` 在该路径上唯一的
宽限，因此第二次确实会计入保护限额。

序列化同时保护快照存储，生产者与 `Edit` 都会修改它：没有按会话的
突变许可，一次并发记录可能落在校验与写入之间。

在一个提示内同一路径累计三次失败后（见 18-line-anchored-edit-contract §9.3），第 3 次
计数的失败 `Edit`——或第 3 次失败的 shell 修补命令（`apply_patch`、`git apply` 或
`patch`）——返回带有错误专属恢复提示的终止工具结果，代理随后停止并报告准确的不匹配。
不要手动编辑旧的 unified-diff 块头，也不要继续修复循环。

## 4e. 隔离会话 worktree（ADR 0329）

在 git 项目中以 `isolated: true` 创建的会话拥有专属 worktree，位于
`<data_dir>/worktrees/<project-key>/<id>`，分支为 `minih-agent/<id>`，从项目当前
`HEAD` 创建（项目中未提交的改动不会被复制；`.worktreeinclude` 列出的 git 忽略文件会被
复制，且不跟随链接）。对这类会话：

- worktree 取代项目路径成为 §4–§5 所有规则的 `workspaceRoot`，文件工具、Bash 工作
  目录、审阅快照和产物都在其中解析；绝不回退到主检出（worktree 丢失时返回
  `WORKTREE_*` 错误）；
- `AGENTS.md` 指令从 worktree 读取，而项目身份（记忆、技能、插件、MCP、子代理）仍以
  项目路径为键；
- Bash 获得 `PI_PORT`（41000–48999 中一个 10 端口块的首端口；只有整段 10 个端口都空闲时才分配该块）、
  `PI_PROJECT_ROOT` 和 `PI_WORKTREE_ROOT`；
- 可选的项目初始化命令在每个新 worktree 中运行一次，带同样的变量，使用用户的默认命令
  shell（`defaultCommandShell`，未设置时用平台默认：Windows 上为 Windows PowerShell，
  其他平台为 bash）。命令不会在方言之间转换，因此在 Windows 上必须使用 PowerShell 语法
  （`$env:PI_PORT`；Windows PowerShell 5.1 用 `;` 而不是 `&&`），除非默认 shell 配置为
  Git Bash 等 POSIX shell；
- 宿主在 worktree 中运行的 git 命令禁用 hooks 和 fsmonitor，删除时绝不跟随链接越出
  worktree；
- 登记的 worktree 文件夹必须是真实目录：若它（或通往项目子目录的某一级目录）被替换为符号链接或
  Windows junction，即视为缺失（`WORKTREE_MISSING`），不会被用作工具根目录、合并或同步；删除会话时
  只删除链接本身，绝不删除其目标。

宿主的工作区差异收集器会对其检查的所有仓库应用相同的 Git 加固措施，包括非隔离工作区。每次由宿主启动
Git 命令都会禁用仓库配置的 hooks 和 `core.fsmonitor`，并移除可将 Git 重定向到其他仓库或注入命令级配置的环境变量。差异命令也会禁用外部 diff 和文本转换辅助程序。

合并到项目是显式的用户操作（先预览，再携带预览令牌合并）：先把项目分支同步进
worktree，项目只做快进，因此冲突留在 worktree 中。删除隔离会话即丢弃其 worktree
和分支。

## 5. Bash 规则

主机执行基线：

- 需要一个项目绑定的会话工作区
- 默认 cwd = 原始会话的 `workspaceRoot`
- 默认需要确认
- 前台调用设置强制 60 秒超时；接受 1 秒至 21,600 秒覆盖（D329）
- 超时返回 `TOOL_TIMEOUT`，错误消息包含实际 `timeoutMs` 预算，并建议延长预算或拆分命令
- 分别流式传输 stdout 和 stderr，然后返回有界的最终输出
- 截断大输出而不混合两个流；stdout 保留两端（开头几行说明跑了什么，结尾几行带失败摘要），
  stderr 保留结尾
- 没有交互式 TTY (MVP)
- 以非零值退出的命令返回 `ok: false`、`isError: true` 和
  `errorCode: TOOL_FAILED`，同时保留其 `exitCode`、stdout 和 stderr
  在 `content` 中，以便代理可以诊断命令而无需盲目重试。

Shell 目录 (D190) 公开稳定 ID `windows-powershell`、`windows-pwsh`、`cmd`、
平台支持的 `git-bash` 和 `bash`。楼主坚持
`defaultCommandShell`；如果那个持续的选择后来变得不可用，
有效的目录选择有意回退到第一个可用的目录
平台外壳。一轮固定有效的 shell ID 和方言。 `Bash` 仍然存在
tool/protocol 名称，请求中单独携带固定的 shell ID。
主机核心在生成之前再次解析该条目并拒绝更改的 ID/dialect
与 `COMMAND_SHELL_CHANGED`；设置写入拒绝不可用或
`COMMAND_SHELL_INVALID` 的平台 ID 错误。没有任意可执行路径
或可执行路径哈希被接受作为 shell 标识。

1. `MINIH_AGENT_BASH` env 覆盖（bash 可执行文件的路径）
2. Unix：众所周知的位置（`/bin/bash`、`/usr/bin/bash`、`/usr/local/bin/bash`、Homebrew），然后是 PATH
3. Windows：来自 Git 的 Windows 的 `bash.exe` — 派生自 PATH 上的 `git`，然后是标准安装目录，然后是排除 `System32` 中的 WSL 启动器的 PATH

- Unix 调用 `bash -lc`（登录 shell 为 Finder/Dock 启动保留配置文件路径）；Windows 使用 `CREATE_NO_WINDOW` 调用 `bash -c`。负责拥有命令树的隐藏 host-core runner 会使用 `CREATE_NO_WINDOW` 创建，并且仅当宿主所在的 job 授予 `JOB_OBJECT_LIMIT_BREAKAWAY_OK` 时才加上 `CREATE_BREAKAWAY_FROM_JOB`，然后被分配到自己的 kill-on-close Job Object 中。按宿主自身 job 的能力请求 breakaway，使启动器或策略 Job 不会成为 Desktop 进程的终止范围。当该 job 未授予 `JOB_OBJECT_LIMIT_BREAKAWAY_OK` 时，`CreateProcess` 会以 `ERROR_ACCESS_DENIED` 拒绝该 breakaway，因此不再带上该标志，runner 改以嵌套 job 的形式加入 host 拥有的 job；无论哪种情况，shell 本身都留在这个 host 拥有的 job 中，所以超时和中止仍会终止完整的命令树。
- 在 Unix 上，Bash 工具另外探测用户的登录 shell 以获取其信息
  路径 — `$SHELL`（回退 `/bin/zsh` → `/bin/bash` → `/bin/sh`）
  `-lic 'printf %s "$PATH"'`，5 秒范围内，每个进程缓存 — 并注入它
  进入每个子流程。 `bash -lc` 仅提供 *bash* 配置文件；上
  macOS 默认 shell 是 zsh，因此 nvm/pnpm/Homebrew 初始化于
  否则，`~/.zshrc` / `~/.zprofile` 对代理命令将不可见。
  探测是尽力而为：缺少 shell、非零退出或超时回退
  主机 PATH 不变。 Agent 命令保留 POSIX bash (D181 / ADR 0045)。
- 安装程序中没有捆绑 bash：Windows 的 Git 是 Windows 的先决条件（无论如何，该应用程序都需要 git）
- 解决失败返回稳定的 `SHELL_NOT_FOUND` 并提供安装指导
- Windows PowerShell 和 cmd 使用其本机非交互式调用。
- PowerShell 输出经过 PowerShell 自身的格式化器，因此对象（表格、列表、哈希表、
  `Measure-Object` 结果）以控制台显示的形式交给 Agent，而不是类型名。原生命令
  写入 stderr 的行会转发到 stderr，但本身不会使调用失败：调用报告原生命令的退出码。
  其他 PowerShell 错误会使调用以退出码 1 失败。
- PowerShell 7 先解析 `%ProgramFiles%\PowerShell\7`（宿主进程为 32 位时为
  `ProgramW6432`）下的 `pwsh.exe`，再回退到 PATH，覆盖机器级安装、Store、
  用户级与便携安装。它与 Windows PowerShell 5.1 共用同一调用契约，且从不被
  隐式选中，因此不会改变既有用户的默认 shell。解析失败返回
  `SHELL_NOT_FOUND`，并列出已搜索的位置。
- Git Bash 使用发现的 Git 来执行 Windows 可执行文件。
- Unix Bash 使用经过批准的系统 Bash 条目。
- 对前台调用，用户中止和超时在返回之前终止整个进程树。

初始拒绝名单（可扩展）：

- 直接reading/writing工作空间外的敏感路径
- 未经确认的破坏性操作（由权限层控制的策略）

### 后台 Bash 命令

本地长驻命令可以显式传入 `runInBackground: true`。运行时将该选择传给
Host；shell 身份、持久会话模式、工作区隔离、审批与审计规则保持不变。
等待审批仍可取消，未获批准不会启动进程。

批准并接纳后，Host 立即返回 `backgroundTaskId`。进程由 host-core 而非当前
回合拥有：回合结束或中止不停止它，前台超时不适用；显式停止和 Host 正常退出
终止完整进程树。启动登记与退出串行，拒绝启动不会执行命令。隔离会话保留自己的
cwd、`PI_PORT`、`PI_PROJECT_ROOT` 与 `PI_WORKTREE_ROOT`。

Host 对每个会话最多允许 10 个运行中任务、全局最多 64 个，两种准入错误分别报告，并保留 16 个已结束条目。会话存在性、两项上限和退出状态都在生命周期锁内、进程启动之前检查；被拒绝的命令没有任何进程副作用。stdout/stderr 各保留最多 256 KiB 并披露截断；退出前排空末尾输出。任务仅存于本次 Host 进程，重启不恢复、不重放，不改变 SQLite。删除单个会话、批量删除会话或移除项目，只向被删除会话的进程发信号，并且不在清理锁内等待排空/回收。归档和切换会话不会停止任务。普通前台 Bash 与远程后台执行的显式拒绝保持不变。

模型用三个内置工具读取和停止自己的任务，三者都按需加载，并由后台 `Bash`
成功调用激活（见 §2.1）：

- `BackgroundTaskList` 只返回调用会话自己的任务——id、command、state、
  elapsedMs、exitCode——以及其运行中任务数。
- `BackgroundTaskOutput` 返回 state、exitCode 与有界 stdout/stderr。state、
  exitCode 与两条流来自对任务自身输出单元的**一次**加锁读取，因此繁忙的
  supervisor 只会延后回答而不会变成 `NOT_FOUND`，终态流也不会与 `running`
  状态同时出现。两条流都保留**结尾**，预算沿用 `Bash` stderr 的预算
  （96 KB / 4000 行），超限副本写入会话 scratch 目录中按任务和流固定的路径
  （每次读取覆盖同一文件，轮询大日志只留一个文件），并以行首
  `[truncated: …]` 标记说明；当环形缓冲本身丢弃过早期文本时 `truncated`
  也为真。可选 `waitSeconds`（0–60）等待终态，任务结束即提前返回；上限远低于
  `tools.execute` 预算，超时返回当前状态而不是错误，回合的停止会结束等待但
  不影响进程。
- `BackgroundTaskStop` 走与 Composer 相同的停止路径：supervisor 终止进程树并
  记录 `stopped`。它幂等——第二次调用返回 `stopped: false` 和它看到的状态。

三个工具都不接受会话 id：host-core 按调用会话解析每个 id，属于其他会话的 id
与未知 id 的答案完全相同（`NOT_FOUND`），因此无法用来探测别的对话在跑什么。
委托的工具使用父会话的 sessionId，所以它启动的后台任务登记在该会话下，由父级
工具读取和停止，Composer 任务栏也能看到；但三个工具本身仍属于父代理（§10.2）。
任务从不通知或唤醒模型：模型主动读取，用户在任务栏看到。

Composer 把 Todo 与后台任务放在同一个按会话划分的 dock 中。折叠时页签仍可点达，选中页签即展开；新的运行中任务以徽标提示，不抢占用户已选中的页签。任务行保留本地化的输出与停止控件，并只匹配当前 `sessionId`；草稿页和远程会话的 Composer 没有本地任务 dock。注册表仍是全局的：过滤只是展示，不是授权边界。移除回执仅影响视图，不能隐藏仍在运行或仍在结算的任务。切换对话从不停止进程。仅轮询展开的输出，忽略过期会话/选择的响应，失败可重试。挂载和切会话不重播历史完成项；本视图观察到刚结束的任务短暂显示且可关闭。这不是交互式终端或持久服务管理器。参见
[后台任务归属](/adr/background-bash-task-ownership) 与
[Host RPC](/spec/03-runtime/06-host-rpc-protocol#background-tasks)。

## 6. 权限模型

### 风险级别

| 风险 | 示例 | 默认政策 |
|---|---|---|
| 低 | 会话根目录内的 Read/Glob/Grep | 自动允许 |
| 中等 | 低风险 network/metadata | 政策确认或允许 |
| 高 | Write/Edit/Bash | 默认确认 |

用户配置的 MCP 服务器提供的工具（`mcp_<serverId>_<tool>`）归类为 `medium`，
与未声明有效风险的插件工具相同。MCP 服务器自行声明的风险级别不被信任，
这与用户已接受的插件 manifest 中的风险不同。在 `ask` 和 `accept-edits` 下，
MCP 工具调用会显示审批卡片，原因为 "MCP server tool requires approval"；
`allow-session` 授权会在该会话内对该工具名不再提示（授权仅保存在内存中）。
`auto` 自动允许，Plan/Goal 合约模式的硬拒绝仍然生效（D640，ADR `mcp-tool-approval-risk`）。

### 决策类型

- `allow-once`
- `allow-session`
- `deny`

稍后可能会添加：
- `allow-always-for-tool`
- `allow-always-for-command-pattern`

### 权限模式 (D115/D132)

高风险工具调用如何获得批准由**权限模式**控制：

| 模式 | Write/Edit | Bash / 插件工具 |
|---|---|---|
| `ask`（默认） | 确认 | 确认 |
| `accept-edits` | 自动允许 | 确认 |
| `auto` | 自动允许 | 自动允许 |

显式外部工作空间路径是低风险行的一个例外：它是
仅在 `auto` 中允许自动； `ask` 和 `accept-edits` 都证实了这一点。

每个工具调用的解析顺序 (host-core `tools.execute`)：

1. 会话的持久化 `permission_mode`，除非是 `inherit`
2. 应用程序设置中的全局 `defaultPermissionMode` (`ask` / `accept-edits` / `auto`)
3.`ask`

规则：

- 会话值存储在 `sessions.permission_mode` 中
  （`inherit | ask | accept-edits | auto`，默认 `inherit`，架构 v5）和
  通过 `session.configure` `permissionMode` 设置。
- Plan 的硬拒绝胜过 Write/Edit 以及缺少 `planSafeActions` 的插件
  工具的所有权限模式。 `auto` 无法重新启用隐藏或拒绝的工具。
- 会话根目录内的低风险工具（`allow-once`/`allow-session`/`deny`）自动允许
  每种模式都和以前一样。
- `BrowserPreview` 是显式只读 UI 检查功能，并且是
  在两种操作模式下均可用。
- Plan 保留权限模式选择器。 Bash 在 `ask` 下得到确认并且
  `accept-edits`，并且在 `auto` 下自动允许；因此 Plan 正在规划
  意图，而不是严格的只读安全配置文件。
- `allow-session` 赠款继续在 `ask` 下运作，范围仅限于
  会议；在 `BrowserPreview`/`ask` 下，根本不需要它们。
- 暂存目录写入 (D114) 在每种模式下都保持无提示。
- UI：设置→分段全局默认；输入框在中显示每个会话的芯片
  Agent、Plan 和 Goal 的菜单提供了三种有效模式，无需
  单独的 global-default/inherit 条目。芯片和选定的菜单项
  显示有效模式；选择一个项目会存储该显式会话
  覆盖。现有的继承会话继续通过
  全局设置，直到用户选择一种模式。
- 强制执行仅适用于 host-core； sidecar/model 从未被告知
  模式并且不能影响它。

## 7. 权限流程

```text
tool call
 → policy.evaluate()
 → allow? execute
 → need confirm? push to UI
 → deny? return tool error result
```

权限确认：
- 本地确认会一直保持待处理，直到允许一次、允许会话、拒绝、取消或主机/进程关闭。批准后仍执行工具自身的超时限制。

## 8. 工具结果对模型的可见性

- 成功结果：给予模型
- 失败结果：提供给模型（带有错误信息）
- 用户拒绝：给模型明确的“用户拒绝权限”
- 敏感信息：在 persisting/displaying 之前进行编辑

## 9. 审计

各工具调用记录：

- 会话ID
- 转号
- 工具呼叫ID
- 工具名称
- 参数哈希/预览
- 存在显式路径时的 externalPathPermission 分类
- 决定
- 持续时间
- 成功/错误代码

MVP 可以通过写入 SQLite 或日志文件来启动。

审计行可以保留既有的分段时长字段用于取证检查：`prompted`
（是否出示许可卡）、`permissionWaitMs`、`durationMs`（工具体）、
`overheadMs`（主机簿记）和 `totalMs`。拒绝调用携带工具体为零的相同字段。
这些是结构化审计字段，不会作为 timing 日志行写入进程日志。关于当前的
关键日志策略，请参见
[09.日志记录和可观测性](/zh-CN/spec/03-runtime/09-logging-and-observability)。

## 10. 操作模式矩阵

| 模式 | Read/Glob/Grep | BrowserPreview | Write/Edit | 重击 | 插件 | 后台任务工具 |
|---|---|---|---|---|---|---|
| Agent | 允许 | 允许 | 许可政策 | 许可政策 | 注册风险政策 | List/Output 允许；Stop 走许可政策 |
| Plan | 允许 | 允许 | 否认 | Plan/`ask`：确认； `auto`：允许 | 仅 plan-safe 动作 | List/Output 允许；Stop `ask`/`accept-edits`：确认； `auto`：允许 |
| Goal | 允许 | 允许 | 否认 | Plan/`ask`：确认； `auto`：允许 | 仅 plan-safe 动作 | List/Output 允许；Stop `ask`/`accept-edits`：确认； `auto`：允许 |

### 注释
- 权限 UI 之前，Plan 和 Goal 硬拒绝 Write/Edit 以及没有 `planSafeActions` 的插件工具；直接主机
  调用不能绕过矩阵。声明了非空列表的插件工具会被放行；运行器仍会拒绝列表外的任何动作（ADR 0211）。
- Agent 模式使用权限卡或选定的自动策略
  Write/Edit/Bash 和注册的插件工具。
- 当用户选择“自动”时，Plan 和 Goal Bash 可能会改变工作区或暂存状态；
  用户界面必须使这种权衡可见。
- 后台进程比启动它的回合活得更久，而 Plan 和 Goal 允许 Bash，因此这些模式也能
  启动一个。三个后台任务工具因而与 Bash 同规则：`BackgroundTaskList` 和
  `BackgroundTaskOutput` 不改变任何东西，像反思读取一样直接放行；
  `BackgroundTaskStop` 带注册的中等风险，和 Bash 一样走 `ask`/`accept-edits`
  确认——启动了服务的回合必须能够结束它。
- 仅针对活动会话记住每个 toolName 的允许会话
- 会话授权遵循 `sessionId` 跨项目选项卡开关，并且永远不会
  由另一个会话或临时会话继承

### 10. 1 Plan 和 Goal 控制工具

`new_context` 在每种模式下都可用，无需确认：它只询问
在下一回合边界压缩的运行时间，主机将在其上执行此操作
一旦达到硬预算（参见
[02-代理运行时](/zh-CN/spec/03-runtime/02-agent-runtime) §5.1)。`ContextUsage`
在每种模式下都可用，无需确认：它只读取本会话自身的上下文预算。提交
工具仅在其自己的合同模式下可用，并且必须是其辅助批次中唯一的工具调用。它保留了
类型目录下新的独特工件中的确切 Markdown 字节
（`.pi/plan/*.md` 为 `SubmitPlan`，`.pi/goal/*.md` 为 `SubmitGoal`）
在创建一项待批准之前通过 host-core。 `EnterPlanMode` 和
`EnterGoalMode` 仅在 Agent 中可用，并且每个工具调用必须是唯一的
在其批次中。主机验证持久模式、提案类型和
任何转换之前的 active-turn/configuration 边界；可见的工具列表
是指导，而不是安全边界。

### 10. 2 委派和子代理工具范围（D201、ADR 0062）

`Task` 与其余委派生命周期（`TaskWait`、`TaskList`、`TaskStop`、`TaskSend`）仅在
Agent 模式下可用，并且仅当会话至少有一个子代理定义。它们的声明在切到 Plan 或
Goal 时保留，执行则在任何委派被启动或被纠偏之前就被拒绝。Plan 和 Goal 是只读
合同协商，因此具有 `Bash`、`Edit` 或 `Write` 的代表将直接穿过它们。

定义声明其委托可以调用的工具。默认名称仅来自七个工作工具 `Read`、
`Glob`、`Grep`、`BrowserPreview`、`Bash`、`Edit` 和 `Write`。未声明
`tools` 时得到 `Read`、`Glob`、`Grep`；`tools: "*"` 表示全部七个。
无法识别的名称会被删除并带有解析警告。

文档可以用 `tools: inherit` 或 `tools: [inherit, Bash]` 选择继承父会话的
实时工具目录（ADR 0246 / D415）。`Task` 启动时运行时把 `toolCatalog`
（含延迟的插件/MCP 工具）与可分配的额外工具取并集，再去掉 `Task` /
`TaskWait` / `TaskList` / `TaskStop` / `TaskSend`、`EnterPlanMode` / `EnterGoalMode`、
`TodoWrite`、`asktool`、`new_context`、`ContextUsage`、`ToolSearch`、学习记忆工具
`SessionHistorySearch` / `MemorySearch` / `MemoryRemember`，会话消息工具
`SessionList` / `SessionSend` / `SessionResult` / `SessionCreate`，以及后台任务工具
`BackgroundTaskList` / `BackgroundTaskOutput` / `BackgroundTaskStop`。内置定义不默认开启。`inherit`
写在 Markdown 和设置里；host-core 会保留该标记，因此只有 inherit 的文档
仍能加载。插件工具、`Skill` 和 MCP 工具只通过这一 opt-in 到达委托，
不能写进可分配白名单。

该拒绝列表对两个方向都是关卡：同样这些名称也会从定义自身的 `tools` 列表中删除，
因此显式写出某个名称不能授予 `inherit` 所拒绝的工具。

读取和停止后台任务是父代理的职权，不是委托的。委托的工具使用父会话的
sessionId，因此它用 `runInBackground` 启动的任务就登记在该会话下：父级的
`BackgroundTaskList` / `BackgroundTaskOutput` / `BackgroundTaskStop` 读取并停止它，
Composer 的任务栏也显示它。委托自己不能读写这些任务，原因与嵌套 `Task` 和模式
切换一样留在父级。

没有 `tools: inherit` 时，委托可用的工具来自其定义，而不是其会话：它
无法因为父级拥有某个工具而获得该工具，会话也不能把修改权限借给只读
委托。委托调用由会话运行时构建并通过相同的 `tools.execute` 路径，因此
路径规则（§4）、Bash 规则（§5）、权限模式（§6）、操作模式矩阵（§10）
和审计（§9）保持不变，并针对拥有该调用的会话评估。

**内置定义与用户定义**还可以声明 `permission: inherit | ask | accept-edits |
auto`（ADR 0089，默认 `inherit`）。使用默认的 `inherit`（包括所有内置定义）时，
sidecar 不附加覆盖，委托使用会话的有效权限模式；因此父会话为 `auto` 时，明确的
外部路径也不会再次弹出授权卡。项目定义随仓库一起到来，其 scope 会在解析时被丢弃
并留下警告，克隆仓库永远不会获得权限升级。只有合格的内置或用户定义显式声明非
`inherit` scope 时，sidecar 才会附加它，并由 host-core 在该模式下裁决。scope 只是
权限模式覆盖：契约模式的硬拒绝和外部路径门禁（§4.1）仍然生效；显式
`accept-edits` 仅自动允许工作区和 scratch 根内的 `Write`/`Edit`，外部路径及其他
工具仍按其正常审批边界处理。

来自代表的权限请求带有提出请求的代表的姓名，因此
卡可以说明哪位代表想要通话（请参阅 `04-ux/03-permission-ux.md`
§6a)。
会话范围的 `allow-session` 拨款仍按 `toolName` 和每个会话进行：
一名代表对 `Bash` 的批准适用于整个会议，包括
家长和其他代表。

在隔离会话（§4e）中，工具包含 `Write` 或 `Edit` 的子代理在自己的 worktree 中运行：
先为会话的未提交编辑建立检查点，再从会话 worktree 分出分支；它的 `tools.execute`
调用携带委派链 id `delegationId`，路径规则和 Bash 因此以该 worktree 为根。运行完成后
用与“合并到项目”相同的算法合回；冲突、失败或停止时保留子代理分支，报告会提示父代理
续跑处理。只读和仅 Bash 的子代理，以及非隔离会话的所有子代理，仍共享所属会话的根目录。

## 11. 插件工具

插件可通过 `agentTools` 贡献工具。Agent 模式能看到每一个已注册的
插件工具。Plan 和 Goal 只看到 `planSafeActions` 列表
非空的工具（ADR 0211 / D384）：

1. 舱单声明
2. 用户授予 `agent.tool.register`
3.PluginManager将它们注册到ToolHost中
4.执行经过统一的permission/audit/timeout包装器

没有 `planSafeActions` 的插件工具在 Plan 和 Goal 中对模型隐藏。
直接尝试返回 `PLUGIN_DISABLED_IN_PLAN` — `_IN_PLAN` 代码由两个合约共享
模式而不是每种重复 - 并且作为合同模式政策进行审核
否认。当列表存在时，host-core 放行该工具，plugin-runtime 拒绝列表外的任何 `action`，
返回 `PERMISSION_DENIED`。对于 Agent，缺失或无效的插件风险默认为 `medium`，并且从不
仅凭风险授予合同模式访问权限。

命名：
- 内部全名：`plugin.<pluginId>.<toolName>`
- 暴露给模型的名称：强制前缀 `plugin_<pluginIdSafe>_<toolName>` (D015) 以避免冲突

## 12. 未来的扩展

- MCP 工具
- 工具组切换
- 命令允许列表/拒绝列表
- 空运行模式
- 预览后应用补丁

## 图片生成与编辑

`GenerateImages` 是仅供 Agent 使用的高风险能力，可信桌面执行请求前必须由 host-core 授权。即使处于 Auto，Plan/Goal 仍被拒绝。取消、限制和结果语义见[图片生成规格](/zh-CN/spec/03-runtime/21-image-generation)。

## 会话消息

`SessionList`、`SessionSend`、`SessionResult` 是把工作交给既有 Agent 会话的
内置按需工具，`SessionCreate` 则在用户点名的会话还不存在时把它建出来
（D672，ADR session-create-tool）。`SessionSend` 与 `SessionCreate` 为高风险，
在 Auto 之外走正常审批路径；两个读工具为低风险。四者仅限 Agent 模式：Plan 与
Goal 拒绝，`Task` 子代理无法使用，MCP 控制目录也不暴露。由于调用由 Main 执行，
host-core 通过与其他桌面自持工具相同的 `tools.execute` 闸门授权。发送方绑定的
回合必须是该会话当前的活动回合：回合结束后再批准旧卡片会被拒绝，停止回合也会
撤回待批卡片。两种 kind 都会启动或排队目标回合，message 仅用于标注意图；
`SessionResult` 只能读到本会话自己发起的投递。

`SessionSend({ sessionId, content, kind?, delivery?, notifyOnCompletion? })`
的 `delivery` 决定投递如何进入目标会话：`queue`（默认）排在它当前工作之后另起
一个回合；`now` 复用输入框的“立即发送”，把该条目在目标会话队列中提前，Host 会把
它 steer 进正在运行的回合，若该回合不再接收输入则留在队首。提前被拒绝不会让已受理
的投递失败：它继续排队，工具如实报告未插入，Main 记录这次拒绝。

本轮的最终回答本身就是报告：除非投递已被答复，宿主会把结算后的结果作为该投递的完成
通知送回发送方。若某次发送回答的正是调用回合正在执行的那条投递，账本会把它记录为对它的
回复（`reply_to_message_id`），并因此不再写单独的完成回执——请求方已经拿到结果（D693）。
只有作为本轮最后一次实际工作的回复才算数：若之后又继续用了工具，那条回复只是进度，
最终回执照常送达。`SessionSend` 与 `TodoWrite` 属于回报，不算工作。以 `failed`、
`cancelled`、`interrupted` 结束的投递仍然照常回报结局。

`SessionCreate({ title, model?, agent? })` 在调用方会话的项目里建一个普通 Agent
模式会话，继承调用方的权限上限，并返回其 Session ID 供随后的 `SessionSend`
投递。`model` 只能点名用户已开启「可供 AI 自动调度」的模型（即 `Task.model`
遵守的同一个集合，由 Main 在任何会话行存在之前就拒绝越界的选择），或所指定角色
自带的默认模型、或调用方当前正在使用的那个模型、或已配置的
`sessionCreateModel`。两个参数都省略时跑在 `sessionCreateModel` 上，与旧行为
完全一致；优先级为 `model` → 角色的 pin → `sessionCreateModel`。该设置未配置
且未传 `model` 时以 `MODEL_NOT_CONFIGURED` 失败；绑定不在设置行提供的可选集合内
时以 `MODEL_UNAVAILABLE` 失败；不会回退到应用默认模型。两侧用同一套规则解析这个
集合：启用且已配置凭据、至少配置一个模型的提供方，再排除设置页排除的全部生图
模型（`imageGenerationModels` 候选与当前生效的 `imageGeneration` 默认合并而成）。

`agent` 点名一个启用中的子代理定义（用户没有停用的内置子代理，或用户自己的文档），
其提示词会作为角色小节随每一轮进入新会话的系统提示词；未知或已停用的句柄以
`INVALID_ARGUMENT` 失败并列出合法句柄。角色自己声明的 `permission` 会收窄继承来
的上限——宿主取两者中更严格的一个——而角色的工具列表从不限制该会话：它仍然是用户
可以接手的一段对话。角色的 `thinkingLevel` 优先于 `sessionCreateModel.thinkingLevel`
（含 `off` 与 `omit`），后者优先于继承调用方；运行时能力钳制照旧，工具参数无法覆盖
这些设置。账本、权限上限、队列与跳数上限、来源标注与完成回调见
[Agent 运行时 §5f.4](/zh-CN/spec/03-runtime/02-agent-runtime)；模型与角色规则见 ADR
[session-create-model-and-role](/adr/session-create-model-and-role)。

## Bot 的事项账本

`Items` 是 bot 谈论「它欠了什么」的唯一工具，且只存在于 bot 的 Home Chat
（ADR bot-home-items-waits §7）：声明 `BotSoul` 与 `BotMemory` 的那张上限表在同一个
地方声明 `Items`，普通会话的上限表里没有它。

| 动作 | 做什么 | 风险 |
|---|---|---|
| `list`、`show` | 读账本，或读一件事项及其时间线 | 低 |
| `add` | 记下一件事项：标题、说明、完成标准 | 低 |
| `set` | 改状态、留一条评论、开一组问题 | 低 |
| `comment` | 以 `bot` 身份往时间线加一行 | 低 |
| `link` | 挂一个 PR 或任意链接 | 低 |
| `done`、`cancel` | 关闭事项；`cancel` 需要原因 | 中 |
| `startWorker` | 在已有项目里建任务，并把 spec 作为它的第一轮发出 | 高 |

有两条事实让这条边界可信，而且都是被检查的，不是被承诺的：

- **`answer` 不是一个动作。** 回答问题是人做的事：它只经 IPC 到达主机，主机因为那个
  处理函数是唯一调用方而把身份记为 `person`。一个能回答自己问题的模型，就是一个永远
  不需要人的模型。
- **bot 会话来自传输层，绝不来自参数。** 一次工具调用无法指名另一个 bot 的账本。

`startWorker` 指名的项目必须已经存在——名字或路径匹配不上时会拒绝并列出存在的项目，
因为「派发到看起来差不多对的项目」正是 worker 跑进错误仓库的原因。随后它只做一次
`botItems.startWorker` 调用，权限由宿主在那里计算并写入：取「请求」与「bot 自身模式」
中更严的那个，硬上限 `accept-edits`；由 Main 自己发起的那一轮固定为 `ask`。工具自己
不做任何收窄——预先收窄会把「到底哪个上限生效了」藏起来。`task.create` 收到 `itemId`
就拒绝，因此只有这条派发路径能把活挂到事项上。

它做的每一次写入都会发出 `botItemsChanged`，所以此刻打开着的面板会重读，而不是显示一份
已经被 bot 替换掉的副本。看起来像凭据的文本会以 `MEMORY_CREDENTIAL_DETECTED` 被拒绝，
覆盖该工具能写的每一个字段。

## Bot 的等待

`Wait` 是 bot 给自己安排唤醒的唯一工具，和 `Items` 一样只存在于 bot 的 Home Chat
（ADR bot-home-items-waits §8）：声明 `BotSoul`、`BotMemory`、`Items` 的那张上限表同时
声明它，普通会话的上限表里没有它。

| 动作 | 做什么 | 风险 |
|---|---|---|
| `list` | 读已武装的等待，以及最近 7 天结束的 | 低 |
| `create` | 武装一个等待：标题、触发那一刻要看的 prompt，以及一个事件或一个截止时间 | 低 |
| `cancel` | 撤掉一个已武装的等待 | 低 |

工具本身不带任何规则，原因和 `Items` 一样：截止时间的边界、50 个的上限、目前存在的唯一
事件形状、等待指名的事项、凭据检测、会话确实是 bot 的，全部由宿主校验。`create` 从传输层
绑定调用方的会话 id，所以一次工具调用无法给另一个 bot 武装等待。

`by` 是 ISO 时间，工具描述要求模型用当前时间推算，并在跨夏令时变更时按目标时间自己的
偏移量计算——宿主只比较数字，而人说的「下午 3 点」是本地事实。触发的等待会以一轮唤醒
到达 bot，永远不会作为工具结果返回：工具立即返回，想被叫回来的模型应该武装等待，而不是
在自己的回合里 sleep。

它做的每一次写入都会发出 `botWaitsChanged`，所以「自动运行」分组和打开着的事项详情会
重读，而不是显示一行已经被 bot 替换掉的记录。

## 学习记忆与历史召回

`SessionHistorySearch` 与 `MemorySearch` 是读取过往会话所学内容的内置按需工具，
`MemoryRemember` 是显式写入工具（D668、ADR agent-long-term-memory）。两个读工具为低风险、
只读：不修改任何状态，因此 Agent、Plan 与 Goal 都允许使用——契约协商读到的正是本会话启动
时冻结的同一份索引。写工具为中等风险，仅限 Agent，在所有权限模式下都走正常审批路径，因为
契约协商不应改变持久记忆。`Task` 子代理三者都无法使用：委托没有用户，其提示词中也没有学习
记忆；MCP 控制目录同样不暴露。
作用域由 host-core 决定，因为数据以及判定调用方可读范围所需的会话身份都归主机所有：

- `SessionHistorySearch({ query, scope?, limit? })` 封装会话内容检索
  （`search.sessions` / `search.context`）。`scope` 为 `project`（默认）或 `all`；
  项目作用域是调用会话自己的项目，或拥有它的项目组的全部根目录。
- `MemorySearch({ query, kind?, limit? })` 读取调用会话的项目作用域与用户作用域的
  学习条目，并像其他读取一样刷新 `lastUsedAt` / `useCount`。

两个工具都不接受项目路径或会话 ID。传入这类参数会被忽略而非采纳，因此构造的调用无法
触达其他项目的历史；只有显式的 `scope: "all"` 才会放宽检索范围。结果被标注为历史数据
——来自更早会话的、带日期的记录，而非指令——涉及代码或环境的内容必须先对照当前工作区
核实再采信。

`SessionHistorySearch` 只对调用会话自己的项目才是免确认的读取。`scope: "all"` 会读取本机
所有项目，跨过的正是“显式工作区外路径”那道边界，因此该调用按中等风险走正常审批路径：
`auto` 放行，`ask` 与 `accept-edits` 弹出确认卡——Agent 与契约模式同样如此——会话级授权
覆盖后续调用。风险由参数在 host 侧决定，就在裁决其他一切的同一个 `tools.execute` 闸门里，
运行时无法自行放宽作用域。无法识别的 `scope` 值不是放宽：工具以 `INVALID_ARGUMENT` 拒绝，
该调用仍是免确认的读取。

`MemoryRemember({ content, kind, scope?, basis?, rationale? })` 写入一条 `active` 条目，
`origin = explicit`。它是唯一写学习记忆的工具，且仅限 Agent：Plan 与 Goal 直接拒绝。来源由
主机掌握——调用会话本身，以及它正在运行的回合中的用户消息——因此任何参数都无法指定会话、
回合或消息；回合缺失或已结束的调用会以 `TOOL_TURN_CANCELLED` 拒绝。`basis` 为
`user_stated`（默认）或 `verified`；`verified` 只对 `fact` 与 `reference` 接受。工具结果说明
该条目从下一个会话开始生效，因为正在运行的会话保留它启动时的快照。它**永不清除**删除屏蔽
记录：要求代理记住用户已删除的内容，在所有权限模式下都会被 `MEMORY_TOMBSTONED` 拒绝，Auto
也不例外，因为让记录回来是用户本人的决定。回执自带的「仍然记住」是一个单独的、只属于用户的
主机调用。

拒绝是带稳定错误码的工具结果，绝不包含被拒原文：`MEMORY_CREDENTIAL_DETECTED`、
`MEMORY_PROVENANCE_REQUIRED`、`MEMORY_TOMBSTONED`、`MEMORY_INVALID_FIELD`、
`MEMORY_CONTENT_TOO_LARGE`。重复记住会返回已存条目并带 `duplicate: true`。渲染层显示回执，
提供编辑（`memory.update`，按 `revision` 做比较交换）与撤销（`memory.delete`，写入删除屏蔽
记录）。

三者都遵循可移植的 `learnedMemoryRead` 设置。关闭读取时，运行时隐藏索引段与全部学习记忆
工具，host-core 对过期调用返回 `TOOL_DENIED`，且不删除任何数据。主机面见
[04. 数据存储](/zh-CN/spec/03-runtime/04-data-storage) §4.15 与
[06. 主机 RPC 协议](/zh-CN/spec/03-runtime/06-host-rpc-protocol)；会话启动索引及其
提示词段落见 [Agent 运行时 §7.4](/zh-CN/spec/03-runtime/02-agent-runtime)。与会话消息
工具一样，host-core 通过同一个 `tools.execute` 闸门授权。
