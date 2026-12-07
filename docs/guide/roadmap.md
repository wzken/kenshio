# 路线图与演进方向

Kenshio 坚持「单机单文件、低 Token、强隔离、可观测」的核心定位。本页记录 v2 已完成的关键里程碑、下一阶段计划推进的能力，以及我们明确不做的边界。

## 已完成里程碑（v2.0 – v2.1.13）

| 领域 | 已交付能力 |
| :--- | :--- |
| **认知记忆与隐私** | 单文件 SQLite 认知 DAG（`atoms` / `links` / `core_blocks`）、FTS5 + `sqlite-vec` 768 维多路 RRF 融合、fail-closed `PrivacyWall`、确定性 `SUPERSEDES`、云端低价 `Distiller`、记忆星图与工作记忆三视图 |
| **上下文与 KV-Cache** | 4 段式工作记忆（稳态锚点 / 近期现场窗 / 动态尾槽 / 当前刺激）+ 四级防爆管线（超大工具输出落盘 Spill、零 LLM 成本 Pruner、旧图路径降级、摘要压缩）与重复调用温和提醒 |
| **多协议模型路由** | OpenAI 兼容 / Gemini / Anthropic / Ollama 接入，服务商与 8 种任务角色解耦（`chat` / `vision` / `distill` / `judge` / `coding` / `embed_text` / `embed_vision` / `asr`），端点能力探测与运行时 400 Quirks 自愈 |
| **执行安全与沙箱** | 内置受限 Linux 单容器沙箱 + 可选 Docker `internal: true` 断网无密钥 Python/Bash Sidecar（`ext-sandbox`）、会话工作区 `present_artifact` 显式交稿、`SafetyGate` 硬守卫与高危动作一次性确认码 |
| **WebUI 控制台** | React 19 + Vite 7 + Tailwind v4 单页控制台：独立 WebChat 聊天台（真 SSE 流式、中断生成、右侧产物预览抽屉）、人格中心（工具白名单/开场对话/删除解绑/演化审批）、知识库（切片编辑与删除）、MCP & 技能（`.md`/`.zip` 上传导出）、可观测性（Token/缓存/Trace/宿主机指标/脱敏日志 ZIP 导出）、TOTP 2FA 与恢复码登录 |
| **插件体系与门禁** | 唯一公共入口 `#kenshio/sdk`、Cordis `ctx.bail('tools/guard')` 单调守卫、`npm run check` 全链路交付门禁（类型检查、全量单测、80 场景离线评估基线、契约同步与死接线检测） |

## 下一阶段计划（Next Up）

以下方向契合 Kenshio 的轻量私有架构，按实用优先级逐步落地：

### 1. 嵌入式 WebChat 挂件与受限外部 API
- 提供独立作用域的 **Scoped API Token**（只读健康检查、触发指定任务或单会话对话），不暴露主控制台管理员会话。
- 支持通过轻量 `<script>` 或受限 `iframe` 将 WebChat 对话框嵌入个人博客、文档站或内网门户，方便外部快速试用。

### 2. 插件声明式 Subagent 模板
- 在现有 `ext-subagent` 基础上，允许业务插件通过 `#kenshio/sdk` 注册专用 Subagent 模板（预设角色提示词、模型角色、只读工具白名单与超时上限）。
- 让主 Agent 可按任务类型委派给特定领域的轻量专家子代理，同时保持防递归与上下文隔离。

### 3. 双轨接入拓展（Milky 与更多渠道）
- 依托 `PlatformManager` 已完成的传输地址 `endpoint` 与认知域 `scopeKey` 解耦设计，在保留 OneBot v11 的同时补充 Milky 协议端支持（与 OneBot 共享 `qq:` 记忆域）。
- 视需求以独立插件形式提供邮件（IMAP/SMTP）或企业微信智能机器人适配器，不侵入认知内核。

### 4. WebChat 交互细化
- 会话内临时切换模型与「换模型重新生成」，无需修改全局默认绑定。
- 知识库多文件拖拽上传与分阶段进度回显（解析 → 切片 → 向量化）。
- 沙箱生成的图表/图像支持模型自检闭环（`reviewImages`），在发给用户前先核对排版与标签。

## 设计取舍：明确不做的方向

清晰的边界比堆砌功能更重要。以下方向与 Kenshio 的架构原则冲突，暂不纳入路线图：

- **中心化公有云 SaaS 托管**：Kenshio 面向自托管与隐私优先场景，所有记忆与媒体资产默认留在用户自己的单文件 SQLite 与本地卷中。
- **重型桌面客户端 / 桌宠**：不额外维护 Electron/Tauri 桌面端，浏览器 WebUI（含移动端响应式适配）与即时通讯渠道已覆盖日常交互。
- **跨进程插件运行时沙箱**：Kenshio 明确将 `plugins/` 定义为受信代码；需要强隔离的不可信代码执行统一交给 `ext-sandbox`（内置 Linux 沙箱或独立断网无密钥 Docker Sidecar），避免引入复杂的跨进程 IPC 序列化与运维负担。
- **AI 运行时热改宿主代码**：保留开发/CI 期的 `npm run check` 与离线评估门禁，不在生产运行态允许模型自动修改并热重载宿主核心文件。

> 如果你有新需求或发现了文档与实现不一致的地方，欢迎先查看 **[什么是 Kenshio](#what-is-kenshio)** 或 **[插件开发指南](#plugin-dev)**，也可以直接通过编写独立插件在本地扩展。
