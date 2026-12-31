# Studio 插件启停与定向更新

关联[启动与装配](../subsystems/profiles.md)、[插件包](../plugin-packages.md)。本次只改变控制台交互，不更改应用版本、SDK、持久结构或鉴权。

| 触发 | 之前 | 现在 |
| --- | --- | --- |
| 打开已安装插件 | 先选功能分组，再找具体模块开关 | [插件卡片](../../web/src/views/plugin-packages/PackageList.tsx)按实际扩展显示开关、说明、页面入口、重载、配置和数据位置。核心服务单列。启动失败和依赖未就绪不等于管理员停用。 |
| 切换单个扩展 | 从弹窗发请求 | 两个入口共用[同一操作](../../web/src/views/PluginsView.tsx)，按模块标识调用原 `POST /api/plugins/:target/toggle`。锁定操作直到刷新，失败显示错误并重新读取清单；不批量修改同包模块，不把开关写到浏览器本地。 |
| 更新独立包 | 只能从全局安装入口预审 | [定向预审](../../web/src/views/plugin-packages/installation.ts)核对 `update` 与 `id` 后才进入确认。仍必须手动确认来源、权限和风险。原生源码与核心服务没有此入口，不执行 Git 命令。 |

测试：[Studio 插件包](../../tests/studio/plugin-packages.test.ts)覆盖卡片隔离、故障列表、开关渲染、搜索、置顶、停用筛选、安装来源和目标不匹配；[安装测试](../../tests/plugin-install.test.ts)覆盖凭据、配置保护及失败恢复。GitHub 请求使用测试替身，实际更新流程使用本地测试 ZIP，不对生产插件做启停或更新试验。
