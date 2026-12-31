# 新建 MCP 服务首次同步与工具启用

## 触发与可观察行为

[装配](../subsystems/profiles.md)和[回合工具选择](../subsystems/runtime-turns.md)契约不变。本记录补充[原 MCP 审核流程](mcp-skills-v23.md)，仅更改插件的新建路径。

| 情况 | 原行为 | 当前行为 |
| --- | --- | --- |
| 新增启用的服务，不带手工工具声明 | 保存后手动同步，再逐个确认 | 默认勾选「首次同步后启用全部工具」，保存后立即拉取各页，校验并落盘后直接注册。可取消勾选，恢复原流程。 |
| 同步未完成 | 无自动同步 | 保存和首次同步分别提示结果。分页失败不发布部分工具；可点「同步」重试。服务变更、删除或卸载仍取消旧请求。 |
| 修改服务或后续同步 | 新增、变更待确认 | 维持审核。普通保存可以停用工具，不能重新开启已停用工具；启用须走签名或审核标识校验。无 id 的新建与已有标识冲突时提示更名。 |

## 接口与持久状态

- [面板 `saveMcp`](../../web/src/views/McpSkillsPanel.tsx) → [插件 `POST /mcp`](../../plugins/ext-mcp-skills.ts) → `inspect` → `run` → `McpChannel.list` → `compareTools` → 原子写盘 → `rebuildMcpTools`。新建可传布尔 `autoEnableFirstSync`，默认开启；禁用服务或手工提供工具声明不自动信任。自动同步返回 `{ ok: true, server, initialSync: { ok, error? } }`，外层表示保存成功，内层表示同步结果。失败信息及请求头仍脱敏。
- `mcp-servers.json` 数组格式不变，无迁移。仅新服务在首次成功前持久化 `autoEnableFirstSync: true`，未定义表示无授权；既有记录即使没有工具也不补标记。首次成功（包括空列表）即消费标记。连接地址、协议、请求头变化以及停用服务会撤销标记；同连接测试不消费标记。重启按已持久化状态注册，不自动发起网络请求。
- 保留握手、域名与重定向校验、工具选择、权限、工具签名和容量限制（最多 64 页、64 个工具及累计 1 MiB）；启用不表示常驻。超出工具上限时提示截断。外部改写导致持久化冲突时不覆盖文件，不挂载未保存的发现结果。

## 验证与审查

- `./node_modules/.bin/vitest run tests/plugins/ext-mcp-skills.test.ts`：临时目录与本地模拟服务验证分页、中文名称区分、启动恢复、失败重试、空列表、禁用、手工定义、连接变化、文件冲突、审核、协议、脱敏及取消。符号链接和超限技能告警是预期拒绝路径。
- `./node_modules/.bin/eslint plugins/ext-mcp-skills.ts web/src/views/McpSkillsPanel.tsx tests/plugins/ext-mcp-skills.test.ts` 和对应 `git diff --check` 通过。已沿保存、重试、加载、注册和确认入口核对状态转移。
- [集成验收](studio-2.5.md)使用本地模拟服务。无附加后台轮询或批量放行后续变更。
