# 向量索引重建、回滚与覆盖率修正

## 变更摘要

运行中切换文本向量模型时，Studio 可重建索引并立即开始新模型的回填。事实回滚按模型校验归档向量，Studio 覆盖率使用回填的 Claim 范围。受影响的子系统为[账本与召回](../subsystems/ledger-privacy-recall.md)和[模型路由](../subsystems/llm-router.md)。

## 可观察行为

| 情况 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 启动时无模型，随后配置模型并重建 | 无回填服务，重建后等待重启 | 回填服务从待机切换为正常工作 |
| 运行期间换模并重建 | 在途批次可能越过重建边界，后续批次继续按旧模型校验 | 重建请求依次执行，旧批次取消并结算，成功后立即按当前模型回填 |
| 文本模型 UID 与维度相同，手动重建 | 沿用旧索引向量和归档 | 重建在线表并清除同模型同维度的归档。召回丢弃跨重建的查询向量 |
| 探测期间换模，或供应商返回备用模型及不匹配的维度 | 可能用不兼容的探测结果重建 | 保留当前索引并返回具体错误 |
| 同维换模后回滚 `SUPERSEDES` | 可能把旧模型分量写回新索引 | 恢复事实及 FTS，待当前模型回填 |
| 查看向量覆盖率 | 分母包含非 Claim 原子 | 分母为回填范围内的 Claim |

## 接口与状态

重建端点通过 Recall 服务串行执行。HTTP 成功响应保留原字段，档位变化返回 409，探测失败返回 502，回填服务未启用时返回 503。回填拒绝失配向量并保留缺口，模型或维度变更通过重建生效。在线索引的 `ledger_meta` 标记记录重建代次。模型 UID 与维度相同的供应商配置变更需要手动触发重建。

## 实现依据

Studio 重建端点生成探测向量，回填服务在重建期间停止批次写入并校验当前索引目标，再调用索引层更新在线表。回滚读取 `atom_embeddings.model_id`，与在线索引标记比较。覆盖率和回填都按有效 Claim 筛选。实现见 [webui-routes.ts](../../src/plugins/llm-router/webui-routes.ts)、[memory-recall.ts](../../src/plugins/memory-recall.ts)、[embedding-backfill.ts](../../src/ledger/embedding-backfill.ts)、[indexes.ts](../../src/ledger/indexes.ts) 和 [service.ts](../../src/ledger/service.ts)。

## 验证证据

定向测试覆盖冷启动待机、同维换模、并发重建、过期探测、备用模型、`hotDim` 校验、归档恢复和 Studio 覆盖率。新增同模型重建、归档失效及跨重建查询回归测试。测试使用本地 SQLite 与受控向量结果。完整 `npm run check` 由集成审查执行。

回归入口见 [models-embedding-rebuild.test.ts](../../tests/models-embedding-rebuild.test.ts)、[memory-recall.test.ts](../../tests/plugins/memory-recall.test.ts)、[vector-consistency.test.ts](../../tests/ledger/vector-consistency.test.ts)、[supersede.test.ts](../../tests/ledger/supersede.test.ts) 和 [memory-api.test.ts](../../tests/studio/memory-api.test.ts)。
