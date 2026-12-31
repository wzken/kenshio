# v2.3 · MCP 会话、工具审核与 Skills 修订

> 2.5 的新增服务按[首次同步策略](mcp-first.md)默认启用，后续同步仍执行本页的变更审核规则。

## 触发与可观察行为

扩展由[插件作用域](../subsystems/profiles.md)装配；[回合](../subsystems/runtime-turns.md)仍通过 Pipeline 选择、授权和执行工具。没有新增核心服务或配置项。

| 操作 | 原行为 | 新行为 |
| --- | --- | --- |
| 连接与检查 | 三种配置都直接 POST，SSE 等待 EOF | 2.4 必须显式指定传输。`http` 使用直接 POST；`streamable-http` 协商版本和工具能力，`sse` 通过 GET 的 `endpoint` 事件取得同源消息地址。两者均发送 `initialize` 和无 id 的 `notifications/initialized`。原先标为 SSE 但只接受直接 POST 的服务请改选 HTTP。 |
| 同步工具 | 读取第一页，新工具直接挂载 | 按 `nextCursor` 读取；最多 64 页、64 个工具，列表累计 1 MiB。超过工具数时只保留前 64 个并标记截断；重复游标、无效响应、名称冲突均拒绝本次同步。成功时移除消失项，新增或描述、输入/输出结构、行为注解变化的工具暂停挂载。 |
| 确认 | 无审核环节 | 面板展示上次新增、变更、移除的名称、变更字段、当前签名和作用域。逐项确认启用或停用，未确认不能试调。重复同步不自动放行。更换地址、传输或请求头需重新确认；跨地址不复用掩码对应的原值。 |
| 健康状态 | 仅测试记录耗时，可能由工具数量推断连接 | 展示最近实际检查/调用的时间、操作、耗时、结果及协商版本，不承诺实时在线。测试只检查列表，不替换工具。 |
| 技能 | 显示名称、来源和描述 | 显示 front matter 的 `version`、手册指纹及修改时间。托管技能展示修订号和最近变更字段；重复保存相同内容不增加修订号。本地只读项可查看、导出，不能批量删除。 |

## 接口、状态与失败处理

- [面板](../../web/src/views/McpSkillsPanel.tsx)调用[插件](../../plugins/ext-mcp-skills.ts)的 `/mcp/:id/sync` 和 `/servers/:id/ping` → `run` → `McpChannel`。同服务请求串行，握手和分页共用操作超时。协议支持 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`；不兼容或未声明工具能力不降级。按请求 id 匹配 JSON/事件流结果，单次响应上限 1 MiB。
- 会话标识和 SSE 消息地址仅存内存。过期或断线仅对协商传输的只读同步/测试重建一次，从第一页重读。`tools/call` 不重放、不跟随重定向；结果不明时应先向服务核实副作用。下一次请求重新握手。服务更新、删除或卸载时取消旧请求、释放事件流，对带会话标识的 Streamable HTTP 尽力发出 DELETE（1.5 秒上限）。逐跳公网固定解析和显式内网白名单不变；会话拒绝跨源转发。远端错误正文不回显。
- `mcp-servers.json` 仍是数组。原配置中的已挂载工具保留，首次同步按原声明比较。`diff`、`pending`、`reviewId`、签名及检查摘要随配置持久化，调用状态在内存更新，不逐次写盘。`POST /mcp/:id/confirm` 传 `{name, reviewId, enabled}`；过期审核标识拒绝。已确认工具切换启停使用 `{name, signature, enabled}`。普通设置保存不替代审核。`/tools/test` 和模型调用都由 Pipeline 执行；试调没有聊天身份，不能绕过仅管理员或会话限制。
- 2.4 的 `skills.json` 要求托管条目具有有效修订号和变更字段，旧条目不能加载；不保存历史正文。手册指纹基于内容，不含 ZIP 附件。磁盘扫描仍有 10 秒缓存，上传立即失效。`load_skill`、上下文摘要、路径与容量限制保持原约束。

## 验证与审查边界

- [本地回环测试](../../tests/plugins/ext-mcp-skills.test.ts)使用临时目录和模拟服务，覆盖协商、传统 SSE、未结束的事件响应、分页、过期重连、调用不重发、卸载、审核与权限、脱敏和技能修订。命令：`./node_modules/.bin/vitest run tests/plugins/ext-mcp-skills.test.ts tests/plugins/ext-orthogonal-v2.test.ts -t 'MCP|ext-mcp-skills'`。
- 定向静态检查：`./node_modules/.bin/eslint plugins/ext-mcp-skills.ts tests/plugins/ext-mcp-skills.test.ts web/src/views/McpSkillsPanel.tsx`。单文件插件不引入打包脚本不会收录的依赖。
- 定向结果：插件 42 项及正交测试中的 MCP 用例均通过（共 43 项，另 3 项未被名称过滤器选中），上述 ESLint 通过。符号链接和超限技能警告来自拒绝路径测试。
- 本分工未运行全量检查、构建、浏览器交互或真实第三方服务；由集成阶段统一核验。手动同步而非后台监听远程工具变化；修订摘要不是版本回滚系统。
