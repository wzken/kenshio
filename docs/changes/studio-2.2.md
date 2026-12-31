# Kenshio 2.2：多机器人与控制台集成审查

## 变更与入口

此前控制台将一个平台视为一个账号。现在[机器人工作区](../../web/src/views/BotsView.tsx)展示实例，直接编辑当前选择。每个平台的第一个账号复用原始默认配置，之后可以添加相同平台的其他机器人。连接状态区分监听、在线、重试、停用及异常。总览不把配置启用算作在线；只在用户主动点击时测试主模型。首次成功回复指 WebUI 本次运行期间正常投递、带回复内容的非合成回合，不是历史消息条数。

涉及[启动与装配](../subsystems/profiles.md)、[回合](../subsystems/runtime-turns.md)、[投递](../subsystems/effect-delivery.md)、[对话索引](../subsystems/conversations.md)、[人格](persona-free.md)、[草稿](studio-drafts.md)及[插件配置恢复](config-rollback.md)。登录、扩展外壳、机器人表单与人格演化已拆成独立组件。扩展 iframe 权限、登录和两步验证契约不变。

## 状态与失败路径

- `adapter-lifecycle` 在 Profile 中声明 `GET/POST/DELETE /api/bots` 和 `POST /api/bots/test`。由 WebUI 统一校验登录、同源及扩展范围。列表的 `revision` 是进程内编辑版本，不是凭据；保存和删除需匹配版本，新建附加实例传空版本。状态轮询不自动覆盖草稿。无鉴权模式不能读写实例，也不返回连接摘要或回复活动。使用 `GET /api/status` 的 `connections` 读取传输状态而不是密钥和表单。
- [保存路径](../../src/plugins/bots/fleet.ts)：默认账号使用原 `plugin-configs.json`，通过插件管理器加锁重载；附加账号使用 [bot-instances 存储](../../src/plugins/bots/store.ts)，`data/bot-instances.json` 最多保存 64 个附加实例。没有该文件时不写入默认值；已有文件损坏时拒绝覆盖。文件含本地凭据，请按私密配置保管，备份时一起保护。接口仅返回凭据占位符。Telegram 测试不同地址须重新填写令牌。
- 附加实例保存串行执行，切换连接时先握手、反向绑定或完成首次轮询，再检查磁盘快照并原子写入。应用失败不提交；写盘失败尝试恢复原连接；恢复无法确认时提示检查日志。不是跨进程事务，不支持多个内核同时管理同一目录。重启根据已保存配置恢复连接，在线依赖协议服务可用。
- 默认实例不能删除。删除附加实例会停用、移除本地配置并保留已使用标识，既有会话与账本不删除。更换账号应新建实例，不能把修改同一实例的凭据当成切换身份。管理员需逐实例设置。传输支持范围和附加 QQ 的限制见[协议说明](bot-transport.md)。
- 回退时先备份数据并停机，恢复匹配版本的服务端和静态产物。旧版本不装配附加账号；新增对话索引不改变原始账本内容。不要运行两个版本同时轮询同一账号。

## 验证

`tests/bot-fleet.test.ts` 验证登录、无鉴权拒绝、重复提交、独立监听、冲突与冷启动、外部文件变动、密钥掩码和测试地址。`tests/adapter-instances.test.ts` 和 `tests/plugins/ext-qq-instances.test.ts` 验证真实本机 WebSocket 和模拟 Bot API 的同号隔离与清理。浏览器在临时内核验证添加两个反向监听、取消离开、跨分区保存、关闭记忆时加载人格管理、桌面和手机布局。停学时在临时库新建人格并确认编辑期间的 Esc 保护。未连接外部真实账号或主动调用收费模型。

集成结果：`npm run check` 全部 12 步通过，244 个文件共 2518 项测试通过，35 条认知接口与 11 条媒体接口均有接线。`npm run check:plugins` 覆盖 7 个发行包、63 个工具及冷启动。Node 24.22.3 下运行 `node tests/studio/conversations.bench.ts`，10 万条、1000 分区的合成数据本次冷列表 99.17 ms、第二页 9.87 ms、首次搜索 116.65 ms、重复搜索 5.21 ms、独立连接冷搜索 203.99 ms；不含建库和索引初始化时间。
