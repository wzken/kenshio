# 模型路由与协议驱动

## 职责与边界

`llm-router` 实现 `LlmService`，解析模型目录与端点配置，按任务角色选择候选并调用相应协议 driver。模型路由不负责编译 Kenshio 工作记忆；回合上下文由 Turn Runner 提供。上游错误分类、重试和候选回退在路由层协调。

## 主运行路径

`src/engine/reason-loop.ts` 通过 `LlmService.chat()` 发起对话；`src/plugins/llm-router/index.ts` 解析配置、角色和候选；`src/plugins/llm-router/routing.ts` 整理请求、驱动重试和候选执行；`dispatchChatByProtocol()` 将请求交给 OpenAI、Anthropic、Gemini 或 Ollama driver。driver 解析文本、工具调用、流和供应商返回的 token 用量。

## 状态与契约

- [工具协议](../changes/p17-protocols.md)：OpenAI 兼容流区分重复、累计与分片，不能确认索引或 ID 归属时拒绝工具批次。Gemini 保留原始调用 ID 的来源并只在匹配响应中发送；MCP 空内容块可回退到结构化结果。实际模型尝试按[历史路由](../changes/p23-evidence.md)记录，不把当前配置当作历史事实。

- [任务路由](../changes/route-pickers.md)按角色提交 `PATCH /api/models/roles`，写队列内比较整条原值，冲突返回 409。可仅配备用，此时它是首选。角色主、备须不同，已禁用来源和模型不可选。ASR 在发出音频前跳过已禁用候选；非视觉聊天的自动图片描述按视觉候选回退，但明确指定图片描述模型时不转给其他提供商。已输出增量或调用取消后不切换模型。

- [提供商工作台](../changes/providers-flow.md)批量加入时每项以 `POST /api/models/providers` 的 `createOnly: true` 防覆盖，已存在返回 409。`PATCH /api/models/roles/chat` 接收 `primary` 与 `expectedPrimary`（未设为 `null`），写入队列内重读，旧值不符返回 409。仅允许生效、非孤立的聊天模型；保留其他任务、聊天参数和向量档位，聊天备用模型与新主模型重复时移除该备用项。

- `endpoints.json` 和 `/api/models/config` 的 `data` 必须具有 `schemaVersion: 3`、`endpoints`、`roles`、`embedProfiles`、`overrides` 和 `ignoredUids`。目录项必须显式携带 `uid`、`endpointId`、`modelId`、`capabilities` 和 `quirks`。启停字段为布尔 `enabled`。两文件读写统一校验，缺文件可首次配置；非法文件不覆盖、不转换。主动修改来源 ID 会同步引用，并返回 `renamed.updated`。不根据孤立结果补造助手工具调用。

- 端点与模型目录是路由配置的来源。模型 UID 标识 endpoint 与模型，usage 记录实际执行的 model UID。
- `llm-router` 持有 `endpoints.json` 和 `model-catalog.json` 的模型存储。Studio 在「模型与路由 → 模型提供商 → 模型配置 JSON」通过 `/api/models/config` 读写整表配置。模型模块使用与细粒度接口共用的写队列，保存成功后重载模型路由。WebUI 执行会话鉴权和同源检查。响应隐藏端点 API Key、访问令牌、敏感请求头和 URL 中的用户名与密码。保存时根据保留标记从磁盘恢复凭据。URL 的保留标记仅适用于同一端点上原有的 URL。POSIX 上写入端点文件及备份时采用 `0o600` 权限。端点文件损坏时，整表读写均返回 500 并保留原文件。
- `llm-router` 使用磁盘配置目录时，通过 WebUI 的保留路由注册 `/api/models` 下的模型控制接口。WebUI 在分发前执行会话鉴权和同源检查。卸载路由插件会撤销这些接口，后续请求返回 404。
- `POST /api/models/embedding/rebuild` 通过召回插件提交重建。探测向量须来自当前文本模型且长度等于 `hotDim`。缺少回填服务时返回 503，无当前档位或探测期间切换模型或 `hotDim` 时返回 409，探测失败或模型及维度失配时返回 502。参见[向量回填契约](./ledger-privacy-recall.md)。
- `LlmUsage.promptTokens` 是输入 token，`cachedTokens` 是输入中的缓存子集，`completionTokens` 是输出 token。不同供应商字段先归一到此结构。
- `model.fallbackUid` 在指定主模型之后、系统路由之前尝试，仍遵循禁用、已出首字不重试及错误分类。对话协议每次实际调用发出 `llm/attempt`，包括无用量和失败；`llm/usage` 只在上游返回用量时发出。`botId` 是明确传入的适配器 ID，不从会话猜测。见[统计口径](./observability-usage.md)。
- 工具调用参数、缓存消息块、协议消息角色和流事件必须按各协议的 wire contract 序列化。
- 聊天和判定的 `priority` 缺省为 `interactive`。后台请求全局串行，收到活动交互请求时最多让路十秒，仍需等待后台槽位。等待接受请求的中止信号。蒸馏、离线整合、主动思考及主动回复和风格学习走后台优先级。
- 后台至多积压 64 个等待项，排队超过 60 秒或满载直接返回未发出请求，不消耗真实尝试。到期不自动重做；由原调度器保留进度和决定下次运行。用户取消不计故障；已发出请求后耗尽 `LLM_CALL` 时间预算记作超时，不在原回合继续尝试。
- 重试只能在尚未收到有效内容帧时进行；文本、思考、工具调用均算有效帧。明确的安全拒绝即使在首帧之前也停止。错误分类决定 retry、fallback 或 stop。

