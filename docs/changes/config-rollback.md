# 插件热重载失败后的配置恢复

## 变更与行为

涉及[启动与 Profile 装配](../subsystems/profiles.md)。此前热重载失败可能只恢复运行实例，或被当成需要重启，磁盘仍保留有问题的配置。现在：

| 触发条件 | 可观察结果 |
| --- | --- |
| 正常应用、未提供热更新能力、仅改重启字段或插件已卸载 | 保留原保存与重启提示语义。 |
| 核心或业务插件热重载失败，包括旧实例恢复失败 | 尝试恢复写入前该插件的完整条目，包括密钥、启用标志及旧别名。原先没有条目则移除新条目；首次写入可留下空 JSON 对象。 |
| 整表更新部分失败 | 只恢复失败项，保留其余成功项；不把整张旧表写回。 |
| 检测到磁盘有其他修改、文件损坏或恢复写入失败 | 不继续用旧快照覆盖文件。提示重启前核对磁盘，内存保留上次可用基线；外部文件未同步时拒绝后续覆盖。 |

## 接口、状态与调用链

- [插件管理器](../../src/plugins/webui/plugin-manager.ts)在同一插件锁内比较可选的 `expectedConfig`、合并密钥、持久化并激活。`patchConfigFields` 激活失败抛错，不让聊天审批报告成功。整表重载先排入相关插件队列，再读取磁盘。恢复前检查当前磁盘与内存版本一致，沿用原子替换写入；没有新增配置格式或迁移。
- [单插件路由](../../src/plugins/webui/api-routes.ts)和[配置路由](../../src/plugins/webui/console-routes.ts)对激活失败返回 409。`activationFailed` 表示应用失败；`restored` 仅指运行态，`diskRestored` 仅指所有失败项的磁盘恢复。未确认恢复不等同于候选仍在磁盘。[Studio 工具函数](../../web/src/lib/utils.ts)仅在 `saved:false`、`activationFailed:true` 和布尔 `diskRestored` 同时存在时展示恢复详情，其余冲突按失败处理。[插件弹窗](../../web/src/views/PluginsView.tsx)保留失败草稿，非法 JSON 也计为未保存且禁止提交。
- 仍是先写后激活，不对进程在两步间被强杀提供事务保证。磁盘检查不是跨进程文件锁；不支持外部进程与管理器同时强制替换同一文件。普通自定义热更新回调抛错时不假定其副作用已撤销。

## 验证与审查

- `node_modules/.bin/vitest run tests/adapter-hot-reload.test.ts tests/plugin-manager-config-integrity.test.ts tests/plugin-manager-lifecycle.test.ts tests/plugin-install.test.ts tests/plugin-directory.test.ts tests/studio/plugin-config-save.test.ts tests/studio/plugin-packages.test.ts --silent`：59 项通过。在临时根目录测试 OneBot 端口冲突后保持冲突端口占用，重新启动内核并连接原端口成功；Telegram 模拟接口拒绝候选凭据，直接核对磁盘仍含原密钥。另覆盖并发、外部修改、原子替换失败、业务插件旧别名和补丁恢复。
- `node_modules/.bin/vitest run tests/webui.test.ts -t 'plugin config|plugin-configs.json|whole-file|配置|secret|patch|credential|schema' --silent`：17 项通过，含实际 HTTP 409 及整表部分成功后的磁盘内容。相关文件 `git diff --check` 通过。
- 本次仅运行定向测试，未运行全量检查、构建或浏览器交互验证。未访问生产数据或真实 Telegram 服务。
