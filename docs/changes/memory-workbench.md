# Studio 记忆工作台：从清单查找，在星图追溯

## 摘要和触发条件

打开「记忆与媒体」的记忆入口时，默认使用当前对话空间的共享分区。外部指定记忆 ID 的导航仍进入星图。涉及[隐私墙与认知账本](../subsystems/ledger-privacy-recall.md)。参考 [Iris Memory](https://github.com/leafliber/astrbot_plugin_iris_memory) 的分类浏览、筛选、详情和图谱切换交互；没有引入其代码、存储结构、依赖或迁移步骤。

## 可观察行为

| 场景 | 之前 | 现在 |
| --- | --- | --- |
| 查找旧事实 | 先进入星图；清单只列出画布已加载、未被隐藏的节点 | 默认显示生效长期事实，查找包含无连线记录。可按关键词、创建日期、类型、状态、情景与承诺、信源和访问情况组合查询，按新旧或访问次数排序，按 10/20/50/100 条分页。日期按浏览器本地自然日，包含所选结束日。 |
| 了解范围 | 筛选浮层提供少量健康指标 | 标明对话空间原始标识、共享分区和学习能力。生效事实、核心块、向量覆盖率、待向量化来自当前分区健康接口，不随清单筛选改变；类型数按当前查询统计，忽略类型条件本身，不等于星图节点数。 |
| 核对和管理 | 点击清单条目直接飞跃 | 展开行读取完整正文、直接证据和历史操作，按需飞跃星图。清单保留查询和页码；星图保留时间轴、缩放、原图、邻接飞跃、成员管理与回滚。 |
| 切换范围或权限 | 部分草稿、确认状态可能保留 | 非法或空空间不挂载工作台。有效空间、管理能力或写入能力变化，卸载整组旧状态。审核可单独指定人格，显式切换前不展示候选，也不会改变清单、星图、录入目标。 |
| 请求失败或无数据 | 清单来自图谱缓存，查看证据失败可能显示成无证据 | 请求按查询和选中 ID 隔离。失败提示重试，不以空数据掩盖错误；筛选自动回第一页，操作导致末页为空时回到最后有效页。 |

## 接口、状态和实现依据

- [SpaceLens](../../web/src/views/cognitive/SpaceLens.tsx) → [MemoryWorkbench](../../web/src/views/cognitive/MemoryWorkbench.tsx) → [Studio 客户端](../../web/src/lib/studio-api.ts) → [认知 API](../../src/studio/cognitive-api.ts)。`GET /api/cognitive/memories` 在服务端按共享分区和可读范围筛选后分页，返回 `nodes/total/counts`；`GET /api/cognitive/graph` 可带 `focusAtomId`，仍受原筛选约束。[MemoryQuery](../../web/src/views/cognitive/MemoryQuery.ts) 将日期转为左闭右开毫秒范围。健康、详情和媒体请求都带当前空间标识。
- 新增、修正、整理和批准必须同时具备管理能力和完整学习模式；已挂载但禁止学习时按既有管理契约保留遗忘、撤销与驳回。未挂载管理插件时不展示这些操作。成员别名收权仍由会话服务负责。服务器保留最终鉴权和冲突校验。
- 录入前确认空间与可见范围，修正提交 `supersedeAtomId`，由服务端沿用原主题、可见性及有效期；归档调用原 `forget`，通过 `SUPERSEDES` 保留历史，不删除原文。回滚按单条或整批确认。[审核](../../web/src/views/cognitive/MemoryReviews.tsx)确认批准或驳回后重读队列。无新增持久状态、无迁移，不自动重放失败的写操作。

## 验证与审查

- `npx vitest run tests/studio/memory-workbench.test.ts tests/studio/frontend-slimming.test.ts`：13 项通过，覆盖日期范围、切类与翻页、默认入口和外部聚焦、权限、失效记录、证据错配与星图保护。
- 工作台、审核、查询、星图和新增测试文件定向 ESLint 通过；以星图为入口的 Bundler TypeScript 检查、以测试为入口的 NodeNext TypeScript 检查通过。已核对分区、详情及更替调用链。
- [服务端分页测试](../../tests/studio/memory-page.test.ts)覆盖 300 节点外的清单、过期与历史状态、空页和跨空间边界。浏览器交互与完整构建见[集成验收](studio-2.5.md)。
