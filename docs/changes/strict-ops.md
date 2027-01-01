# 2.4：备份、登录和治理仅接受现行格式

关联[启动与 Profile 装配](../subsystems/profiles.md)。下列约定取代[2.3 工作区与维护说明](workspace-maint-v23.md)中的恢复兼容行为。无数据迁移、旧配置自动转换或旧备份清理。

| 触发场景 | 此前 | 现在 |
| --- | --- | --- |
| 创建、轮换或删除备份 | 共用槽位目录，缩减保留数量时可能清掉旧包 | 只操作 `data/plugin-data/ext-maintenance/backups/<完整包版本>/` 内的槽和索引。旧目录及其他版本的归档原样留存，不计入当前版本份数，也不在当前列表显示。当前槽索引格式不合法时拒绝替换。日志清理仅处理现行 JSONL 文件。 |
| 槽位或上传预检、增量基准与目标 | 主版本相同可继续，缺脱敏标志时推断 | 以部署根目录 `package.json` 为准，缺失或非法版本拒绝；完整版本含补丁、预发布和构建标记须一致。`manifest.json` 只接受 `formatVersion: 1`、`kenshioVersion`、`createdAt`、布尔 `redacted`、逐文件 `checksums`，要求文件全集匹配并包含主库。未标脱敏却有脱敏占位符直接拒绝。旧包上传拒绝，不删除源归档。 |
| 应用恢复 | 省略范围会全量替换 | `POST /api/maintenance/restore/apply` 要求 `stagingDir` 和显式 `scope`（`memory/config/plugins/all`）；脱敏包只允许 `memory`。应用前重验版本和暂存清单；拒绝时不关库、不切换、不吊销会话。成功后仍保留回滚副本、清除登录和设备信任并重启。 |
| 系统设置与密码 | 读旧三段口令时猜测成本，部分非法配置被忽略或使用默认值 | `system.json` 不存在才使用整套默认值；现行配置允许省略可选项，非法或已废弃字段及非 `scrypt:N:salt:hash` 校验器拒绝加载及覆盖。WebUI 和维护插件共用同一 TOTP 状态；缺少该能力时拒绝启动维护插件。 |
| 治理限制 | 按插件名片段合并其他模块的名单，忽略废弃规则文件 | 只用治理自身的 `idWhitelist`、`idBlacklist` 字符串数组；管理员豁免只信 `auth.isAdmin`。Telegram `allowedChatIds`、QQ 感知 `ignoredGroups` 仍由各自模块处理，不作为全局策略。发现 `plugin-data/ext-session-rules/rules.json` 或无效治理快照时拒绝加载和覆盖，非法热更不替换已有策略。 |

## 调用路径与验证

- 当前开发分支的归档预检和实际应用都在只读连接上调用 `assertBackupLedger`，核对主库格式 10、布局及外键。即使应用版本相同，格式 9、缺表或仅有空库的备份也会在关闭运行库前被拒绝。仅“槽位文件校验通过”不等于可以恢复。
- [维护面板](../../web/src/views/SecurityMaintenancePanel.tsx) → [维护插件](../../plugins/ext-maintenance.ts) 的 `preCheckRestore`、`applyRestore`。增量仍需同时提供原基准；SHA-256 校验不能证明来源可信。
- [系统设置](../../src/runtime/system-settings.ts) → [WebUI 认证](../../src/plugins/webui/auth-session.ts)；[治理服务](../../src/plugins/governance/index.ts)在发布新配置前核验[治理快照](../../src/plugins/governance/store.ts)。
- 临时夹具验证：`node_modules/.bin/vitest run tests/plugins/{ext-maintenance,maintenance-restore,auth-recovery-login,webui-totp-state}.test.ts tests/{governance,system-settings}.test.ts --silent`。覆盖全量与增量、不同版本和缺失标志、拒绝省略范围、局部恢复、回滚和会话吊销、2FA、旧配置拒绝及名单隔离。
- 以上 6 个文件 102 项用例全部通过；相关 11 个代码及测试文件 ESLint 和 `git diff --check` 通过。按分工未运行全量检查、构建或手工浏览器验证，未对真实服务和数据执行备份、恢复、清理或重启。
