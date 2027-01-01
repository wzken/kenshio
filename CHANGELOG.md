# Kenshio 更新日志

## 未发布 · 仓库目录整理

默认 `docker compose up -d --build --wait` 命令不变。仓库根目录仅保留默认部署文件，可选方案移到 `docker/compose/`，可选环境模板移到 `docker/env/`。使用 Slim、Standard 或 Full 的部署脚本请按[新路径](docs/container.md#选择部署方式)更新并指定 `--project-directory .`，不要移动已有数据或更换项目名。已发布的 v2.6.0 包继续使用包内说明。

架构和扩展索引移入 `docs/`，贡献与安全说明移入 `.github/`。详见[目录与验证说明](docs/changes/repository-layout.md)。

## [2.6.0](https://github.com/wzken/kenshio/releases/tag/v2.6.0)

### 使用变化

- **记忆与媒体**：从清单查看证据，切换星图与审核，按会话检查工作记忆和决策过程。学习模式明确区分当前生效值、待重启的保存值和草稿。[工作台说明](docs/changes/memory-workspace.md)
- **会话工作区**：在「网页聊天交付」查看已发回的文件，不必开放整个目录。浏览完整目录需按会话授权，撤销不会删除文件。[授权范围](docs/changes/workspace-access.md)
- **提供商与用量**：六项任务的主备选择器同时可见，可以交换模型。统计支持多个时间范围、输入缓存命中率和模型、会话排行。[任务路由](docs/changes/route-pickers.md) · [统计口径](docs/changes/cache-stats.md)
- **QQ**：按机器人实例查询协议端报告的状态、版本、图像和语音能力，不试发消息。[能力检测](docs/changes/qq-detection.md)
- **外观**：保留默认「极简石墨」，重做其余七套主题的亮暗配色。[配色说明](docs/changes/studio-palettes.md)

### 插件管理

- 源码部署中的扩展分别显示卡片，支持启停、置顶、配置、热重载和查看数据位置。加载失败的扩展与核心服务单列。[卡片说明](docs/changes/plugin-controls.md)
- 独立目录包支持同 ID 重装、更换来源和卸载。卸载移除整个代码目录；配置、专属数据和快照可单独清理，默认保留。再次安装时复用保留配置需明确确认。随仓源码仅支持重置与清理，核心服务不可卸载。[操作边界](docs/changes/plugin-removal.md)

### 部署提示

宿主、控制台和随版插件应配套使用。**不提供旧格式迁移**，恢复维护包要求完整版本号匹配。先备份原部署、数据库和文件卷，在隔离副本中验证；不要向随仓部署重复安装同名插件套件。详见[备份与更换部署](docs/container.md#备份与更换部署)。

### 文档与验证

更新中英文首页、实机截图、插件目录和架构图。文档站增加 Telegram、Docker、插件管理和常见问题。修正 Docker WebChat 测试使用的模型配置，保持生产环境的严格校验。

## 此前的 v2 里程碑

以下链接记录当时的行为，不是当前升级步骤。

| 版本 | 主要变化 |
| --- | --- |
| [2.5](docs/changes/studio-2.5.md) | 模型批量加入、MCP 同步与审核、记忆核对、媒体分类与多选。 |
| [2.4](docs/changes/strict-2.4.md) | 数据与配置仅接受当前格式；不自动迁移、不重建坏库。 |
| [2.3](docs/changes/studio-2.3.md) | 网页聊天分支、后台委托、自动化、研究和工作区。 |
| [2.2](docs/changes/studio-2.2.md) | 多机器人实例、连接状态和按实例管理权限。 |
