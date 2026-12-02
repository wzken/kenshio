# TENANT-SEAMS — 多租户预留接口（只定契约，不实现）

> 决策：当前产品形态是**单实例、单主人、单机器人**。多租户（多 bot / 多群管理员 / 托管）**暂不实现**，但代码与数据结构必须预留接缝，避免将来"重写"。
> 本文件是新增代码的审查依据；违反以下不变量视为架构缺陷。

## 1. 五条不变量

1. **身份不假设全局唯一**
   新增代码不得把"当前 bot / 当前主人 / 当前 data 目录"写成全局单例常量；需要时从上下文或参数取。
   预留概念：`TenantId`（部署/主人）、`BotId`（平台账号）。当前一律取默认值 `default`。

2. **数据路径与认知访问必须可分区**
   业务插件数据只能经以下合法通道落盘或读写：
   - `ctx.storage.pluginDataDir(owner)`（插件持久化数据）
   - `ctx.storage.cache(owner)`（可丢弃缓存）
   - `ctx.storage.db`（仅限插件自有表；**禁止对 11 张核心认知/媒体表执行原生 SQL**）
   - `ctx.cognitive` / `ctx.media`（认知账本与多模态资产唯一合法访问契约，内置强制 `PrivacyWall`）
   禁止在插件里拼 `path.resolve('data')` 之后自己 `fs.*` 写文件。未来 `pluginDataDir(owner)` 内部可变为 `data/<tenant>/plugin-data/<owner>`，调用方无需改动。

3. **配置必须可叠加**
   读配置统一走"schema 默认值 + 保存值 + 运行时覆盖"的合并路径（`fillSchemaDefaults` / `mergeSchemaSecrets` 已具备），插件安装账本走 `data/self-evolve/registry.json`（自演进补丁已随子系统下线）。
   新增配置读取不得绕过合并直接读文件；未来可插入 `tenant 级覆盖` 而不改插件。

4. **权限判断必须集中**
   管理员身份只认 `ctx.auth.isAdmin(event)`；高危动作只走 `ctx.approval`。禁止插件自造"全局管理员列表"或把权限判断散落在业务分支里。未来接缝：`isAdmin(event, { tenant, bot })`。

5. **计量事件必须可归属**
   用量/调用/主动行为等计量事件（`llm/usage`、`turn_traces`、`proactive_feedback`、插件私有统计）必须带 `scopeKey` / `sessionId` / `plugin` 等可归属字段；不得只累加全局计数器。未来加 `tenant` 字段即可按租户出账。

## 2. 当前实现状态（事实，不要假装已支持）

| 层 | 现状 | 预留在哪 |
| :--- | :--- | :--- |
| 数据目录 | 单 `data/` | `storage.pluginDataDir/cache` 与 `MediaVault` 唯一入口 |
| 作用域标识 | `<network>:group:<gid>` / `<network>:private:<uid>` | 已带逻辑 `network` 与 kind 前缀，可前置 `tenant` |
| 配置 | 全局 `data/plugin-configs.json` | schema 默认值合并链路与 `patches.json` |
| 权限 | 单管理员白名单（`data/admins.json`） | `ctx.auth` / `ctx.approval` |
| 适配器与传输 | `PlatformManager` 双轨寻址（`endpoint` 与 `scopeKey` 分离） | 已支持按 `adapterId` 注册多个同/跨网络适配器实例 |
| 计量 | 单租户 usage/trace 统计 | 事件与 `turn_traces` 均带 `scopeKey`/`sessionId`/`plugin` 标签 |

## 3. 新增代码自检清单

- [ ] 没有写死 `data/`、`/root/...`、单个 QQ 号、单个群号、单一 `platform='onebot'`；
- [ ] 插件落盘全部走 `storage` 通道，读取认知/媒体走 `ctx.cognitive`/`ctx.media`（不直接查核心表）；
- [ ] 配置读取走 schema 合并；
- [ ] 权限只走 `ctx.auth` / `ctx.approval`；
- [ ] 统计事件带 `scopeKey` / `sessionId` / `plugin`；
- [ ] 新模块的目录/表名可加前缀而不破坏语义。

## 4. 未来迁移草图（仅记录，不承诺时间）

1. `storage` 增加 tenant 维度（`pluginDataDir(owner, tenant?)`、`cache(owner, tenant?)`）；
2. 核心表（`atoms`/`links`/`core_blocks`/`media_assets` 等）加 `tenant_id` 列并默认 `'default'`，索引前置该列；
3. 认证/权限引入 tenant/bot 维度；
4. `PlatformManager` 与适配器实例化按 tenant/bot 路由；
5. Studio 面板与配置页按 tenant 切换。

> 第 1 步之前的任何功能迭代，只要守住本文件的不变量，都不需要返工。
