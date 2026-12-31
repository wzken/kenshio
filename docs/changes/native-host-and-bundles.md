# v2 原生宿主与聚合包 · 语义变更审查

## 范围和选择

启动、卸载、重载、会话参考、插件安装与配置。对照 AstrBot `aed203f` 的 [基础服务初始化](https://github.com/AstrBotDevs/AstrBot/blob/aed203f9b78455a7048807688ce552d7353fd42e/astrbot/core/core_lifecycle.py#L211-L255) 和 [插件预审](https://github.com/AstrBotDevs/AstrBot/blob/aed203f9b78455a7048807688ce552d7353fd42e/astrbot/core/star/updater.py#L576-L634)，借用“服务集中装配、模块共用上下文、先检查制品后激活”的组织方式，未使用其运行时、Python 插件或前端代码。

| 情况 | 原行为 | 新行为 |
| --- | --- | --- |
| 内核 | 外部容器提供插件、事件、服务和资源作用域 | `src/host/context.ts` 持有注册表、每模块作用域、订阅、依赖等待及回收。声明缺失和释放失败可观测，不能确认停止时禁止替换。 |
| 随仓插件 | 单文件和目录逐项暴露 | 20 个业务模块用 `definePlugin` 声明；源码保留标识和独立配置。界面按包收纳。可按产品清单构建 7 个独立 ZIP。 |
| 长期记忆 | 启动即开启召回与写入 | 默认保持不变，可选只读或关闭；不禁用近期历史、人格或授权。禁学期消息不作为后续自动整理来源。 |
| 表情包 | 普通媒体、收藏、聊天工具和主动发图一起装配 | 分别控制。停用自动收藏时协议标记的梗图仍可按普通图片处理。权限失败不发送。 |
| 安装 | 手工放入本地代码 | 另支持可信 ZIP 或固定提交预审、人工确认、默认停用、静态表单和激活失败还原。 |

## 状态与兼容性

无数据库迁移、不改变旧作用域和已保存的配置键。`sessionOnly` 为原话和回执补账增加可选标记。保留只增数据与 `SUPERSEDES`、缓存前缀、审批、投递、入口与安全模式。保留 `#kenshio/sdk` 的现有常用接口，不承诺兼容借用旧框架内部符号或直接引用它的第三方代码。旧插件需走 SDK；新打包格式不运行安装脚本。不要将启停等同于删除、将权限声明等同于沙箱，或混装同名源码与 ZIP。

变更前准备一致性备份（包含插件数据与配置）。切换整个宿主并重启，不只覆盖入口文件。回退时停机并恢复配套的代码、依赖、插件及数据备份；旧版不识别 `sessionOnly`，不能把含禁学期数据的新库直接交给旧版学习。升级不更换上游模型或向第三方迁移数据。

## 调用路径与验证

- [装配与回滚](../subsystems/profiles.md)：`createKernel → mountPluginProfile → Context.plugin → PluginScope`。`tests/native-host.test.ts` 与 Profile/适配器回归覆盖服务私有初始化、依赖恢复、回收和半包启动失败。
- [记忆](../subsystems/ledger-privacy-recall.md)、[回合](../subsystems/runtime-turns.md)、[工作记忆](../subsystems/working-memory.md)：`tests/optional-features.test.ts` 用本地适配器与模型替身验证 3×3 组合、跨重启和投递补账；`tests/runtime/media-ingest.test.ts` 覆盖协议线索。
- [目录包](../plugin-packages.md)：`npm run release:plugins`、`npm run check:plugins`；`tests/plugin-install.test.ts` 用本地 HTTP 及模拟 GitHub 响应；`tests/studio/plugin-packages.test.ts` 覆盖表单、包列表和确认。实际浏览器使用临时根目录、仅回环地址与本地测试 ZIP，验证登录、配置、预审及安装后仍停用。
- 综合门禁为 `npm run check`。未在生产目录部署，未连接真实 QQ、Telegram、模型供应商或执行网络下载的插件代码。
