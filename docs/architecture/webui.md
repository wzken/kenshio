# Studio 控制台、扩展与验证

> [架构总览](../ARCHITECTURE.md) · §12–§14。首次登录、接入平台和配置模型见[控制台指南](../guide/webui.md)。

## 12. Studio 工作台与扩展控制页

### 12.1 请求、登录与导航

控制台位于 [web/](../../web/)，使用 React、Vite、Tailwind 与基于 Base UI 的组件。`npm run build:ui` 输出静态资源至 `public/`。[Vite 配置](../../web/vite.config.ts)把第三方模块合入单个 `vendor` chunk，避免循环导入的初始化顺序问题。

1. **请求进入宿主**。[HTTP 入口](../../src/plugins/webui/index.ts)统一接收 `/api/*`，规范化路径，校验 Host、Origin 和跨站请求标记，再鉴权并按路由分发。非上传白名单写请求须使用 `application/json`。关闭鉴权不等于开放控制台，无鉴权白名单只允许 `GET /api/auth/status` 和 `GET /api/status`，状态响应隐藏扩展页面与路由归属。
2. **登录与持久化**。[会话管理器](../../src/plugins/webui/auth-session.ts)接受 `X-Kenshio-Token`、`Authorization: Bearer` 或 `HttpOnly; SameSite=Lax` 的 `kenshio_session` Cookie。默认会话时长 24 小时，最多 1000 条。`data/webui-sessions.json` 只保存令牌 SHA-256 摘要和过期时间，以权限 `0600` 写入临时文件再替换。文件损坏时禁用本次进程的会话持久化，不覆盖原文件。登录会话不是 Bot 管理员凭证。
3. **配置与二次验证**。缺少 `data/system.json` 可执行首次初始化；已有配置损坏时不能将其当成首次登录。启用 TOTP 须有有效密钥，颁发会话前持久化已用时间步，重启后同一步不能复用。验证见 `tests/system-settings.test.ts`、`tests/webui-auth-session.test.ts`、`tests/webui-authdisabled-v2110.test.ts` 和 `tests/plugins/webui-totp-state.test.ts`。
4. **页面与路由归属**。内置插件通过 `studioRoutes` 声明端点；Profile 装配时检查方法、路径和所有者。插件停用后撤销其注册，已登录请求访问缺席接口会收到 404。外部扩展请求使用自己的命名空间，不获取主控制台令牌。

[路由表](../../web/src/navigation.ts)解析 `#<nav>`、`#<nav>/<subTab>` 和 `#ext:<plugin>`。工作台省略二级路由时使用默认分区；未知分区和多余路径段回到总览。导航根据实际注册的服务显示入口。窄屏提供底栏与抽屉，聊天有独立入口。`#bots/platforms` 管理连接；`#observability/conversations` 查询[已保存的对话](../subsystems/conversations.md)，与网页聊天历史分离。

[记忆与媒体工作台](../changes/memory-workspace.md)的记忆、媒体、工作记忆与决策页共享已确认的会话键，离开后释放，不把会话键写入 URL 或本地存储。公共库和全部范围不会随会话选择传播。

| 路由 | 实现与边界 |
| --- | --- |
| `#cognitive/space` | [记忆首页](../../web/src/views/cognitive/SpaceLens.tsx)展示体检和概览。主入口另有 `space/portraits`、`space/list`、`space/care` 和 `memory`。按完整 `scopeKey` 查看记录和来源，独立人格不混入。 |
| `#cognitive/space/<tool>` | [分组导航](../../web/src/components/MemoryNavigation.tsx)只认白名单。高级工具包含 `graph`、`reviews`、`connection`、`proactive`、`dream`、`retention`、`lab`、`eval`、`quality`、`cost`、`maintenance`。切换会话重建内容，星图、流程和工作记忆等重型组件在进入后才加载。 |
| `#cognitive/media` | `MediaVaultView` 区分当前会话、公共表情库和全部范围。相同摘要按 `(sha256, scope_key)` 分开保存描述、审核和角色。编辑须指定作用域，全部范围禁止直接上传和批量写入。 |
| `#cognitive/personas` | 查看人格指令、工具权限与绑定；编辑检查版本，绑定目标单独选择。 |
| `#cognitive/wm` | `WorkingMemoryLens` 展示最近七天最多 36 个已组装样本，区分零值与无样本。可按权限测试回忆、编辑核心块和查看跟进。 |
| `#cognitive/flow` | `FlowLens` 读取 `ExplicitStateGraph` 拓扑和 `turn_traces`，展示时间线、流程图与假设推演。未选会话不自动查询全部范围，推演不向平台发送消息。 |
| `#cognitive/memory` | 区分当前生效、待重启和未保存的设置。参见[长期记忆模式](../subsystems/ledger-privacy-recall.md)。 |

媒体预览通过鉴权请求取得 Blob。响应使用 `nosniff` 和限制性 CSP，浏览器生成对象 URL 后应及时撤销。ZIP 导入默认限制上传及解压预算各 64 MiB、清单 1 MiB、媒体条目 500 个、单个媒体 32 MiB，通用文件另有 20 MiB 上限；写入前核对格式、哈希和范围。

