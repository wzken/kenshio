# 模型提供商：探测、批量加入与主聊天模型

## 变更与触发条件

Studio「模型提供商」页新建或修改来源、探测和选择候选模型、切换主聊天模型。所属契约：[模型路由与协议驱动](../subsystems/llm-router.md)。

| 情况 | 改动前 | 改动后 |
| --- | --- | --- |
| 新建或有未保存修改 | 探测隐式保存；首次失败只见临时提示 | 「仅保存」与「保存并探测」分开，保存失败不探测；已保存但探测失败时保留配置并显示重试入口 |
| 模型较多 | 候选在已配置列表后，逐条加入和刷新 | 候选前置；按名称与能力组合筛选，全选覆盖筛选结果而非仅已渲染行；跨筛选保留选择并标出隐藏数量，可清空 |
| 部分加入失败 | 单次提示，重新逐个操作 | 标识已存在、已添加和失败；显示进度，支持单项和全部失败项重试，不回滚成功项 |
| 使用已配置模型 | 图标测试、勾选启停；到任务路由手动设置 | 行内文字测试、启停、主模型标记；符合条件的模型确认后切换，页首常显当前主聊天模型 |

## 接口、状态与失败处理

- 入口 [ModelsPage](../../web/src/views/models/ModelsPage.tsx) → [来源配置](../../web/src/views/models/ProviderConfigPanel.tsx) / [模型清单](../../web/src/views/models/ProviderModelsPanel.tsx) → [编辑状态](../../web/src/views/models/useModelsEditor.ts) → [请求层](../../web/src/views/models/api.ts)。保存后使用返回的来源 ID 发起只读预览；修改草稿或切换来源使旧探测失效。已有密钥不回填，未改请求头不提交。保留草稿确认和修订号保护。
- [筛选与加入](../../web/src/views/models/providerWorkflow.ts)按 UID 去重、校验来源，串行 `POST /api/models/providers`，保留上游能力、兼容选项和元数据。新增提交顶层 `createOnly: true`，409 视为已存在，不覆盖手动配置；只有显式编辑才走更新。整批结束刷新一次聚合视图及一次工作台数据，页面失效停止后续提交。批次不是事务，已经送出的请求不能撤销。
- 来源和模型必须有效启用；孤立、内置、向量、判定专用模型不提供主模型操作。确认后 `PATCH /api/models/roles/chat` 仅发送 `primary` 与 `expectedPrimary`（未设置时为 `null`）。[后端](../../src/plugins/llm-router/models/roles.ts)在写队列内校验旧主模型与目标，保留其他路由、参数及向量配置，只去掉与新主模型重复的聊天备用项。冲突刷新后重新确认，不自动覆盖，不回退整表 PUT。
- 未改变存储格式、权限、凭据处理或迁移策略；使用当前模型接口，无旧格式适配。批次选择、筛选和重试状态不持久化。

## 验证与审查

- `npx vitest run tests/studio/provider-workflow.test.ts`：筛选、选择、去重、409、部分失败重试、页面失效、主模型条件、请求形状和服务端渲染。另按用例名运行 `tests/ui-copy-console.test.ts`、`tests/studio/config-center-l3.test.ts`、`tests/webui.test.ts` 的相关回归，合计 12 项通过。
- `npx tsc -p web/tsconfig.json` 和变更文件 ESLint 通过。核对来源预览、仅新增、主模型写队列与 UI 调用链，未引入新的整表写入。
- 构建、全量检查与浏览器演练见[集成验收](studio-2.5.md)。模拟请求不等同于真实上游或手机实机验收。
