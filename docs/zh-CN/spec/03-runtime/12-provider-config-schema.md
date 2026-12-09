# 12. 提供商配置架构

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/12-provider-config-schema) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


## 1. 存储位置

由 Rust 主机 DB/settings 存储拥有。

表（[04-data-storage](/zh-CN/spec/03-runtime/04-data-storage) §4.3–4.4、§4.11 中的规范 DDL）：

- `providers`
- `models`（单个目录表；`source: bundled | discovered | user` 替换旧的 `provider_models` / `model_catalog_cache` 拆分）
- `secrets_meta`（无原始秘密值）
- 最近模型的 MRU 位于 `kv(ns='cache')` 中，而不是表中

## 2. 提供商记录 JSON 架构（逻辑）

```json
{
  "$id": "minih-agent-desktop.provider.v1",
  "type": "object",
  "required": ["id", "name", "vendorKey", "type", "protocol", "enabled", "authKind"],
  "properties": {
    "id": { "type": "string", "minLength": 1 },
    "name": { "type": "string", "minLength": 1 },
    "vendorKey": { "type": "string", "minLength": 1 },
    "type": { "enum": ["native", "openai_compatible", "custom"] },
    "protocol": {
      "enum": ["openai", "anthropic", "google", "openai_compatible", "bedrock", "custom_http"]
    },
    "enabled": { "type": "boolean" },
    "baseUrl": { "type": "string" },
    "authKind": {
      "enum": [
        "api_key",
        "api_key_and_base_url",
        "bearer",
        "azure_api_key",
        "aws_sdk_default",
        "custom_headers",
        "oauth",
        "none"
      ]
    },
    "secretRef": { "type": "string" },
    "headers": {
      "type": "object",
      "additionalProperties": { "type": "string" },
      "maxProperties": 32
    },
    "userAgent": { "type": "string", "maxLength": 256, "description": "legacy; migrates into headers.User-Agent" },
    "apiStyle": {
      "enum": [
        "chat_completions",
        "responses",
        "anthropic_messages",
        "google_generative_ai",
        "openai_codex_responses",
        "pi_messages",
        "auto"
      ]
    },
    "compatibility": {
      "type": "object",
      "properties": {
        "supportsTools": { "type": "boolean" },
        "supportsVision": { "type": "boolean" },
        "supportsStreaming": { "type": "boolean" },
        "supportsReasoning": { "type": "boolean" },
        "supportedThinkingLevels": {
          "type": "array",
          "items": {
            "enum": ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
          },
          "uniqueItems": true
        }
      }
    },
    "defaultModelId": { "type": "string" },
    "models": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["id"],
        "properties": {
          "id": { "type": "string", "minLength": 1 },
          "alias": { "type": "string", "maxLength": 60 },
          "contextWindow": { "type": "integer", "minimum": 0 },
          "contextWindowSource": { "enum": ["catalog", "user", "gateway"] },
          "maxTokens": { "type": "integer", "minimum": 0 },
          "maxTokensSource": { "enum": ["catalog", "user", "gateway"] },
          "supportsReasoningEffort": { "type": ["boolean", "null"] },
          "thinkingLevels": {
            "type": "array",
            "items": { "enum": ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
            "uniqueItems": true
          },
          "defaultThinkingLevel": {
            "type": ["string", "null"],
            "enum": ["off", "minimal", "low", "medium", "high", "xhigh", "max", "omit", null]
          },
          "supportsImages": { "type": ["boolean", "null"] },
          "supportsDocuments": { "type": ["boolean", "null"] },
          "availableForSubagents": { "type": "boolean", "default": false },
          "profileSources": {
            "type": "object",
            "description": "Minih Router 绑定的逐字段来源：gateway 表示仍跟随网关模型档案，user 表示用户自己的答案。没有标记的旧记录不写该键。",
            "propertyNames": {
              "enum": [
                "alias", "contextWindow", "maxTokens", "thinkingLevels",
                "defaultThinkingLevel", "thinkingProtocol", "apiStyle",
                "supportsImages", "supportsDocuments", "nativeWebSearch",
                "systemPrompt", "kind", "imageGeneration"
              ]
            },
            "additionalProperties": { "enum": ["gateway", "user"] }
          }
        }
      }
    },
    "ownerPluginId": { "type": ["string", "null"] },
    "createdAt": { "type": "string" },
    "updatedAt": { "type": "string" }
  }
}
```

插件通过 `contributes.providers` 声明的行带有 `ownerPluginId`（其行 id 为
`plugin:<pluginId>:<declaredId>`），对模型解析、发现、连接测试和会话绑定而言
它是一行普通 provider。用户路径对它只读：`providers.update` 与
`providers.delete` 会以 `PROVIDER_OWNED_BY_PLUGIN` 错误拒绝。该声明在每次插件
加载时从插件 manifest 重新读取，并对自己拥有的字段具有权威性，而已存储的
`headers`、OAuth 账户标签以及用户填入的凭据都会保留。停用插件保留该行并将其
关闭；卸载插件或移除该声明会删除该行及其两个凭据引用（ADR 0259，
`07-plugins/02-plugin-manifest-schema.md` §5.4）。

`models[].alias` 是可选展示标签（ADR 0192）。`models[].id` 仍是发给提供商的
身份，别名从不用于提供商或模型解析。host-core 会修剪别名、丢弃空白值，
并在超过 60 个 Unicode 字符时以 `MODEL_ALIAS_TOO_LONG` 拒绝。

`models[].contextWindow` 与 `models[].maxTokens` 在线为可选。缺失的键、或显式的 `0`，
都不是按模型的选择：host 把它读作 0 并补上通用默认值（128,000 / 8,192）——这与上面
legacy 绑定被物化时用的是同一个值，也与未声明限额的插件 manifest 已经产生的值相同。
存储数组与 manifest 由此对“没有限额的模型”取得一致（D610）。

存储的 `models` 数组逐条解码。不再符合 schema 的条目会被跳过，并在宿主日志里带上
提供商 id、条目下标与原因上报，而不是丢弃整个数组。读取仍可用，但会标记为降级：非法
JSON、根节点非对象、`models` 非数组，或任一条目不可读，都会被上报。缺失的 `models`
键和空数组仍是合法的 legacy 状态；所有条目都不可读的数组仍回退到 legacy 绑定并上报。
为防止设置页的部分视图覆盖并丢失存储数据，当存储值降级时，`providers.update` 会以
`MODEL_BINDINGS_DEGRADED` 拒绝显式替换模型数组；不涉及模型数组的提供商字段仍可更新。

`models[].contextWindowSource` 与 `models[].maxTokensSource` 分别记录各自限额的来源。
`catalog` 表示 models.dev 快照，之后对应目录字段的修正可以替换它（查询未命中而回退到
通用形状不算修正）；`user` 表示用户在设置中输入的值，永不被目录覆盖；`gateway` 表示
Minih Router 网关模型档案为自己的路由解析出的值，models.dev 的修正与未固定的编辑都
不会替换它。修改上下文窗口不会改变最大输出 token 的来源。三个字段都是可选的，旧配置
仍可读，旧客户端会忽略它们。host-core 只保留 `catalog` / `user` / `gateway`，丢弃其他值。
没有来源标记的旧记录会保留已存限额，包括通用的 128,000 / 8,192，因为旧值无法表明它是
通用种子还是用户显式选择。解析规则见
[13-model-catalog-and-selection](13-model-catalog-and-selection.md) §9.1。