WebChat 根据 `present_artifact` 的结构化 `deliverables` 展示产物。路径须核实真实位置，交稿上限 20 MiB；下载已交付附件不代表[整个工作区已授权](../changes/workspace-access.md)。`action-card` 的 `prompt` 和 `navigate` 必须经用户点击，导航只接受白名单工作台路径，不接受独立插件书签；非法卡片按普通代码块展示。

[App.tsx](../../web/src/App.tsx)编排页面和扩展元数据；鉴权、实时日志、审批轮询和扩展 SSE 代理由独立的 Hook 管理。`401` 触发 `kenshio:unauthorized` 并清理会话和连接。扩展置顶和[主题偏好](../changes/studio-palettes.md)保存在当前浏览器，不改变服务端插件配置。主题入口为 `#system/appearance`，明暗色值由[配色定义](../../web/src/lib/palettes.ts)提供。

### 12.2 插件界面扩展机制（`ctx.webui`）

「插件 → 已安装」按实际扩展展示卡片，异常项与核心服务单列。[ZIP 和 GitHub 固定提交安装](../plugin-packages.md)先预审清单和静态表单，此时不导入模块，新安装默认停用。独立目录包可重装、换源和卸载，随仓源码仅可停用并按选项清理，核心服务不可卸载。见[清理范围](../changes/plugin-removal.md)。

1. **Schema 表单**：插件导出 `schema`，可声明文本、数组、数值、布尔、选项和模型等字段。`secret: true` 用于脱敏，不表示凭据已加密存储。
2. **卡片动作**：`registerAction` 注册单次动作，如清空插件自己的缓存。操作仍须在服务端核实权限。
3. **独立页面**：`registerPage` 注册 `view`、`html` 或 `htmlFile`。内置 `view` 由宿主按[白名单](../../web/src/views/extensions/view-keys.ts)选择 React 视图，包括 `cron`、`knowledge-base`、`persona-center`、`qq-social`、`research`、`subagent`、`tts`、`workspace`。

第三方 HTML 页通过 `/ext/{pluginName}/_t/{pathToken}/` 载入 iframe，仅授予 `allow-scripts allow-forms allow-downloads`，不授予 `allow-same-origin` 或 `allow-modals`。页面响应限制嵌套来源、对象加载与缓存。宿主注入主题和 `window.KenshioBridge`，通过 `postMessage` 代理鉴权请求及 SSE 订阅。扩展页不要直接调用 `/api/ext/...` 或依赖原生模态框；危险操作须在页内显式确认。详见[扩展页开发](../guide/plugin-webui.md)。iframe 隔离的是浏览器页面，不是服务器上的插件代码。

### 12.3 高危操作审批（`ctx.approval`）

工具拦截链返回 `{ kind: 'ask' }` 或人格演化请求审批时，调用 [approval 服务](../../src/plugins/approval/index.ts)。

- **结论**：只有 `allowed-once` 授权本次操作；`rejected`、`cancelled`、`unavailable` 均不得继续。
- **响应者**：策略为 `never` 时拒绝。可使用 `registerAnswerer` 应答链，或由有活跃订阅的人工队列通过 `GET /api/approvals` 与 `POST /api/approvals/:id/decide` 处理。没有应答渠道时不默认放行。
- **审计**：`approval/asked` 与 `approval/decided` 以 `requestId` 关联。超时或调用方取消不会获得授权。

## 13. 开发验证

本地与 CI 共用 [npm run check](../../scripts/check.mjs)：依次检查后端、WebUI 和文档站类型，运行 Vitest、功能清单、离线评估基线、结构覆盖、Lint、契约文档、API 接线和死接线校验，最后构建 WebUI。运行时安装的插件不由这些开发期检查提供安全保证。

| 定向用例 | 覆盖要点 |
| --- | --- |
| `tests/ledger/` | 证据、更替与回滚，隐私墙和人格分区，四段工作记忆，召回与蒸馏 |
| `tests/engine/` | 状态图、串行与取消、工具权限、投递与补账、主动调度、重演 |
| `tests/runtime/`、`tests/adapters/` | 平台寻址、能力降级、附件与网络安全、媒体富化和清理 |
| `tests/studio/` | 控制台路由、视图、筛选范围和批量操作 |
| `tests/architecture-v2.test.ts`、`tests/boot-state-machine.test.ts` | 插件边界、普通模式冷启动、崩溃保护与安全模式 |
| `tests/eval/v2-parity.test.ts`、`tests/plugin-contract-doc.test.ts` | 评估基线和 SDK 文档同步 |

## 14. 集成验证

[CI 工作流](../../.github/workflows/ci.yml)还包含两项独立的容器测试，不属于 `npm run check`：

- **沙箱**：验证默认单容器执行器、独立边车鉴权，以及不同会话工作区之间的隔离。
- **WebChat 记忆**：运行 [webchat-memory.mjs](../../scripts/smoke/webchat-memory.mjs)，用模拟端点、临时命名卷和真实应用验证蒸馏、证据、会话间隔离、配置脱敏及容器重建后的持久化。测试配置也须符合[模型存储格式](../subsystems/llm-router.md)。

产品计划单独维护在[路线图](../guide/roadmap.md)，不作为已支持能力的依据。
