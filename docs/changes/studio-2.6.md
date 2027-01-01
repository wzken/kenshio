# Kenshio 2.6.0 · 插件、QQ 检测、缓存与主备路由

## 入口与操作

| 入口 | 此前 | 当前 |
| --- | --- | --- |
| [插件](plugin-controls.md) `#extensions/installed` | 按预设用途归组，再在组内选模块 | 源码部署每个扩展一张卡。右上角置顶和启停；底部打开页面、热重载、配置，更多菜单里查看数据位置、快照与日志设置。失败插件单列，核心服务另列。 |
| [QQ 社交与感知](qq-detection.md) `#ext:ext-qq-notify` → 能力检测 | 只显示本地动作和事件 | 按 OneBot 实例只读查询版本、登录、运行状态、图片与语音能力；没有实际回执就标为未检测或未知，不试发消息。 |
| [数据与日志](cache-stats.md) `#observability/stats` | 费用估算经常缺价，趋势固定 24 小时 | 以输入缓存命中率取代费用展示。可选 1 小时、1 天、3 天、1 周、30 天，联动真实入账消息趋势、平台排行、AI 用量趋势和模型/会话前十名。 |
| [模型提供商](route-pickers.md) `#models/routing` | 选主模型后才出现备用选择器 | 6 个任务同时显示主、备选择器，可先选备用、单独清除或交换。只保存改动角色，冲突保留草稿。取消或已有流式增量后不切换。 |

## 插件数据实际存放方式

默认从项目根目录下的 `data/` 读取。按用途和插件隔离，不是一插件一份数据库。路径以默认的源码部署为例，文件按需创建；自建插件可以有自己的约定。

| 类型 | 默认位置及隔离方式 |
| --- | --- |
| 配置与开关 | `plugin-configs.json` 以插件稳定 ID 为键。未改过的默认值可只来自源码。`plugin-schemas.json` 记录密钥字段名，不是密钥值。 |
| 私有文件 | `plugin-data/<插件 ID>/`。如 `ext-webchat/sessions.json` 和 `messages/`、`ext-qq-actions/audit.jsonl`、`ext-subagent/background-tasks.json`。 |
| 共享 SQLite | `memory.db` 默认共用。账本及媒体、`ext_cron_*`、`kb_*`、`usage_metrics`、`obs_*`、`ext_research_calls` 各用独立表；`plugin_cache` 以 `(owner,key)` 隔离。 |
| 根目录和专用服务 | MCP 在 `mcp-servers.json`，托管技能在 `skills.json`，本地技能在 `skills/`。子代理角色和执行历史为 `agents.json`、`history.json`。模型来源与路由在 `endpoints.json`，目录在 `model-catalog.json`。音色使用 `tts-voices/`。 |
| 文件工作区和缓存 | `workspaces/<会话哈希>/` 按会话隔离；常规文件缓存位于 `cache/<插件 ID>/`。媒体文件位于 `media/blobs/`。缓存不等于持久备份。 |
| 代码和浏览器 | `plugins/` 是项目根目录下的代码；`data/plugin-history/` 是源码快照，不包含业务数据。插件卡片置顶保存在当前浏览器的 `kenshio:installed-plugin-pins`，与侧栏置顶相互独立。 |

[插件管理器](../../src/plugins/webui/plugin-manager.ts)传入宿主数据根路径，[私有存储](../../src/plugins/storage-sqlite/index.ts)另提供插件目录和[缓存](../../src/plugins/storage-sqlite/plugin-cache.ts)。卡片提示是默认位置说明，不扫描用户文件、不返回凭据。停用不是卸载或清空；配置、业务文件和数据库应一起备份，切勿公开包含令牌的配置。维护包有排除项，不能替代完整目录备份。

## 验证与范围

- 对照 Dashboard Layout Skill 设计：插件为独立操作对象，桌面双列、移动单列；统计为通栏指标和 8:4 趋势与排行；QQ 实例与详情同屏联动，保留深浅主题。没有从截图复制插件、账号、统计数字或市场数据。
- [消息查询](../../src/studio/message-stats.ts)只聚合当前范围经隐私墙授权的真实入站原话；不从模型重试估算消息数。缓存按总命中 token 数除以总输入 token 数，零分母显示“—”。详见[统计口径](../subsystems/observability-usage.md)。
- 隔离浏览器验证置顶、启停、配置保留、重载与页面跳转，按范围切换统计，使用模拟 OneBot 检查能力，使用本地模型替身先选备用、选主模型、交换、保存、刷新，再验证主模型返回 503 后备用模型实际响应。模拟环境不能证明任何真实账号或供应商的可用性。
- 无存储迁移、无旧版本兼容入口，SDK 仍为契约 3。宿主、控制台、发行插件请同版部署；历史维护包保留在原版本下，[同版恢复限制](strict-ops.md)不变。
- `npm run check` 12 步全部通过，256 个测试文件、2752 项测试，核心结构覆盖 202/202。7 个独立包的预审、安装、启停及冷启动验证通过。原 5340 服务完成桌面和移动视口只读复核，20 个扩展在运行，模型、MCP、插件开关及机器人配置与切换前一致，主库结构和账本行数未变化。验收时 OneBot 未启用，模型目录为空；未连接真实 QQ 或调用外部模型。
