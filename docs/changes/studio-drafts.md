# Studio 草稿与批量保存

## 变更摘要与可观察行为

在配置中心编辑多个分区、搜索字段、关闭表单或保存部分失败时，用户需要知道哪些设置尚未提交、哪些需要重启。此改动只调整 Studio 编辑状态，不改变[模型路由与协议驱动](../subsystems/llm-router.md)的服务端路由、模型选择或存储契约。

| 触发条件 | 之前 | 现在 |
| --- | --- | --- |
| 在 AI、访问、系统分区编辑后切换或搜索 | 批量按钮只处理当前分区，沙箱可能被卸载 | 同一配置页的全部草稿参与计数、逐项保存和确认还原；涵盖系统设置、会话规则和沙箱。记忆设置有单独的页面生命周期，机器人不再由配置中心渲染。 |
| JSON 未写完 | 可能只保留最后一次合法值，搜索后丢掉原文 | 按模块和字段保留无效文本，显示格式错误，拒绝该模块提交，其余模块继续。 |
| 批量保存成功、失败和需重启交错 | 后一个提示可能掩盖前一个错误；状态刷新失败时可能漏报需重启 | 一次汇总、逐模块持久显示异常和重启提示；写入或激活失败保留草稿，单项重试不清除其他结果。后续成功响应更新该项的重启要求。 |
| 切换会话规则、提供商、模型弹窗或重置修改 | 可能无提示替换草稿 | 切换或放弃前确认；取消后保留编辑内容。模型、任务路由、向量、模型目录、语音、系统和管理员设置均向外壳报告未保存状态。 |

## 接口与状态

- 页面和弹窗通过 `data-config-dirty="true"` 通知外壳进行离开确认和浏览器卸载保护。草稿仅保存于 React 状态，不写浏览器持久存储。无数据迁移、接口变更或新后台任务。
- 批量保存不是跨模块事务。保存期间锁住表单，防止并发提交与还原。完成写入的普通插件只统一刷新一次；刷新失败与写入失败分别提示，刷新成功前不允许用旧快照继续覆盖配置。未保存时禁用配置中心的立即重启按钮。
- 任务路由和向量表单等首次读取成功后才可编辑，以 PUT 返回的权威快照为新基线。不按未加载的空快照写回；配置保存沿用原有凭据保留与后端校验逻辑。

## 实现依据与审查

- [ConfigCenterView](../../web/src/views/ConfigCenterView.tsx) 汇集 [SchemaForm](../../web/src/components/ui/schema-form.tsx)、[SessionRulesPanel](../../web/src/views/SessionRulesPanel.tsx)、[SandboxPanel](../../web/src/views/SandboxPanel.tsx) 和内嵌系统设置。由 [saveDrafts / mergeResults](../../web/src/views/config-drafts.ts) 顺序结算，再由外壳刷新。
- [ModelsPage](../../web/src/views/models/ModelsPage.tsx) → [useModelsEditor](../../web/src/views/models/useModelsEditor.ts) 与各专属编辑器；[SystemView](../../web/src/views/SystemView.tsx)、[TtsView](../../web/src/views/extensions/TtsView.tsx) 独立提交。已核对写入、失败保留、确认放弃和重试路径。模型服务端契约未改，子系统卡片未调整。

## 验证证据

- `npx vitest run tests/studio/config-drafts.test.ts tests/studio/config-center-l3.test.ts tests/ui-copy-console.test.ts tests/models-metadata-wiring.test.ts`：覆盖跨分区顺序与混合结果、重试、重启状态、无效 JSON 渲染、独立表单与模型接线、错误下一步提示。
- 本次定向回归 4 个文件、33 项通过。`npx tsc -p web/tsconfig.json --noEmit`、修改文件的 ESLint 定向检查与 `git diff --check` 均通过。
- 按本次任务限定，不运行全量检查或构建，不连真实服务、写入配置或执行重启。未以真实浏览器验证确认框、焦点及保存过程中的交互。
