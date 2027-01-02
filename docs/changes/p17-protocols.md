# P17：工具流归属、Gemini 配对与 MCP 结构化结果

## 触发条件与可观察行为

| 输入 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| OpenAI 兼容流先给索引 1，后续同 ID 漏索引，两次都带 `ping` | 名称直接相加，或把后半段参数分给第 0 项 | 同一个调用只执行一次。稀疏索引按数值排序，未给索引的独立调用按出现顺序排在其后。参数逐帧原样拼接，两个 `1` 仍为 `11`。 |
| 多个调用无法归属某个分片、ID 与索引绑定冲突、工具流丢帧或没有结束标记 | 可能覆盖已有 ID、把分片挪给另一项，或按已经收到的内容执行 | 整批在工具执行前失败，返回不带参数的 `MALFORMED_RESPONSE`，按已收到有效帧处理，不重试、不切换模型。`[DONE]` 或可识别的停止原因均可终结流；`length` 仍剥离工具。仅参数 JSON 损坏时仍走原 `parseError` 纠错路径。 |
| Gemini 同名并行、结果逆序或混有无 ID 的旧接口 | 回送调用与结果时均丢弃 ID | 只有来自 Gemini 且通过检查的原始 ID 同时进入 `functionCall.id` 和 `functionResponse.id`。本地补号和无来源的旧消息不传 ID；重复 ID、结果重放或错名不按顺序猜配。 |
| MCP `content` 缺失、空数组或没有有效块，另有 `structuredContent` | 空数组输出空串，缺字段时可能输出整个响应封套 | 只输出结构化值的 JSON（含 `0`、`false`、中文、`{}`），保留 `MCP Error: `。有效文本、图像、音频、资源或资源链接优先，不再附加重复 JSON。 |

## 运行路径与状态

- [模型路由](../subsystems/llm-router.md)的 [routing](../../src/plugins/llm-router/routing.ts) 调用 [OpenAI 驱动](../../src/plugins/llm-router/openai-driver.ts) 的 `consumeSseStream`。`streamingToolCalls` 的索引表和上游 ID 表只在本次响应内有效，补造 ID 在组装完成后分配，不参与分片定位。无索引和 ID 时只接受单路续帧。名称区分重复、累积前缀与追加片段，不按任意首尾重叠裁剪。非累积 ID 片段需要稳定索引及仍在拼接头部的证据；无法判定的兼容代理可能被拒绝。工具声明只用于消歧，授权仍由[回合编排](../subsystems/runtime-turns.md)和工具注册表负责。
- [Gemini 驱动](../../src/plugins/llm-router/gemini-driver.ts) 从 JSON 和 SSE 提取非空可见 ASCII 原始 ID，避开与合成 ID 的碰撞。[ToolCall](../../src/contracts.ts) 的可选 `geminiCallId` 经 [reason-loop](../../src/engine/reason-loop.ts) 保留；[sanitize](../../src/plugins/llm-router/sanitize.ts) 仅在 Gemini 协议且其与本地调用 ID 一致时标记来源（不可 JSON 序列化的 Symbol）。仅与紧邻的工具结果配对，下一轮清空映射。无来源时继续使用旧版无 ID 形式，不能从补号前缀推断来源。其他协议不传该标记，调用参数之外不复制供应商签名或任意响应字段。
- [MCP 插件](../../plugins/ext-mcp-skills.ts) 在既有 `call → channel.rpc('tools/call') → formatMcpResult` 路径中选择结果。结构化值为 `null` 或未提供时不走 JSON 回退。响应仍受 1 MiB 传输上限约束，错误前缀与正文合计超过 32,768 个字符仍按原逻辑截断并附提示，截断后不保证是完整 JSON。没有新增网络请求、调用重试、注册名或权限变化。
- SDK 版本仍为 3，无持久状态、迁移、配置、审批或工具执行权限变更。用户取消与既有模型拒绝分类不变。

## 验证与审查

[P17 回归](../../tests/p17-protocols.test.ts) 用内存 `fetchImpl` 替身和本地工具计数验证调用次数、参数、失败不回退和 Gemini 第二轮真实请求体；MCP 直接验证格式化函数。首轮发现同索引由 `first` 换成 `second` 且首帧无参数时会把两个 ID 拼接后执行，收紧头部判定后，该用例为一次模型请求、零工具执行。

在仓库内设置隔离的绝对 `TMPDIR` 后：

```sh
node_modules/.bin/vitest run tests/llm-protocols.test.ts tests/llm-protocols-filter.test.ts tests/p17-protocols.test.ts --maxWorkers=1 --no-cache
node_modules/.bin/eslint src/plugins/llm-router/{openai-driver,gemini-driver,sanitize}.ts plugins/ext-mcp-skills.ts tests/p17-protocols.test.ts
```

三文件 **67 项通过**（P17 新增 26 项、原协议 21 项、拒绝矩阵 20 项），ESLint 通过。核对了协议驱动、消息清洗、回合复制和执行前拒绝路径。按本轮隔离要求未连接真实服务或读取运行数据，未启动需监听端口的 MCP 集成套件，也未运行全仓检查、类型检查或构建。MCP 传输上限和调用授权仅核对既有源码，不作在线验证结论。
