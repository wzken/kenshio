# 多账号接入与租户边界

> 一个 Kenshio 部署可以接入多个机器人账号，仍共用一套控制台、配置和数据根目录。[账号隔离](../changes/bot-transport.md)用于区分会话、权限与投递目标，不提供独立租户管理员或进程隔离。互不信任的用户应使用独立部署、凭据与存储。

## 1. 五条不变量

1. **身份不假设全局唯一**
   新增代码不得把"当前 bot / 当前主人 / 当前 data 目录"写成全局单例常量；需要时从上下文或参数取。
   平台账号、适配器与记忆作用域是不同标识。附加账号有独立的网络前缀和适配器标识，不能全部当作默认账号。

2. **数据路径与认知访问必须可分区**
   业务插件数据只能经以下合法通道落盘或读写：
   - `ctx.storage.pluginDataDir(owner)`（插件持久化数据）
   - `ctx.storage.cache(owner)`（可丢弃缓存）
   - `ctx.storage.db`（仅限插件自有表；**禁止对 11 张核心认知/媒体表执行原生 SQL**）
   - `ctx.cognitive` / `ctx.media`（认知账本与多模态资产唯一合法访问契约，内置强制 `PrivacyWall`）
   禁止在插件里拼 `path.resolve('data')` 之后自己 `fs.*` 写文件。未来 `pluginDataDir(owner)` 内部可变为 `data/<tenant>/plugin-data/<owner>`，调用方无需改动。

3. **配置必须可叠加**
   读配置统一走"schema 默认值 + 保存值 + 运行时覆盖"的合并路径（`fillSchemaDefaults` / `mergeSchemaSecrets` 已具备），本地扩展由 `plugins/` 目录发现与加载。
   新增配置读取不得绕过合并直接读文件；未来可插入 `tenant 级覆盖` 而不改插件。

4. **权限判断必须集中**
   管理员身份只认 `ctx.auth.isAdmin(event)`；高危动作只走 `ctx.approval`。禁止插件自造"全局管理员列表"或把权限判断散落在业务分支里。未来接缝：`isAdmin(event, { tenant, bot })`。

5. **计量事件必须可归属**
   用量/调用/主动行为等计量事件（`llm/usage`、`turn_traces`、`proactive_feedback`、插件私有统计）必须带 `scopeKey` / `sessionId` / `plugin` 等可归属字段；不得只累加全局计数器。未来加 `tenant` 字段即可按租户出账。

## 2. 当前实现与可扩展点

| 层 | 现状 | 预留在哪 |
| :--- | :--- | :--- |
| 数据目录 | 单 `data/` | `storage.pluginDataDir/cache` 与 `MediaVault` 唯一入口 |
| 作用域标识 | `<network>:group:<gid>` / `<network>:private:<uid>` | 由[统一解析器](../../src/ledger/scope-key.ts)校验，不能自行拼租户前缀 |
| 配置 | 全局 `data/plugin-configs.json` | 由插件管理器按稳定 ID 读取与写入 |
| 权限 | `data/admins.json` 按平台标识和用户 ID 精确匹配 | `ctx.auth` / `ctx.approval` |
| 适配器与传输 | `PlatformManager` 双轨寻址（`endpoint` 与 `scopeKey` 分离） | 已支持按 `adapterId` 注册多个同/跨网络适配器实例 |
| 计量 | 单租户 usage/trace 统计 | 事件与 `turn_traces` 均带 `scopeKey`/`sessionId`/`plugin` 标签 |

## 3. 新增代码自检清单

- [ ] 没有写死 `data/`、`/root/...`、单个 QQ 号、单个群号、单一 `platform='onebot'`；
- [ ] 插件落盘全部走 `storage` 通道，读取认知/媒体走 `ctx.cognitive`/`ctx.media`（不直接查核心表）；
- [ ] 配置读取走 schema 合并；
- [ ] 权限只走 `ctx.auth` / `ctx.approval`；
- [ ] 统计事件带 `scopeKey` / `sessionId` / `plugin`；
- [ ] 新模块的目录/表名可加前缀而不破坏语义。

## 4. 不属于当前权限边界的操作

在同一实例增加机器人、切换人格或分配群管理角色，均不能隔离宿主文件、插件进程和控制台凭据。不要按设想的租户字段自行改表；已有数据库只接受[当前格式](../changes/strict-2.4.md)。
