# 记忆与媒体 · 六个工作区

## 导航与使用

原页面的横向文字标签在窄屏上需要滚动，切换到媒体库时会丢失所选会话。现在桌面、手机都展示可用入口；手机将六个分区简写为记忆、媒体、人格、上下文、决策、设置。原路由保留，没有额外的总览层。

| 入口 | 当前操作与边界 |
| --- | --- |
| [记忆管理](../../web/src/views/cognitive/SpaceLens.tsx) `#cognitive/space` | 选择空间后在记忆清单、星图、记忆审核之间切换。清单左侧搜索和筛选，右侧先看当前条件下的类型分布，点记录后看原文和证据；手机切换为单栏详情。无匹配和没有会话分开处理。共享分区不含独立人格记忆。 |
| [媒体与表情包](../../web/src/views/MediaVaultView.tsx) `#cognitive/media` | 当前会话、公共表情库、全部范围分开。左侧分类，右侧图库、多选与筛选。选择或拖入文件后先确认上传范围、素材角色及是否 AI 打标；公共库需明确确认，回到会话不继承公开表情角色。全部范围不允许直接上传或批量修改。公共库按 `global` 导出所选项，全部范围同一摘要可有多条记录。 |
| [人格管理](../../web/src/views/extensions/PersonaCenterView.tsx) `#cognitive/personas` | 搜索和切换档案，同屏查看指令、默认状态、偏好、工具权限及绑定。编辑分区保留版本检查，绑定目标须另选；不自动绑定浏览中的会话。替换、解绑或丢弃编辑需确认。 |
| [工作记忆](../../web/src/views/cognitive/WorkingMemoryLens.tsx) `#cognitive/wm` | 最近七天内最多 36 个已组装样本；区分没有样本与零值。可按权限测试回忆、查看四段占用、调整核心块及跟进。切换会话时重置编辑上下文。 |
| [决策链路](../../web/src/views/cognitive/FlowLens.tsx) `#cognitive/flow` | 当前会话优先；未选择时不取全局记录。可明确切到全部范围。点击记录查看执行时间线、流程图或假设推演，空记录只显示系统拓扑。 |
| [记忆设置](../../web/src/views/ConfigCenterView.tsx) `#cognitive/memory` | 区分当前生效、已保存待重启和未保存的状态。三种模式并排，相关的整理、学习、人格审核及媒体设置按可用配置展开。查看不保存；修改仍走原有校验、脏状态、保存及重启确认。 |

## 运行路径与状态

[导航](../../web/src/components/StudioNavigation.tsx)只展示已有服务对应的入口。[选择器](../../web/src/components/ScopeField.tsx)手填后回车或点对勾才应用，使用与账本一致的会话键规则。记忆、媒体、工作记忆、决策页共享[本次页面内的选择](../../web/src/lib/use-scope-selection.ts)，离开工作台即释放，不把会话键放进 URL 或本地存储，不共享公共或全部模式。切换后忽略过期请求。账本只增和隐私墙、[学习模式](../subsystems/ledger-privacy-recall.md)、[回合](../subsystems/runtime-turns.md)与[工作记忆](../subsystems/working-memory.md)接口不变，无历史迁移或回填。

[会话工作区的默认交付范围](workspace-access.md)仅涉及 WebChat 已发送的工作区附件，不是对消息、记忆或媒体的跨会话授权。

## 验证

- 定向回归：[记忆清单](../../tests/studio/memory-workbench.test.ts)、[媒体范围](../../tests/studio/meme-workbench.test.ts)、[诊断](../../tests/studio/diagnostic-lenses.test.ts)、[记忆设置](../../tests/studio/config-center-l3.test.ts)、[网页交付](../../tests/plugins/ext-webchat.test.ts)。
- 隔离实例分别进行空库、有样本、桌面与手机验证；测试切换空间、打开证据和星图、审核、素材上传与勾选、公共上传取消、人格编辑、记忆草稿离开确认、已交付文件下载。演示数据来自临时实例，不是用户实有数据。未使用真实 QQ 账号或外部模型。
