# 仓库布局与部署路径

这是 v2.6.0 发布后的源码目录调整。没有更改[内核装配](../subsystems/profiles.md)、产品版本、插件接口、存储格式或运行目录。已下载的旧包以包内文档为准，不需要为整理目录重启服务。

| 使用场景 | 当前源码的入口 |
| --- | --- |
| 默认单容器 | 根目录的 [Compose](../../docker-compose.yml) 和 [环境模板](../../.env.example) 保持原位。 |
| Slim、Standard、Full | 原根目录下的专用配置移至 [docker/compose](../../docker/compose/)，模板移至 [docker/env](../../docker/env/)。实际 `.env` 留在仓库根目录。 |
| 默认配置叠加独立沙箱 | 首个 `-f` 仍指向根目录默认文件，第二个改为 `-f docker/compose/docker-compose.sidecar.yml`。 |
| 查看设计与扩展 | [架构说明](../ARCHITECTURE.md) 和 [插件目录](../PLUGINS.md) 从根目录移入 `docs/`。 |
| 参与项目 | [贡献指南](../../.github/CONTRIBUTING.md) 和 [安全说明](../../.github/SECURITY.md) 移入 `.github/`。 |

## 更新外部启动脚本

只在切换到新检出时调整脚本。在原仓库根目录运行专用方案时，请指定 `--project-directory .`，例如 `docker compose --project-directory . -f docker/compose/docker-compose.slim.yml config --services`。从其他工作目录调用时使用绝对项目目录和配置文件路径。保留原有项目名、环境文件、卷和端口；不要复制真实凭据到模板目录。

专用方案引用根目录默认服务。若提示找不到默认配置，先检查工作目录和参数，不要新建空数据目录。命名卷或绑定源与原部署不符时停止操作，恢复原检出与启动参数。详见[容器部署](../container.md)和[替换清单](../deploy-ai.md)。

## 验证

[配置检查](../../scripts/smoke/compose-config.py)通过 Compose 渲染默认、三个专用方案和叠加方案，对比构建上下文、项目名与卷、挂载源、环境覆盖和沙箱隔离；缺少根目录参数或必要令牌时应失败。[工程门禁](../../tests/agent-guardrails.test.ts)检查受控根目录，避免额外文件进入项目。检查不会迁移数据或删除文件。