`models[].profileSources` 逐字段记录一条绑定究竟仍跟随网关模型档案（`gateway`）还是
带着用户自己的答案（`user`）。它只出现在 `minih-router` 行维护的绑定上；两个限额继续用
自己的 `contextWindowSource` / `maxTokensSource` 标记，不在这里重复出现，`imageGeneration`
则对应生图模型指定——那份名单存在 `settings.imageGenerationModels` 里，而不是绑定上。
该属性可选且纯新增：没有它的旧记录按历史规则读取（`user` 限额、非空别名与非空
`systemPrompt` 属于用户，其余跟随网关），不认识它的客户端原样存回即可。host-core 只保留
已知字段名与两个取值，其余丢弃，读取方永远不会遇到第三种状态。合并规则见
[§ 网关模型档案](#网关模型档案)。

`models[].supportsReasoningEffort` 可选且为三态：缺省或 `null` 保持端点/模型自动兼容性判断；
`true` 显式允许 Chat Completions 的 `reasoning_effort` 参数；`false` 省略该参数。显式绑定
在推断出的兼容性之后生效，且只作用于生效的 Chat Completions adapter（含其别名），不影响
Responses 或 Anthropic。它与模型的思考等级能力相互独立。规范化、复制、持久化和配置同步
都必须保留 `false` 与 `null`。缺少该字段的既有记录仍可读取，无需 SQL schema 变更。较旧的
严格导入器可能拒绝包含该新增字段的导出；不要静默丢弃它。

自定义端点由生效密钥推导认证：新建行留空或只含空白时保存 `authKind: "none"`；提供修剪后的
密钥则选择 API-key 认证。编辑时留空保留已存密钥。清除已存密钥只在保存前暂存删除，并立即
把该密钥从发现流程中排除；取消不改动任何内容；替代密钥优先于暂存删除。保存失败保留可操作
的错误。命名预设（含 Minih Router）保留各自的认证、地址与协议规则。见
[模型选择](13-model-catalog-and-selection.md)。

`supportsImages` 与 `supportsDocuments` 缺省或为 `null` 时跟随已发布能力，直到用户
主动更改复选框。用户一旦选择，显式布尔值就会固定保存；即使当前值与目录相同，之后的
目录修正也不会撤销用户选择。

`compatibility.supportsReasoning` 和
`compatibility.supportedThinkingLevels` 对于存储的记录保持可读状态
旧客户端兼容性，但 Electron main 在运行时忽略它们
模型分辨率。公共提供商形状是从精确的 pi-ai 中丰富的
代替模型记录。未知的自由形式模型暴露了 `supportsReasoning=false`
和 `supportedThinkingLevels=["off"]`。原始秘密和内部兼容性
JSON 保持隐藏状态。
手输的自定义模型 id 会在写入绑定前先与该快照匹配（`providers.lookupModel`，§9）：
即使该 id 不在任何已发现的列表中，已发布的记录也会提供绑定的上下文窗口、最大输出
token 与思考等级；未发布的 id 仍沿用通用种子值。

`authKind: "oauth"` 标记厂商账户行（ADR 0095、D237）：其凭据是保存在
`secret:provider:<id>:oauth` 下的 OAuth 授权，而不是粘贴的密钥，因此该行
不为它保存 `secretRef`，并以空密钥启动。两种账户专用 apiStyle 是厂商账户专用的
线路 API —— `openai_codex_responses`（Codex 会话封装）与 `pi_messages`
（radius 网关）—— 自定义提供商对话框不提供它们，因为二者都无法配合手输的
base URL 与粘贴的密钥工作。新建自定义服务只提供 Chat Completions、Responses、Anthropic
Messages 和 Google Generative AI；OpenCode Go 仍通过具名服务配置。
历史非 OAuth 行若保存了上述账户专用格式，编辑时会显示禁选的当前格式和
说明，并允许原样保存。仅打开编辑器不会根据匹配的端点预设修改协议、名称
或 URL；选择其他格式才是明确变更。复制此类行时保留草稿中的原格式供
确认，但在主动选择支持的格式前禁止保存和模型发现，并显示原因。
不迁移已有认证类型或凭据。厂商行的样式不由厂商固定：GitHub Copilot 同时
提供 Anthropic、Chat Completions 与 Responses 模型，因此样式跟随所选模型，
并在每次切换模型时重写。`config_json.oauth.accountLabel` 保存已登录账户的
非敏感展示标签。

### 将提供商配置复制为独立草稿

模型配置页在普通非 OAuth 提供商行提供**复制**操作，通常打开新的自定义
服务草稿。草稿中的 API 格式可以修改，便于为同一站点的其他协议复用地址
和模型绑定。OpenCode Go 是例外：副本保留命名服务与固定的 `opencode_go`
格式；先切换为自定义服务，才能选择普通 API 格式。OAuth 账户行不提供此操作。

草稿按明确的字段白名单构建：来源名称、`baseUrl`、`apiStyle` 以及 `models`
中已声明的绑定字段。模型对象及嵌套的 `thinkingLevels` 数组独立复制，编辑
草稿不能修改来源对象。建议名称可带复制标记，用户可以在保存前修改。
不复制来源 `id`、凭据或凭据引用、`hasSecret` 状态、OAuth 元数据、自定义
`headers` 或未知字段。允许使用的自定义请求头也可能包含 token，因此全部
省略。对话框说明：需要认证信息或自定义请求头时，应为新配置重新填写。

Base URL 格式无效、不是 HTTP(S)，或包含用户名/密码、查询参数、片段时，
草稿中的地址留空，避免复制历史 URL 中的凭据。

草稿使用正常的新提供商发现路径，不得把来源 provider id 传给模型发现或
连接测试来解析来源保存的密钥。需要认证的发现请求只使用为新草稿明确
填写的凭据。复制操作不读取或复制秘密存储中的值。

取消草稿不持久化提供商或配置。保存走现有 `createProvider` /
`providers.create` 流程，分配新的提供商身份；填写新密钥时创建该提供商
自己的凭据引用。来源提供商与全局默认提供商、模型选择保持不变。新
提供商自己的默认模型仍按现有创建规则取首个所选模型。复制操作不新增
IPC 方法、存储 schema 或权限边界。

## 3. 内置供应商预设

仅预设预填表单默认值；他们不是一个封闭的世界。

| 供应商密钥 | 默认协议 | 授权类型 | 需要基本网址 |
|---|---|---|---|
| 开放性 | 开放性 | api_key | 不 |
| 人择的 | 人择的 | api_key | 不 |
| 谷歌 | 谷歌 | api_key | 不 |
| 开放路由器 | openai_兼容 | api_key_and_base_url | 是的 |
| 深度搜索 | openai_兼容 | api_key_and_base_url | 是的 |
| 格罗克 | openai_兼容 | api_key_and_base_url | 是的 |
| 在一起 | openai_兼容 | api_key_and_base_url | 是的 |
| 烟花 | openai_兼容 | api_key_and_base_url | 是的 |
| 米斯塔拉尔 | openai_兼容或本机 | api_key | 可选的 |
| 赛 | openai_兼容 | api_key_and_base_url | 是的 |
| azure_openai | openai_兼容 | azure_api_key | 是的 |
| 基岩 | 基岩 | aws_sdk_默认 | 不 |
| 奥拉马 | openai_兼容 | 无 | 是的 |
| 工作室 | openai_兼容 | 无 | 是的 |
| 定制 | openai_兼容 | api_key_and_base_url | 是的 |

### 固定 API 风格预设

| apiStyle | 提供商类型 | authKind | 名称 | baseUrl |
|---|---|---|---|---|
| `opencode_go` | `openai_compatible` | `api_key_and_base_url` | `OpenCode Go` | `https://opencode.ai/zen/go/v1` |

OpenCode Go（以及任何 `opencode.ai` 主机）的 LLM 请求必须带稳定的
`x-opencode-session`。agent-runtime 在会话、子代理、插件拥有的提示词增强与其它插件 one-shot
上发送该头，并附带 `x-opencode-client: minih-agent-desktop` 与
`User-Agent: minih-agent-desktop/<APP_VERSION>`。行上可选的 `headers` 会覆盖这些默认值；留空则保持适配器默认。

每行（AI 服务或 OAuth 账户）可在高级选项中用键值行编辑自定义请求头。空映射保持 pi-ai / `claude-cli` / OpenCode 默认。fetch 包装器是最后写入者，因此 Codex 与 Anthropic SDK 无法覆盖。pi-ai 的 Google 适配器改为通过流选项标头接收同样的值，因为它们会拒绝任何其他 `fetch`（issue #1072）。禁止 `Authorization` / `Host` / `Content-Type` 等保留头。遗留的 `userAgent` 读取时迁入 `headers["User-Agent"]`。首次 OAuth 登录不收集请求头，登录后再编辑。覆盖 Anthropic OAuth 的 `claude-cli/…` 可能导致 Claude Pro/Max 拒绝请求。

键不区分大小写且唯一，最多 32 条，名称 ≤ 256 字节，值 ≤ 4096 字节，名称只允许字母数字与连字符，且不得含 CR/LF。值先做半角化——全角块（U+FF01–U+FF5E）与表意空格（U+3000）换成对应 ASCII——再修剪，再校验：HTAB、可打印 ASCII 与 Latin-1 补充区可以随请求发出，汉字、emoji、弯引号、NUL 及其它控制字符则以 `HEADERS_INVALID` 拒绝，并指出具体字符与字符下标。半角化覆盖的正是用户真正会撞上的情况：全角字符来自输入法或全角排版的网页，若不处理，`Headers.set` 会在回合中途抛 `Cannot convert argument to a ByteString`。这里刻意不做完整 NFKC：它会把半角片假名改写成 U+00FF 以上的码位并产生组合字符。高级编辑器也会在行旁提示哪些值会被半角化、哪些会被拒绝。

同一条规则在三个边界上以三种**有意不同**的失败方式生效：**编辑器保存**时对无法发送的行报 `HEADERS_INVALID` 并指出字符与下标，因为此时有用户在场可以改；**读取已存映射**时做半角化并丢弃无法发送的行，规则生效前写入的数据不会让回合失败；**收到同步 bundle** 时在反序列化成写入输入之前先做半角化与丢弃，因此旧版本对端（或规则前的备份）仍带着的某一行不会让整个 revision 失败。也就是说读取路径与同步路径一致，只有交互式写入会报错。

### Minih Router（主网关预设）

Minih Router 是自有的模型网关，排在命名预设的第一位。它是普通的
`type: "openai_compatible"` 行，`vendorKey: "minih-router"`、
`apiStyle: "chat_completions"`，访问密钥（“令牌”）与其他 API 密钥一样存放在
`secret:provider:<id>:api_key`。与其他命名预设不同，它的地址只是默认值
（`customBaseUrl: true`）：

- Base URL 默认为 `https://router.hmini.org/v1`，可修改以使用自建 Router。
  填写控制台地址（`https://router.example.com`）时保存为其 API 地址
  （`https://router.example.com/v1`），`/v1` 之前的路径前缀会保留。
- 接口格式默认 Chat Completions，可改为 OpenAI Responses 或 Anthropic Messages（Router 在 `/v1`
  下提供的格式）。与自定义端点一样，运行时以保存的格式为准，借用的目录记录不会把 Router 行改到其他接口。
- `matchNamedPreset` 无论地址指向哪里，都按 `vendorKey` 识别该行；仅凭默认地址也能匹配。已指向 Router
  的自定义行不会被自动改类型；通过「编辑 → 更换服务 → Minih Router」转换，地址、格式、模型和密钥都保留。
- 添加服务的选择器把它单独放在最前面的**推荐**分组；模型配置页为空时，
  **接入 Minih Router** 是主操作。默认模型规则不变：只有当前没有可用默认值时才设为默认。
- `vendorKey` 不是 models.dev 的提供商，模型元数据按下文“按哪个发布方读取元数据”的中继规则解析。
- **网络中心（虚拟局域网）通道**：Rust `host-core` 内嵌一个 EasyTier 节点
  （`identity` 为 `gateway`（默认）或 `manual`，持久化在 `settings.app.easytier`；
  早于该字段的旧数据读回为 `gateway`）。身份**一律由网关下发**（ADR
  `network-center-gateway-issued-identity`）。
- **严格模式：先认证，后启动**：只有带 `Authorization: Bearer <AccessKey>` 的
  `GET <root>/api/easytier/bootstrap` 成功，才允许启动隧道。应答给出 `networkName`、
  `networkSecret`，以及可选的 `gatewayVirtualIpv4`、`router_lan_access`、`peers`
  与 `ttlSeconds`。`router_lan_access`（网关自己的控制面地址，例如
  `http://11.11.11.10:3001`）规范化为 `/v1` 形式后直接作为 `routerLanUrl`；没有它时
  才按 `gatewayVirtualIpv4` 推导主机，并保留用户的端口与 API 路径。
- **没有内置身份，也没有回退**：写死的共享密钥（`DEFAULT_EASYTIER_NETWORK_SECRET`）已从 Rust 与
  TypeScript 两侧彻底删除——公开源码里的固定密钥就是已公开的密钥，静默加入该网络
  既破坏隧道保密性，又会把“局域网优先”的请求打到错误的网关。拿不到应答（网关未实现
  接口的 `404`、密钥被拒的 `401`/`403`、连接失败）就**不启动**隧道，通道进入挂起：
  backend 停用、状态 `error`、`usingLan: false`、`activeRouterBaseUrl` 为公网端点、
  原因写入 `EasyTierStatus.bootstrapError`。不做自动重试，因为网关会在若干次认证失败
  后按 IP 锁定。
- **身份请求打到 Router 行自身的地址**，该地址必须无需隧道即可访问；只有隧道才能
  取到的身份构成死锁，因此请求绝不经 No-TUN 转发。
- **手动身份（仅开发者模式）**：`identity: "manual"` 完全使用用户填写的
  `networkName`、`networkSecret`、`peers`、`routerLanUrl`，从不询问网关；密钥必填，
  绝不由内置值代替。其余部分（状态、重连、两种隧道模式）对所有配置可见，但整个区块
  **只在开发者模式渲染**，普通安装没有可配置的内容。界面标题为「网络中心配置」
  （en：Network Center），用户可见文案不再出现 EasyTier；内部标识、协议字段与日志名
  保持不变。
- **缓存键 = 控制面根地址 + AccessKey 摘要**：摘要保证不保留密钥本身，根地址保证换
  Router 端点（或同一把密钥打到另一个网关）时自然失效，而不是继续沿用上一个网关的
  身份。有效期至少一分钟、至多七天，异常的 `ttlSeconds` 既不能禁用缓存也不能无限期
  固定一个已泄漏的密钥。`providers.create/update/setSecret/delete` 在受影响行（变更
  前后任一）为 `minih-router` 时，绕过缓存重拉一次（异步、不重试）；其他行不触发。
- **凭据行取第一条同时具备地址与非空 AccessKey 的 `minih-router` 行**，按创建时间
  升序，与设置页一致。此前取第一条（不论有无密钥）会让桌面问不到身份，而后面就有一行
  可用的凭据。
- **品牌参数仅用于预填**：`networkName: "minih-router"`、引导节点与
  `http://11.12.0.1:3001/v1` 是 `minih` 品牌值，`DESKTOP_BRAND=hungraim` 构建会替换为
  自己的（`hungraim-router` 网络、`router-mesh.hungraim.com:11023` 引导节点、
  `http://11.123.0.1:3001/v1` 网关、`https://aiapi.hungraim.com/v1` 预设地址），来源是
  同一个品牌 profile（`packages/shared/src/brand.ts`）。它们只用于手动模式预填，
  gateway 模式绝不据此启动。虚拟网段采用独立的 `11.12.0.0/24`，确保不会与用户已有的
  专用私域网段（`11.11.11.0/24`）重叠；网关位于其他网段时用 `dhcp: false` 加 `ipv4`
  （IPv4 字面量，可带 `/32`）固定其地址。
- `EasyTierStatus` 回报实际使用的模式（`identity`）、`bootstrapSource`
  （`gateway` / `local` / `disabled`，其中 `local` 现在表示手动身份）与
  `bootstrapNetworkName`。默认以用户态 **No-TUN** 模式启动（`no_tun = true`、
  `dhcp = true`），通过本地回环 TCP 端口转发
  （`127.0.0.1:<local_port> -> <网关组网地址>:3001`）实现，不需要管理员权限；用户也可以
  主动申请管理员提权切换到系统 **TUN** 模式（`--easytier-tun-runner`），提权被拒绝或
  因此没有身份时不会有特权进程启动。局域网隧道能否承载请求，由后台健康探测决定，绝不在请求路径上
  决定。Host Core 对 No-TUN 本地转发维护 `unavailable → probing → healthy` 三态：每 4 秒请求一次
  `<forward>/health`，连续应答稳定持续 12 秒才升为 `healthy`；任何一次探测失败、Agent 运行时上报的
  故障（`easytier.reportTunnelFailure`，见下）、或检测到本机网络变化，都会立即降为 `unavailable`。
  `easytier.resolveMinihRouterEndpoint` 只*读取*该状态：只有 `healthy` 才返回本地回环的局域网地址，
  其余状态（禁用、挂起等待身份、正在探测、已降级）一律返回该行配置的公网 `baseUrl`，因此请求不会
  开始于一条没人认证过的隧道。返回局域网地址时，公网 baseUrl 随行作为回退，供运行时在传输错误或
  `502/503/504` 网关错误时重试。
  隧道断开时，No-TUN 本地转发端口仍在监听，请求会被接受却永远得不到应答而不是报错。但响应头
  来得晚并不等于隧道已断：非流式回复要等上游完整生成后网关才写响应头，流式请求在网关内部换渠道
  重试时响应头也可能延后。因此运行时请求给隧道 3 秒等响应头；到时未拿到，就用一次不带凭据的
  `GET` 探测隧道 origin（限时 3 秒），只要应答一直静默就每 3 秒重复一次探测。探测拿到任何 HTTP
  应答（401、404 都算）说明隧道可达，原请求继续等待，既不改用公网重发，也不停用隧道；探测被拒绝或
  超时说明隧道已断，才中止这次尝试并改用该行配置的公网 `baseUrl` 重试。已经开始输出的流式应答若
  连续 10 秒没有任何数据，同样会探测一次：探测可达就继续等，探测不通则以可重试的流式失败结束该流，
  交由已有的瞬时错误重试改用公网地址重跑。调用方主动中止不会触发任何回退。
  运行时这样证实的故障会上报一次给 Host Core（`easytier.reportTunnelFailure`），由其降低共享状态，
  于是*所有*会话的下一次请求都直接解析到公网地址，不必各自重新发现隧道已断。该上报是发后不理的：
  Host 不可用也绝不影响发现故障的那个请求。走隧道拿到的 `502/503/504` 属于网关或上游故障而非隧道
  故障（响应头已经通过隧道到达），会改用公网地址重试但不降级共享状态。真正发生隧道故障后，该
  provider 绑定还会在 60 秒内直接用公网地址，之后才再试隧道，避免一次故障让每个请求都耗满超时预算。
  本机网络变化（网卡地址变更或默认路由切换）通过每 4 秒采样路由来检测：检测到后立即降级共享状态，
  并用已缓存的 bootstrap 身份重建节点（绝不重新拉取 bootstrap，避免触发网关按 IP 锁定），同时尽量
  保持原有的本地转发端口，避免已建立的远程 Host 链路按新地址重新登记。
  `EasyTierStatus.routerLanReachable` 与 `activeRouterBaseUrl` 报告的就是这一健康状况。

同一令牌还用于读取网关中按密钥隔离的控制面，设置页据此显示余额和模型广场（§5，Minih Router 账户）。

- **远程控制的账户绑定（D666）**：同一个按密钥隔离的 bootstrap 应答新增可选的
  `remote_gateway { hostlink_url, public_origin, ca_pem }` 对象（ADR
  `remote-control-router-account-binding`、协议 §11.5）。Router 写 snake_case，
  桌面同时接受该拼写与驼峰拼写（`remoteGateway { hostlinkUrl, publicOrigin, caPem }`），
  逐字段解析，因此 Router 日后改键名仍可用：

  - `hostlink_url` 是桌面以双向 TLS 拨号的 Gateway `wss://` Host link 端点
    （协议 §11.4）；
  - `public_origin` 是手机或浏览器访问客户端 API 使用的 HTTPS 源；
  - `ca_pem` 是桌面固定的 Gateway CA 证书，取代自托管流程里手工粘贴的 PEM。
- **账户模式对象畸形绝不让 bootstrap 失败**：同一应答里的组网字段遵循“存在但畸形即整体
  失败”（静默忽略会让节点留在网关不期望的网络上），账户模式对象不同——它是可追加字段、
  不碰组网。`hostlink_url` 必须是 `wss://`、带主机、不带认证信息与查询串/片段；
  `public_origin` 必须是 `https://` 源、不带路径/查询串/片段；`ca_pem` 必须是 PEM
  证书包（只允许 CERTIFICATE 块，正文可解为 DER）。各字段有上限（两个 URL 512 字符、
  证书包 16 KiB）。违反任一规则时组网身份照常生效，账户模式报告为不可用并给出原因；
  `ca_pem` 里粘贴私钥会被拒绝，而不是被缓存与展示。

  应答缺少该对象、为 `null` 或返回 `404`，表示 Router 不提供账户模式：桌面继续走自托管
  注册流程（网关 URL、CA PEM、一次性注册码），并且不显示账户模式入口。该对象适用上文既有
  bootstrap 缓存规则——同一「控制面根地址 + AccessKey 摘要」key、同样至多七天、至少一分钟——因此不会比
  它所属的应答缓存更久。它不携带机密：CA 证书是公开的，该字段也绝不携带 AccessKey，
  后者只在注册请求里发给 Gateway。
- **Host link 的第二条组网转发（D666）**：No-TUN 模式安装一条由 `routerLanUrl` 推导出的
  回环转发（指向 Router 的 HTTP 端口，数据面与控制面共用），并在 Router 下发账户模式时
  再安装第二条：`127.0.0.1:<hostlink 本地端口>` 转发到 Gateway 的组网地址与 Host link
  端口。桌面从不监听组网地址、由 Host 主动外连，因此这条转发是 Host link 可达的前提。
  目标地址有两条规则：

  - `hostlink_url` 主机已是 IP 字面量时，该地址本身就是组网地址，转发直接指向它；
  - 主机是域名时无法用 DNS 解析到组网，因此假定 Gateway 与 Router 在同一组网节点上，
    用同一应答里的 `gatewayVirtualIpv4` 作为地址，域名仅作为 TLS 服务身份。不得硬编码
    网段：minih 线是 `11.12.0.0/24`，hungraim 线是 `11.123.0.0/24`，两者都来自应答。

  本地端口是第二个回环端口，绝不复用 Router 转发端口。`EasyTierStatus.remoteGateway`
  向面板与 Host link 客户端暴露：`available`、`hostlinkUrl`、`publicOrigin`、`caPem`、
  `dialUrl`（No-TUN 为回环转发地址，TUN 为组网地址，不可用时为空）、`tlsServerName`
  （始终取 `hostlinkUrl` 中的名字，绝不使用 `127.0.0.1`，因为证书校验必须包含服务身份，
  安全规格 §5.1）、`localForwardPort`（仅 No-TUN 模式有值）与 `unavailableReason`。
  TUN 模式不装第二条转发：它自行路由组网地址、直连 Gateway。Router 不下发该对象时行为与
  现在完全一致——只有一条转发，`remoteGateway.available` 为 false。
- **桌面据该状态完成注册（D666，工作包 E2）**：设置 ▸ 账户 ▸ 远程控制只读
  `EasyTierStatus.remoteGateway`，绝不自己解析 bootstrap。Router 下发可用端点**且**用户已
  打开远程控制时，桌面以账户 AccessKey（`Authorization: Bearer` 加 CSR）向 `dialUrl` 注册，
  固定 `caPem`、校验 `tlsServerName`；AccessKey 在主进程内从已保存的 `minih-router` provider
  行读出，只用于这一次请求，随后丢弃。下发不可用、密钥缺失或被拒、端点已变更，都会在同
  一页面说明，且注册码表单继续可用，没有 Router key 的用户仍能自行注册。开关仍是安全默认：
  关闭时不注册、不拨号，无论 Router 下发了什么。
- **何时拉取、从哪里拉取**：每次启动虚拟局域网通道（含开机启动）都会**先**拉取该
  bootstrap：请求用已保存的 `minih-router` 行签名，打到该行自身的地址（必须无需隧道即可
  访问，因此不经 No-TUN 转发），拿到应答才启动隧道。换端点或轮换密钥时，凭据写入
  （`providers.create/update/setSecret/delete` 中受影响行为 `minih-router`）会绕过缓存重拉
  一次并相应重启或挂起，不做轮询与重试。没有生效答案时，挂起原因写明最近一次失败（网关
  未实现接口、密钥被拒、连接失败）或尚未拉取——绝不给出空原因。Router 不提供账户模式
  （应答里没有 `remote_gateway` 对象）时身份照常生效，账户模式单独报告不可用并给出原因。
- **注册身份与拨号地址是两件事**：注册身份是下发的端点——`hostlinkUrl`、`caPem` 与
  `tlsServerName`；只有这三项之一变化才说明 Gateway 换了，桌面才需要重新注册。`dialUrl`
  不是身份：No-TUN 模式下它是回环转发，其端口由 host-core 在每次组网启动时重新分配，因此
  端口变化仍是同一个 Gateway，已签发的证书继续有效（ADR 决策 8——被禁用的密钥只阻止**新的**
  注册，绝不阻止这台 Host 已有的链路）。因此凭据记录下发端点，绝不记录当次拨过的端口；桌面
  在每次连接**以及每次重连**时从当前状态解析要拨的地址，从而跟上链路在线期间重启过的组网。
  若状态答不出可用端点，该次尝试按失败处理并退避重试，绝不去拨过期地址。

### 命名端点预设

这些行由添加提供商对话框的**服务**下拉框创建。命名服务的常见路径是服务 +
API 密钥；自定义端点在常见路径上并排显示 API 密钥与接口格式。`vendorKey`
使用 models.dev 提供商键。

国际：OpenAI、Anthropic、Google Gemini、OpenRouter、Groq、xAI、Mistral、
Together、Fireworks、OpenCode Go、Z.AI。

国内：DeepSeek、通义千问、月之暗面、智谱 / Coding Plan、硅基流动、火山方舟、
MiniMax（`anthropic_messages`，`https://api.minimaxi.com/anthropic/v1`）、
MiniMax (OpenAI)（`chat_completions`，`https://api.minimaxi.com/v1`，别名
`minimax-openai` / `minimax-compatible`）、Kimi 编程。

智谱 / Z.AI 的 Completions 请求仍使用 `thinkingFormat: "zai"` 与
`zaiToolStream: true`。DeepSeek 系 Completions 在 vendor key、URL、模型 ID 或
目录 family 能识别为 DeepSeek 时设置
`requiresReasoningContentOnAssistantMessages: true`，不改 `thinkingFormat`。

### 厂商账户预设

这些行由登录创建（设置 → 模型配置 → 厂商账户），而不是由自定义提供商
对话框创建。列表在运行时由 `models.getProviders().filter(p => p.auth.oauth)`
派生，因此它跟随 pi-ai 而不是本表；`baseUrl`、`apiStyle` 与 `defaultModelId`
在登录后由账户自己的目录填入。

| vendorKey | 订阅 | 典型 apiStyle | 登录形态 |
|---|---|---|---|
| anthropic | Claude Pro/Max | anthropic_messages | PKCE + 本地回调 |
| openai-codex | ChatGPT Plus/Pro | openai_codex_responses | PKCE + 本地回调，或手动贴码 |
| github-copilot | Copilot | 随模型而变 | 设备码 |
| openrouter | 账户余额 | chat_completions | PKCE + 本地回调 |
| kimi-coding | Kimi | chat_completions（仅 headers 认证） | 设备码 |
| xai | xAI | chat_completions | 设备码 |
| radius | Radius | pi_messages | PKCE + 本地回调 |

## 4. 模型目录缓存记录

```ts
type ModelCatalogCacheRecord = {
  providerId?: string // empty for global bundled
  modelId: string
  displayName: string
  vendorKey: string
  capabilities: string[]
  contextWindow?: number
  source: "bundled" | "discovered" | "user"
  updatedAt: string
  raw?: unknown
}
```

上下文窗口解析与 sidecar 保持一致：若 models.dev 已发布正数
`limit.context`，它会替换旧 binding 中的 128k 通用种子；用户在模型
Advanced 控件中设置的非默认值仍优先。未知模型继续使用 128k 的保守后备。

Copilot OAuth 行还会保留固定 pin 的 pi-ai 传输模型中的静态 IDE 身份标头
（`Editor-Version`、`Editor-Plugin-Version` 与 `Copilot-Integration-Id`），
即使运行时模型使用本地行 id 进行账户隔离。Agent 运行时会按每次调用提供
Copilot 的上下文相关请求标头；已保存的同名自定义 header 会覆盖默认值。

## 5. IPC / 主机方法（提供商域）

- `providers.list`
- `providers.reorder`
- `providers.get`
- `providers.create`
- `providers.update`
- `providers.delete`
- `providers.testConnection`
- `providers.listModels`
- `providers.lookupModel`
- `providers.cacheModels`（内部 Electron-main 到主机持久桥）
- `providers.refreshModels`
- `providers.upsertUserModel`
- `providers.deleteUserModel`
- `easytier.status`
- `easytier.configure`
- `easytier.reconnect`
- `easytier.requestElevation`
- `easytier.resolveMinihRouterEndpoint`

### Minih Router 账户与 EasyTier 虚拟局域网（Electron main / host-core）

三个渲染层 invoke 通道读取已保存 `minih-router` 行的网关账户，另有四个渲染层
invoke 通道查看或控制内置的 EasyTier 虚拟局域网节点（`easytier/status`、
`easytier/configure`、`easytier/reconnect`、`easytier/requestElevation`）。
Electron main 自行读取该行（`providers.get`）及其密钥（`providers.getSecret`）；
渲染层只发送行 id，永远拿不到密钥。`vendorKey` 不是 `minih-router` 的行在读取密钥
之前即以 `INVALID_ARGUMENT` 拒绝；没有密钥的行返回 `PROVIDER_SECRET_MISSING`。
所有通道都在 MCP 控制面的屏蔽列表中，因为它们会使用已存储的凭据。

| 通道 | 输入 | 网关 / 主机动作 | 结果 |
|---|---|---|---|
| `providers/minihRouter/account` | `{ providerId }` | `GET <root>/api/home`，另尽力读取近 30 天的 `GET <root>/api/usage` | `MinihRouterAccount`：密钥名称/掩码、状态、到期、计价倍率、RPM 限制、`allowed` 与 `nextAvailableAtMs`、费用额度（USD 十进制）、用量汇总或 `null` |
| `providers/minihRouter/modelDetails` | `{ providerId, modelIds ≤ 200 }` | 分页读取模型广场，直到每个 id 都有结果（最多扫描 5000 个模型） | 网关有定价的 id 对应的 `MinihRouterModel[]`；未列出的 id 不会出现 |
| `providers/minihRouter/models` | `{ providerId, page, pageSize ≤ 100, query? }` | `GET <root>/api/models?group_status=enabled&page&page_size[&q]` | `MinihRouterModelPage`：模型的厂商、分类、协议、每百万 Token 的最低输入/输出/缓存价格（USD）、“起”与阶梯计费标记、上下文/输出上限，以及分页 |
| `easytier/status` | `void` | `host-core` 上的 `easytier.status` | `EasyTierStatus`（连接状态、生效模式 `no_tun` 或 `tun`、虚拟 IPv4、对端数量、活动路由与回退的 Router URL） |
| `easytier/configure` | `EasyTierSettings` | `host-core` 上的 `easytier.configure` | 持久化 `settings.app.easytier` 并重配节点后的更新 `EasyTierStatus` |
| `easytier/reconnect` | `void` | `host-core` 上的 `easytier.reconnect` | 重启隧道后的更新 `EasyTierStatus` |
| `easytier/requestElevation` | `void` | `host-core` 上的 `easytier.requestElevation` | 管理员提权成功时为 `tun` 模式的更新 `EasyTierStatus`，否则为 `no_tun` 回退 |

`<root>` 是活动的 Router Base URL（局域网隧道可达时优先使用，遇到传输错误或
`502/503/504` 时自动改用该行配置的公网 Base URL 重试）去掉末尾 `/v1`。请求以
`Authorization: Bearer` 携带密钥，
超时 15 秒，仅跟随同源重定向，所有错误信息都会脱敏密钥。HTTP 401/403 映射为
`PROVIDER_UNAUTHORIZED`，429 映射为 `PROVIDER_RATE_LIMITED`，其他失败为
`PROVIDER_ERROR`。用量读取失败时 `usage` 为 `null`，余额照常返回。响应中没有
`current_access_key`（管理员密钥）时拒绝。

### 客户端备份契约（Router）

配置同步把加密对象存放在 Minih Router 的按账户客户端备份命名空间中。桌面客户端
只说四个端点；网关的其他部分都不属于这份契约。

| 端点 | 请求 | 响应 |
|---|---|---|
| `POST <root>/api/client-backup/probe` | 无请求体 | `{ conditionalWrites: boolean, namespaceId?: string, usedBytes?: number, quotaBytes?: number }` |
| `GET <root>/api/client-backup/list?prefix=<p>&cursor=<c>&limit=<n>` | `limit` 收敛到 1–1000 | `{ items: [{ name, size, updatedAtMs }], nextCursor? }` |
| `GET <root>/api/client-backup/objects/<path>` | — | 对象字节，带强 `ETag` |
| `PUT <root>/api/client-backup/objects/<path>` | 对象字节；可选 `If-Match` / `If-None-Match` | 已存储的对象；前置条件失败时为 `412` |
| `DELETE <root>/api/client-backup/objects/<path>` | 可选 `If-Match` | 删除成功为 `200`，对象不存在为 `404`，前置条件失败为 `412` |

`<root>` 是该账户的网关 Base URL 去掉末尾 `/v1`；每个请求都以
`Authorization: Bearer` 携带 AccessKey。信封沿用网关的 `{ code, data, message }`
形状：`code !== 0` 即失败，客户端从不展示服务端文本。

`namespaceId` 是网关由 AccessKey 推导出的不透明字符串，其推导方式能在密钥轮换后
保持不变（AccessKey 行原地更新，因此命名空间不移动）。桌面端存下它，并把它当作
目标身份：令牌指纹变了而 `namespaceId` 未变，是轮换，不是另一个账户。客户端从不
发送它；管理员作用域的密钥拿不到它。

`usedBytes` 与 `quotaBytes` 描述该账户的备份占用。页面在字段存在时显示，字段缺失
时不显示任何数值。

降级是契约的一部分，而不是错误路径：

- 只返回 `conditionalWrites` 的 Router 保持原有行为：身份是令牌指纹，页面不显示用量。
- `GET /api/client-backup/list` 返回 `404` 或 `405` 时，列表不可用。垃圾回收随之变成
  空操作（它从不按对象重试），其他行为不变。
- `DELETE` 返回 `404` 表示对象已经不在；返回 `405` 时回收跳过该对象，而不是让整轮失败。
- 条件写入是硬性要求。探针未能证明 `conditionalWrites` 时拒绝启用同步，而不是退回
  末次写入胜出的上传。

对象都落在保险库自己的前缀下（`vault/<state-id>/…` 与 `backup-head`），所以列表或
删除永远不会跨进另一个命名空间。现存超过七天、且没有任何保留修订引用的暂存上传，
是回收的唯一候选。

### 模型的输出类型

`GET /api/models` 里有一个字段可以被客户端当作能力声明来读：每个条目的
`output_modalities`——元素只可能是 `"text"` / `"image"` 的字符串数组，已去重，两者都有时
`"text"` 在前。只含 `["image"]` 是合法的：纯图片模型。

新版网关始终发送该字段，且不会发 `null`。非空数组是运营者逐模型的明确声明——
在网关的模型资料里设置，未设置时由上游目录引用推导。空数组表示网关无法断言，
**不是**“该模型没有任何产出”：客户端对这种情况仍然回落到
`upstream_models[].catalog_reference.model.modalities.output`。不发该字段的旧版网关按同样方式处理，
两条路径的结果一致。

`protocols` 永远不能当作能力声明——它是渠道类型的并集，所以 OpenAI 兼容渠道对它承载的每个模型
都列出 `openai-images`。

部署顺序会影响结果：提供该字段的网关上线之前，这个字段根本不存在；上线之后，模型仍需要管理员
在网关控制台把它的产出类型设为“图片”，才会出现在客户端的出图选择器里——客户端没有依据去推断
一个未声明的模型。

### 模型的思考档位

`GET /api/models` 给每个条目带上 `reasoning_levels`：元素取自**网关自己的词表**——
`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`ultra`、`persistent`——已去重并按该顺序排列。
网关说 `none`，桌面阶梯说 `off`；`ultra` 与 `persistent` 只有网关有。
`default_reasoning_level` 是可选同伴字段，取其中一个值。

新版网关始终发送 `reasoning_levels`，不会发 `null`。空数组表示该模型不声明思考能力；
不发这个字段的旧版网关按同样方式处理。两种情况客户端都不显示选择器、也不发参数——
“没有声明”不等于“声明为 `none`”。“不指定”故意不在档位里：不发参数永远合法，那就是客户端“默认”那一项。

这是网关逐模型的能力声明，也是客户端发送思考参数的唯一依据：

- 只能请求列表里的档位。`default_reasoning_level` 只有在列表里出现时才算声明（列表为空时网关整个键都不发）；
  不在列表里的默认值会被忽略，否则选择器第一项就是选不到的东西。
- 客户端不发明档位、不在两套词表之间做映射、也不发送列表之外的档位。值必须原样发送：
  把 `none` 译成 `off`、或丢掉 `ultra`，发出的就不是用户选的东西。客户端可以按自己“不额外思考”的用词
  给 `none` 贴标签；标签从不改变发送的值。
- 真正发送时，Chat Completions 用 `reasoning_effort`，Responses 用 `reasoning: { effort }`。
  图片生成完全不发送思考参数。

### 移动端对话是否开放

`GET /api/models` 还可能给每个条目带上 `mobile_chat`，布尔值。

- `true` 表示对移动端对话开放。`false` 表示对手机不开放，移动端客户端即使其余条件都满足，
  也不得把它作为对话模型提供。
- 不发该字段的网关比这个开关更早。它的模型照旧可用：字段缺失不等于“一个都没开”，
  那样读会让所有手机的对话列表变空。
- 这个标记从不用来描述出图能力。图片来源仍然是 `output_modalities`，
  所以一个模型可以只对移动端开放出图、不开放对话。

客户端把对话发给运营者关闭的模型时，网关可以拒绝；遵守这个标记的客户端不会走到那一步，
因为它一开始就不会把该模型列出来。

### 网关模型档案

Minih Router 行的逐模型配置只在网关维护一次，行按字段跟随它。`/api/models` 在每个条目上
带出生效的档案；网关没有下发的键表示它对这一项没有意见，绝不是要覆盖客户端本地设置的
值。

| `/api/models` 键 | `models[]` 字段 | 规则 |
|---|---|---|
| `display_name` | `alias` | 去首尾空白，最长 60 字符。 |
| `context_window` | `contextWindow` | 同时写 `contextWindowSource: "gateway"`。 |
| `max_output_tokens` | `maxTokens` | 同时写 `maxTokensSource: "gateway"`。 |
| `reasoning_levels` | `thinkingLevels` | `none` 对应桌面端的 `off`；`ultra` 与 `persistent` 丢弃，映射后为空的声明不动本地档位。 |
| `default_reasoning_level` | `defaultThinkingLevel` | 仅当映射后的档位在结果列表里才写入。 |
| `thinking_protocol` | `thinkingProtocol` | `legacy` 或 `adaptive`。 |
| `api_style` | `apiStyle` | 四种被转发的接口格式之一，其他值忽略。 |
| `input_modalities` | `supportsImages`、`supportsDocuments` | 非空列表逐项权威；空或缺失表示未声明。 |
| `output_modalities` | 生图模型指定 | 出图的模型会被加入 `settings.imageGenerationModels`。 |
| `model_kind` | `kind` | `embedding` 会被存储，`chat` 清除标记。 |
| `native_web_search` | `nativeWebSearch` | `false` 存为缺省，即同一个“关闭”状态。 |
| `system_prompt` | `systemPrompt` | 去首尾空白，最长 8,000 字符。 |

只有条目顶层的键才算“声明”。`context_window`、`max_output_tokens` 与
`input_modalities` 也会用于广场展示和新加模型的初始种子，那时网关可能回填
`upstream_models[].catalog_reference` 里的目录值——那份兜底是“这个模型是什么”，
不是运营者对本行的答复，客户端绝不能把它写进已有绑定、更不能标记为网关所有。
解析结果把两者分开保存（`declaredProfile` 与生效的 `contextWindow` / `maxOutput` /
`inputModalities`），所以只回填目录值的旧网关不会改动任何已存限额与能力。

刻意不包含：`availableForSubagents`（可供 AI 自动调度）是本机个人选择，保持本地。

归属逐字段判定。网关声明了的字段，只要仍在跟随就会被写入（`profileSources[field] =
"gateway"`）；在模型对话框里改动该字段即写入新值并固定为用户（`"user"`），对话框的
“恢复跟随网关”把已声明的字段交回网关并立即应用档案。行的生图模型指定同样按
`profileSources.imageGeneration` 判定归属。

合并在打开模型设置页时（作为目录镜像的一部分）与每次应用启动时各执行一次。两条路径都
复用页面本就要读的那次 `/api/models` 应答，不额外轮询，并且只在合并结果真的变化时才写入，
所以无事的启动不产生任何写操作。启动路径只合并行上已有的绑定、从不新增模型：镜像目录是
设置页的职责，重启不该让用户删掉的模型复活。

降级：网关不可达、密钥被拒、网关早于这些键，或网关列出了模型却没有档案，都让每一行保持
原样，也不向用户报错。生图指定的移除始终由用户决定：网关不再标记的模型保留原指定，
否则会破坏本来可用的出图能力。

## 6. 安全限制

1. list/get 提供商 API 从未返回原始机密
2. 如果可以使用密钥存储，`headers` 不得存储 `Authorization: Bearer <secret>`
3.导出设置默认排除机密

## 7. 迁移

- 通过 `PRAGMA user_version` 的架构版本（04-数据存储§7）
- 提供商记录累加进化；每个提供商的扩展字段登陆 `config_json`
- 未知的未来协议值不应使旧的应用程序版本崩溃（ignore/disable，带有警告）

## 8. SQL（Rust 拥有的 SQLite）

规范的 DDL 位于 [04-data-storage](/zh-CN/spec/03-runtime/04-data-storage) (D086) 中。提供商域表摘要：

```sql
-- providers: id/name/vendor_key/type/protocol/api_style/auth_kind/base_url/
--            enabled/secret_ref/default_model_id + config_json (headers,
--            compatibility, future knobs), INTEGER ms timestamps
-- models:    PK(provider_id, model_id), display_name, source
--            (bundled|discovered|user), capabilities_json, context_window,
--            max_output_tokens, deprecated — refresh upserts never overwrite
--            source='user' rows
-- secrets_meta: secret_ref PK, owner_kind/owner_id, kind, backend
```

> 原始秘密材料**不**存储在这些表中。

## 9. 宿主方法合约 (v1)

### `providers.list`
- 在：`{ includeDisabled?: boolean }`
- 输出：`{ providers: ProviderPublic[] }`
- `ProviderPublic` 排除原始秘密；包括 `hasSecret: boolean`（**任一种**凭据
  存在即为真）、`hasOauth: boolean`、非敏感的 `oauthAccountLabel?: string`
  与可选的 `headers?: Record<string, string>`

### `providers.reorder`
- in: `{ id: string, targetId: string, placement: "before" | "after" }`
- out: `{ ok: true }`
- Atomically move the source relative to the target in the current host list.
  A missing source/target or invalid placement returns `INVALID_PARAMS` without
  writing. Moving to the current position is a successful no-op.
- Persist ordered provider IDs in `kv` at `providers.order`. `providers.list`
  applies that order before returning rows; absent metadata preserves creation
  order. New providers follow saved rows in creation order, deleted IDs are
  ignored, and disabled rows keep their relative position when filtered out.
- This is a display preference, including for plugin-owned rows. Provider
  configuration, credentials, enabled state, timestamps and the default model
  remain unchanged. Plugin configuration write restrictions still apply.
- Uses the existing `kv` extension boundary; no database migration or protocol
  version bump. Older applications ignore this metadata.

### `providers.create` / `providers.update`
- 在：提供商字段 + 可选的 `secretValue` + 可选的 `oauthAccountLabel`
  （合并进 `config_json.oauth`，传空字符串即清除）+ 可选的 `headers`
  （合并进 `config_json.headers`，传 `{}` 即清除）；遗留 `userAgent` 读取时迁入 `headers["User-Agent"]`；旧客户端仍可能发送
  `supportsReasoning` / `supportedThinkingLevels`
- 行为：保留配置；如果存在secretValue，则写入密钥存储并设置
  `secretRef`；传统思维领域可能仍保留在
  `config_json.compatibility` 但不影响运行时分辨率
- 输出：`ProviderPublic`

### `providers.delete`
- 在：`{ id, deleteSecret?: boolean }` 默认 `deleteSecret=true`
- 行为：同时清除两个凭据引用（`:api_key` 与 `:oauth`）及其元数据记录，
  因此重新创建的提供商绝不会继承他人的刷新令牌
- 输出：`{ ok: true }`

### `providers.testConnection`
- 在：`{ id, modelId?: string }`
- 输出：`{ ok: boolean, latencyMs?: number, error?: AppError, sampleModelId?: string }`
- `authKind: "oauth"` 行通过解析厂商认证（必要时刷新令牌）来自证，而不是用
  它并不持有的密钥去访问网络

### `providers.listModels`
- 渲染器 IPC 位于：`{ providerId, source?: "cache"|"refresh" }`； `cache`
  返回没有提供商网络访问权限的持久目录，而 `refresh`
  在 Electron main 中运行发现
- 将 RPC 托管在：`{ providerId?: string }` 中；只读取 Rust 拥有的 `models`
  表
- 对 `authKind: "oauth"` 行，Electron 主进程读取已登录账户自己的模型列表
  （见 `03-runtime/11-provider-model-system.md`），请求失败才回退到 pi-ai
  的 `models.getAvailable`。返回的每个模型都带着其线路 API 所隐含的
  apiStyle。`openai-codex` 调用 `GET {base}/codex/models`，因此 `gpt-6-luna`
  这类账户 id 不需要等 pin 更新；models.dev 不会发明这些 ID。Copilot 仍只列出
  账户已启用的模型。
- 输出：`{ models: ModelCatalogItem[] }`；每个模型都带有 pi-resolved
  `reasoning` 功能和 `supportedThinkingLevels`。缓存的功能标签
  旧提供程序字段无法覆盖 pi 模型记录。

### `providers.lookupModel`
- 渲染器 IPC 入参：`{ modelId, baseUrl?, providerId?, vendorKey? }`
- 输出：`{ info: ModelInfo | null }`
- 只读取本地 models.dev 快照：先 `ensureLoaded` 再 `findModel`，不访问提供商网络，
  也不调用主机 RPC。`vendorKey` 与 `baseUrl` 仅用于在重复 id 之间消歧归属的发布提供
  商；`providerId` 会回显在返回记录上供设置界面使用。
- 需要它是因为 `providers.listModels` 只描述已保存或已探测提供商的目录：手输的自定义
  id 在提供商保存前没有别的通道取得其已发布限额。
- 命中时按拾取模型的口径（`bindingFromModelInfo`）为这条绑定播种：已发布的上下文窗口、
  最大输出 token 与思考等级，并标记 `contextWindowSource: "catalog"`；存储的 id 仍是
  用户输入的那个（`bindingForCustomModelInfo`）。未命中（`null`）保持今天的行为：按
  通用 128,000 / 8,192 与空思考等级播种（`bindingForCustomModel`）。行先落下再原地升级，
  因此查询慢、失败或未发布时仍然只留一行可用记录，且不会覆盖期间发生的编辑或删除。

### `providers.cacheModels`（内部主机 RPC）
- 在：`{ providerId, models: DiscoveredModelInput[] }`
- 行为：以事务方式将成功的实时发现更新到 `models` 中
`source='discovered'`；永远不会覆盖 `source='user'` 行并且永远不会删除
  失败或部分刷新时先前的缓存行
- 输出：`{ cached: number, models: ModelCatalogItem[] }`
- 原始机密和授权标头绝不是此调用的一部分

### `providers.refreshModels`
- 在：`{ id }`
- 输出：`{ added: number, updated: number, removed: number, models: ModelCatalogItem[] }`

### `providers.upsertUserModel` / `providers.deleteUserModel`
- 管理自由格式/覆盖模型条目

## 10. 验证规则

1. `name` 在提供商中是唯一的（不区分大小写）
2. `openai_compatible` / 本地网关需要绝对 `baseUrl`，除非预设表示可选
3. `authKind=none` 禁止用于需要密钥的云预设
4. headers key 不区分大小写，唯一
5. headers key 不区分大小写且唯一，最多 32 条；名称只允许字母数字与连字符；
   值先由全角折成半角再修剪，最多 4096 字节，不得含 CR/LF，只能是可打印
   Latin-1——U+00FF 以上的字符或控制字符会被拒绝，并指出该字符与字符下标
6. 强制实施 SecretValue 最大长度（例如 8KB）；全角的值在写入与读取时都折成
   半角，因为密钥最终会签进 HTTP 头。仍然不是 Latin-1 的密钥**不会**被拒绝：
   有些认证方式并不把密钥放进请求头（查询参数、SigV4 签名），写入侧无从判断，
   这类密钥仍在发请求时报错
6. modelId 必须是非空的修剪字符串；允许 `/`、`.`、`:`、`-`
7.旧客户端上的未知协议 => 提供程序显示为禁用并带有警告，而不是崩溃
8. 旧版 `supportsReasoning`（如果存在）仍必须验证为布尔值，但
   没有运行时效果
9. 旧版 `supportedThinkingLevels`（如果存在）仍必须验证为
   一系列规范思维水平，但没有运行时效果

## 11. 秘密引用格式

```text
secret:provider:<providerId>:api_key
secret:provider:<providerId>:oauth
```

两个引用相互独立，因此一行可以只有密钥、只有厂商账户，或两者兼有；参见
[14-secrets-storage](14-secrets-storage.md) §10。未来的多重秘密提供商可能会
继续添加后缀（`:client_secret` 等）。

### 接口格式引导与原生搜索

每个提供商保留一个服务入口。开启模型的 `nativeWebSearch` 不改写服务地址、
接口格式、名称、凭据引用或其他模型。界面与运行时共用 `nativeWebSearchTransport`：
仅匹配已确认的官方 HTTPS 来源和路径，且用户开启搜索时，才在请求阶段选择已有适配器。
DeepSeek 官方根地址或 `/v1` 通过 `/anthropic/v1/messages` 搜索；xAI 和旧 OpenAI
Chat Completions 配置使用同源 Responses。关闭搜索后恢复原配置的请求方式。
原有 Responses、Codex、Anthropic 及其他明确选择的协议不变。
不依据厂商名或模型名跳转；中转站、自定义端口、其他路径、含凭据或查询片段的地址不匹配。

不增加 DeepSeek 搜索预设、第二个服务、切换接口操作、迁移或 IPC 字段。
其他尚未集成的搜索格式会说明应用未适配，不代表厂商官网或其他 API 不支持。
部分官方搜索需要独立的协议适配，详见搜索服务核查记录。

#### 端点解析

用户填写的 Base URL 会先被解析，再进行任何探测。解析是 `@minih-agent/shared/provider-endpoint`
中的一层纯逻辑，设置对话框与 Electron main 共用，因此「显示的地址」「探测的地址」「保存的
地址」不会互相矛盾：

- 裸主机名会补上 `https://`，仍限定在用户填写的来源内；含凭据、查询或片段的地址一律拒绝。
- 粘贴的接口后缀（`/chat/completions`、`/responses`、`/messages`）既指明格式，也会从基础地址中
  移除；`/models` 只表示粘贴的是发现地址。与所选格式冲突的后缀会原样保留，由用户决定，而不是
  悄悄改写这一行。
- 格式按以下顺序确定：用户显式选择、粘贴的接口后缀、精确匹配的已发布端点、已知主机、发布方的
  `npm` 适配器，最后回落到 Chat Completions。模型 ID 不参与判断：同一网关用一条 Chat Completions
  路由提供 `gpt-*`、`claude-*`、`gemini-*` 时，仍保持该路由。
- 当格式来自端点推断时，自定义表单会在选择器旁显示「自动识别：…」。用户手动选择的格式（以及
  命名预设自身的格式）此后始终优先。

随后发现流程会按置信度顺序探测解析出的候选地址：最多四个、去重、且都限定在用户填写的来源内。
第一个返回模型列表的候选胜出，其应答地址即表单显示并保存的 Base URL。整轮各候选共享 12 秒预算
（而不是每个候选各自计时），并且串行执行，因为每次请求都携带用户的 API Key。该 Key 不会发送到
其他来源，跨来源重定向会被拒绝而不是跟随。`/v1beta`、`/compatible-mode/v1` 等厂商专属路径来自
端点注册表，不做无差别猜测，且只在用户只填了主机名时提供：填了具体路径就是该部署自己的答案，因此
返回空的 `/api/v1` 会照实报告，而不会被换成注册表里的 `/api/paas/v4` 兄弟路径。唯一的通用附加路径
是未知 OpenAI 兼容端点的 `/v1`。三种已发布的模型列表结构都会被读取——`data[].id`、Google 的
`models[].name`，以及智谱 OpenAI Responses 端点返回的 `models[].slug`——因此有应答的端点不会被
当成空列表。连接测试复用同一
套请求构造，因此「模型列表加载成功」与「连接测试通过」描述的始终是同一个地址、认证头与格式。
Anthropic 风格端点如果因为服务本来就不提供模型列表而返回 404，连接测试可以改用同源的
`OPTIONS /v1/messages` 路由探测；这个探测不会发送凭据或产生计费模型请求，只证明端点可达，模型 ID
仍需手动添加。

### 按哪个发布方读取元数据

行自身没有指明发布方时，按端点能识别的发布方来读，顺序是：已发布基础地址完全匹配的目录记录、
端点注册表中的已知主机、以及该主机在目录里恰好只有一个发布方时的这条记录。这样自定义行指向厂商
的另一个接口路径时（例如智谱 OpenAI Responses 端点 `https://open.bigmodel.cn/api/v1`），不会对
目录里已有完整描述的模型显示成通用的 128k / 8k / 纯文本默认值。

完全识别不出发布方时（中转站、或目录不认识的主机），先由 app 自带 provider 的发布方回答：它们是一等
presets 背后的厂商与网关，其记录描述的就是这个模型；中转商自己的标记描述的是它自己的部署。只有当这些
发布方都没声明该 ID 时，候选才扩大到所有声明它的发布方 —— 否则只有中转站收录的 ID 会退化成通用的
128k 纯文本行。在该候选池内按各家的共识取值：上下文与输出取下中位数；除工具能力外的各项能力，只在
所有发布方都声明时才保留，因此只可能低估。工具能力按声明该能力的发布方的多数决：中转站列出的一个 ID
可能被上百个发布方声明，某个并不描述该部署的中转商既不应替它下结论，也不应让整条记录作废；票数持平
则不声明。仅仅是名字末段相同（`provider-a/foo` 与 `gateway/foo`）的两条不同路由不算同一模型，因此
身份确实未知的 ID 仍然不做匹配。以这种方式借用的记录不声明推理的线上字段形状（那是部署的属性），而
Anthropic Messages 行仍使用 Anthropic 自己的形状。模型 ID 不参与判断该读哪个发布方。

查找针对的是行已经列出的 ID：服务返回的 ID 若自身记录是音频模型（TTS/ASR 同类），也会命中该记录。
只有目录列表本身限定为文本 / Agent 模型，因为它决定一行「提供」哪些模型。

元数据匹配可以跟随发布日期后缀：`mify/mimo-v2.5-pro-0731` 会借用 `mimo-v2.5-pro` 的发布记录，
但目录中与该 ID 完全一致的记录仍然优先于这类别名。别名只影响元数据：已保存绑定的线上 ID 保持
服务实际返回的原值。

无效或带凭据的地址仍然不给建议，取消仍然不写入草稿。
