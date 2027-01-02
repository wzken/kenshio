# 发行版的官方模块与用户插件

## 变更与触发条件

[启动与 Profile 装配](../subsystems/profiles.md)仍由 `user-plugin-loader` 调用插件管理器。区别在于：发行包有独立的 `bundled-plugins/`，可写的 `plugins/` 不再决定哪些官方业务模块可用。源码树和没有这个目录的旧部署仍按原路径扫描 `plugins/`，不移动源码、不迁移配置。安全模式和跳过自动加载的选项不变。

| 情况 | 原行为 | 发行版行为 |
| --- | --- | --- |
| 用户挂载空插件目录 | 看不到被挂载遮住的业务模块 | 从 `bundled-plugins/` 发现官方入口；独立启停、配置与热重载，不等同于核心服务 |
| 用户目录保留了同名旧文件、同 ID 的另一种入口、大小写变体或重叠套件 | 可能装配旧代码或重复注册 | 官方 ID 优先，跳过冲突入口。启动日志和插件详情 `error` 给出用户相对路径；`status` 仍表示官方实例的实际状态 |
| 用户安装、重装或更换来源 | 只核对原插件目录 | 预审与确认均拒绝覆盖官方身份；不同 ID 的用户模块导出冲突名称也不能注册 |
| 用户清理、快照与回滚 | 按源码或目录包处理 | 官方条目拒绝删除、清理、创建快照和回滚；不展示或读取该 ID 的旧代码快照 |

遇到冲突时，请先在部署目录外备份旧副本，核对是否包含自行修改的内容。需要保留自定义功能时，改成独立插件并使用不冲突的 ID 和导出名。管理器不自动删除、改名或导入旧副本。

## 接口、状态与失败处理

- 官方条目保持 `isCore: false`，`lifecycle` 为 `{ kind: 'bundled', canClearData: false }`。原 `id` 和 `file` 仍可定位模块；配置继续按稳定 ID 读写。用户插件的安装、快照与恢复路径不变。
- 每次启用和热重载从官方根读取，在 `plugins/.copy-*` 建立唯一副本，卸载实例时清理副本。目录入口带上自己的子模块；单文件入口带上同级官方 TS 文件，避免 `ext-sandbox` 导入用户目录的 `ext-workspace.ts`。副本仍能从项目根解析 `#kenshio/sdk`。
- 官方配置激活失败时，运行中的实例按上一份有效配置从官方根重新装配，磁盘配置另行恢复并分别报告结果。停用后再次启用失败不会启动旧配置。恢复不向任一源码目录写回代码，也不依赖用户历史目录。官方代码本身损坏时需修复或回退整个发行版。
- 拒绝相互指向的根目录、官方链接入口和缺失有效入口的官方目录。管理器不会让用户副本接替已发现的官方 ID。目录隔离不是进程沙箱，仍应只安装可信插件。

## 实现与审查证据

- [入口枚举](../../src/runtime/plugin-targets.ts) → [官方身份与冲突判定](../../src/plugins/webui/plugin-bundled.ts) → [装配、配置和代码操作](../../src/plugins/webui/plugin-manager.ts) → [隔离导入](../../src/plugins/webui/plugin-utils.ts)。审核了 Studio 与运维命令对同一管理服务的调用；没有新增权限或路由。
- [独立回归](../../tests/plugin-bundled.test.ts)覆盖相对依赖、目录子模块、停用与重启、配置恢复、同名旧挂载、安装确认时的重新核对、旧快照、根目录和入口异常。隔离运行 `vitest run tests/plugin-{bundled,directory,manager-lifecycle,install,uninstall}.test.ts --maxWorkers=1 -t '^(?!.*(?:connects authenticated|GitHub archive|serves the two-step))'`，50 项通过，过滤 3 项 HTTP 或 GitHub 场景。
- 按[发行清单](../../scripts/official-plugin-files.mjs)在隔离目录复制 46 个只读 TS 文件；Node 24.22.3 从可写副本原生导入 20 个模块，逐一核对导出名、`apply` 和副本清理。未启动真实机器人或外部服务。改动 TS 文件定向 ESLint 和以独立回归为入口的定向 `tsc --noEmit` 通过；按本次任务范围未运行全检或容器部署。
