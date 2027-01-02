# P25：更新前后的插件影响

此前，静态预检通过、离线内核能启动、必要插件已运行，仍不能证明所有用户插件都能排空或在升级后继续运行。现在[宿主控制器](../../scripts/update/controller.mjs)把这三件事分别提示，不新增设置项。关联契约：[版本与更新](../subsystems/updates.md)、[Profile 装配](../subsystems/profiles.md)、[预检](update-preflight.md)、[切换事务](update-activation.md)。

## 预览和授权

1. [静态检查](../../scripts/update/inspect-config.mjs)仍只用发行声明、目录包清单及保存的配置，绝不执行用户入口。按[插件管理器](../../src/plugins/webui/plugin-manager.ts)语义，目录包没有保存记录默认停用；有记录但未设 `enabled`（包括 `{}`）默认启用；显式 `false` 停用。没有可核验清单的源码、冲突及不相容配置仍拒绝。空权限声明不能证明没有后台写入。
2. [预检](../../scripts/update/preflight.mjs)将已启用用户包和可用心跳中当前发行声明外的运行 ID 取并集。后者覆盖磁盘已停用或删除但仍在运行的情况；心跳只能增加审查项，不能免除静态检查。私有 `state/controller.json` 的 `pluginReview` 记录总数、排序后的前 64 个 ID 与完整 ID 集合摘要。公开预检结果只增加非零 `unverifiedUsers` 计数；回执 `reason` 只说明数量、后台写入未核实及下一步，不含名称、路径、配置、密钥或原始错误。
3. 有审查项时，准备仍可到 `ready`，但 `allowApply` 和 `autoAllowed` 均为 `false`。即使预先绑定了发布摘要，信箱也不能以 `automatic:false` 冒充宿主操作员。管理员在宿主核对私有记录、插件来源、代码、配置、独立任务和外发，确认可停写后，才能使用[既有独立命令行](update-activation.md) `apply --confirm <本次预览的发布清单摘要>`。不能证明时不要执行。应用初检和停写后再次核对集合；变化须重新预览，不会自动接受新插件。ID 集合摘要并非用户代码签名，主机仍须独占变更。

## 开流与降级

[Linux 适配器](../../scripts/update/activation-linux.mjs)在 `stop` 之前独立核实本次排空心跳，返回当时实际运行的插件 ID。切换后，[启动检查](../../scripts/update/activate.mjs)先验证真实 `start` 报告中的核心和 `requiredPlugins`，再按集合比较两次生产心跳，不拿离线探针清单作基准。

| 结果 | 行为 |
| --- | --- |
| 非关键插件不再运行 | 保留新版本，`verified.reason` 提示已降级及缺失、新增数量；检查私有 `state/activation-<id>.json` 的 `plugins.missing`、`plugins.added`。不倒库、不重放。 |
| 仅新增 / 无变化 | 提示新增数量 / 保留原成功语义。ID 一致也不证明功能、版本或外部连接正常。 |
| 旧适配器缺失停机前清单 | 停写预检使用控制器排空心跳作为补充；成功后提示无法比较，建议核对并升级受信适配器。 |
| 已尝试生产启动，必要插件缺失、回执损坏或结果不明 | `UPDATE_MANUAL`，保留现场并阻断自动重试。生产启动之前仅在原有封闭、未写入与快照证据齐全时允许回退。 |

## 验证记录

`node_modules/.bin/vitest run tests/update-activation.test.ts tests/update-preflight.test.ts tests/update-controller.test.ts --maxWorkers=1 --no-cache --silent`：21 + 31 + 8 项通过。覆盖抛错入口不加载、无配置与默认启用、仅运行态插件、敏感信息隔离、伪装手动与自动信箱、非关键降级、旧适配器、关键缺失、损坏报告和开流后不倒库。五个受影响脚本与三份测试的定向 ESLint 通过。仅使用隔离目录、模拟发布源、临时账本和测试适配器；未做全检、构建、真实 systemd/挂载、生产停启、实网或真实库验证。
