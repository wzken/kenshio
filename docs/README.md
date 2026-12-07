# 文档索引

> 约定：工程护栏统一以 [`../AGENTS.md`](../AGENTS.md) 与可执行门禁脚本为单一数据源；其余文档只讲架构与用法，不再重复抄写死规则。

## 入门与规范

| 文档 | 内容 | 适合谁 |
| :--- | :--- | :--- |
| [`../README.md`](../README.md) | 项目简介、快速开始、部署与安全边界 | 第一次接触 |
| [`../AGENTS.md`](../AGENTS.md) | 现行工程护栏、插件与沙箱边界、交付门禁 | 改代码前必读 |
| [`../ARCHITECTURE.md`](../ARCHITECTURE.md) | **唯一现行架构总览**（五层内核、装配顺序、数据模型与分册索引） | 理解全局设计 |
| [`../PLUGINS.md`](../PLUGINS.md) | 业务插件清单与规格 | 写插件 / 查配置项 |
| [`PLUGIN-CONTRACT.md`](./PLUGIN-CONTRACT.md) | 契约速查（自动生成）：服务/事件/类型/骨架 | 写插件先看这个 |

## 架构分册与专项

| 文档 | 内容 |
| :--- | :--- |
| [`architecture/foundation.md`](./architecture/foundation.md) | 目录与权限边界、23 步装配、v2 契约总览（§2–§3） |
| [`architecture/runtime.md`](./architecture/runtime.md) | 8 节点状态图、Actor、主动引擎、`PlatformManager`、隐私墙、4 段工作记忆（§4–§7） |
| [`architecture/memory-ops.md`](./architecture/memory-ops.md) | `CognitiveLedger`、`MediaVault`、Embedding、信任模型与高可用（§8–§11） |
| [`architecture/webui.md`](./architecture/webui.md) | Studio 一级控制台、扩展页沙箱与 `ctx.approval`（§12–§14） |
| [`architecture/EVAL-SYSTEM.md`](./architecture/EVAL-SYSTEM.md) | 评估体系：80 场景离线基线、影子评估与趋势追踪 |
| [`architecture/TENANT-SEAMS.md`](./architecture/TENANT-SEAMS.md) | 多租户预留接缝不变量 |
| [`subsystems/README.md`](./subsystems/README.md) | 核心子系统参考卡片、调用路径、定向验证与语义变更审查入口 |
| [`templates/semantic-change-review.md`](./templates/semantic-change-review.md) | 记录语义变更的触发条件、前后行为、状态、失败方式和验证证据 |
| [`plans/maintainability-todo.md`](./plans/maintainability-todo.md) | 非阻塞可维护性按需推进清单（触发时机、范围边界与验收标准） |
| [`changes/2026-12-console-observability-polish.md`](./changes/2026-12-console-observability-polish.md) | 控制台信息层级、模型用量与链路追踪拆分的实际变更及验证记录 |
| [`ONEBOT_COVERAGE.md`](./ONEBOT_COVERAGE.md) | NapCat 动作覆盖表与 `PlatformManager` / `ext-qq-actions` 分发口径 |
| [`container.md`](./container.md) | Docker 镜像构建与生产部署 |
| [`../eval/README.md`](../eval/README.md) | 评估语料规范与基线操作 |
| [`../models/README.md`](../models/README.md) | 本地向量模型说明 |