## 语义变更：内容拒绝、故障让位与尝试上限

| 触发条件 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| HTTP 错误或成功响应中的结构化安全信号 | 部分协议按空响应重试，或在首帧前把被拦截的内容交给后备；流错误消息中的普通 `blocked`、`refused` 也可能被误判 | [协议字段判定](../../src/plugins/llm-router/content-filter.ts)先于输出、400 自愈和回退执行。错误为 `code: 'CONTENT_FILTER'`、`retryable: false`，不重送、不换候选、不触发健康降级 |
| 临时故障反复出现 | 每个请求仍先打满故障主模型 | [健康记录](../../src/plugins/llm-router/health.ts)只根据真实调用调整**本次可用顺序**，不改角色路由、模型启停或磁盘配置，没有定时器或额外探测请求 |
| 多个候选、重试、自愈、自动图片描述 | 各候选及自愈后的请求分别重置重试次数 | 一次聊天或判定共享 `retryCount` 次额外重试、最多 3 次 400 参数自愈；可选回合预算进一步限制全部实际请求。未传预算仍可调用；`retryCount=0` 不妨碍尝试下一个允许的候选。ASR、向量请求也分别跨候选共享其额外重试次数 |

### 识别与终止

- OpenAI、Gemini、Anthropic、Ollama 在 HTTP 错误、JSON 和 SSE/NDJSON 中复用判定。只检查明确的协议元数据，例如 `error.code` / `type`、Azure 内层策略码、`promptFeedback.blockReason`、明确阻断的安全评级、结构化 `refusal`、`finish_reason` / `finishReason` / `stop_reason` / `done_reason`。普通 400、401、403、未阻断的评级、错误描述中的关键词和助手自然语言拒答都不是拒绝证据。未知供应商的自定义文案不做猜测。
- [错误对象](../../src/plugins/llm-router/openai-driver.ts)中的 `filterStage` 为 `input`（明确输入信号）、`output`（生成被拦截）或 `unknown`（拒绝明确，阶段不明）。保留 `sawEffectiveFrame`；同帧带有正文或工具时先拒绝、不转发该帧，之前已送出的增量无法撤回。拒绝错误不附带上游原文或端点凭据。取消仍终止调用，既不换模型也不计为上游故障。
- [路由入口](../../src/plugins/llm-router/index.ts)的图片描述收到明确拒绝时，不再用占位符继续主请求。普通描述失败仍按原规则降级；固定描述模型不外送。Decisions、ASR 和向量接口同样不转交明确被拒绝的请求。

### 健康记录与恢复

- 聊天、图片描述及判定在同一路由实例内按模型 UID 隔离。端点参数、凭据或模型有效配置变化时替换记录，旧请求只能更新旧记录。配置指纹忽略对象键顺序和目录发现时间；仅重读相同配置不会抹掉故障。最多保留 512 个模型的记录，进程重启清空，无需迁移。
- 同一模型 5 分钟内出现两次瞬态失败且期间没有成功，冷却 30 秒；较长的 `Retry-After` 可延至最多 5 分钟。计入网络、超时、限流、服务端和空响应；权限、额度、参数、上下文超限、内容拒绝、预算耗尽与调用方取消不记故障。计数基于实际尝试，包括重试，不依赖用量是否上报。
- 冷却期有可用替代就让位；到期仅放行一个正常请求试用该模型，其他并发请求用后备。成功恢复原顺序，再遇瞬态故障重新冷却；没有可用替代时只允许一个未在试用中的候选尝试一次，不绕过禁用配置。若所有候选都在试用，主聊天和判定立即报告恢复中；可选的自动图片描述则降级为 `[图片]`。`resolveModelInfo()` 只读取可用顺序，不占试用名额。

### 回合预算

普通推理循环的 `llmTimeoutMs` 从每次模型调用重新计时改为**本轮累计模型时间**，包括排队和重试，不计工具运行与审批等待。字段、单位和默认值不变。最多 `maxToolTurns + 5` 次实际模型尝试，工具调用最多 `min(40, max(4, maxToolTurns × 5))` 个，超出时在该批第一次执行前拒绝；工具轮数仍受原配置限制。临场参与的判定和生成共用三次尝试。不会为了测试恢复状态主动发付费请求。[时间与超限回归](../../tests/engine/turn-continuity.test.ts) · [队列回归](../../tests/llm-priority-gate.test.ts)

