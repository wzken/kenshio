# 人格管理与可选长期学习分离

## 变更摘要与可观察行为

[会话插件](../subsystems/profiles.md)一直持有 SQLite 人格仓库，但此前 Studio 管理和配置表单只能经演化插件访问它。现在从「人格管理」`#cognitive/personas` 直接访问常驻会话插件。见[长期记忆模式](../subsystems/ledger-privacy-recall.md)和[工作记忆](../subsystems/working-memory.md)。

| 触发条件 | 之前 | 现在 |
| --- | --- | --- |
| 仅启动会话、长期记忆关闭或只读、未加载学习与演化扩展 | 人格仍可用于对话，但管理页及配置选择器依赖演化插件 | 可列出、新建、编辑、设默认、绑定和解绑；配置选择器读取同一目录 |
| 只读 / 关闭 | 角色自我记忆管理入口随扩展消失 | 只读可查看；关闭不可查看；两种模式都不可增删、采样或演化 |
| 完整模式、不加载扩展 | 无自我记忆管理页 | 可直接管理自我记忆；不安装采样和演化工具 |
| 启用演化扩展且可写 | 人格、提案、学习混在同页 | 扩展只展示提案与群聊风格，链接回常驻管理页；旧接口继续兼容 |

## 接口、状态和失败行为

- [人格 API](../../src/studio/persona-api.ts) 经 [CONVERSATION_ROUTES](../../src/studio/cognitive-api.ts) 声明，由 [conversation-core](../../src/plugins/conversation-core.ts) 的 [Studio 注册](../../src/studio/memory-registration.ts) 挂载。`/api/cognitive/personas` 支持 GET、POST、PUT；子路径 `/:id/default`、`/bind`、`/unbind` 用 POST，`/:id` 用 DELETE。自我记忆 `/:id/memories` 支持 GET、POST，`/:id/memories/:atomId` 用 DELETE。沿用 Studio 会话认证和写入同源检查。目录增加 `longTermMode`。扩展仍挂载时，旧 `/api/ext/ext-persona-evolve/personas` 系列调用同一处理器，不重复注册根路由。
- [管理页](../../web/src/views/extensions/PersonaCenterView.tsx) 和[配置字段](../../web/src/components/ui/schema-form.tsx) 不探测扩展；[演化页](../../web/src/views/extensions/PersonaEvolutionView.tsx) 独立加载。编辑按版本校验，冲突返回 409；解绑核对当前人格，保留旧 `group:` / `private:` 键的解绑能力。沿用 `personas`、`persona_sessions`、`persona_evolutions` 和原快照；不改表、不复制数据、不重置默认人格、工具选择或记忆分区。
- [人格仓库](../../src/ledger/personas.ts) 对提案、裁决和自我记忆写入复核当前模式。只读或关闭时，删除涉及自我记忆、角色核心块或演化记录的人格会返回 403 `memory_locked`，强制解绑也不例外；无关联记录的人格仍可删。完整模式删除沿用事务及遗忘规则。扩展未挂载时不改其私有快照文件，回滚必须同时找到对应的已批准记录，重建同 ID 的人格不会复用旧快照。
- [学习](../../plugins/ext-persona-learn/index.ts) 与[演化](../../plugins/ext-persona-evolve/index.ts) 在长期提供者完整且有写接口时注册；旧独立部署必须显式声明 `longTermMode: 'full'`，未知模式拒绝。卸载期间完成的模型或审批结果不能落盘。恢复后不补学。

## 验证及审查结论

- `npx vitest run tests/studio/persona-free.test.ts tests/plugins/ext-persona* tests/ledger/personas.test.ts` 通过。使用临时目录、真实 SQLite、临时回环端口和登录会话验证 401、跨站 403、纯会话、热卸载扩展、审批途中撤销、只读、关闭、恢复写入、版本冲突和删除保护。仅卸载会话所有者才撤销根路由。
- `npx vitest run tests/memory-profile.test.ts tests/optional-features.test.ts tests/studio/cognitive-api.test.ts tests/studio/api-wiring.test.ts tests/ledger/persona-memory.test.ts tests/engine/persona-command.test.ts tests/engine/live-persona.test.ts tests/plugins/ext-v212-tool-permissions.test.ts tests/plugins/ext-v215-batch2.test.ts tests/sdk.test.ts` 通过。前后端 `tsc --noEmit`、定向 ESLint 和 `node scripts/check-api-wiring.mjs` 通过。未连接真实平台或模型，未执行浏览器交互；构建和全量门禁由集成阶段统一验证。
