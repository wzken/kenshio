# 模型路由与协议驱动

## 职责与边界

`llm-router` 实现 `LlmService`，解析模型目录与端点配置，按任务角色选择候选并调用相应协议 driver。模型路由不负责编译 Kenshio 工作记忆；回合上下文由 Turn Runner 提供。上游错误分类、重试和候选回退在路由层协调。

## 主运行路径

`src/engine/reason-loop.ts` 通过 `LlmService.chat()` 发起对话；`src/plugins/llm-router/index.ts` 解析配置、角色和候选；`src/plugins/llm-router/routing.ts` 整理请求、驱动重试和候选执行；`dispatchChatByProtocol()` 将请求交给 OpenAI、Anthropic、Gemini 或 Ollama driver。driver 解析文本、工具调用、流和供应商返回的 Token 用量。

## 状态与契约

- 端点与模型目录是路由配置的来源。模型 UID 标识 endpoint 与模型，usage 记录实际执行的 model UID。
- `llm-router` 持有 `endpoints.json` 和 `model-catalog.json` 的模型存储。Studio 在「模型与路由 → 模型提供商 → 模型配置 JSON」通过 `/api/models/config` 读写整表配置。模型模块使用与细粒度接口共用的写队列，保存成功后重载模型路由。WebUI 执行会话鉴权和同源检查。响应隐藏端点 API Key、访问令牌、敏感请求头和 URL 中的用户名与密码。保存时根据保留标记从磁盘恢复凭据。URL 的保留标记仅适用于同一端点上原有的 URL。POSIX 上写入端点文件及备份时采用 `0o600` 权限。端点文件损坏时，整表读写均返回 500 并保留原文件。
- `llm-router` 使用磁盘配置目录时，通过 WebUI 的保留路由注册 `/api/models` 下的模型控制接口。WebUI 在分发前执行会话鉴权和同源检查。卸载路由插件会撤销这些接口，后续请求返回 404。
- `POST /api/models/embedding/rebuild` 通过召回插件提交重建。探测向量须来自当前文本模型且长度等于 `hotDim`。缺少回填服务时返回 503，无当前档位或探测期间切换模型或 `hotDim` 时返回 409，探测失败或模型及维度失配时返回 502。参见[向量回填契约](./ledger-privacy-recall.md)。
- `LlmUsage.promptTokens` 是输入 Token，`cachedTokens` 是输入中的缓存子集，`completionTokens` 是输出 Token。不同供应商字段先归一到此结构。
- 工具调用参数、缓存消息块、协议消息角色和流事件必须按各协议的 wire contract 序列化。
- 聊天和判定的 `priority` 缺省为 `interactive`。后台请求全局串行，收到活动交互请求时最多让路十秒，仍需等待后台槽位。等待接受请求的中止信号。蒸馏、离线整合、主动思考及主动回复和风格学习走后台优先级。
- 重试只能在尚未向调用方发出不可撤回的流式内容时进行；错误分类决定 retry、fallback 或 stop。

## 失败行为

无有效候选时返回明确的无模型配置错误。上游错误根据状态、错误码、取消信号及是否已输出流内容分类；已输出内容后不得静默切换候选导致重复内容。协议错误不应泄露端点凭据。模型发现拒绝重定向，每个响应最多读取 4 MiB，整个发现过程默认超时 20 秒。

## 源码与验证

- 实现：[index.ts](../../src/plugins/llm-router/index.ts)、[routing.ts](../../src/plugins/llm-router/routing.ts)、[openai-driver.ts](../../src/plugins/llm-router/openai-driver.ts)、[anthropic-driver.ts](../../src/plugins/llm-router/anthropic-driver.ts)、[gemini-driver.ts](../../src/plugins/llm-router/gemini-driver.ts)、[ollama-driver.ts](../../src/plugins/llm-router/ollama-driver.ts)
- 存储：[models-store.ts](../../src/plugins/llm-router/models-store.ts)、[models/store.ts](../../src/plugins/llm-router/models/store.ts)。验证 `npx vitest run tests/models-store.test.ts tests/models-catalog.test.ts tests/webui.test.ts`。
- 测试：[llm-router.test.ts](../../tests/llm-router.test.ts)、[llm-router-security.test.ts](../../tests/llm-router-security.test.ts)
- 命令：`npx vitest run tests/llm-router.test.ts tests/llm-router-security.test.ts`
