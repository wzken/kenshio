# 什么是 Kenshio（栞汐）

**Kenshio（栞汐）** 是一个基于 `@deepseek-ai/cordis` 微内核的轻量、低 Token、具备长期认知记忆与安全沙箱执行能力的个人及群聊 AI 助手框架。

它运行在 **Node.js ≥ 22.18** 原生 TypeScript 类型剥离环境中，无需编译步骤、无需外部数据库集群，用单个本地 SQLite 文件承载全部记忆图谱、混合检索与审计记录，并自带现代化的 React 19 WebUI 控制台。

## 核心设计特点

### 1. 务实缓存优先的四段式工作记忆
Kenshio 将每轮发送给大模型的上下文严格切分为四段，在保证召回准确度的同时最大化云端 KV-Cache 命中率：

1. **稳态锚点（Segment 1）**：人格设定、常驻工具 Schema 与低频核心块（几乎零变动，长期命中缓存）。
2. **近期现场窗（Segment 2）**：按固定窗口下限对齐的近期活跃对话与群旁听上下文。
3. **动态召回尾槽（Segment 3）**：本地 SQLite FTS5 + `sqlite-vec` 热冷向量 + 认知图谱 + 成员别名的多路 RRF 融合结果，强制经过隐私墙过滤。
4. **当前刺激（Segment 4）**：本轮最新消息、引用/转发展开与多模态富化文本。

### 2. 单文件 SQLite 认知 DAG 与记忆星图
- 所有发言（`Utterance`）、长期事实（`Claim`）与跟进指令（`Directive`）以有向无环图落在单文件 `memory.db` 中。
- 支持确定性 `SUPERSEDES` 事实更替（新事实自动覆盖旧偏好，不靠大模型猜）。
- 内置 **认知中心** 三视图：**记忆星图（Space）**、**工作记忆（Working Memory）** 与 **执行流（Flow）**，让记忆透明可查、可手动编辑。

### 3. 严格隐私墙与隔离沙箱
- **隐私墙（PrivacyWall）**：群聊仅可见公共与本群记忆；私聊仅可见公共、本人私聊及 30 天内授权成员的群聊记忆，退群即时收权。
- **隔离代码沙箱**：Python 与 Bash 代码默认在容器内置的受限 Linux 沙箱中运行，也可在 Full 档位切换为独立断网、非 root、无密钥的 Docker Sidecar 容器，仅共享会话工作区；生成的图表、Excel、PDF 经 `present_artifact` 直接回传聊天窗口。
- **单调工具守卫**：所有工具执行前均经过 Cordis `ctx.bail('tools/guard')` 同步否决与权限链检查，高危 QQ 群管动作支持一次性确认码。

### 4. 纯本地微内核与现代 WebUI
- 一级工作台内置 **聊天测试台**、**配置中心（热生效）**、**模型与路由**、**认知与媒体**、**插件与能力（MCP / Skills）**、**数据与日志** 与 **系统维护**。
- 业务插件统一通过 `#kenshio/sdk` 接入，支持 WebUI 一键启停、单插件日志调级与源码热重载。

## 系统架构概览

```text
消息接入层 (PlatformManager)
  ├── OneBot v11 (NapCat / Lagrange) ──► qq:<chatType>:<id>
  └── WebChat 控制台 (SSE 流式)      ──► web:<chatType>:<id>
          │
          ▼
显式状态图引擎 (TurnRunner · 8 节点)
  入站富化 (MediaVault) ─► 安全/唤醒/治理门控 ─► 4 段工作记忆编译
          │
          ▼
推理与工具执行环 (ReasonLoop + ToolRegistry)
  ├── 多协议模型路由 (OpenAI / DeepSeek / Anthropic / Gemini / Ollama)
  ├── 8 种任务角色 (chat / vision / asr / distill / judge / coding / embed_*)
  └── 插件生态 (#kenshio/sdk · MCP · Agent Skills · 断网沙箱)
          │
          ▼
单一写者账本与投递 (SQLite WAL + FTS5 + sqlite-vec + EffectDispatcher)
```

## 快速阅读路线

- 第一次部署并打开控制台？先看 **[WebUI 控制台指南](#webui)**。
- 想接上 DeepSeek / OpenAI / Gemini / Ollama？看 **[接入大模型服务商](#providers)**。
- 想接入 QQ 群聊与私聊？看 **[接入 QQ（OneBot v11）](#platform-qq)**。
- 想自己写工具、定时任务或扩展页？看 **[插件开发指南](#plugin-dev)**。
- 想了解已完成里程碑与下一阶段计划？看 **[路线图与演进方向](#roadmap)**。