[ChatRequest 和 JudgeRequest](../../src/contracts.ts) 的可选 `attemptBudget.take()` 在请求体准备好、取消检查通过、即将调用 `fetch` 时扣一次。首发、重试、自愈、后备、自动图片描述及 Decisions 均使用调用方传入的同一对象；不写入请求体、持久状态或日志。`ATTEMPT_BUDGET_EXHAUSTED` 原样上抛，不触发网络调用、额外尝试事件或健康惩罚。`llm/attempt` 仍统计对话协议的实际尝试，`llm/usage` 不用于反推尝试次数。

## 失败行为

无有效候选时返回明确的无模型配置错误。上游错误根据状态、错误码、取消信号及是否已输出流内容分类；已输出内容后不得静默切换候选导致重复内容。协议错误不应泄露端点凭据。模型发现拒绝重定向，每个响应最多读取 4 MiB，整个发现过程默认超时 20 秒。

## 源码与验证

- 实现：[index.ts](../../src/plugins/llm-router/index.ts)、[routing.ts](../../src/plugins/llm-router/routing.ts)、[openai-driver.ts](../../src/plugins/llm-router/openai-driver.ts)、[anthropic-driver.ts](../../src/plugins/llm-router/anthropic-driver.ts)、[gemini-driver.ts](../../src/plugins/llm-router/gemini-driver.ts)、[ollama-driver.ts](../../src/plugins/llm-router/ollama-driver.ts)
- 存储：[models/store.ts](../../src/plugins/llm-router/models/store.ts)。验证 `npx vitest run tests/models-store.test.ts tests/models-catalog.test.ts tests/webui.test.ts`。
- 测试：[llm-router.test.ts](../../tests/llm-router.test.ts)、[llm-router-security.test.ts](../../tests/llm-router-security.test.ts)
- 命令：`npx vitest run tests/llm-router.test.ts tests/llm-router-security.test.ts`
- 变更证据：[四协议拒绝矩阵](../../tests/llm-protocols-filter.test.ts)覆盖 HTTP/JSON/流错误、首帧前后、误判与泄露、ASR/向量/判定；[路由恢复](../../tests/llm-router-reliability.test.ts)使用模拟请求、可控时钟和临时配置验证并发半开、配置重载、冷却与无替代、共享预算和尝试事件。两组新增测试共 30 项通过；下列定向回归共 13 个文件、142 项全部通过，ESLint 通过。验证未连接外部模型。回归命令：`node_modules/.bin/vitest run tests/llm-router*.test.ts tests/llm-protocols*.test.ts tests/llm-decisions.test.ts tests/llm-embed-*.test.ts tests/llm-priority-gate.test.ts tests/llm-max-output-tokens.test.ts --maxWorkers=2`；静态检查：`node_modules/.bin/eslint src/plugins/llm-router tests/llm-router*.test.ts tests/llm-protocols*.test.ts`。本子任务不单独执行全仓检查、类型检查或构建。

## 复核：Anthropic 仅有工具帧时的输出截断

收到 `tool_use` 后因 `max_tokens` 截断，且没有正文或思考时，[流式驱动](../../src/plugins/llm-router/anthropic-driver.ts)原先在检查可用内容之后才丢弃工具调用，使路由误报空响应并重试。现在先排除截断调用，再按已有有效帧终止；不执行参数、不重试、不切换候选，也不计为空响应健康故障。正常工具流、非流式处理、接口和持久状态不变。[模拟流回归](../../tests/llm-anthropic-truncation.test.ts)验证连续两次各只发出一次请求，主模型不降级。连同协议及拒绝矩阵共 3 个文件 42 项通过（Vitest `--maxWorkers=1`），驱动与新增测试通过 ESLint。未连接真实供应商或执行全仓门禁。

## 复核：自动图片描述的半开名额被占用

非视觉聊天启用自动图片描述时，若唯一视觉候选冷却到期后正由另一请求试用，[`RouteHealth.select()`](../../src/plugins/llm-router/health.ts) 会在首次迭代时抛错。此前错误越过循环体，中断主聊天。现在 [`captionOneImage()`](../../src/plugins/llm-router/index.ts) 将候选选择的普通失败也转为空描述，`captionImagesForNonVisionCandidate()` 用 `[图片]` 替换原图后继续主请求。未发出视觉请求不扣预算、不产生 `llm/attempt`，也不另行探测。取消、`CONTENT_FILTER` 和 `ATTEMPT_BUDGET_EXHAUSTED` 仍终止调用。候选回退顺序、接口与持久状态不变。

[并发回归](../../tests/llm-router-reliability.test.ts) 用模拟时钟和请求替身复现了修复前的“模型恢复请求正在进行”。修复后，并发请求仅发出一次带占位符的主聊天，原试用请求仍使用成功的描述。`node_modules/.bin/vitest run tests/llm-router-reliability.test.ts tests/llm-router-image-caption.test.ts --maxWorkers=1 --no-cache` 共 17 项通过；`node_modules/.bin/eslint src/plugins/llm-router/index.ts tests/llm-router-reliability.test.ts` 通过。按本次验证范围，未连接真实供应商，未运行全仓检查、类型检查或构建。
