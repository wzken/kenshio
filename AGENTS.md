# AGENTS.md — 不可自动化判断原则

> 所有语法、导入隔离、禁用 `any`/`TODO`/`it.skip`、核心表原生 SQL 拦截、单 `vendor` chunk、API/死接线与契约同步已由 `npm run check`（`tsconfig.json` + `eslint.config.mjs` + `tests/agent-guardrails.test.ts` + `tests/architecture-v2.test.ts`）自动强制执行，此处不再重复。

## 1. 安全与隐私判断（Fail-Closed）
- **遇错即拒**：权限校验、隐私墙、审批、前置守卫或外部 DNS/URL 校验遇到非法输入、异常或超时，一律拒绝而非回退放行。
- **单一权限信源**：Bot 管理员只认 `ctx.auth.isAdmin`（`data/admins.json`），禁止用群角色（`senderRole`）替代；定时/异步唤醒时必须复核权限。
- **只增认知账本**：更正或遗忘事实一律经 `SUPERSEDES` 边，禁止物理删除 `atoms`；全库检索必经 `src/ledger/privacy.ts`。

## 2. 架构与上下文边界
- **插件装配。** 由栞汐原生 TypeScript 宿主管理插件作用域，插件持有产品能力、服务和生命周期。基础设施、记忆与运行时通过声明式 Profile 选择实现，扩展插件由插件管理器装配。`src/{ledger,engine,runtime}` 提供实现原语，业务插件通过 `#kenshio/sdk` 接入。所选插件激活失败或必需服务缺失时中止启动并清理。可选服务独立启停，卸载须撤销注册并取消、结算后台任务。
- **KV-Cache 前缀稳态**：Segment 1（`systemPrompt`）与常驻 `tools` 声明在同 `scopeKey` 内必须逐字节稳定，动态字段只进下游消息。
- **冻结区**：`boot.mjs` / `boot-state-machine.mjs` 仅修安全与严重 Bug；自演进链路已物理下线，不再引入。

## 3. 编码前置动作与交付门禁
- 修改核心调用链或用户可见契约前，先读对应 [`docs/subsystems/README.md`](./docs/subsystems/README.md) 卡片并沿源码核实；语义变更按 [`docs/templates/semantic-change-review.md`](./docs/templates/semantic-change-review.md) 记录前后行为、状态与验证证据。
- 调用外部库或内部契约/SQL 表前，**先读真实 `.d.ts` 与 `src/ledger/schema.ts`**，禁止凭记忆猜签名或列名。
- 每次交付必须跑通 `npm run check`。

## 4. 目录约定

- 根目录只放项目入口、默认部署与工程配置。新增顶层文件或目录需说明原因，并同步[目录检查](tests/agent-guardrails.test.ts)。不要为临时文件放宽检查。
- 使用指南、架构和插件目录放 `docs/`，演示图片放 `docs/assets/`，贡献与安全说明放 `.github/`。可选部署方案放 `docker/compose/`，无密钥模板放 `docker/env/`。
- 可复用工具放 `scripts/`，发布到 `dist/`，验证用临时文件放隔离目录，结束后清理。不要将下载包、测试记录、个人配置和数据备份放在源码根目录或提交到 Git。
